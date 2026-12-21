import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Service, type Bot, type Context } from '@luckylillia-dev/plugin-sdk'
import { AcmAiClient } from './ai/client.js'
import { parseNaturalLanguageConfig } from './ai/config-parser.js'
import { ProblemSummarizer } from './ai/problem-summarizer.js'
import {
  formatJudgeResultMessage,
  generateProgressiveHint,
  judgeSolutionApproach,
} from './ai/solution-judge.js'
import { normalizeConfig, type PluginConfig } from './config.js'
import { ContestTrackerService } from './contests/service.js'
import { DailyProblemEngine } from './problems/daily.js'
import { OjProblemService, parseProblemReference } from './problems/fetcher.js'
import { AcmScheduler } from './scheduler.js'
import { ScoreboardService } from './scoreboard/service.js'
import { parseXcpcioTargetInput } from './scoreboard/xcpcio.js'
import { AcmStateStore } from './state/store.js'
import { UserProfileService } from './users/service.js'
import type {
  ActiveJudgeSession,
  AiConfigParseResult,
  ContestPlatform,
  DailyProblemMode,
  DailyProblemRecord,
  GroupAcmSettings,
  GroupConfigPatch,
  GroupDailyProblemConfig,
  JudgeAttempt,
  OjProblem,
  PluginLogger,
  RandomPickRecord,
  RandomPickRequest,
  ScoreboardQueryOptions,
  ScoreboardQueryResult,
  ScoreboardRenderResult,
  ScoreboardTheme,
  StateBackupInfo,
  StateImportResult,
  UserProfileQueryOptions,
  UserProfileQueryResult,
} from './types.js'
import { CommandRateLimiter, SingleflightMap } from './utils/concurrency.js'
import { AcmHttpClient } from './utils/http.js'
import { asPlainMessage, formatErrorMessage, truncateText } from './utils/text.js'
import { getDailyPushCycle, getZonedDateParts } from './utils/time.js'

const SCHEDULER_INTERVAL_MS = 60_000
const BOT_STATUS_ONLINE = 1

function readPluginVersion(): string {
  try {
    const pkgUrl = new URL('../package.json', import.meta.url)
    const pkg = JSON.parse(readFileSync(pkgUrl, 'utf8')) as { version?: unknown }
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim()
  } catch {
    // Fallback when bundled without sibling package.json
  }
  return '0.1.0'
}

export const PLUGIN_VERSION = readPluginVersion()

export interface LuckyAcmServiceOptions {
  dataDir?: string
  pluginVersion?: string
  rng?: () => number
  skipAvatarDnsCheck?: boolean
}

/**
 * Core LuckyACM Cordis service exposed as `ctx.acm`.
 * Coordinates online contest reminders, live XCPCIO ICPC/CCPC scoreboards,
 * daily problem generation (OJ search & AI generation + conversational AI config),
 * and AI-based solution approach judging.
 */
export class LuckyAcmService extends Service {
  static inject = ['bots', 'commands', 'http', 'timer']

  private _config: PluginConfig
  readonly logger: PluginLogger
  readonly httpClient: AcmHttpClient
  readonly store: AcmStateStore
  readonly contests: ContestTrackerService
  readonly scoreboard: ScoreboardService
  readonly users: UserProfileService
  readonly problems: OjProblemService
  readonly ai: AcmAiClient
  readonly summarizer: ProblemSummarizer
  readonly daily: DailyProblemEngine
  readonly scheduler: AcmScheduler
  readonly rateLimiter = new CommandRateLimiter()
  readonly pluginVersion: string
  private readonly dailyInFlight = new SingleflightMap()
  private disposeTimer: (() => void) | null = null
  private startedAtMs = Date.now()
  private readyPromise: Promise<void> = Promise.resolve()
  private isDisposed = false

  constructor(
    ctx: Context,
    rawConfig: Partial<PluginConfig> = {},
    private readonly options: LuckyAcmServiceOptions = {},
  ) {
    super(ctx, 'acm')
    this._config = normalizeConfig(rawConfig)
    this.pluginVersion = options.pluginVersion ?? PLUGIN_VERSION

    const baseLogger = ctx.logger('acm')
    this.store = new AcmStateStore(() => this._config, undefined, this.pluginVersion)

    this.logger = {
      debug: (msg: string) => {
        baseLogger.debug(msg)
        this.store.addLog('debug', msg)
      },
      info: (msg: string) => {
        baseLogger.info(msg)
        this.store.addLog('info', msg)
      },
      warn: (msg: string) => {
        baseLogger.warn(msg)
        this.store.addLog('warn', msg)
      },
      error: (msg: string, err?: unknown) => {
        const detail = err ? `${msg}: ${formatErrorMessage(err)}` : msg
        baseLogger.error(detail)
        this.store.addLog('error', detail)
      },
    }

    // Re-bind logger onto store after creation
    ;(this.store as unknown as { logger?: PluginLogger }).logger = this.logger

    this.httpClient = new AcmHttpClient(ctx.http, () => this._config.http)
    this.contests = new ContestTrackerService(this.httpClient, () => this._config, this.logger)
    this.scoreboard = new ScoreboardService(this.httpClient, () => this._config, this.logger)
    this.users = new UserProfileService(
      this.httpClient,
      () => this._config,
      this.scoreboard.renderer,
      this.logger,
      { skipAvatarDnsCheck: options.skipAvatarDnsCheck },
    )
    this.problems = new OjProblemService(
      this.httpClient,
      () => this._config,
      this.logger,
      options.rng,
    )
    this.ai = new AcmAiClient(this.httpClient, () => this._config.ai, this.logger)
    this.summarizer = new ProblemSummarizer(this.ai, this.problems, this.logger)
    this.summarizer.setPersistenceListener((key, entry) => {
      void this.store.setSummaryCacheEntry(key, entry)
    })
    this.daily = new DailyProblemEngine(this.problems, this.ai, this.summarizer, this.logger)
    this.scheduler = new AcmScheduler(
      () => this._config,
      this.store,
      this.contests,
      this.daily,
      this,
      this.logger,
    )
  }

