import crypto from 'node:crypto'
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
import { OjProblemService } from './problems/fetcher.js'
import { AcmScheduler } from './scheduler.js'
import { ScoreboardService } from './scoreboard/service.js'
import { AcmStateStore } from './state/store.js'
import type {
  ActiveJudgeSession,
  AiConfigParseResult,
  ContestPlatform,
  DailyProblemMode,
  DailyProblemRecord,
  GroupAcmSettings,
  GroupConfigPatch,
  JudgeAttempt,
  OjProblem,
  PluginLogger,
  RandomPickRecord,
  RandomPickRequest,
  ScoreboardQueryOptions,
  ScoreboardQueryResult,
} from './types.js'
import { AcmHttpClient } from './utils/http.js'
import { asPlainMessage, formatErrorMessage, truncateText } from './utils/text.js'
import { getZonedDateParts } from './utils/time.js'

const SCHEDULER_INTERVAL_MS = 60_000
const BOT_STATUS_ONLINE = 1

export interface LuckyAcmServiceOptions {
  dataDir?: string
  rng?: () => number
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
  readonly problems: OjProblemService
  readonly ai: AcmAiClient
  readonly summarizer: ProblemSummarizer
  readonly daily: DailyProblemEngine
  readonly scheduler: AcmScheduler
  private disposeTimer: (() => void) | null = null
  private startedAtMs = Date.now()

