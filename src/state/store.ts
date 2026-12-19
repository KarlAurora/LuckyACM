import { mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { ALL_CONTEST_PLATFORMS, type PluginConfig } from '../config.js'
import type {
  AcmStateSnapshot,
  ActiveJudgeSession,
  ContestPlatform,
  DailyProblemRecord,
  GroupAcmSettings,
  GroupConfigPatch,
  JudgeAttempt,
  JudgeResult,
  JudgeVerdict,
  LogEntry,
  OjPlatform,
  OjProblem,
  PersistedSummaryEntry,
  PluginLogger,
  ProblemSample,
  ProblemStatement,
  RandomPickRecord,
  StateBackupInfo,
  StateImportResult,
  StateMeta,
} from '../types.js'
import { atomicWriteJson, readJsonFileSafely } from '../utils/storage.js'
import { formatErrorMessage, truncateText } from '../utils/text.js'
import {
  addDaysToDateKey,
  DAILY_PROBLEM_GRACE_MINUTES,
  getDailyPushCycle,
  getZonedDateParts,
  getZonedDateTimeMs,
  normalizePushTime,
} from '../utils/time.js'

export const STATE_SCHEMA_VERSION = 1
const MAX_LOG_ENTRIES = 200
const MAX_PERSISTED_GROUPS = 2000
const MAX_ALERTED_CONTEST_KEYS = 80
const MAX_RANDOM_HISTORY_PER_GROUP = 40
const MAX_SUMMARY_CACHE_ENTRIES = 200
const MAX_BACKUP_FILES = 20
const MAX_PERSISTED_RAW_TEXT_CHARS = 800
const BACKUP_COPY_MIN_INTERVAL_MS = 60_000
const BACKUPS_SUBDIR = 'backups'
const BACKUP_FILENAME_RE = /^[A-Za-z0-9._-]+\.json$/
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const EPHEMERAL_GROUP_IDS = new Set(['preview'])
const VALID_OJ_PLATFORMS = new Set<OjPlatform>(['codeforces', 'atcoder', 'luogu', 'custom'])
const VALID_VERDICTS = new Set<JudgeVerdict>(['AC', 'PARTIAL', 'TLE_MLE', 'WA', 'UNCLEAR'])

const VALID_PLATFORMS = new Set<ContestPlatform>(ALL_CONTEST_PLATFORMS)

type PersistFileKey =
  | 'groups'
  | 'dailyHistory'
  | 'randomHistory'
  | 'judgeSessions'
  | 'summaryCache'
  | 'meta'

function isSafeKey(key: string): boolean {
  return Boolean(key) && !UNSAFE_KEYS.has(key)
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(n)))
}

function sanitizeTags(tags: string[]): string[] {
  return [...new Set(tags.map((t) => String(t ?? '').trim()).filter(Boolean))].slice(0, 20)
}

function sanitizePlatforms(platforms: ContestPlatform[]): ContestPlatform[] {
  return [...new Set(platforms.filter((p) => VALID_PLATFORMS.has(p)))]
}

function sanitizeReasonSlug(reason: string): string {
  const cleaned = reason
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return cleaned || 'snapshot'
}