  get config(): PluginConfig {
    return this._config
  }

  /** Waits for initial persistent storage loading to finish before mutating or serving state. */
  waitUntilReady(): Promise<void> {
    return this.readyPromise
  }

  /**
   * Initializes persisted storage (awaiting `storageDirPromise` when provided) and starts
   * the minute-level schedule loop only after persisted group state has been hydrated.
   */
  initialize(storageDirPromise?: Promise<string | null>): Promise<void> {
    const task = (async () => {
      let resolvedDir = this.options.dataDir ?? null
      if (!resolvedDir && storageDirPromise) {
        try {
          resolvedDir = await storageDirPromise
        } catch (err) {
          this.logger.warn(`解析持久化目录失败：${formatErrorMessage(err)}`)
        }
      }

      if (resolvedDir) {
        this.store.setDataDir(resolvedDir)
      }

      await this.store.load()
      this.summarizer.hydrateCache(this.store.getSummaryCacheEntries())

      if (resolvedDir) {
        this.logger.info(`已挂载持久化目录：${resolvedDir}`)
      } else {
        this.logger.warn('未检测到持久化目录，当前运行在纯内存模式（重启/重载后群聊状态将无法保留）')
      }

      if (!this.isDisposed) {
        this.startScheduler()
      }
    })()

    this.readyPromise = task
    return task
  }

  /** Attaches persistent storage directory from LLBot `ctx.storage` if resolved after startup. */
  async attachStorageDir(dir: string): Promise<void> {
    if (this.options.dataDir) return
    if (this.store.getDataDir() === dir && this.store.getPersistenceInfo().hasLoadedFromDisk) {
      return
    }
    this.store.setDataDir(dir)
    await this.store.load()
    this.summarizer.hydrateCache(this.store.getSummaryCacheEntries())
    this.logger.info(`已挂载持久化目录：${dir}`)
  }

  /** Gracefully stops timers, closes warm browser renderer, and flushes all pending disk writes before plugin unload/reload. */
  async dispose(): Promise<void> {
    this.isDisposed = true
    this.stopScheduler()
    await this.readyPromise.catch(() => {})
    await this.scoreboard.dispose().catch(() => {})
    await this.store.flush()
    if (this.store.getDataDir()) {
      this.logger.info('LuckyACM 持久化状态已安全落盘')
    }
  }

  /** Hot-updates plugin configuration without dropping runtime state. */
  async updateConfig(nextRaw: Partial<PluginConfig>): Promise<void> {
    await this.waitUntilReady()
    this._config = normalizeConfig(nextRaw)
    await this.store.syncSeedGroups()
    this.logger.info('LuckyACM 配置已热更新')
  }

  /** Restores a state snapshot and synchronizes in-memory caches (e.g. AI summaries). */
  async importStateSnapshot(
    raw: unknown,
    options: { mode?: 'merge' | 'replace' } = {},
  ): Promise<StateImportResult> {
    await this.waitUntilReady()
    const result = await this.store.importSnapshot(raw, options)
    this.summarizer.clearCache()
    this.summarizer.hydrateCache(this.store.getSummaryCacheEntries())
    this.logger.info(
      `已导入 LuckyACM 状态快照（模式: ${result.mode}，群配置 ${result.groupsImported} 个，选题会话 ${result.judgeSessionsImported} 个）`,
    )
    return result
  }

  /** Restores a saved backup file from `<dataDir>/backups/` and refreshes runtime caches. */
  async restoreStateBackup(
    fileName: string,
    options: { mode?: 'merge' | 'replace' } = {},
  ): Promise<StateImportResult> {
    await this.waitUntilReady()
    const result = await this.store.restoreBackup(fileName, options)
    this.summarizer.clearCache()
    this.summarizer.hydrateCache(this.store.getSummaryCacheEntries())
    this.logger.info(`已从本地快照 ${fileName} 恢复 LuckyACM 状态（模式: ${result.mode}）`)
    return result
  }

