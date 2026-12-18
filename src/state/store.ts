import path from 'node:path'
import { ALL_CONTEST_PLATFORMS, type PluginConfig } from '../config.js'
import type {
  ActiveJudgeSession,
  ContestPlatform,
  DailyProblemRecord,
  GroupAcmSettings,
  GroupConfigPatch,
  JudgeAttempt,
  LogEntry,
  PluginLogger,
  RandomPickRecord,
} from '../types.js'
import { atomicWriteJson, readJsonFileSafely } from '../utils/storage.js'
import { formatErrorMessage } from '../utils/text.js'
import { normalizePushTime } from '../utils/time.js'

const MAX_LOG_ENTRIES = 200
const MAX_ALERTED_CONTEST_KEYS = 80
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const VALID_PLATFORMS = new Set<ContestPlatform>(ALL_CONTEST_PLATFORMS)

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

/**
 * Manages persisted per-group ACM settings, daily problem history, active solution-judge sessions,
 * and in-memory runtime logs for the WebUI console.
 */
export class AcmStateStore {
  private readonly groups = new Map<string, GroupAcmSettings>()
  private readonly dailyHistory = new Map<string, DailyProblemRecord[]>()
  private readonly randomHistory = new Map<string, RandomPickRecord[]>()
  private readonly judgeSessions = new Map<string, ActiveJudgeSession>()
  private readonly logs: LogEntry[] = []
  private dataDir: string | null = null
  private saveQueue: Promise<void> = Promise.resolve()

  constructor(
    private getConfig: () => PluginConfig,
    private readonly logger?: PluginLogger,
  ) {}

  setDataDir(dir: string | null): void {
    this.dataDir = dir
  }

  getDataDir(): string | null {
    return this.dataDir
  }