function formatBackupTimestamp(nowMs: number): string {
  const d = new Date(nowMs)
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`
}

function mapToRecord<T>(map: Map<string, T>): Record<string, T> {
  const out = Object.create(null) as Record<string, T>
  for (const [key, value] of map.entries()) {
    if (!isSafeKey(key)) continue
    out[key] = value
  }
  return out
}

function hydrateStatement(raw: unknown): ProblemStatement | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const st = raw as Partial<ProblemStatement>
  const description = typeof st.description === 'string' ? st.description : ''
  if (!description && typeof st.background !== 'string') return undefined
  const samples: ProblemSample[] = Array.isArray(st.samples)
    ? st.samples
        .filter((s): s is ProblemSample => Boolean(s && typeof s === 'object'))
        .slice(0, 6)
        .map((s) => ({
          input: typeof s.input === 'string' ? s.input : String(s.input ?? ''),
          output: typeof s.output === 'string' ? s.output : String(s.output ?? ''),
        }))
    : []
  return {
    title: typeof st.title === 'string' && st.title.trim() ? st.title : 'Problem',
    ...(typeof st.timeLimit === 'string' && st.timeLimit ? { timeLimit: st.timeLimit } : {}),
    ...(typeof st.memoryLimit === 'string' && st.memoryLimit ? { memoryLimit: st.memoryLimit } : {}),
    ...(typeof st.background === 'string' && st.background ? { background: st.background } : {}),
    description,
    ...(typeof st.inputFormat === 'string' && st.inputFormat ? { inputFormat: st.inputFormat } : {}),
    ...(typeof st.outputFormat === 'string' && st.outputFormat ? { outputFormat: st.outputFormat } : {}),
    samples,
    ...(typeof st.hint === 'string' && st.hint ? { hint: st.hint } : {}),
    sourceLabel: typeof st.sourceLabel === 'string' && st.sourceLabel ? st.sourceLabel : 'OJ',
    ...(typeof st.language === 'string' && st.language ? { language: st.language } : {}),
  }
}

function hydrateProblem(raw: unknown, options: { keepStatement: boolean }): OjProblem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const p = raw as Partial<OjProblem>
  const problemId = typeof p.problemId === 'string' ? p.problemId.trim() : ''
  const key = typeof p.key === 'string' && p.key.trim() ? p.key.trim() : problemId.toLowerCase()
  if (!key) return null
  const platform: OjPlatform = VALID_OJ_PLATFORMS.has(p.platform as OjPlatform)
    ? (p.platform as OjPlatform)
    : 'custom'
  const tags = Array.isArray(p.tags)
    ? [...new Set(p.tags.map((t) => String(t ?? '').trim()).filter(Boolean))].slice(0, 20)
    : []
  const statement = options.keepStatement ? hydrateStatement(p.statement) : undefined

  return {
    key,
    platform,
    problemId: problemId || key,
    title: typeof p.title === 'string' && p.title.trim() ? p.title.trim() : problemId || key,
    url: typeof p.url === 'string' ? p.url.trim() : '',
    ...(typeof p.rating === 'number' && Number.isFinite(p.rating) ? { rating: Math.round(p.rating) } : {}),
    ...(typeof p.difficultyLabel === 'string' && p.difficultyLabel.trim()
      ? { difficultyLabel: p.difficultyLabel.trim() }
      : {}),
    tags,
    ...(typeof p.solvedCount === 'number' && Number.isFinite(p.solvedCount)
      ? { solvedCount: Math.max(0, Math.round(p.solvedCount)) }
      : {}),
    ...(statement ? { statement } : {}),
    ...(typeof p.statementSummary === 'string' && p.statementSummary.trim()
      ? { statementSummary: p.statementSummary.trim() }
      : {}),
    ...(p.summarySource === 'ai' || p.summarySource === 'fallback'
      ? { summarySource: p.summarySource }
      : {}),
  }
}

function slimDailyRecord(rec: DailyProblemRecord): DailyProblemRecord | null {
  if (!rec || typeof rec !== 'object' || typeof rec.dateKey !== 'string' || !rec.dateKey.trim()) {
    return null
  }
  const problem = hydrateProblem(rec.problem, { keepStatement: false })
  if (!problem) return null
  const cycleKey = typeof rec.cycleKey === 'string' && rec.cycleKey.trim() ? rec.cycleKey.trim() : undefined
  const cycleStartAtMs =
    typeof rec.cycleStartAtMs === 'number' && Number.isFinite(rec.cycleStartAtMs)
      ? rec.cycleStartAtMs
      : undefined
  const nextPushAtMs =
    typeof rec.nextPushAtMs === 'number' && Number.isFinite(rec.nextPushAtMs)
      ? rec.nextPushAtMs
      : undefined
  const pushTime =
    typeof rec.pushTime === 'string' ? (normalizePushTime(rec.pushTime) ?? undefined) : undefined
  return {
    dateKey: rec.dateKey.trim(),
    ...(cycleKey ? { cycleKey } : {}),
    ...(cycleStartAtMs !== undefined ? { cycleStartAtMs } : {}),
    ...(nextPushAtMs !== undefined ? { nextPushAtMs } : {}),
    ...(pushTime ? { pushTime } : {}),
    pushedAtMs:
      typeof rec.pushedAtMs === 'number' && Number.isFinite(rec.pushedAtMs)
        ? rec.pushedAtMs
        : Date.now(),
    mode: rec.mode === 'ai-generate' ? 'ai-generate' : 'oj-search',
    problem,
    ...(typeof rec.aiReason === 'string' && rec.aiReason ? { aiReason: rec.aiReason } : {}),
    ...(typeof rec.aiSummary === 'string' && rec.aiSummary ? { aiSummary: rec.aiSummary } : {}),
    ...(rec.summarySource === 'ai' || rec.summarySource === 'fallback'
      ? { summarySource: rec.summarySource }
      : {}),
    ...(typeof rec.verified === 'boolean' ? { verified: rec.verified } : {}),
    ...(typeof rec.usedBackend === 'string' && rec.usedBackend ? { usedBackend: rec.usedBackend } : {}),
  }
}

function slimRandomRecord(rec: RandomPickRecord): RandomPickRecord | null {
  if (!rec || typeof rec !== 'object') return null
  const problem = hydrateProblem(rec.problem, { keepStatement: false })
  if (!problem) return null
  return {
    pickedAtMs:
      typeof rec.pickedAtMs === 'number' && Number.isFinite(rec.pickedAtMs)
        ? rec.pickedAtMs
        : Date.now(),
    mode: rec.mode === 'ai-nl' ? 'ai-nl' : 'oj-tag',
    queryLabel: typeof rec.queryLabel === 'string' ? rec.queryLabel : '',
    problem,
    ...(typeof rec.aiReason === 'string' && rec.aiReason ? { aiReason: rec.aiReason } : {}),
    ...(typeof rec.aiSummary === 'string' && rec.aiSummary ? { aiSummary: rec.aiSummary } : {}),
    ...(rec.summarySource === 'ai' || rec.summarySource === 'fallback'
      ? { summarySource: rec.summarySource }
      : {}),
    ...(typeof rec.verified === 'boolean' ? { verified: rec.verified } : {}),
    ...(typeof rec.usedBackend === 'string' && rec.usedBackend ? { usedBackend: rec.usedBackend } : {}),
  }
}

function sanitizeJudgeAttempt(raw: unknown): JudgeAttempt | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const a = raw as Partial<JudgeAttempt>
  const resRaw = a.result as Partial<JudgeResult> | undefined
  if (!resRaw || typeof resRaw !== 'object') return null
  const verdict: JudgeVerdict = VALID_VERDICTS.has(resRaw.verdict as JudgeVerdict)
    ? (resRaw.verdict as JudgeVerdict)
    : 'UNCLEAR'
  const toStrList = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, 8) : []

  const result: JudgeResult = {
    verdict,
    score:
      typeof resRaw.score === 'number' && Number.isFinite(resRaw.score)
        ? clamp(resRaw.score, 0, 100)
        : 0,
    ...(typeof resRaw.timeComplexity === 'string' && resRaw.timeComplexity
      ? { timeComplexity: resRaw.timeComplexity }
      : {}),
    ...(typeof resRaw.spaceComplexity === 'string' && resRaw.spaceComplexity
      ? { spaceComplexity: resRaw.spaceComplexity }
      : {}),
    summary: typeof resRaw.summary === 'string' ? resRaw.summary : '',
    strengths: toStrList(resRaw.strengths),
    issues: toStrList(resRaw.issues),
    ...(typeof resRaw.counterexample === 'string' && resRaw.counterexample
      ? { counterexample: resRaw.counterexample }
      : {}),
    ...(typeof resRaw.hint === 'string' && resRaw.hint ? { hint: resRaw.hint } : {}),
    rawText:
      typeof resRaw.rawText === 'string'
        ? truncateText(resRaw.rawText, MAX_PERSISTED_RAW_TEXT_CHARS)
        : '',
    usedBackend: typeof resRaw.usedBackend === 'string' ? resRaw.usedBackend : 'unknown',
    statementVerified: Boolean(resRaw.statementVerified),
  }

  return {
    id: typeof a.id === 'string' && a.id.trim() ? a.id.trim() : `att-${Date.now()}`,
    userId: typeof a.userId === 'string' ? a.userId : 'unknown',
    userName: typeof a.userName === 'string' ? a.userName : '匿名成员',
    approach: typeof a.approach === 'string' ? a.approach : '',
    result,
    submittedAtMs:
      typeof a.submittedAtMs === 'number' && Number.isFinite(a.submittedAtMs)
        ? a.submittedAtMs
        : Date.now(),
  }
}

function hydrateJudgeSession(raw: unknown, maxAttempts: number): ActiveJudgeSession | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const s = raw as Partial<ActiveJudgeSession>
  const problem = hydrateProblem(s.problem, { keepStatement: true })
  if (!problem) return null
  const attempts = Array.isArray(s.attempts)
    ? s.attempts
        .map(sanitizeJudgeAttempt)
        .filter((x): x is JudgeAttempt => x !== null)
        .slice(0, maxAttempts)
    : []
  return {
    problem,
    selectedByUserId: typeof s.selectedByUserId === 'string' ? s.selectedByUserId : 'unknown',
    selectedByUserName: typeof s.selectedByUserName === 'string' ? s.selectedByUserName : '匿名成员',
    selectedAtMs:
      typeof s.selectedAtMs === 'number' && Number.isFinite(s.selectedAtMs)
        ? s.selectedAtMs
        : Date.now(),
    statementLoaded: Boolean(s.statementLoaded ?? problem.statement),
    attempts,
  }
}

function sortDailyRecordsNewestFirst(records: DailyProblemRecord[]): DailyProblemRecord[] {
  return records.sort((a, b) => {
    const startDiff = (b.cycleStartAtMs ?? b.pushedAtMs ?? 0) - (a.cycleStartAtMs ?? a.pushedAtMs ?? 0)
    if (startDiff !== 0) return startDiff
    return (b.pushedAtMs ?? 0) - (a.pushedAtMs ?? 0)
  })
}

function mergeDailyRecords(
  primary: DailyProblemRecord[],
  secondary: DailyProblemRecord[],
  limit: number,
): DailyProblemRecord[] {
  const byCycle = new Map<string, DailyProblemRecord>()
  for (const raw of [...secondary, ...primary]) {
    const rec = slimDailyRecord(raw)
    if (!rec) continue
    const dedupeKey = rec.cycleKey || rec.dateKey
    const existing = byCycle.get(dedupeKey)
    if (!existing || (rec.pushedAtMs ?? 0) >= (existing.pushedAtMs ?? 0)) {
      byCycle.set(dedupeKey, rec)
    }
  }
  return sortDailyRecordsNewestFirst([...byCycle.values()]).slice(0, limit)
}

function mergeRandomRecords(
  primary: RandomPickRecord[],
  secondary: RandomPickRecord[],
  limit: number,
): RandomPickRecord[] {
  const seen = new Map<string, RandomPickRecord>()
  for (const raw of [...secondary, ...primary]) {
    const rec = slimRandomRecord(raw)
    if (!rec) continue
    const key = `${rec.pickedAtMs ?? 0}:${rec.problem.key}`
    seen.set(key, rec)
  }
  return [...seen.values()]
    .sort((a, b) => (b.pickedAtMs ?? 0) - (a.pickedAtMs ?? 0))
    .slice(0, limit)
}

/**
 * Manages persisted per-group ACM settings, daily & random problem histories,
 * active solution-judge sessions, AI summary cache, automatic pre-upgrade backups,
 * snapshot export/import, and in-memory runtime logs for the WebUI console.
 */
export class AcmStateStore {
  private readonly groups = new Map<string, GroupAcmSettings>()
  private readonly dailyHistory = new Map<string, DailyProblemRecord[]>()
  private readonly randomHistory = new Map<string, RandomPickRecord[]>()
  private readonly judgeSessions = new Map<string, ActiveJudgeSession>()
  private readonly summaryCache = new Map<string, PersistedSummaryEntry>()
  private readonly logs: LogEntry[] = []

  // Tracks dirty state mutated before `dataDir` attaches so no early writes are ever dropped
  private readonly dirtyFiles = new Set<PersistFileKey>()
  private readonly dirtyGroups = new Set<string>()
  private readonly dirtyDailyGroups = new Set<string>()
  private readonly dirtyRandomGroups = new Set<string>()
  private readonly dirtySessionGroups = new Set<string>()
  private readonly dirtySummaryKeys = new Set<string>()

  private dataDir: string | null = null
  private hasLoadedFromDisk = false
  private lastSavedAtMs: number | null = null
  private readonly writeGen = new Map<PersistFileKey, number>()
  private readonly fileChains = new Map<PersistFileKey, Promise<void>>()
  private readonly pendingBuilders = new Map<
    PersistFileKey,
    { fileName: string; build: () => unknown; gen: number }
  >()
  private readonly activeFileDrains = new Set<PersistFileKey>()
  private readonly backupMetaCache = new Map<
    string,
    { mtimeMs: number; sizeBytes: number; info: StateBackupInfo }
  >()

  constructor(
    private getConfig: () => PluginConfig,
    private readonly logger?: PluginLogger,
    private readonly pluginVersion = '0.1.0',
  ) {}

  setDataDir(dir: string | null): void {
    this.dataDir = dir
  }

  getDataDir(): string | null {
    return this.dataDir
  }

  getPersistenceInfo() {
    return {
      isPersistent: Boolean(this.dataDir),
      dataDir: this.dataDir,
      hasLoadedFromDisk: this.hasLoadedFromDisk,
      lastSavedAtMs: this.lastSavedAtMs,
      schemaVersion: STATE_SCHEMA_VERSION,
      pluginVersion: this.pluginVersion,
      pendingDirtyCount: this.dirtyFiles.size,
    }
  }

  /**
   * Loads persisted files from `dataDir`, merges safely with any pre-attach in-memory mutations,
   * automatically snapshots existing state on plugin upgrade, syncs `seedGroups`, and flushes
   * any dirty writes that occurred before storage attached.
   */
  async load(): Promise<void> {
    if (this.dataDir) {
      const [groupsRaw, historyRaw, randomRaw, sessionsRaw, summariesRaw, metaRaw] = await Promise.all([
        readJsonFileSafely<Record<string, Partial<GroupAcmSettings>>>(
          path.join(this.dataDir, 'groups.json'),
          {},
        ),
        readJsonFileSafely<Record<string, DailyProblemRecord[]>>(
          path.join(this.dataDir, 'daily-history.json'),
          {},
        ),
        readJsonFileSafely<Record<string, RandomPickRecord[]>>(
          path.join(this.dataDir, 'random-history.json'),
          {},
        ),
        readJsonFileSafely<Record<string, ActiveJudgeSession>>(
          path.join(this.dataDir, 'judge-sessions.json'),
          {},
        ),
        readJsonFileSafely<Record<string, PersistedSummaryEntry>>(
          path.join(this.dataDir, 'summary-cache.json'),
          {},
        ),
        readJsonFileSafely<Partial<StateMeta> | null>(
          path.join(this.dataDir, 'state-meta.json'),
          null,
        ),
      ])

      const hasDiskState =
        Object.keys(groupsRaw).length > 0 ||
        Object.keys(historyRaw).length > 0 ||
        Object.keys(randomRaw).length > 0 ||
        Object.keys(sessionsRaw).length > 0

      // Hydrate groups without clobbering newer in-memory mutations made before `dataDir` attached
      for (const [groupId, raw] of Object.entries(groupsRaw)) {
        if (!isSafeKey(groupId) || !raw || typeof raw !== 'object') continue
        const hydrated = this.hydrateGroup(groupId, raw)
        const existing = this.groups.get(groupId)
        if (!existing || !this.dirtyGroups.has(groupId) || hydrated.updatedAtMs > existing.updatedAtMs) {
          this.groups.set(groupId, hydrated)
        }
      }

      const historyLimit = this.getConfig().dailyProblem.historyLimit
      for (const [groupId, records] of Object.entries(historyRaw)) {
        if (!isSafeKey(groupId) || !Array.isArray(records)) continue
        const existing = this.dailyHistory.get(groupId) ?? []
        const merged = this.dirtyDailyGroups.has(groupId)
          ? mergeDailyRecords(existing, records, historyLimit)
          : mergeDailyRecords(records, existing, historyLimit)
        this.dailyHistory.set(groupId, merged)
      }

      for (const [groupId, records] of Object.entries(randomRaw)) {
        if (!isSafeKey(groupId) || !Array.isArray(records)) continue
        const existing = this.randomHistory.get(groupId) ?? []
        const merged = this.dirtyRandomGroups.has(groupId)
          ? mergeRandomRecords(existing, records, MAX_RANDOM_HISTORY_PER_GROUP)
          : mergeRandomRecords(records, existing, MAX_RANDOM_HISTORY_PER_GROUP)
        this.randomHistory.set(groupId, merged)
      }

      const maxAttempts = this.getConfig().judge.maxAttemptsPerSession
      for (const [groupId, rawSession] of Object.entries(sessionsRaw)) {
        if (!isSafeKey(groupId)) continue
        const session = hydrateJudgeSession(rawSession, maxAttempts)
        if (!session) continue
        const existing = this.judgeSessions.get(groupId)
        if (
          !existing ||
          !this.dirtySessionGroups.has(groupId) ||
          (session.selectedAtMs ?? 0) > (existing.selectedAtMs ?? 0)
        ) {
          this.judgeSessions.set(groupId, session)
        }
      }

      for (const [key, entry] of Object.entries(summariesRaw)) {
        if (!isSafeKey(key) || !entry || typeof entry.summary !== 'string' || !entry.summary.trim()) {
          continue
        }
        const existing = this.summaryCache.get(key)
        const normalized: PersistedSummaryEntry = {
          summary: entry.summary.trim(),
          source: entry.source === 'fallback' ? 'fallback' : 'ai',
          ...(typeof entry.usedBackend === 'string' && entry.usedBackend
            ? { usedBackend: entry.usedBackend }
            : {}),
          updatedAtMs:
            typeof entry.updatedAtMs === 'number' && Number.isFinite(entry.updatedAtMs)
              ? entry.updatedAtMs
              : Date.now(),
        }
        if (!existing || !this.dirtySummaryKeys.has(key) || normalized.updatedAtMs > existing.updatedAtMs) {
          this.summaryCache.set(key, normalized)
        }
      }
      this.trimSummaryCache()

      // Automatic safety snapshot when upgrading plugin version or migrating legacy state
      const shouldAutoBackup = !this.hasLoadedFromDisk && hasDiskState
      if (shouldAutoBackup) {
        const prevVersion = typeof metaRaw?.pluginVersion === 'string' ? metaRaw.pluginVersion.trim() : ''
        const prevSchema = typeof metaRaw?.schemaVersion === 'number' ? metaRaw.schemaVersion : 0
        if (!prevVersion) {
          await this.createBackup(`pre-migration-${this.pluginVersion}`).catch((err) => {
            this.logger?.warn(`创建迁移前状态快照失败：${formatErrorMessage(err)}`)
          })
        } else if (prevVersion !== this.pluginVersion || prevSchema < STATE_SCHEMA_VERSION) {
          await this.createBackup(`pre-upgrade-${prevVersion}-to-${this.pluginVersion}`).catch((err) => {
            this.logger?.warn(`创建版本升级前状态快照失败：${formatErrorMessage(err)}`)
          })
        }
      }

      this.hasLoadedFromDisk = true

      // Ensure state-meta.json records current version/schema
      if (
        !metaRaw ||
        metaRaw.pluginVersion !== this.pluginVersion ||
        metaRaw.schemaVersion !== STATE_SCHEMA_VERSION
      ) {
        this.dirtyFiles.add('meta')
      }
    }

    await this.syncSeedGroups()

    if (this.dataDir && this.dirtyFiles.size > 0) {
      await this.flush()
    }
  }

  /** Ensures any `config.seedGroups` entries are initialized without overriding existing group edits. */
  async syncSeedGroups(): Promise<void> {
    const config = this.getConfig()
    let mutated = false
    for (const seed of config.seedGroups) {
      const groupId = seed.groupId.trim()
      if (!isSafeKey(groupId)) continue
      if (!this.groups.has(groupId)) {
        const created = this.createDefaultGroup(groupId, {
          botSid: seed.botSid || undefined,
        })
        created.contestReminder.enabled = seed.contestReminderEnabled
        created.dailyProblem.enabled = seed.dailyProblemEnabled
        this.groups.set(groupId, created)
        this.dirtyGroups.add(groupId)
        mutated = true
      } else if (seed.botSid) {
        const existing = this.groups.get(groupId)!
        if (!existing.botSid) {
          existing.botSid = seed.botSid
          this.dirtyGroups.add(groupId)
          mutated = true
        }
      }
    }
    if (mutated) {
      await this.persistGroups()
    }
  }

  createDefaultGroup(
    groupId: string,
    meta: { channelId?: string; botSid?: string; groupName?: string } = {},
  ): GroupAcmSettings {
    const cfg = this.getConfig()
    return {
      groupId,
      ...(meta.channelId && meta.channelId !== groupId ? { channelId: meta.channelId } : {}),
      ...(meta.botSid ? { botSid: meta.botSid } : {}),
      ...(meta.groupName ? { groupName: meta.groupName } : {}),
      contestReminder: {
        enabled: false,
        pushTime: cfg.contests.defaultPushTime,
        platforms: [...cfg.contests.defaultPlatforms],
        preAlertMinutes: cfg.contests.defaultPreAlertMinutes,
        notifyWhenEmpty: cfg.contests.defaultNotifyWhenEmpty,
        alertedContestKeys: [],
      },
      scoreboard: {
        watchedKeywords: [],
      },
      dailyProblem: {
        enabled: false,
        pushTime: cfg.dailyProblem.defaultPushTime,
        mode: cfg.dailyProblem.defaultMode,
        source: cfg.dailyProblem.defaultSource,
        tags: [...cfg.dailyProblem.defaultTags],
        tagMatchMode: cfg.dailyProblem.defaultTagMatchMode,
        ratingMin: cfg.dailyProblem.defaultRatingMin,
        ratingMax: cfg.dailyProblem.defaultRatingMax,
        luoguDifficultyMin: cfg.dailyProblem.defaultLuoguDifficultyMin,
        luoguDifficultyMax: cfg.dailyProblem.defaultLuoguDifficultyMax,
        aiRequirement: cfg.dailyProblem.defaultAiRequirement,
        includeBrief: cfg.dailyProblem.defaultIncludeBrief,
      },
      updatedAtMs: Date.now(),
    }
  }

  private hydrateGroup(groupId: string, raw: Partial<GroupAcmSettings>): GroupAcmSettings {
    const base = this.createDefaultGroup(groupId, {
      channelId: typeof raw.channelId === 'string' && raw.channelId.trim() ? raw.channelId.trim() : undefined,
      botSid: typeof raw.botSid === 'string' ? raw.botSid : undefined,
      groupName: typeof raw.groupName === 'string' ? raw.groupName : undefined,
    })

    if (raw.contestReminder && typeof raw.contestReminder === 'object') {
      const cr = raw.contestReminder
      if (typeof cr.enabled === 'boolean') base.contestReminder.enabled = cr.enabled
      if (typeof cr.pushTime === 'string') {
        const norm = normalizePushTime(cr.pushTime)
        if (norm) base.contestReminder.pushTime = norm
      }
      if (Array.isArray(cr.platforms)) {
        const valid = sanitizePlatforms(cr.platforms)
        if (valid.length > 0) base.contestReminder.platforms = valid
      }
      if (typeof cr.preAlertMinutes === 'number' && Number.isFinite(cr.preAlertMinutes)) {
        base.contestReminder.preAlertMinutes = clamp(cr.preAlertMinutes, 0, 180)
      }
      if (typeof cr.notifyWhenEmpty === 'boolean') {
        base.contestReminder.notifyWhenEmpty = cr.notifyWhenEmpty
      }
      if (typeof cr.lastDailyDate === 'string') {
        base.contestReminder.lastDailyDate = cr.lastDailyDate
      }
      if (Array.isArray(cr.alertedContestKeys)) {
        base.contestReminder.alertedContestKeys = cr.alertedContestKeys
          .map(String)
          .filter(Boolean)
          .slice(-MAX_ALERTED_CONTEST_KEYS)
      }
    }

    if (raw.scoreboard && typeof raw.scoreboard === 'object') {
      const sb = raw.scoreboard
      if (typeof sb.boundContestPath === 'string' && sb.boundContestPath.trim()) {
        base.scoreboard.boundContestPath = sb.boundContestPath.trim()
      }
      if (typeof sb.boundContestName === 'string' && sb.boundContestName.trim()) {
        base.scoreboard.boundContestName = sb.boundContestName.trim()
      }
      if (typeof sb.boundDataBaseUrl === 'string' && sb.boundDataBaseUrl.trim()) {
        base.scoreboard.boundDataBaseUrl = sb.boundDataBaseUrl.trim()
      }
      if (Array.isArray(sb.watchedKeywords)) {
        base.scoreboard.watchedKeywords = sanitizeTags(sb.watchedKeywords)
      }
    }

    if (raw.dailyProblem && typeof raw.dailyProblem === 'object') {
      const dp = raw.dailyProblem
      if (typeof dp.enabled === 'boolean') base.dailyProblem.enabled = dp.enabled
      if (typeof dp.pushTime === 'string') {
        const norm = normalizePushTime(dp.pushTime)
        if (norm) base.dailyProblem.pushTime = norm
      }
      if (dp.mode === 'oj-search' || dp.mode === 'ai-generate') {
        base.dailyProblem.mode = dp.mode
      }
      if (
        dp.source === 'codeforces' ||
        dp.source === 'luogu' ||
        dp.source === 'atcoder' ||
        dp.source === 'any'
      ) {
        base.dailyProblem.source = dp.source
      }
      if (Array.isArray(dp.tags)) {
        base.dailyProblem.tags = sanitizeTags(dp.tags)
      }
      if (dp.tagMatchMode === 'any' || dp.tagMatchMode === 'all') {
        base.dailyProblem.tagMatchMode = dp.tagMatchMode
      }
      if (typeof dp.ratingMin === 'number' && Number.isFinite(dp.ratingMin)) {
        base.dailyProblem.ratingMin = clamp(dp.ratingMin, 0, 3500)
      }
      if (typeof dp.ratingMax === 'number' && Number.isFinite(dp.ratingMax)) {
        base.dailyProblem.ratingMax = clamp(dp.ratingMax, 0, 4000)
      }
      if (base.dailyProblem.ratingMax < base.dailyProblem.ratingMin) {
        base.dailyProblem.ratingMax = base.dailyProblem.ratingMin
      }
      if (typeof dp.luoguDifficultyMin === 'number' && Number.isFinite(dp.luoguDifficultyMin)) {
        base.dailyProblem.luoguDifficultyMin = clamp(dp.luoguDifficultyMin, 1, 7)
      }
      if (typeof dp.luoguDifficultyMax === 'number' && Number.isFinite(dp.luoguDifficultyMax)) {
        base.dailyProblem.luoguDifficultyMax = clamp(dp.luoguDifficultyMax, 1, 7)
      }
      if (base.dailyProblem.luoguDifficultyMax < base.dailyProblem.luoguDifficultyMin) {
        base.dailyProblem.luoguDifficultyMax = base.dailyProblem.luoguDifficultyMin
      }
      if (typeof dp.aiRequirement === 'string' && dp.aiRequirement.trim()) {
        base.dailyProblem.aiRequirement = dp.aiRequirement.trim()
      }
      if (typeof dp.includeBrief === 'boolean') {
        base.dailyProblem.includeBrief = dp.includeBrief
      }
      if (typeof dp.hideTags === 'boolean') {
        base.dailyProblem.hideTags = dp.hideTags
      }
      if (typeof dp.lastPushedDate === 'string') {
        base.dailyProblem.lastPushedDate = dp.lastPushedDate
      }
      if (typeof dp.lastPushedCycleKey === 'string' && dp.lastPushedCycleKey.trim()) {
        base.dailyProblem.lastPushedCycleKey = dp.lastPushedCycleKey.trim()
      }
    }

    if (typeof raw.updatedAtMs === 'number' && Number.isFinite(raw.updatedAtMs)) {
      base.updatedAtMs = raw.updatedAtMs
    }

    return base
  }

  getGroup(groupId: string): GroupAcmSettings | undefined {
    return this.groups.get(groupId)
  }

  getOrCreateGroup(
    groupId: string,
    meta: { channelId?: string; botSid?: string; groupName?: string; persist?: boolean } = {},
  ): GroupAcmSettings {
    if (!isSafeKey(groupId)) {
      throw new Error(`非法的群 ID：${groupId}`)
    }
    const shouldPersist = meta.persist ?? !EPHEMERAL_GROUP_IDS.has(groupId)
    let group = this.groups.get(groupId)
    let mutated = false
    if (!group) {
      group = this.createDefaultGroup(groupId, meta)
      if (shouldPersist) {
        if (this.groups.size >= MAX_PERSISTED_GROUPS) {
          throw new Error(`已达持久化群配置数量上限 (${MAX_PERSISTED_GROUPS})，请先清理无用群配置`)
        }
        this.groups.set(groupId, group)
        this.dirtyGroups.add(groupId)
        mutated = true
      }
    } else {
      if (meta.channelId && meta.channelId !== groupId && group.channelId !== meta.channelId) {
        group.channelId = meta.channelId
        mutated = true
      }
      if (meta.botSid && group.botSid !== meta.botSid) {
        group.botSid = meta.botSid
        mutated = true
      }
      if (meta.groupName && group.groupName !== meta.groupName) {
        group.groupName = meta.groupName
        mutated = true
      }
      if (mutated) {
        group.updatedAtMs = Date.now()
        this.dirtyGroups.add(groupId)
      }
    }

    if (mutated && shouldPersist) {
      void this.persistGroups()
    }
    return group
  }

  listGroups(): GroupAcmSettings[] {
    return [...this.groups.values()].sort((a, b) => a.groupId.localeCompare(b.groupId))
  }

  async deleteGroup(groupId: string): Promise<boolean> {
    const deleted = this.groups.delete(groupId)
    const hadDaily = this.dailyHistory.delete(groupId)
    const hadRandom = this.randomHistory.delete(groupId)
    const hadSession = this.judgeSessions.delete(groupId)
    if (deleted || hadDaily || hadRandom || hadSession) {
      this.dirtyGroups.add(groupId)
      this.dirtyDailyGroups.add(groupId)
      this.dirtyRandomGroups.add(groupId)
      this.dirtySessionGroups.add(groupId)
      await Promise.all([
        this.persistGroups(),
        this.persistHistory(),
        this.persistRandomHistory(),
        this.persistSessions(),
      ])
    }
    return deleted
  }

  /** Applies a validated partial configuration patch to a group and returns human-readable change lines. */
  async patchGroup(
    groupId: string,
    patch: GroupConfigPatch,
    options: { nowMs?: number } = {},
  ): Promise<{ group: GroupAcmSettings; changes: string[] }> {
    const group = this.getOrCreateGroup(groupId, {
      channelId: patch.channelId,
      botSid: patch.botSid,
      groupName: patch.groupName,
      persist: false,
    })
    if (!this.groups.has(groupId)) {
      if (this.groups.size >= MAX_PERSISTED_GROUPS) {
        throw new Error(`已达持久化群配置数量上限 (${MAX_PERSISTED_GROUPS})，请先清理无用群配置`)
      }
      this.groups.set(groupId, group)
    }
    const changes: string[] = []
    const prevDailyPushTime = group.dailyProblem.pushTime
    let dailyPushTimeChanged = false

    if (typeof patch.channelId === 'string') {
      const nextCh = patch.channelId.trim()
      if (nextCh && nextCh !== groupId && nextCh !== group.channelId) {
        group.channelId = nextCh
      }
    }

    if (typeof patch.botSid === 'string') {
      const nextSid = patch.botSid.trim() || undefined
      if (nextSid !== group.botSid) {
        group.botSid = nextSid
        changes.push(`绑定机器人账号：${nextSid ?? '自动选择'}`)
      }
    }

    if (typeof patch.groupName === 'string') {
      const nextName = patch.groupName.trim() || undefined
      if (nextName !== group.groupName) {
        group.groupName = nextName
      }
    }

    if (patch.contestReminder) {
      const cr = patch.contestReminder
      if (typeof cr.enabled === 'boolean' && cr.enabled !== group.contestReminder.enabled) {
        group.contestReminder.enabled = cr.enabled
        changes.push(`每日比赛提醒：${cr.enabled ? '已开启' : '已关闭'}`)
      }
      if (typeof cr.pushTime === 'string') {
        const norm = normalizePushTime(cr.pushTime)
        if (norm && norm !== group.contestReminder.pushTime) {
          group.contestReminder.pushTime = norm
          changes.push(`比赛提醒时间：${norm}`)
        }
      }
      if (Array.isArray(cr.platforms)) {
        const valid = sanitizePlatforms(cr.platforms)
        if (
          valid.length > 0 &&
          valid.join(',') !== group.contestReminder.platforms.join(',')
        ) {
          group.contestReminder.platforms = valid
          changes.push(`提醒比赛平台：${valid.join(', ')}`)
        }
      }
      if (typeof cr.preAlertMinutes === 'number' && Number.isFinite(cr.preAlertMinutes)) {
        const next = clamp(cr.preAlertMinutes, 0, 180)
        if (next !== group.contestReminder.preAlertMinutes) {
          group.contestReminder.preAlertMinutes = next
          changes.push(`赛前提醒：${next > 0 ? `开赛前 ${next} 分钟` : '已关闭'}`)
        }
      }
      if (
        typeof cr.notifyWhenEmpty === 'boolean' &&
        cr.notifyWhenEmpty !== group.contestReminder.notifyWhenEmpty
      ) {
        group.contestReminder.notifyWhenEmpty = cr.notifyWhenEmpty
        changes.push(`无赛日通知：${cr.notifyWhenEmpty ? '发送' : '静默'}`)
      }
    }

    if (patch.scoreboard) {
      const sb = patch.scoreboard
      if ('boundContestPath' in sb) {
        const nextPath =
          typeof sb.boundContestPath === 'string' && sb.boundContestPath.trim()
            ? sb.boundContestPath.trim()
            : undefined
        if (nextPath !== group.scoreboard.boundContestPath) {
          group.scoreboard.boundContestPath = nextPath
          changes.push(`绑定外榜赛事：${nextPath ?? '自动检测进行中赛事'}`)
        }
      }
      if ('boundContestName' in sb) {
        group.scoreboard.boundContestName =
          typeof sb.boundContestName === 'string' && sb.boundContestName.trim()
            ? sb.boundContestName.trim()
            : undefined
      }
      if ('boundDataBaseUrl' in sb) {
        group.scoreboard.boundDataBaseUrl =
          typeof sb.boundDataBaseUrl === 'string' && sb.boundDataBaseUrl.trim()
            ? sb.boundDataBaseUrl.trim()
            : undefined
      }
      if (Array.isArray(sb.watchedKeywords)) {
        const next = sanitizeTags(sb.watchedKeywords)
        if (next.join(',') !== group.scoreboard.watchedKeywords.join(',')) {
          group.scoreboard.watchedKeywords = next
          changes.push(`外榜关注关键词：${next.length > 0 ? next.join('、') : '已清空'}`)
        }
      }
    }

    if (patch.dailyProblem) {
      const dp = patch.dailyProblem
      if (typeof dp.enabled === 'boolean' && dp.enabled !== group.dailyProblem.enabled) {
        group.dailyProblem.enabled = dp.enabled
        changes.push(`每日一题推送：${dp.enabled ? '已开启' : '已关闭'}`)
      }
      if (typeof dp.pushTime === 'string') {
        const norm = normalizePushTime(dp.pushTime)
        if (norm && norm !== group.dailyProblem.pushTime) {
          group.dailyProblem.pushTime = norm
          changes.push(`每日一题时间：${norm}`)
          dailyPushTimeChanged = true
        }
      }
      if (
        (dp.mode === 'oj-search' || dp.mode === 'ai-generate') &&
        dp.mode !== group.dailyProblem.mode
      ) {
        group.dailyProblem.mode = dp.mode
        changes.push(`获取方式：${dp.mode === 'ai-generate' ? 'AI 插件自主出题' : '在线 OJ 题库随机搜题'}`)
      }
      if (
        (dp.source === 'codeforces' ||
          dp.source === 'luogu' ||
          dp.source === 'atcoder' ||
          dp.source === 'any') &&
        dp.source !== group.dailyProblem.source
      ) {
        group.dailyProblem.source = dp.source
        changes.push(`OJ 题库来源：${dp.source}`)
      }
      if (Array.isArray(dp.tags)) {
        const nextTags = sanitizeTags(dp.tags)
        if (nextTags.join(',') !== group.dailyProblem.tags.join(',')) {
          group.dailyProblem.tags = nextTags
          changes.push(`题目标签：${nextTags.length > 0 ? nextTags.join('、') : '不限'}`)
        }
      }
      if (
        (dp.tagMatchMode === 'any' || dp.tagMatchMode === 'all') &&
        dp.tagMatchMode !== group.dailyProblem.tagMatchMode
      ) {
        group.dailyProblem.tagMatchMode = dp.tagMatchMode
        changes.push(`标签匹配方式：${dp.tagMatchMode === 'all' ? '全部命中 (AND)' : '任一命中 (OR)'}`)
      }

      const nextRatingMin =
        typeof dp.ratingMin === 'number' && Number.isFinite(dp.ratingMin)
          ? clamp(dp.ratingMin, 0, 3500)
          : group.dailyProblem.ratingMin
      const nextRatingMax =
        typeof dp.ratingMax === 'number' && Number.isFinite(dp.ratingMax)
          ? clamp(dp.ratingMax, 0, 4000)
          : group.dailyProblem.ratingMax
      const normalizedMax = Math.max(nextRatingMin, nextRatingMax)
      if (
        nextRatingMin !== group.dailyProblem.ratingMin ||
        normalizedMax !== group.dailyProblem.ratingMax
      ) {
        group.dailyProblem.ratingMin = nextRatingMin
        group.dailyProblem.ratingMax = normalizedMax
        changes.push(`CF/AtCoder 难度范围：${nextRatingMin} ~ ${normalizedMax}`)
      }

      const nextLgMin =
        typeof dp.luoguDifficultyMin === 'number' && Number.isFinite(dp.luoguDifficultyMin)
          ? clamp(dp.luoguDifficultyMin, 1, 7)
          : group.dailyProblem.luoguDifficultyMin
      const nextLgMax =
        typeof dp.luoguDifficultyMax === 'number' && Number.isFinite(dp.luoguDifficultyMax)
          ? clamp(dp.luoguDifficultyMax, 1, 7)
          : group.dailyProblem.luoguDifficultyMax
      const normalizedLgMax = Math.max(nextLgMin, nextLgMax)
      if (
        nextLgMin !== group.dailyProblem.luoguDifficultyMin ||
        normalizedLgMax !== group.dailyProblem.luoguDifficultyMax
      ) {
        group.dailyProblem.luoguDifficultyMin = nextLgMin
        group.dailyProblem.luoguDifficultyMax = normalizedLgMax
        changes.push(`洛谷难度范围：${nextLgMin} ~ ${normalizedLgMax}`)
      }

      if (typeof dp.aiRequirement === 'string' && dp.aiRequirement.trim()) {
        const nextReq = dp.aiRequirement.trim()
        if (nextReq !== group.dailyProblem.aiRequirement) {
          group.dailyProblem.aiRequirement = nextReq
          changes.push(`AI 出题要求已更新`)
        }
      }
      if (
        typeof dp.includeBrief === 'boolean' &&
        dp.includeBrief !== group.dailyProblem.includeBrief
      ) {
        group.dailyProblem.includeBrief = dp.includeBrief
        changes.push(`附带题意摘要：${dp.includeBrief ? '开启' : '关闭'}`)
      }
      if ('hideTags' in dp) {
        if (typeof dp.hideTags === 'boolean' && dp.hideTags !== group.dailyProblem.hideTags) {
          group.dailyProblem.hideTags = dp.hideTags
          changes.push(`每日一题/随机推题标签：${dp.hideTags ? '隐藏（防剧透）' : '显示'}`)
        } else if (dp.hideTags === null && group.dailyProblem.hideTags !== undefined) {
          delete group.dailyProblem.hideTags
          changes.push('每日一题/随机推题标签：恢复跟随全局设置')
        }
      }
    }

    let dailyHistoryMutated = false
    if (dailyPushTimeChanged) {
      dailyHistoryMutated = this.realignActiveDailyWindow(
        groupId,
        group,
        prevDailyPushTime,
        options.nowMs ?? Date.now(),
      )
    }

    group.updatedAtMs = Date.now()
    this.dirtyGroups.add(groupId)
    if (dailyHistoryMutated) {
      this.dirtyDailyGroups.add(groupId)
      await Promise.all([this.persistGroups(), this.persistHistory()])
    } else {
      await this.persistGroups()
    }
    return { group, changes }
  }

  /**
   * When a group's `dailyProblem.pushTime` changes while a daily problem is currently active,
   * realign that active record's `nextPushAtMs` to the new next scheduled push boundary so
   * the current problem stays active continuously from the previous push until the next push.
   */
  private realignActiveDailyWindow(
    groupId: string,
    group: GroupAcmSettings,
    prevPushTime: string,
    nowMs: number,
  ): boolean {
    const list = this.dailyHistory.get(groupId)
    if (!list || list.length === 0) return false
    const tz = this.getConfig().timezone
    const active = list.find((rec) => {
      const prevWin = this.resolveRecordWindow(rec, prevPushTime, tz)
      return nowMs >= prevWin.startAtMs && nowMs < prevWin.nextPushAtMs
    })
    if (!active) return false

    const prevWin = this.resolveRecordWindow(active, prevPushTime, tz)
    const newPushTime = group.dailyProblem.pushTime
    const zonedNow = getZonedDateParts(nowMs, tz)
    const todayAtNewPush = getZonedDateTimeMs(zonedNow.dateKey, newPushTime, tz)
    const tomorrowAtNewPush = getZonedDateTimeMs(addDaysToDateKey(zonedNow.dateKey, 1), newPushTime, tz)
    if (todayAtNewPush === null || tomorrowAtNewPush === null) return false

    const alreadyPushedToday = group.dailyProblem.lastPushedDate === zonedNow.dateKey
    let nextPushAtMs: number
    if (alreadyPushedToday) {
      nextPushAtMs = tomorrowAtNewPush
    } else if (nowMs < todayAtNewPush) {
      nextPushAtMs = todayAtNewPush
    } else if (nowMs <= todayAtNewPush + DAILY_PROBLEM_GRACE_MINUTES * 60_000) {
      nextPushAtMs = todayAtNewPush
    } else {
      nextPushAtMs = group.dailyProblem.enabled ? tomorrowAtNewPush : todayAtNewPush
    }

    if (nextPushAtMs <= prevWin.startAtMs) return false
    active.cycleStartAtMs = prevWin.startAtMs
    active.nextPushAtMs = nextPushAtMs
    active.pushTime = newPushTime
    if (!active.cycleKey) active.cycleKey = prevWin.cycleKey
    return true
  }

  async markContestDailySent(groupId: string, dateKey: string): Promise<void> {
    const group = this.getOrCreateGroup(groupId, { persist: false })
    if (!this.groups.has(groupId)) this.groups.set(groupId, group)
    group.contestReminder.lastDailyDate = dateKey
    group.updatedAtMs = Date.now()
    this.dirtyGroups.add(groupId)
    await this.persistGroups()
  }

  async markContestPreAlertSent(groupId: string, contestKey: string): Promise<void> {
    const group = this.getOrCreateGroup(groupId, { persist: false })
    if (!this.groups.has(groupId)) this.groups.set(groupId, group)
    if (!group.contestReminder.alertedContestKeys.includes(contestKey)) {
      group.contestReminder.alertedContestKeys.push(contestKey)
      if (group.contestReminder.alertedContestKeys.length > MAX_ALERTED_CONTEST_KEYS) {
        group.contestReminder.alertedContestKeys =
          group.contestReminder.alertedContestKeys.slice(-MAX_ALERTED_CONTEST_KEYS)
      }
      group.updatedAtMs = Date.now()
      this.dirtyGroups.add(groupId)
      await this.persistGroups()
    }
  }

  /**
   * Resolves a stored `DailyProblemRecord`'s effective push-to-push active window `[startAtMs, nextPushAtMs)`.
   * Legacy records saved before cycle timestamps were persisted derive their window from `pushedAtMs` + `pushTime`.
   */
  resolveRecordWindow(
    record: DailyProblemRecord,
    pushTime?: string,
    timeZone?: string,
  ): { startAtMs: number; nextPushAtMs: number; cycleKey: string } {
    const cfg = this.getConfig()
    const effectiveTz = timeZone ?? cfg.timezone
    const effectivePushTime = record.pushTime || pushTime || cfg.dailyProblem.defaultPushTime
    if (
      typeof record.cycleStartAtMs === 'number' &&
      Number.isFinite(record.cycleStartAtMs) &&
      typeof record.nextPushAtMs === 'number' &&
      Number.isFinite(record.nextPushAtMs) &&
      record.nextPushAtMs > record.cycleStartAtMs
    ) {
      return {
        startAtMs: record.cycleStartAtMs,
        nextPushAtMs: record.nextPushAtMs,
        cycleKey: record.cycleKey || `${record.dateKey}@${effectivePushTime}`,
      }
    }
    const derived = getDailyPushCycle(record.pushedAtMs, effectivePushTime, effectiveTz)
    return {
      startAtMs: derived.startAtMs,
      nextPushAtMs: derived.nextPushAtMs,
      cycleKey: record.cycleKey || derived.cycleKey,
    }
  }

  async recordDailyProblem(
    groupId: string,
    record: DailyProblemRecord,
    options: { markScheduledPush?: boolean; replaceCurrent?: boolean } = {},
  ): Promise<void> {
    const group = this.getOrCreateGroup(groupId, { persist: false })
    if (!this.groups.has(groupId)) this.groups.set(groupId, group)
    const cfg = this.getConfig()
    const list = this.dailyHistory.get(groupId) ?? []
    const slimmed = slimDailyRecord(record) ?? record
    const newWin = this.resolveRecordWindow(slimmed, group.dailyProblem.pushTime, cfg.timezone)

    if (options.markScheduledPush) {
      group.dailyProblem.lastPushedDate = slimmed.dateKey
      group.dailyProblem.lastPushedCycleKey = slimmed.cycleKey || newWin.cycleKey
    }
    group.updatedAtMs = Date.now()
    this.dirtyGroups.add(groupId)

    const existingIdx = list.findIndex((item) => {
      if (slimmed.cycleKey && item.cycleKey) {
        return item.cycleKey === slimmed.cycleKey
      }
      const itemWin = this.resolveRecordWindow(item, group.dailyProblem.pushTime, cfg.timezone)
      return (
        itemWin.cycleKey === newWin.cycleKey ||
        (itemWin.startAtMs === newWin.startAtMs && itemWin.nextPushAtMs === newWin.nextPushAtMs)
      )
    })

    if (existingIdx >= 0) {
      list.splice(existingIdx, 1)
    } else if (options.replaceCurrent && list.length > 0) {
      const activeIdx = list.findIndex((item) => {
        const itemWin = this.resolveRecordWindow(item, group.dailyProblem.pushTime, cfg.timezone)
        return slimmed.pushedAtMs >= itemWin.startAtMs && slimmed.pushedAtMs < itemWin.nextPushAtMs
      })
      if (activeIdx >= 0) {
        list.splice(activeIdx, 1)
      }
    }

    list.unshift(slimmed)
    sortDailyRecordsNewestFirst(list)
    const maxLen = cfg.dailyProblem.historyLimit
    if (list.length > maxLen) list.length = maxLen
    this.dailyHistory.set(groupId, list)
    this.dirtyDailyGroups.add(groupId)

    await Promise.all([this.persistGroups(), this.persistHistory()])
  }

  async markDailyScheduledSent(groupId: string, dateKey: string, cycleKey?: string): Promise<void> {
    const group = this.getOrCreateGroup(groupId, { persist: false })
    if (!this.groups.has(groupId)) this.groups.set(groupId, group)
    group.dailyProblem.lastPushedDate = dateKey
    if (cycleKey) {
      group.dailyProblem.lastPushedCycleKey = cycleKey
    }
    group.updatedAtMs = Date.now()
    this.dirtyGroups.add(groupId)
    await this.persistGroups()
  }

  /**
   * Returns the active daily problem for the current push-to-push cycle `[this push, next push)`.
   * When `deferToPendingScheduledPush` is true and a scheduled push for the newly started cycle is
   * imminent (within the scheduler grace window and not yet sent), keeps returning the previous
   * active problem so manual queries never scoop the upcoming push before it is delivered.
   */
  getCurrentDailyProblem(
    groupId: string,
    options: {
      nowMs?: number
      pushTime?: string
      timeZone?: string
      deferToPendingScheduledPush?: boolean
      graceMinutes?: number
    } = {},
  ): DailyProblemRecord | undefined {
    const list = this.dailyHistory.get(groupId)
    if (!list || list.length === 0) return undefined

    const cfg = this.getConfig()
    const group = this.groups.get(groupId)
    const nowMs = options.nowMs ?? Date.now()
    const timeZone = options.timeZone ?? cfg.timezone
    const pushTime = options.pushTime ?? group?.dailyProblem.pushTime ?? cfg.dailyProblem.defaultPushTime

    for (const rec of list) {
      const win = this.resolveRecordWindow(rec, pushTime, timeZone)
      if (nowMs >= win.startAtMs && nowMs < win.nextPushAtMs) {
        return rec
      }
    }

    if (options.deferToPendingScheduledPush && group?.dailyProblem.enabled) {
      const currentCycle = getDailyPushCycle(nowMs, pushTime, timeZone)
      const graceMs = (options.graceMinutes ?? DAILY_PROBLEM_GRACE_MINUTES) * 60_000
      const isPendingScheduledPush =
        group.dailyProblem.lastPushedDate !== currentCycle.dateKey &&
        nowMs >= currentCycle.startAtMs &&
        nowMs <= currentCycle.startAtMs + graceMs
      if (isPendingScheduledPush) {
        const prev = list.find((rec) => rec.pushedAtMs <= nowMs)
        if (prev) return prev
      }
    }

    return undefined
  }

  getDailyProblemByCycle(groupId: string, cycleKey: string): DailyProblemRecord | undefined {
    return this.dailyHistory.get(groupId)?.find((item) => item.cycleKey === cycleKey)
  }

  getDailyProblemByDate(groupId: string, dateKey: string): DailyProblemRecord | undefined {
    return this.dailyHistory.get(groupId)?.find((item) => item.dateKey === dateKey)
  }

  getDailyHistory(groupId: string): DailyProblemRecord[] {
    return this.dailyHistory.get(groupId) ?? []
  }

  getLatestDailyProblem(groupId: string): DailyProblemRecord | undefined {
    return this.dailyHistory.get(groupId)?.[0]
  }

  async clearDailyHistory(groupId: string): Promise<void> {
    this.dailyHistory.delete(groupId)
    this.dirtyDailyGroups.add(groupId)
    await this.persistHistory()
  }

  async recordRandomPick(groupId: string, record: RandomPickRecord): Promise<void> {
    if (!isSafeKey(groupId)) return
    const list = this.randomHistory.get(groupId) ?? []
    const slimmed = slimRandomRecord(record) ?? record
    list.unshift(slimmed)
    if (list.length > MAX_RANDOM_HISTORY_PER_GROUP) list.length = MAX_RANDOM_HISTORY_PER_GROUP
    this.randomHistory.set(groupId, list)
    if (!EPHEMERAL_GROUP_IDS.has(groupId)) {
      this.dirtyRandomGroups.add(groupId)
      await this.persistRandomHistory()
    }
  }

  getRecentRandomPicks(groupId: string): RandomPickRecord[] {
    return this.randomHistory.get(groupId) ?? []
  }

  getLatestRandomPick(groupId: string): RandomPickRecord | undefined {
    return this.randomHistory.get(groupId)?.[0]
  }

  getJudgeSession(groupId: string): ActiveJudgeSession | undefined {
    return this.judgeSessions.get(groupId)
  }

  listJudgeSessions(): Array<{ groupId: string; session: ActiveJudgeSession }> {
    return [...this.judgeSessions.entries()].map(([groupId, session]) => ({ groupId, session }))
  }

  async setJudgeSession(groupId: string, session: ActiveJudgeSession): Promise<void> {
    if (!isSafeKey(groupId)) return
    this.judgeSessions.set(groupId, session)
    this.dirtySessionGroups.add(groupId)
    await this.persistSessions()
  }

  async addJudgeAttempt(groupId: string, attempt: JudgeAttempt): Promise<void> {
    const session = this.judgeSessions.get(groupId)
    if (!session) return
    const sanitized = sanitizeJudgeAttempt(attempt) ?? attempt
    session.attempts.unshift(sanitized)
    const maxAttempts = this.getConfig().judge.maxAttemptsPerSession
    if (session.attempts.length > maxAttempts) {
      session.attempts.length = maxAttempts
    }
    this.dirtySessionGroups.add(groupId)
    await this.persistSessions()
  }

  async clearJudgeSession(groupId: string): Promise<boolean> {
    const existed = this.judgeSessions.delete(groupId)
    if (existed) {
      this.dirtySessionGroups.add(groupId)
      await this.persistSessions()
    }
    return existed
  }

  getSummaryCacheEntries(): Record<string, PersistedSummaryEntry> {
    return mapToRecord(this.summaryCache)
  }

  async setSummaryCacheEntry(problemKey: string, entry: PersistedSummaryEntry): Promise<void> {
    if (!isSafeKey(problemKey) || !entry.summary.trim()) return
    this.summaryCache.set(problemKey, entry)
    this.trimSummaryCache()
    this.dirtySummaryKeys.add(problemKey)
    await this.persistSummaryCache()
  }

  private trimSummaryCache(): void {
    if (this.summaryCache.size <= MAX_SUMMARY_CACHE_ENTRIES) return
    const ordered = [...this.summaryCache.entries()].sort(
      (a, b) => (a[1].updatedAtMs ?? 0) - (b[1].updatedAtMs ?? 0),
    )
    const excess = this.summaryCache.size - MAX_SUMMARY_CACHE_ENTRIES
    for (let i = 0; i < excess; i++) {
      this.summaryCache.delete(ordered[i][0])
    }
  }

  /** Builds a complete, versioned JSON snapshot of all persisted group configs and runtime states. */
  exportSnapshot(reason?: string): AcmStateSnapshot {
    const nonEphemeralRandom: Record<string, RandomPickRecord[]> = {}
    for (const [groupId, list] of this.randomHistory.entries()) {
      if (!EPHEMERAL_GROUP_IDS.has(groupId)) nonEphemeralRandom[groupId] = list
    }

    return {
      format: 'lucky-acm-state-backup',
      schemaVersion: STATE_SCHEMA_VERSION,
      pluginVersion: this.pluginVersion,
      exportedAtMs: Date.now(),
      ...(reason ? { reason } : {}),
      groups: mapToRecord(this.groups),
      dailyHistory: mapToRecord(this.dailyHistory),
      randomHistory: nonEphemeralRandom,
      judgeSessions: mapToRecord(this.judgeSessions),
      summaryCache: mapToRecord(this.summaryCache),
    }
  }

  /** Saves a timestamped snapshot into `<dataDir>/backups/` and prunes old snapshots beyond limit. */
  async createBackup(reason = 'manual'): Promise<StateBackupInfo> {
    if (!this.dataDir) {
      throw new Error('持久化目录尚未挂载，无法写入本地状态快照')
    }
    const snapshot = this.exportSnapshot(reason)
    const backupsDir = path.join(this.dataDir, BACKUPS_SUBDIR)
    await mkdir(backupsDir, { recursive: true })
    const fileName = `${sanitizeReasonSlug(reason)}-${formatBackupTimestamp(snapshot.exportedAtMs)}.json`
    const fullPath = path.join(backupsDir, fileName)
    await atomicWriteJson(fullPath, snapshot, { keepBackup: false })
    const st = await stat(fullPath)
    await this.pruneBackups(backupsDir)

    const info: StateBackupInfo = {
      fileName,
      createdAtMs: snapshot.exportedAtMs,
      sizeBytes: st.size,
      reason: snapshot.reason,
      pluginVersion: snapshot.pluginVersion,
      groupCount: Object.keys(snapshot.groups).length,
      judgeSessionCount: Object.keys(snapshot.judgeSessions).length,
    }
    this.backupMetaCache.set(fileName, { mtimeMs: st.mtimeMs, sizeBytes: st.size, info })
    return info
  }

  /** Lists available state snapshots in `<dataDir>/backups/` sorted newest first (cached by stat signature). */
  async listBackups(): Promise<StateBackupInfo[]> {
    if (!this.dataDir) return []
    const backupsDir = path.join(this.dataDir, BACKUPS_SUBDIR)

    let entries
    try {
      entries = await readdir(backupsDir, { withFileTypes: true })
    } catch {
      this.backupMetaCache.clear()
      return []
    }

    const activeNames = new Set<string>()
    const infos: StateBackupInfo[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !BACKUP_FILENAME_RE.test(entry.name)) continue
      activeNames.add(entry.name)
      const fullPath = path.join(backupsDir, entry.name)
      try {
        const st = await stat(fullPath)
        const cached = this.backupMetaCache.get(entry.name)
        if (cached && cached.mtimeMs === st.mtimeMs && cached.sizeBytes === st.size) {
          infos.push(cached.info)
          continue
        }
        const raw = await readFile(fullPath, 'utf8')
        const parsed = JSON.parse(raw) as Partial<AcmStateSnapshot>
        const info: StateBackupInfo = {
          fileName: entry.name,
          createdAtMs:
            typeof parsed.exportedAtMs === 'number' && Number.isFinite(parsed.exportedAtMs)
              ? parsed.exportedAtMs
              : st.mtimeMs,
          sizeBytes: st.size,
          reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
          pluginVersion: typeof parsed.pluginVersion === 'string' ? parsed.pluginVersion : undefined,
          groupCount:
            parsed.groups && typeof parsed.groups === 'object' ? Object.keys(parsed.groups).length : 0,
          judgeSessionCount:
            parsed.judgeSessions && typeof parsed.judgeSessions === 'object'
              ? Object.keys(parsed.judgeSessions).length
              : 0,
        }
        this.backupMetaCache.set(entry.name, { mtimeMs: st.mtimeMs, sizeBytes: st.size, info })
        infos.push(info)
      } catch {
        // Ignore unreadable backup files
      }
    }

    // Evict removed backup files from metadata cache
    for (const key of this.backupMetaCache.keys()) {
      if (!activeNames.has(key)) this.backupMetaCache.delete(key)
    }

    return infos.sort((a, b) => b.createdAtMs - a.createdAtMs)
  }

  /**
   * Restores state from a snapshot payload.
   * Defaults to non-destructive `merge` mode and automatically saves a `pre-import` rollback backup first.
   */
  async importSnapshot(
    raw: unknown,
    options: { mode?: 'merge' | 'replace' } = {},
  ): Promise<StateImportResult> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('无效的状态备份数据：必须是 JSON 对象')
    }
    const payload = raw as Partial<AcmStateSnapshot>
    if (
      payload.format !== undefined &&
      payload.format !== 'lucky-acm-state-backup'
    ) {
      throw new Error(`不支持的备份格式：${String(payload.format)}`)
    }

    const mode = options.mode === 'replace' ? 'replace' : 'merge'
    let preImportBackupFile: string | undefined
    const hasCurrentState =
      this.groups.size > 0 ||
      this.dailyHistory.size > 0 ||
      this.randomHistory.size > 0 ||
      this.judgeSessions.size > 0
    if (this.dataDir && hasCurrentState) {
      const backup = await this.createBackup(`pre-import-${mode}`)
      preImportBackupFile = backup.fileName
    }

    if (mode === 'replace') {
      this.groups.clear()
      this.dailyHistory.clear()
      this.randomHistory.clear()
      this.judgeSessions.clear()
      this.summaryCache.clear()
    }

    let groupsImported = 0
    if (payload.groups && typeof payload.groups === 'object' && !Array.isArray(payload.groups)) {
      for (const [groupId, rawGroup] of Object.entries(payload.groups)) {
        if (!isSafeKey(groupId) || !rawGroup || typeof rawGroup !== 'object') continue
        this.groups.set(groupId, this.hydrateGroup(groupId, rawGroup))
        this.dirtyGroups.add(groupId)
        groupsImported++
      }
    }

    let dailyHistoryGroups = 0
    const historyLimit = this.getConfig().dailyProblem.historyLimit
    if (
      payload.dailyHistory &&
      typeof payload.dailyHistory === 'object' &&
      !Array.isArray(payload.dailyHistory)
    ) {
      for (const [groupId, records] of Object.entries(payload.dailyHistory)) {
        if (!isSafeKey(groupId) || !Array.isArray(records)) continue
        const existing = mode === 'merge' ? (this.dailyHistory.get(groupId) ?? []) : []
        this.dailyHistory.set(groupId, mergeDailyRecords(records, existing, historyLimit))
        this.dirtyDailyGroups.add(groupId)
        dailyHistoryGroups++
      }
    }

    let randomHistoryGroups = 0
    if (
      payload.randomHistory &&
      typeof payload.randomHistory === 'object' &&
      !Array.isArray(payload.randomHistory)
    ) {
      for (const [groupId, records] of Object.entries(payload.randomHistory)) {
        if (!isSafeKey(groupId) || !Array.isArray(records)) continue
        const existing = mode === 'merge' ? (this.randomHistory.get(groupId) ?? []) : []
        this.randomHistory.set(
          groupId,
          mergeRandomRecords(records, existing, MAX_RANDOM_HISTORY_PER_GROUP),
        )
        this.dirtyRandomGroups.add(groupId)
        randomHistoryGroups++
      }
    }

    let judgeSessionsImported = 0
    const maxAttempts = this.getConfig().judge.maxAttemptsPerSession
    if (
      payload.judgeSessions &&
      typeof payload.judgeSessions === 'object' &&
      !Array.isArray(payload.judgeSessions)
    ) {
      for (const [groupId, rawSession] of Object.entries(payload.judgeSessions)) {
        if (!isSafeKey(groupId)) continue
        const session = hydrateJudgeSession(rawSession, maxAttempts)
        if (!session) continue
        this.judgeSessions.set(groupId, session)
        this.dirtySessionGroups.add(groupId)
        judgeSessionsImported++
      }
    }

    let summariesImported = 0
    if (
      payload.summaryCache &&
      typeof payload.summaryCache === 'object' &&
      !Array.isArray(payload.summaryCache)
    ) {
      for (const [key, entry] of Object.entries(payload.summaryCache)) {
        if (!isSafeKey(key) || !entry || typeof entry.summary !== 'string' || !entry.summary.trim()) {
          continue
        }
        this.summaryCache.set(key, {
          summary: entry.summary.trim(),
          source: entry.source === 'fallback' ? 'fallback' : 'ai',
          ...(typeof entry.usedBackend === 'string' && entry.usedBackend
            ? { usedBackend: entry.usedBackend }
            : {}),
          updatedAtMs:
            typeof entry.updatedAtMs === 'number' && Number.isFinite(entry.updatedAtMs)
              ? entry.updatedAtMs
              : Date.now(),
        })
        this.dirtySummaryKeys.add(key)
        summariesImported++
      }
      this.trimSummaryCache()
    }

    await this.syncSeedGroups()
    await Promise.all([
      this.persistGroups(),
      this.persistHistory(),
      this.persistRandomHistory(),
      this.persistSessions(),
      this.persistSummaryCache(),
      this.persistMeta(),
    ])
    await this.flush()

    return {
      mode,
      groupsImported,
      dailyHistoryGroups,
      randomHistoryGroups,
      judgeSessionsImported,
      summariesImported,
      ...(preImportBackupFile ? { preImportBackupFile } : {}),
    }
  }

  /** Restores a previously saved snapshot file from `<dataDir>/backups/`. */
  async restoreBackup(
    fileName: string,
    options: { mode?: 'merge' | 'replace' } = {},
  ): Promise<StateImportResult> {
    if (!this.dataDir) {
      throw new Error('持久化目录尚未挂载，无法恢复快照')
    }
    const clean = path.basename(String(fileName ?? '').trim())
    if (!clean || clean !== fileName || !BACKUP_FILENAME_RE.test(clean)) {
      throw new Error(`非法的备份文件名：${fileName}`)
    }
    const fullPath = path.join(this.dataDir, BACKUPS_SUBDIR, clean)
    let raw: string
    try {
      raw = await readFile(fullPath, 'utf8')
    } catch (err) {
      if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT') {
        throw new Error(`未找到备份快照：${clean}`)
      }
      throw err
    }
    const parsed: unknown = JSON.parse(raw)
    return this.importSnapshot(parsed, options)
  }

  private async pruneBackups(backupsDir: string): Promise<void> {
    const entries = await readdir(backupsDir, { withFileTypes: true }).catch(() => [])
    const files: Array<{ fullPath: string; mtimeMs: number }> = []
    for (const entry of entries) {
      if (!entry.isFile() || !BACKUP_FILENAME_RE.test(entry.name)) continue
      const fullPath = path.join(backupsDir, entry.name)
      const st = await stat(fullPath).catch(() => null)
      if (st) files.push({ fullPath, mtimeMs: st.mtimeMs })
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const old of files.slice(MAX_BACKUP_FILES)) {
      await unlink(old.fullPath).catch(() => {})
    }
  }

  /** Flushes all pending dirty files and waits for every queued per-file disk write to finish cleanly. */
  async flush(): Promise<void> {
    if (this.dataDir && this.dirtyFiles.size > 0) {
      const pending = [...this.dirtyFiles]
      const tasks: Array<Promise<void>> = []
      for (const key of pending) {
        if (key === 'groups') tasks.push(this.persistGroups())
        else if (key === 'dailyHistory') tasks.push(this.persistHistory())
        else if (key === 'randomHistory') tasks.push(this.persistRandomHistory())
        else if (key === 'judgeSessions') tasks.push(this.persistSessions())
        else if (key === 'summaryCache') tasks.push(this.persistSummaryCache())
        else if (key === 'meta') tasks.push(this.persistMeta())
      }
      await Promise.all(tasks)
    }
    while (this.fileChains.size > 0 || this.pendingBuilders.size > 0) {
      await Promise.all([...this.fileChains.values()])
    }
  }

  addLog(level: LogEntry['level'], message: string): void {
    this.logs.unshift({ at: Date.now(), level, message })
    if (this.logs.length > MAX_LOG_ENTRIES) {
      this.logs.length = MAX_LOG_ENTRIES
    }
  }

  getLogs(): LogEntry[] {
    return [...this.logs]
  }

  clearLogs(): void {
    this.logs.length = 0
  }

  /**
   * Trailing-edge coalesced per-file persistence writer:
   * - Writes start immediately when idle (preserving await durability).
   * - Concurrent burst mutations to the same file coalesce into a single latest trailing write
   *   and evaluate `buildPayload()` lazily right before serialization.
   * - Independent files (e.g. `groups.json` vs `summary-cache.json`) write concurrently.
   */
  private enqueueWrite(
    key: PersistFileKey,
    fileName: string,
    buildPayload: () => unknown,
  ): Promise<void> {
    const gen = (this.writeGen.get(key) ?? 0) + 1
    this.writeGen.set(key, gen)
    this.dirtyFiles.add(key)
    if (!this.dataDir) return Promise.resolve()

    this.pendingBuilders.set(key, { fileName, build: buildPayload, gen })
    if (this.activeFileDrains.has(key)) {
      return this.fileChains.get(key) ?? Promise.resolve()
    }

    this.activeFileDrains.add(key)
    let drain!: Promise<void>
    drain = (async () => {
      try {
        while (true) {
          const next = this.pendingBuilders.get(key)
          if (!next) break
          this.pendingBuilders.delete(key)
          if (!this.dataDir) break
          const targetPath = path.join(this.dataDir, next.fileName)
          try {
            const payload = next.build()
            await atomicWriteJson(targetPath, payload, {
              minBackupIntervalMs: BACKUP_COPY_MIN_INTERVAL_MS,
            })
            if (this.writeGen.get(key) === next.gen) {
              this.dirtyFiles.delete(key)
            }
            this.lastSavedAtMs = Date.now()
          } catch (err) {
            this.logger?.warn(`持久化写入失败 (${next.fileName}): ${formatErrorMessage(err)}`)
          }
        }
      } finally {
        this.activeFileDrains.delete(key)
        if (this.fileChains.get(key) === drain) {
          this.fileChains.delete(key)
        }
      }
    })()

    this.fileChains.set(key, drain)
    return drain
  }

  private persistGroups(): Promise<void> {
    return this.enqueueWrite('groups', 'groups.json', () => mapToRecord(this.groups))
  }

  private persistHistory(): Promise<void> {
    return this.enqueueWrite('dailyHistory', 'daily-history.json', () =>
      mapToRecord(this.dailyHistory),
    )
  }

  private persistRandomHistory(): Promise<void> {
    return this.enqueueWrite('randomHistory', 'random-history.json', () => {
      const obj = Object.create(null) as Record<string, RandomPickRecord[]>
      for (const [key, value] of this.randomHistory.entries()) {
        if (!EPHEMERAL_GROUP_IDS.has(key) && isSafeKey(key)) obj[key] = value
      }
      return obj
    })
  }

  private persistSessions(): Promise<void> {
    return this.enqueueWrite('judgeSessions', 'judge-sessions.json', () =>
      mapToRecord(this.judgeSessions),
    )
  }

  private persistSummaryCache(): Promise<void> {
    return this.enqueueWrite('summaryCache', 'summary-cache.json', () =>
      mapToRecord(this.summaryCache),
    )
  }

  private persistMeta(): Promise<void> {
    return this.enqueueWrite('meta', 'state-meta.json', (): StateMeta => ({
      schemaVersion: STATE_SCHEMA_VERSION,
      pluginVersion: this.pluginVersion,
      updatedAtMs: Date.now(),
    }))
  }
}