  /** Creates an on-demand state backup snapshot in `<dataDir>/backups/`. */
  async createStateBackup(reason = 'manual'): Promise<StateBackupInfo> {
    await this.waitUntilReady()
    const info = await this.store.createBackup(reason)
    this.logger.info(`已创建状态备份快照：${info.fileName}（${info.groupCount} 群）`)
    return info
  }

  startScheduler(): void {
    if (this.disposeTimer) return
    const timerService = (this.ctx as Context & {
      timer?: { setInterval(cb: () => void, ms: number): () => void }
    }).timer
    if (timerService && typeof timerService.setInterval === 'function') {
      this.disposeTimer = timerService.setInterval(() => {
        void this.scheduler.tick()
      }, SCHEDULER_INTERVAL_MS)
    } else {
      const handle = setInterval(() => {
        void this.scheduler.tick()
      }, SCHEDULER_INTERVAL_MS)
      handle.unref?.()
      this.disposeTimer = () => clearInterval(handle)
    }
  }

  stopScheduler(): void {
    if (this.disposeTimer) {
      this.disposeTimer()
      this.disposeTimer = null
    }
  }

  /** Resolves an active bot account for proactive group delivery. */
  resolveBot(preferredSid?: string): Bot | undefined {
    const bots = this.ctx.bots
    if (!bots) return undefined
    if (preferredSid) {
      const exact = bots.get(preferredSid)
      if (exact) return exact
    }
    let fallback: Bot | undefined
    for (const bot of bots) {
      if (!fallback) fallback = bot
      if (Number(bot.status) === BOT_STATUS_ONLINE) {
        return bot
      }
    }
    return fallback
  }

  /** Sends a plain-text message to a QQ group / channel safely (escaping Satori XML). */
  async sendGroupMessage(
    groupId: string,
    text: string,
    preferredBotSid?: string,
  ): Promise<boolean> {
    const bot = this.resolveBot(preferredBotSid)
    if (!bot) {
      this.logger.warn(`无法向群 ${groupId} 发送消息：未检测到在线机器人账号`)
      return false
    }
    const targetChannelId = this.store.getGroup(groupId)?.channelId || groupId
    try {
      await bot.sendMessage(targetChannelId, asPlainMessage(text))
      return true
    } catch (err) {
      this.logger.error(`向群 ${groupId} (频道 ${targetChannelId}) 发送消息失败`, err)
      return false
    }
  }

  /** Resolves whether daily problem and random pick messages for a group should hide problem tags. */
  resolveDailyHideTags(dailyConfig?: GroupDailyProblemConfig): boolean {
    return dailyConfig?.hideTags ?? this._config.dailyProblem.hideTags
  }

  /**
   * Singleflight-coordinated daily problem generator shared between the minute scheduler and
   * interactive group commands so concurrent callers never pin conflicting problems in the same push cycle.
   */
  async getOrGenerateDailyRecord(
    group: GroupAcmSettings,
    _cycleKeyOrDateKey: string,
    nowMs = Date.now(),
  ): Promise<{ record: DailyProblemRecord; isNewlyGenerated: boolean }> {
    const timeZone = this._config.timezone
    const cycle = getDailyPushCycle(nowMs, group.dailyProblem.pushTime, timeZone)
    const existing = this.store.getCurrentDailyProblem(group.groupId, {
      nowMs,
      pushTime: group.dailyProblem.pushTime,
      timeZone,
      deferToPendingScheduledPush: false,
    })
    if (existing) {
      return { record: existing, isNewlyGenerated: false }
    }
    const result = await this.dailyInFlight.run(`daily:${group.groupId}:${cycle.cycleKey}`, async () => {
      const rechecked = this.store.getCurrentDailyProblem(group.groupId, {
        nowMs,
        pushTime: group.dailyProblem.pushTime,
        timeZone,
        deferToPendingScheduledPush: false,
      })
      if (rechecked) {
        return { record: rechecked, isCachedToday: true, isNewlyGenerated: false }
      }
      const history = this.store.getDailyHistory(group.groupId)
      const record = await this.daily.generateForGroup(group.dailyProblem, history, {
        useAiSummary: this._config.dailyProblem.useAiProblemSummary,
        hideTags: this.resolveDailyHideTags(group.dailyProblem),
        maxStatementChars: this._config.judge.maxStatementChars,
        timeZone,
        nowMs,
        cycle,
      })
      return { record, isCachedToday: false, isNewlyGenerated: true }
    })
    return { record: result.record, isNewlyGenerated: result.isNewlyGenerated }
  }

  /** Updates a group's configuration structurally and persists it. */
  async updateGroupConfig(
    groupId: string,
    patch: GroupConfigPatch,
    options: { nowMs?: number } = {},
  ): Promise<{ group: GroupAcmSettings; changes: string[] }> {
    await this.waitUntilReady()
    return this.store.patchGroup(groupId, patch, options)
  }