  /** Loads persisted files from `dataDir` and ensures `config.seedGroups` exist. */
  async load(): Promise<void> {
    if (this.dataDir) {
      const groupsRaw = await readJsonFileSafely<Record<string, Partial<GroupAcmSettings>>>(
        path.join(this.dataDir, 'groups.json'),
        {},
      )
      for (const [groupId, raw] of Object.entries(groupsRaw)) {
        if (!isSafeKey(groupId) || !raw || typeof raw !== 'object') continue
        this.groups.set(groupId, this.hydrateGroup(groupId, raw))
      }

      const historyRaw = await readJsonFileSafely<Record<string, DailyProblemRecord[]>>(
        path.join(this.dataDir, 'daily-history.json'),
        {},
      )
      for (const [groupId, records] of Object.entries(historyRaw)) {
        if (!isSafeKey(groupId) || !Array.isArray(records)) continue
        this.dailyHistory.set(groupId, records.slice(0, this.getConfig().dailyProblem.historyLimit))
      }

      const sessionsRaw = await readJsonFileSafely<Record<string, ActiveJudgeSession>>(
        path.join(this.dataDir, 'judge-sessions.json'),
        {},
      )
      for (const [groupId, session] of Object.entries(sessionsRaw)) {
        if (!isSafeKey(groupId) || !session || typeof session !== 'object' || !session.problem) continue
        this.judgeSessions.set(groupId, session)
      }
    }

    await this.syncSeedGroups()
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
        mutated = true
      } else if (seed.botSid) {
        const existing = this.groups.get(groupId)!
        if (!existing.botSid) {
          existing.botSid = seed.botSid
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
    meta: { botSid?: string; groupName?: string } = {},
  ): GroupAcmSettings {
    const cfg = this.getConfig()
    return {
      groupId,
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
      if (typeof dp.lastPushedDate === 'string') {
        base.dailyProblem.lastPushedDate = dp.lastPushedDate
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
    meta: { botSid?: string; groupName?: string } = {},
  ): GroupAcmSettings {
    if (!isSafeKey(groupId)) {
      throw new Error(`非法的群 ID：${groupId}`)
    }
    let group = this.groups.get(groupId)
    if (!group) {
      group = this.createDefaultGroup(groupId, meta)
      this.groups.set(groupId, group)
    } else {
      if (meta.botSid && group.botSid !== meta.botSid) group.botSid = meta.botSid
      if (meta.groupName && group.groupName !== meta.groupName) group.groupName = meta.groupName
    }
    return group
  }

  listGroups(): GroupAcmSettings[] {
    return [...this.groups.values()].sort((a, b) => a.groupId.localeCompare(b.groupId))
  }

  async deleteGroup(groupId: string): Promise<boolean> {
    const deleted = this.groups.delete(groupId)
    this.dailyHistory.delete(groupId)
    this.judgeSessions.delete(groupId)
    if (deleted) {
      await Promise.all([this.persistGroups(), this.persistHistory(), this.persistSessions()])
    }
    return deleted
  }

  /** Applies a validated partial configuration patch to a group and returns human-readable change lines. */
  async patchGroup(
    groupId: string,
    patch: GroupConfigPatch,
  ): Promise<{ group: GroupAcmSettings; changes: string[] }> {
    const group = this.getOrCreateGroup(groupId, {
      botSid: patch.botSid,
      groupName: patch.groupName,
    })
    const changes: string[] = []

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
        const nextPath = typeof sb.boundContestPath === 'string' && sb.boundContestPath.trim()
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
    }

    group.updatedAtMs = Date.now()
    await this.persistGroups()
    return { group, changes }
  }

  async markContestDailySent(groupId: string, dateKey: string): Promise<void> {
    const group = this.getOrCreateGroup(groupId)
    group.contestReminder.lastDailyDate = dateKey
    group.updatedAtMs = Date.now()
    await this.persistGroups()
  }

  async markContestPreAlertSent(groupId: string, contestKey: string): Promise<void> {
    const group = this.getOrCreateGroup(groupId)
    if (!group.contestReminder.alertedContestKeys.includes(contestKey)) {
      group.contestReminder.alertedContestKeys.push(contestKey)
      if (group.contestReminder.alertedContestKeys.length > MAX_ALERTED_CONTEST_KEYS) {
        group.contestReminder.alertedContestKeys =
          group.contestReminder.alertedContestKeys.slice(-MAX_ALERTED_CONTEST_KEYS)
      }
      group.updatedAtMs = Date.now()
      await this.persistGroups()
    }
  }

  async recordDailyProblem(
    groupId: string,
    record: DailyProblemRecord,
    options: { markScheduledPush?: boolean } = {},
  ): Promise<void> {
    const group = this.getOrCreateGroup(groupId)
    if (options.markScheduledPush) {
      group.dailyProblem.lastPushedDate = record.dateKey
    }
    group.updatedAtMs = Date.now()

    const list = this.dailyHistory.get(groupId) ?? []
    const existingIdx = list.findIndex((item) => item.dateKey === record.dateKey)
    if (existingIdx >= 0) {
      list.splice(existingIdx, 1)
    }
    list.unshift(record)
    const maxLen = this.getConfig().dailyProblem.historyLimit
    if (list.length > maxLen) list.length = maxLen
    this.dailyHistory.set(groupId, list)

    await Promise.all([this.persistGroups(), this.persistHistory()])
  }

  async markDailyScheduledSent(groupId: string, dateKey: string): Promise<void> {
    const group = this.getOrCreateGroup(groupId)
    group.dailyProblem.lastPushedDate = dateKey
    group.updatedAtMs = Date.now()
    await this.persistGroups()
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
    await this.persistHistory()
  }

  recordRandomPick(groupId: string, record: RandomPickRecord): void {
    const list = this.randomHistory.get(groupId) ?? []
    list.unshift(record)
    if (list.length > 40) list.length = 40
    this.randomHistory.set(groupId, list)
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
    await this.persistSessions()
  }

  async addJudgeAttempt(groupId: string, attempt: JudgeAttempt): Promise<void> {
    const session = this.judgeSessions.get(groupId)
    if (!session) return
    session.attempts.unshift(attempt)
    const maxAttempts = this.getConfig().judge.maxAttemptsPerSession
    if (session.attempts.length > maxAttempts) {
      session.attempts.length = maxAttempts
    }
    await this.persistSessions()
  }

  async clearJudgeSession(groupId: string): Promise<boolean> {
    const existed = this.judgeSessions.delete(groupId)
    if (existed) await this.persistSessions()
    return existed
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

  private enqueueWrite(fileName: string, payload: unknown): Promise<void> {
    if (!this.dataDir) return Promise.resolve()
    const targetPath = path.join(this.dataDir, fileName)
    this.saveQueue = this.saveQueue
      .then(() => atomicWriteJson(targetPath, payload))
      .catch((err) => {
        this.logger?.warn(`持久化写入失败 (${fileName}): ${formatErrorMessage(err)}`)
      })
    return this.saveQueue
  }

  private persistGroups(): Promise<void> {
    const obj: Record<string, GroupAcmSettings> = {}
    for (const [key, value] of this.groups.entries()) {
      obj[key] = value
    }
    return this.enqueueWrite('groups.json', obj)
  }

  private persistHistory(): Promise<void> {
    const obj: Record<string, DailyProblemRecord[]> = {}
    for (const [key, value] of this.dailyHistory.entries()) {
      obj[key] = value
    }
    return this.enqueueWrite('daily-history.json', obj)
  }

  private persistSessions(): Promise<void> {
    const obj: Record<string, ActiveJudgeSession> = {}
    for (const [key, value] of this.judgeSessions.entries()) {
      obj[key] = value
    }
    return this.enqueueWrite('judge-sessions.json', obj)
  }
}