  constructor(
    ctx: Context,
    rawConfig: Partial<PluginConfig> = {},
    private readonly options: LuckyAcmServiceOptions = {},
  ) {
    super(ctx, 'acm')
    this._config = normalizeConfig(rawConfig)

    const baseLogger = ctx.logger('acm')
    this.store = new AcmStateStore(() => this._config)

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
    this.problems = new OjProblemService(
      this.httpClient,
      () => this._config,
      this.logger,
      options.rng,
    )
    this.ai = new AcmAiClient(this.httpClient, () => this._config.ai, this.logger)
    this.summarizer = new ProblemSummarizer(this.ai, this.problems, this.logger)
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

  /** Initializes persisted storage and starts the minute-level schedule loop. */
  async initialize(): Promise<void> {
    if (this.options.dataDir) {
      this.store.setDataDir(this.options.dataDir)
    }
    await this.store.load()
    this.startScheduler()
  }

  /** Attaches persistent storage directory from LLBot `ctx.storage` once available. */
  async attachStorageDir(dir: string): Promise<void> {
    if (this.options.dataDir) return
    this.store.setDataDir(dir)
    await this.store.load()
    this.logger.info(`已挂载持久化目录：${dir}`)
  }

  /** Hot-updates plugin configuration without dropping runtime state. */
  async updateConfig(nextRaw: Partial<PluginConfig>): Promise<void> {
    this._config = normalizeConfig(nextRaw)
    await this.store.syncSeedGroups()
    this.logger.info('LuckyACM 配置已热更新')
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
    try {
      await bot.sendMessage(groupId, asPlainMessage(text))
      return true
    } catch (err) {
      this.logger.error(`向群 ${groupId} 发送消息失败`, err)
      return false
    }
  }

  /** Updates a group's configuration structurally and persists it. */
  async updateGroupConfig(
    groupId: string,
    patch: GroupConfigPatch,
  ): Promise<{ group: GroupAcmSettings; changes: string[] }> {
    return this.store.patchGroup(groupId, patch)
  }

  /** Uses the attached AI plugin to interpret natural-language group config instructions and apply them. */
  async configureGroupByNaturalLanguage(
    groupId: string,
    instruction: string,
    meta: { botSid?: string; groupName?: string; dryRun?: boolean } = {},
  ): Promise<{
    parseResult: AiConfigParseResult
    group: GroupAcmSettings
    appliedChanges: string[]
    replyText: string
  }> {
    const currentGroup = this.store.getOrCreateGroup(groupId, meta)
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
   * Returns today's pinned daily problem for a group (generating & pinning it on the first call
   * of the day, unless `forceRegenerate` is true). Optionally pushes it to the QQ group.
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
      nowMs?: number
    } = {},
  ): Promise<{ record: DailyProblemRecord; message: string; sent: boolean; isCachedToday: boolean }> {
    const group = this.store.getOrCreateGroup(groupId, { botSid: options.botSid })
    const nowMs = options.nowMs ?? Date.now()
    const todayKey = getZonedDateParts(nowMs, this._config.timezone).dateKey
    const existingToday = this.store.getDailyProblemByDate(groupId, todayKey)

    let record: DailyProblemRecord
    let isCachedToday = false

    if (existingToday && !options.forceRegenerate) {
      record = existingToday
      isCachedToday = true
    } else {
      const history = this.store.getDailyHistory(groupId)
      record = await this.daily.generateForGroup(group.dailyProblem, history, {
        modeOverride: options.modeOverride,
        extraExcludeKeys: existingToday ? [existingToday.problem.key] : [],
        extraExcludeLabels: existingToday
          ? [`${existingToday.problem.problemId} (${existingToday.problem.title})`]
          : [],
        useAiSummary: this._config.dailyProblem.useAiProblemSummary,
        maxStatementChars: this._config.judge.maxStatementChars,
        timeZone: this._config.timezone,
        nowMs,
      })
    }

    const message = this.daily.formatDailyProblemMessage(record, group.dailyProblem, {
      isCachedToday,
    })

    let sent = false
    if (options.push) {
      sent = await this.sendGroupMessage(groupId, message, options.botSid ?? group.botSid)
    }

    const shouldPersist = options.recordHistory ?? true
    if (!isCachedToday && shouldPersist) {
      await this.store.recordDailyProblem(groupId, record, {
        markScheduledPush: Boolean(options.markScheduledPush),
      })
    } else if (options.markScheduledPush && sent) {
      await this.store.markDailyScheduledSent(groupId, todayKey)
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
    const group = this.store.getOrCreateGroup(groupId, { botSid: options.botSid })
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

    const record = await this.daily.pickRandomProblem(request, group.dailyProblem, {
      excludeKeys,
      excludeLabels,
      useAiSummary: this._config.dailyProblem.useAiProblemSummary,
      maxStatementChars: this._config.judge.maxStatementChars,
      nowMs: options.nowMs,
    })

    this.store.recordRandomPick(groupId, record)
    const message = this.daily.formatRandomPickMessage(record)

    let sent = false
    if (options.push) {
      sent = await this.sendGroupMessage(groupId, message, options.botSid ?? group.botSid)
    }
    return { record, message, sent }
  }

  /** Queries live or group-bound ICPC / CCPC scoreboard standings. */
  async queryScoreboardForGroup(
    groupId: string | undefined,
    options: ScoreboardQueryOptions = {},
  ): Promise<{ results: ScoreboardQueryResult[]; message: string }> {
    const group = groupId ? this.store.getGroup(groupId) : undefined
    const effectiveOptions: ScoreboardQueryOptions = {
      ...options,
      contestPath: options.contestPath ?? (!options.contestQuery ? group?.scoreboard.boundContestPath : undefined),
      dataBaseUrl: options.dataBaseUrl ?? (!options.contestQuery ? group?.scoreboard.boundDataBaseUrl : undefined),
    }

    // If no keyword specified and group has watched keywords, search each or show top
    const results = await this.scoreboard.queryStandings(effectiveOptions)
    const message = this.scoreboard.formatQueryResultsMessage(results, {
      timeZone: this._config.timezone,
    })
    return { results, message }
  }

  /** Selects an OJ problem (or today's daily / latest random pick) as the active AI-judging session. */
  async selectProblemForGroup(
    groupId: string,
    targetRef: string,
    selector: { userId: string; userName: string; botSid?: string },
  ): Promise<{ session: ActiveJudgeSession; cardText: string }> {
    this.store.getOrCreateGroup(groupId, { botSid: selector.botSid })
    const trimmed = targetRef.trim()

    let problem: OjProblem
    if (/^(?:daily|today|每日一题|今日一题)$/i.test(trimmed)) {
      const todayKey = getZonedDateParts(Date.now(), this._config.timezone).dateKey
      const latest =
        this.store.getDailyProblemByDate(groupId, todayKey) ??
        this.store.getLatestDailyProblem(groupId)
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
    submitter: { userId: string; userName: string; botSid?: string },
    options: { inlineProblemRef?: string } = {},
  ): Promise<{ session: ActiveJudgeSession; attempt: JudgeAttempt; replyText: string }> {
    let session = this.store.getJudgeSession(groupId)
    if (options.inlineProblemRef?.trim()) {
      const selected = await this.selectProblemForGroup(groupId, options.inlineProblemRef, submitter)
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
    const lines = [
      `⚙️ 本群 LuckyACM 配置（群 ${group.groupId}）：`,
      `1. 每日比赛提醒：${cr.enabled ? '✅ 开启' : '⏸️ 关闭'} | 时间 ${cr.pushTime} | 平台 ${cr.platforms.join(', ')} | 赛前 ${cr.preAlertMinutes} 分钟提醒`,
      `2. 每日一题推送：${dp.enabled ? '✅ 开启' : '⏸️ 关闭'} | 时间 ${dp.pushTime} | 方式 ${dp.mode === 'ai-generate' ? 'AI 自主出题' : 'OJ 题库随机'}`,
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
      timezone: this._config.timezone,
      commandName: this._config.commandName,
      startedAtMs: this.startedAtMs,
      dataDir: this.store.getDataDir(),
      ai: this.ai.getStatus(),
      bots,
      groupCount: groups.length,
      contestReminderActiveGroups: groups.filter((g) => g.contestReminder.enabled).length,
      dailyProblemActiveGroups: groups.filter((g) => g.dailyProblem.enabled).length,
      activeJudgeSessionCount: sessions.length,
    }
  }
}

declare module 'cordis' {
  interface Context {
    acm: LuckyAcmService
  }
}