  /** Uses the attached AI plugin to interpret natural-language group config instructions and apply them. */
  async configureGroupByNaturalLanguage(
    groupId: string,
    instruction: string,
    meta: { channelId?: string; botSid?: string; groupName?: string; dryRun?: boolean } = {},
  ): Promise<{
    parseResult: AiConfigParseResult
    group: GroupAcmSettings
    appliedChanges: string[]
    replyText: string
  }> {
    await this.waitUntilReady()
    const currentGroup = this.store.getOrCreateGroup(groupId, {
      ...meta,
      persist: false,
    })
    const parseResult = await parseNaturalLanguageConfig(this.ai, instruction, currentGroup)

    if (parseResult.needsClarification) {
      const question =
        parseResult.clarificationQuestion ??
        '暂未识别到明确的配置修改项，请说明要修改每日一题或比赛提醒的哪些选项（例如推送时间、题库来源、标签、难度范围或改为 AI 自主出题）。'
      return {
        parseResult,
        group: currentGroup,
        appliedChanges: [],
        replyText: `🤖 ${question}`,
      }
    }

    if (meta.dryRun) {
      return {
        parseResult,
        group: currentGroup,
        appliedChanges: [],
        replyText: `🤖 预解析结果：${parseResult.summary}`,
      }
    }

    const { group, changes } = await this.store.patchGroup(groupId, {
      ...parseResult.patch,
      ...(meta.channelId && meta.channelId !== groupId ? { channelId: meta.channelId } : {}),
      ...(meta.botSid ? { botSid: meta.botSid } : {}),
      ...(meta.groupName ? { groupName: meta.groupName } : {}),
    })
    parseResult.changes = changes

    const lines: string[] = [`🤖 已通过 AI 助手完成本群配置更新（${parseResult.usedBackend}）：`]
    if (changes.length > 0) {
      for (const ch of changes) lines.push(`• ${ch}`)
    } else {
      lines.push(`• ${parseResult.summary}（配置与当前一致，未产生变更）`)
    }
    if (parseResult.warnings.length > 0) {
      lines.push(`⚠️ 提示：${parseResult.warnings.join('；')}`)
    }
    lines.push(this.formatGroupConfigSummary(group))

    return {
      parseResult,
      group,
      appliedChanges: changes,
      replyText: lines.join('\n'),
    }
  }

  /** Generates and pushes today's online contest list to a target group immediately. */
  async pushTodayContestsToGroup(
    groupId: string,
    options: { platforms?: ContestPlatform[]; forceRefresh?: boolean; botSid?: string } = {},
  ): Promise<{ sent: boolean; count: number; message: string }> {
    await this.waitUntilReady()
    const group = this.store.getOrCreateGroup(groupId, { botSid: options.botSid })
    const platforms = options.platforms?.length ? options.platforms : group.contestReminder.platforms
    const result = await this.contests.getTodayContests(platforms, {
      forceRefresh: options.forceRefresh,
    })
    const message = this.contests.formatContestMessage(result.contests, {
      warnings: result.warnings,
      timeZone: this._config.timezone,
    })
    const sent = await this.sendGroupMessage(groupId, message, options.botSid ?? group.botSid)
    return { sent, count: result.contests.length, message }
  }

  /**
   * Returns the active push-cycle daily problem for a group (fixed from this scheduled push until
   * the next scheduled push, rather than resetting at midnight, unless `forceRegenerate` is true).
   * Optionally pushes it to the QQ group.
   */
  async generateDailyProblemForGroup(
    groupId: string,
    options: {
      modeOverride?: DailyProblemMode
      forceRegenerate?: boolean
      push?: boolean
      recordHistory?: boolean
      markScheduledPush?: boolean
      botSid?: string
      channelId?: string
      nowMs?: number
    } = {},
  ): Promise<{ record: DailyProblemRecord; message: string; sent: boolean; isCachedToday: boolean }> {
    await this.waitUntilReady()
    const group = this.store.getOrCreateGroup(groupId, {
      channelId: options.channelId,
      botSid: options.botSid,
      persist: options.recordHistory !== false && groupId !== 'preview',
    })
    const nowMs = options.nowMs ?? Date.now()
    const timeZone = this._config.timezone
    const cycle = getDailyPushCycle(nowMs, group.dailyProblem.pushTime, timeZone)
    const shouldPersist = options.recordHistory ?? true
    const deferToPendingScheduledPush =
      !options.push && !options.markScheduledPush && !options.forceRegenerate

    // Fast path: return the currently active push-cycle problem immediately without awaiting
    // or scooping an in-flight scheduled push for the upcoming cycle.
    if (!options.forceRegenerate) {
      const fastExisting = this.store.getCurrentDailyProblem(groupId, {
        nowMs,
        pushTime: group.dailyProblem.pushTime,
        timeZone,
        deferToPendingScheduledPush,
      })
      if (fastExisting) {
        const message = this.daily.formatDailyProblemMessage(fastExisting, group.dailyProblem, {
          isCachedToday: true,
          hideTags: this.resolveDailyHideTags(group.dailyProblem),
          timeZone,
        })
        let sent = false
        if (options.push) {
          sent = await this.sendGroupMessage(groupId, message, options.botSid ?? group.botSid)
          if (options.markScheduledPush && sent) {
            await this.store.markDailyScheduledSent(groupId, fastExisting.dateKey, fastExisting.cycleKey)
          }
        }
        return { record: fastExisting, message, sent, isCachedToday: true }
      }
    }

    const flightKey = options.forceRegenerate
      ? `daily-reroll:${groupId}:${cycle.cycleKey}`
      : `daily:${groupId}:${cycle.cycleKey}`

    const { record, isCachedToday } = await this.dailyInFlight.run(flightKey, async () => {
      const existingCurrent = this.store.getCurrentDailyProblem(groupId, {
        nowMs,
        pushTime: group.dailyProblem.pushTime,
        timeZone,
        deferToPendingScheduledPush,
      })
      if (existingCurrent && !options.forceRegenerate) {
        return { record: existingCurrent, isCachedToday: true, isNewlyGenerated: false }
      }

      // When rerolling an active record whose window was realigned after a pushTime change,
      // keep that active window intact so the next scheduled push boundary stays accurate.
      let targetCycle = cycle
      if (options.forceRegenerate && existingCurrent) {
        const existingWin = this.store.resolveRecordWindow(
          existingCurrent,
          group.dailyProblem.pushTime,
          timeZone,
        )
        if (nowMs >= existingWin.startAtMs && nowMs < existingWin.nextPushAtMs) {
          targetCycle = {
            dateKey: existingCurrent.dateKey,
            cycleKey: existingWin.cycleKey,
            pushTime: existingCurrent.pushTime || group.dailyProblem.pushTime,
            startAtMs: existingWin.startAtMs,
            nextPushAtMs: existingWin.nextPushAtMs,
            nextPushDateKey: getZonedDateParts(existingWin.nextPushAtMs, timeZone).dateKey,
          }
        }
      }

      const history = this.store.getDailyHistory(groupId)
      const generated = await this.daily.generateForGroup(group.dailyProblem, history, {
        modeOverride: options.modeOverride,
        extraExcludeKeys: existingCurrent ? [existingCurrent.problem.key] : [],
        extraExcludeLabels: existingCurrent
          ? [`${existingCurrent.problem.problemId} (${existingCurrent.problem.title})`]
          : [],
        useAiSummary: this._config.dailyProblem.useAiProblemSummary,
        hideTags: this.resolveDailyHideTags(group.dailyProblem),
        maxStatementChars: this._config.judge.maxStatementChars,
        timeZone,
        nowMs,
        cycle: targetCycle,
      })
      if (shouldPersist) {
        await this.store.recordDailyProblem(groupId, generated, {
          markScheduledPush: Boolean(options.markScheduledPush && !options.push),
          replaceCurrent: Boolean(options.forceRegenerate && existingCurrent),
        })
      }
      return { record: generated, isCachedToday: false, isNewlyGenerated: true }
    })

    // If this call joined an in-flight scheduler generation that has not yet persisted the record,
    // persist it now (without marking scheduled push) so subsequent interactive reads stay consistent.
    if (shouldPersist && !isCachedToday) {
      const persisted = this.store.getCurrentDailyProblem(groupId, {
        nowMs,
        pushTime: group.dailyProblem.pushTime,
        timeZone,
        deferToPendingScheduledPush: false,
      })
      if (!persisted) {
        await this.store.recordDailyProblem(groupId, record, {
          markScheduledPush: Boolean(options.markScheduledPush && !options.push),
        })
      }
    }

    const message = this.daily.formatDailyProblemMessage(record, group.dailyProblem, {
      isCachedToday,
      hideTags: this.resolveDailyHideTags(group.dailyProblem),
      timeZone,
    })

    let sent = false
    if (options.push) {
      sent = await this.sendGroupMessage(groupId, message, options.botSid ?? group.botSid)
      if (options.markScheduledPush && sent) {
        await this.store.markDailyScheduledSent(groupId, record.dateKey, record.cycleKey)
      }
    }

    return { record, message, sent, isCachedToday }
  }

  /**
   * Picks an ad-hoc random problem (supporting OJ tag search & AI natural-language search)
   * without overwriting today's pinned daily problem.
   */
  async pickRandomProblemForGroup(
    groupId: string,
    request: RandomPickRequest,
    options: { push?: boolean; botSid?: string; nowMs?: number } = {},
  ): Promise<{ record: RandomPickRecord; message: string; sent: boolean }> {
    await this.waitUntilReady()
    const group = this.store.getOrCreateGroup(groupId, {
      botSid: options.botSid,
      persist: groupId !== 'preview',
    })
    const dailyHistory = this.store.getDailyHistory(groupId)
    const randomHistory = this.store.getRecentRandomPicks(groupId)

    const excludeKeys = [
      ...dailyHistory.map((r) => r.problem.key),
      ...randomHistory.map((r) => r.problem.key),
    ]
    const excludeLabels = [
      ...dailyHistory.slice(0, 15).map((r) => `${r.problem.problemId} (${r.problem.title})`),
      ...randomHistory.slice(0, 15).map((r) => `${r.problem.problemId} (${r.problem.title})`),
    ]

    const hideTags = request.hideTags ?? this.resolveDailyHideTags(group.dailyProblem)
    const record = await this.daily.pickRandomProblem(request, group.dailyProblem, {
      excludeKeys,
      excludeLabels,
      useAiSummary: this._config.dailyProblem.useAiProblemSummary,
      hideTags,
      maxStatementChars: this._config.judge.maxStatementChars,
      nowMs: options.nowMs,
    })

    await this.store.recordRandomPick(groupId, record)
    const message = this.daily.formatRandomPickMessage(record, group.dailyProblem, { hideTags })

    let sent = false
    if (options.push) {
      sent = await this.sendGroupMessage(groupId, message, options.botSid ?? group.botSid)
    }
    return { record, message, sent }
  }

  /** Queries live or group-bound ICPC / CCPC scoreboard standings and optionally renders HTML -> PNG image. */
  async queryScoreboardForGroup(
    groupId: string | undefined,
    options: ScoreboardQueryOptions & {
      allowCustomHost?: boolean
      renderImage?: boolean
      theme?: ScoreboardTheme
    } = {},
  ): Promise<{
    results: ScoreboardQueryResult[]
    message: string
    html: string
    image?: ScoreboardRenderResult
    renderError?: string
  }> {
    await this.waitUntilReady()

    if (options.allowCustomHost === false) {
      const userSuppliedTargets = [options.dataBaseUrl, options.contestPath, options.contestQuery]
      for (const raw of userSuppliedTargets) {
        if (!raw?.trim()) continue
        const parsed = parseXcpcioTargetInput(
          raw,
          this._config.scoreboard.xcpcioDataBaseUrl,
          this._config.scoreboard.xcpcioBoardWebUrl,
        )
        if (parsed?.isCustomHost) {
          throw new Error(
            '出于安全限制，使用自定义外榜域名查榜仅限群管理员或机器人主人操作；请使用 XCPCIO 官方路径或赛事关键词。',
          )
        }
      }
    }

    const group = groupId ? this.store.getGroup(groupId) : undefined
    const effectiveOptions: ScoreboardQueryOptions = {
      ...options,
      contestPath: options.contestPath ?? (!options.contestQuery ? group?.scoreboard.boundContestPath : undefined),
      dataBaseUrl: options.dataBaseUrl ?? (!options.contestQuery ? group?.scoreboard.boundDataBaseUrl : undefined),
    }

    const results = await this.scoreboard.queryStandings(effectiveOptions)
    const message = this.scoreboard.formatQueryResultsMessage(results, {
      timeZone: this._config.timezone,
    })
    const { html } = this.scoreboard.renderQueryResultsHtml(results, {
      theme: options.theme,
      timeZone: this._config.timezone,
    })

    const shouldRenderImage =
      results.length > 0 &&
      (options.renderImage ?? this._config.scoreboard.renderMode === 'image')

    let image: ScoreboardRenderResult | undefined
    let renderError: string | undefined
    if (shouldRenderImage) {
      try {
        image = await this.scoreboard.renderQueryResultsImage(results, {
          theme: options.theme,
          timeZone: this._config.timezone,
        })
      } catch (err) {
        renderError = formatErrorMessage(err)
        this.logger.warn(`榜单图片渲染失败，已自动回退纯文本发送：${renderError}`)
      }
    }

    return { results, message, html, image, renderError }
  }

  /** Queries a Codeforces or AtCoder user's avatar, rating, online/activity status, and recent rating changes. */
  async queryUserProfile(options: UserProfileQueryOptions): Promise<UserProfileQueryResult> {
    await this.waitUntilReady()
    return this.users.queryUser(options)
  }

  /** Selects an OJ problem (or today's daily / latest random pick) as the active AI-judging session. */
  async selectProblemForGroup(
    groupId: string,
    targetRef: string,
    selector: { userId: string; userName: string; botSid?: string; channelId?: string },
    options: { allowCustomUrl?: boolean } = {},
  ): Promise<{ session: ActiveJudgeSession; cardText: string }> {
    await this.waitUntilReady()
    const trimmed = targetRef.trim()

    if (options.allowCustomUrl === false) {
      const parsedRef = parseProblemReference(trimmed)
      if (parsedRef?.platform === 'custom') {
        throw new Error(
          '出于安全限制，使用自定义外部域名链接选题仅限群管理员或机器人主人操作；请使用 Codeforces / AtCoder / 洛谷题号或官方链接。',
        )
      }
    }

    this.store.getOrCreateGroup(groupId, {
      channelId: selector.channelId,
      botSid: selector.botSid,
    })

    let problem: OjProblem
    if (/^(?:daily|today|每日一题|今日一题)$/i.test(trimmed)) {
      const latest =
        this.store.getCurrentDailyProblem(groupId, {
          nowMs: Date.now(),
          deferToPendingScheduledPush: true,
        }) ?? this.store.getLatestDailyProblem(groupId)
      if (!latest) {
        throw new Error('本群还没有推送过每日一题，请先发送「每日一题」或直接指定题号（如 CF1900C、P1001、abc300_d）。')
      }
      if (latest.problem.statement) {
        problem = latest.problem
      } else if (latest.problem.url || latest.problem.problemId) {
        problem = await this.problems
          .fetchProblemByRef(latest.problem.url || latest.problem.problemId, { fetchStatement: true })
          .catch(() => latest.problem)
        if (latest.aiSummary && !problem.statementSummary) {
          problem.statementSummary = latest.aiSummary
          problem.summarySource = latest.summarySource
        }
      } else {
        problem = latest.problem
      }
    } else if (/^(?:random|pick|last|随机题|上一题|推题)$/i.test(trimmed)) {
      const latestRandom = this.store.getLatestRandomPick(groupId)
      if (!latestRandom) {
        throw new Error('本群近期还没有使用过「随机推题」，请先发送「随机推题」或直接指定题号。')
      }
      problem = latestRandom.problem
      if (!problem.statement && (problem.url || problem.problemId)) {
        const fetched = await this.problems
          .fetchProblemByRef(problem.url || problem.problemId, { fetchStatement: true })
          .catch(() => problem)
        if (latestRandom.aiSummary && !fetched.statementSummary) {
          fetched.statementSummary = latestRandom.aiSummary
          fetched.summarySource = latestRandom.summarySource
        }
        problem = fetched
      }
    } else {
      problem = await this.problems.fetchProblemByRef(trimmed, { fetchStatement: true })
    }

    // Generate or reuse complete AI problem summary (with data bounds & constraints)
    const summarized = await this.summarizer.summarize(problem, {
      useAi: this._config.dailyProblem.useAiProblemSummary,
      maxStatementChars: this._config.judge.maxStatementChars,
    })

    const session: ActiveJudgeSession = {
      problem,
      selectedByUserId: selector.userId,
      selectedByUserName: selector.userName,
      selectedAtMs: Date.now(),
      statementLoaded: Boolean(problem.statement),
      attempts: [],
    }
    await this.store.setJudgeSession(groupId, session)

    const lines: string[] = [
      `📌 已选定当前讨论题目：${problem.problemId} - ${problem.title}`,
      `平台：${problem.platform.toUpperCase()}${problem.difficultyLabel ? ` | 难度：${problem.difficultyLabel}` : ''}`,
    ]
    if (problem.statement?.timeLimit || problem.statement?.memoryLimit) {
      const limits = [
        problem.statement.timeLimit ? `时间 ${problem.statement.timeLimit}` : '',
        problem.statement.memoryLimit ? `空间 ${problem.statement.memoryLimit}` : '',
      ].filter(Boolean)
      lines.push(`限制：${limits.join(' | ')}`)
    }
    if (summarized?.summary) {
      const label = summarized.source === 'ai' ? '📄 题意简述（AI 总结）：' : '📄 题意简述：'
      lines.push(`${label}\n${summarized.summary}`)
    } else {
      lines.push('⚠️ 未能自动抓取到完整题面文本，AI 判定时将按题号知识辅助评估。')
    }
    if (problem.url) lines.push(`🔗 原题链接：${problem.url}`)
    lines.push('💬 群成员现在可以发送「交做法 <你的思路简述>」让 AI 判定做法是否正确，或发送「给提示」获取分步提示！')

    return { session, cardText: lines.join('\n') }
  }

  /** Evaluates a member's sketched solution for the group's active problem (or an inline problem ref). */
  async judgeSolutionForGroup(
    groupId: string,
    approach: string,
    submitter: { userId: string; userName: string; botSid?: string; channelId?: string },
    options: { inlineProblemRef?: string; allowCustomUrl?: boolean } = {},
  ): Promise<{ session: ActiveJudgeSession; attempt: JudgeAttempt; replyText: string }> {
    await this.waitUntilReady()
    let session = this.store.getJudgeSession(groupId)
    if (options.inlineProblemRef?.trim()) {
      const selected = await this.selectProblemForGroup(groupId, options.inlineProblemRef, submitter, {
        allowCustomUrl: options.allowCustomUrl,
      })
      session = selected.session
    }
    if (!session) {
      throw new Error(
        '本群尚未选定题目！请先发送「选题 <题号或OJ链接>」（如「选题 CF1900C」「选题 P1001」「选题 每日一题」），再提交做法。',
      )
    }

    const result = await judgeSolutionApproach(this.ai, this.problems, session.problem, approach, {
      maxStatementChars: this._config.judge.maxStatementChars,
      maxApproachChars: this._config.judge.maxApproachChars,
      includeTags: this._config.judge.includeTagsInJudgePrompt,
    })

    const attempt: JudgeAttempt = {
      id: crypto.randomBytes(6).toString('hex'),
      userId: submitter.userId,
      userName: submitter.userName,
      approach: truncateText(approach.trim(), this._config.judge.maxApproachChars),
      result,
      submittedAtMs: Date.now(),
    }

    await this.store.addJudgeAttempt(groupId, attempt)
    const replyText = formatJudgeResultMessage(session.problem, submitter.userName, result)
    return { session, attempt, replyText }
  }

  /** Generates a progressive hint (level 1..3) for the group's active problem. */
  async getHintForGroup(groupId: string, level: 1 | 2 | 3 = 1): Promise<string> {
    await this.waitUntilReady()
    const session = this.store.getJudgeSession(groupId)
    if (!session) {
      throw new Error('本群尚未选定题目，请先发送「选题 <题号或链接>」。')
    }
    const hint = await generateProgressiveHint(this.ai, this.problems, session.problem, level)
    return [
      `💡 题目提示（Level ${level}）| ${session.problem.problemId} - ${session.problem.title}`,
      hint.text,
    ].join('\n')
  }

  /** Renders a concise text summary of a group's current LuckyACM settings. */
  formatGroupConfigSummary(group: GroupAcmSettings): string {
    const cr = group.contestReminder
    const dp = group.dailyProblem
    const sb = group.scoreboard
    const hideTags = this.resolveDailyHideTags(dp)
    const tagDisplayNote =
      dp.hideTags === undefined
        ? hideTags
          ? '隐藏（跟随全局）'
          : '显示（跟随全局）'
        : hideTags
          ? '隐藏（本群设置）'
          : '显示（本群设置）'
    const lines = [
      `⚙️ 本群 LuckyACM 配置（群 ${group.groupId}）：`,
      `1. 每日比赛提醒：${cr.enabled ? '✅ 开启' : '⏸️ 关闭'} | 时间 ${cr.pushTime} | 平台 ${cr.platforms.join(', ')} | 赛前 ${cr.preAlertMinutes} 分钟提醒`,
      `2. 每日一题推送：${dp.enabled ? '✅ 开启' : '⏸️ 关闭'} | 时间 ${dp.pushTime} | 方式 ${dp.mode === 'ai-generate' ? 'AI 自主出题' : 'OJ 题库随机'} | 题目标签：${tagDisplayNote}`,
    ]
    if (dp.mode === 'oj-search') {
      lines.push(
        `   • 题库：${dp.source} | 标签：${dp.tags.length > 0 ? dp.tags.join('、') : '不限'} (${dp.tagMatchMode.toUpperCase()}) | CF/AT 难度：${dp.ratingMin}~${dp.ratingMax} | 洛谷难度：${dp.luoguDifficultyMin}~${dp.luoguDifficultyMax}`,
      )
    } else {
      lines.push(`   • AI 出题要求：${truncateText(dp.aiRequirement, 100)}`)
    }
    if (sb.boundContestPath || sb.watchedKeywords.length > 0) {
      lines.push(
        `3. 外榜绑定：${sb.boundContestName || sb.boundContestPath || '自动检测实时赛事'}${sb.watchedKeywords.length > 0 ? ` | 关注：${sb.watchedKeywords.join('、')}` : ''}`,
      )
    }
    return lines.join('\n')
  }

  /** Returns a full runtime status snapshot consumed by the WebUI console and Dashboard card. */
  getStatusSnapshot() {
    const groups = this.store.listGroups()
    const sessions = this.store.listJudgeSessions()
    const bots = [...(this.ctx.bots ?? [])].map((bot) => ({
      sid: bot.sid,
      platform: bot.platform,
      selfId: bot.selfId,
      status: Number(bot.status),
      name: typeof bot.user?.name === 'string' ? bot.user.name : bot.selfId,
    }))

    return {
      enabled: this._config.enabled,
      pluginVersion: this.pluginVersion,
      timezone: this._config.timezone,
      commandName: this._config.commandName,
      startedAtMs: this.startedAtMs,
      dataDir: this.store.getDataDir(),
      persistence: this.store.getPersistenceInfo(),
      ai: this.ai.getStatus(),
      scoreboardRenderer: this.scoreboard.getRendererStatus(),
      scoreboardRenderMode: this._config.scoreboard.renderMode,
      scoreboardFormatMode: this._config.scoreboard.defaultFormatMode,
      userProfileRenderMode: this._config.userProfile.renderMode,
      bots,
      groupCount: groups.length,
      contestReminderActiveGroups: groups.filter((g) => g.contestReminder.enabled).length,
      dailyProblemActiveGroups: groups.filter((g) => g.dailyProblem.enabled).length,
      dailyHideTags: this._config.dailyProblem.hideTags,
      activeJudgeSessionCount: sessions.length,
    }
  }
}

declare module 'cordis' {
  interface Context {
    acm: LuckyAcmService
  }
}
