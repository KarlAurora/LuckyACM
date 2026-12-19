import type { AcmAiClient } from '../ai/client.js'
import {
  generateDailyProblemWithAi,
  recommendProblemByNaturalLanguage,
} from '../ai/problem-generator.js'
import type { ProblemSummarizer } from '../ai/problem-summarizer.js'
import type {
  DailyProblemMode,
  DailyProblemRecord,
  DailyProblemSource,
  GroupDailyProblemConfig,
  OjProblem,
  PluginLogger,
  RandomPickRecord,
  RandomPickRequest,
  TagMatchMode,
} from '../types.js'
import { formatErrorMessage } from '../utils/text.js'
import {
  formatDailyCycleRange,
  getDailyPushCycle,
  type DailyPushCycle,
} from '../utils/time.js'
import type { OjProblemService } from './fetcher.js'
import { isKnownAlgorithmTag } from './tags.js'

const SOURCE_ALIASES: Record<string, DailyProblemSource> = {
  cf: 'codeforces',
  codeforces: 'codeforces',
  lg: 'luogu',
  luogu: 'luogu',
  洛谷: 'luogu',
  at: 'atcoder',
  atcoder: 'atcoder',
  any: 'any',
  随机: 'any',
}

const LUOGU_DIFF_ALIASES: Record<string, number> = {
  入门: 1,
  '普及-': 2,
  普及: 3,
  '普及/提高-': 3,
  '普及+': 4,
  '普及+/提高': 4,
  '提高+': 5,
  '提高+/省选-': 5,
  省选: 6,
  '省选/NOI-': 6,
  noi: 7,
  'noi+': 7,
}

export interface ParsedRandomPickIntent {
  resolvedMode: 'oj-tag' | 'ai-nl'
  source: DailyProblemSource
  tags: string[]
  tagMatchMode: TagMatchMode
  ratingMin: number
  ratingMax: number
  luoguDifficultyMin: number
  luoguDifficultyMax: number
  naturalQuery: string
  queryLabel: string
}

/** Parses a rating or difficulty range token like `1600-1900`, `1600~2000`, `1800+`, `<=1500`, `1700`. */
export function parseNumericRangeToken(token: string): { min: number; max: number } | null {
  const clean = token.trim()
  const range = /^(\d{1,4})\s*[-~～]\s*(\d{1,4})$/.exec(clean)
  if (range) {
    const a = Number(range[1])
    const b = Number(range[2])
    return { min: Math.min(a, b), max: Math.max(a, b) }
  }
  const plus = /^(\d{3,4})\+$/.exec(clean)
  if (plus) {
    const a = Number(plus[1])
    return { min: a, max: Math.max(a, 3500) }
  }
  const ge = /^(?:>=|≥)(\d{3,4})$/.exec(clean)
  if (ge) {
    const a = Number(ge[1])
    return { min: a, max: Math.max(a, 3500) }
  }
  const le = /^(?:<=|≤|-)(\d{3,4})$/.exec(clean)
  if (le) {
    return { min: 0, max: Number(le[1]) }
  }
  const singleRating = /^(\d{3,4})$/.exec(clean)
  if (singleRating) {
    const val = Number(singleRating[1])
    if (val >= 400 && val <= 3500) {
      return { min: Math.max(0, val - 100), max: Math.min(4000, val + 100) }
    }
  }
  return null
}

/**
 * Resolves whether a random-pick request should run as OJ tag search (`oj-tag`)
 * or AI natural-language search (`ai-nl`), extracting structured filters when applicable.
 */
export function resolveRandomPickIntent(
  request: RandomPickRequest,
  fallbackConfig: GroupDailyProblemConfig,
): ParsedRandomPickIntent {
  const rawQuery = (request.query ?? '').trim()
  const explicitTags = (request.tags ?? []).map((t) => t.trim()).filter(Boolean)
  const hasExplicitStructuredFlags =
    explicitTags.length > 0 ||
    request.ratingMin !== undefined ||
    request.ratingMax !== undefined ||
    request.luoguDifficultyMin !== undefined ||
    request.luoguDifficultyMax !== undefined

  let source: DailyProblemSource = request.source ?? fallbackConfig.source
  let tags: string[] = [...explicitTags]
  let ratingMin = request.ratingMin ?? fallbackConfig.ratingMin
  let ratingMax = request.ratingMax ?? fallbackConfig.ratingMax
  let luoguDifficultyMin = request.luoguDifficultyMin ?? fallbackConfig.luoguDifficultyMin
  let luoguDifficultyMax = request.luoguDifficultyMax ?? fallbackConfig.luoguDifficultyMax
  const tagMatchMode: TagMatchMode = request.tagMatchMode ?? fallbackConfig.tagMatchMode

  const unknownTokens: string[] = []
  let sawAnyInlineFilter = false

  if (rawQuery) {
    const tokens = rawQuery
      .split(/[\s,，、;；]+/)
      .map((t) => t.trim())
      .filter(Boolean)

    for (const token of tokens) {
      const lower = token.toLowerCase()

      if (SOURCE_ALIASES[lower]) {
        source = SOURCE_ALIASES[lower]
        sawAnyInlineFilter = true
        continue
      }

      if (LUOGU_DIFF_ALIASES[lower] !== undefined) {
        const lvl = LUOGU_DIFF_ALIASES[lower]
        luoguDifficultyMin = lvl
        luoguDifficultyMax = lvl
        if (!request.source) source = 'luogu'
        sawAnyInlineFilter = true
        continue
      }

      const range = parseNumericRangeToken(token)
      if (range) {
        if (range.max <= 7 && range.min >= 1) {
          luoguDifficultyMin = range.min
          luoguDifficultyMax = range.max
        } else {
          ratingMin = range.min
          ratingMax = range.max
        }
        sawAnyInlineFilter = true
        continue
      }

      if (isKnownAlgorithmTag(token)) {
        tags.push(token)
        sawAnyInlineFilter = true
        continue
      }

      unknownTokens.push(token)
    }
  }

  tags = [...new Set(tags)]

  let resolvedMode: 'oj-tag' | 'ai-nl'
  if (request.mode === 'ai-nl') {
    resolvedMode = 'ai-nl'
  } else if (request.mode === 'oj-tag') {
    resolvedMode = 'oj-tag'
    // In forced OJ tag mode, treat unknown short words as extra raw tags
    if (unknownTokens.length > 0) {
      tags = [...new Set([...tags, ...unknownTokens])]
    }
  } else {
    // Auto-routing:
    // - Empty query -> OJ tag search using group defaults
    // - All tokens recognized as source/range/known tags -> OJ tag search
    // - Explicit flags with no natural prose -> OJ tag search
    // - Natural language description (unrecognized words/sentence) -> AI NL search!
    if (!rawQuery) {
      resolvedMode = 'oj-tag'
    } else if (unknownTokens.length === 0 && sawAnyInlineFilter) {
      resolvedMode = 'oj-tag'
    } else if (hasExplicitStructuredFlags && unknownTokens.length === 0) {
      resolvedMode = 'oj-tag'
    } else {
      resolvedMode = 'ai-nl'
    }
  }

  // If OJ search has no explicit/inline tags and user provided empty query, inherit group's default tags
  if (resolvedMode === 'oj-tag' && tags.length === 0 && !rawQuery && !hasExplicitStructuredFlags) {
    tags = [...fallbackConfig.tags]
  }

  const queryLabel =
    resolvedMode === 'ai-nl'
      ? rawQuery || fallbackConfig.aiRequirement
      : [
          `题库 ${source}`,
          tags.length > 0 ? `标签 ${tags.join('、')}` : '不限标签',
          source === 'luogu'
            ? `洛谷难度 ${luoguDifficultyMin}~${luoguDifficultyMax}`
            : `难度 ${ratingMin}~${ratingMax}`,
        ].join(' | ')

  return {
    resolvedMode,
    source,
    tags,
    tagMatchMode,
    ratingMin,
    ratingMax,
    luoguDifficultyMin,
    luoguDifficultyMax,
    naturalQuery: rawQuery || fallbackConfig.aiRequirement,
    queryLabel,
  }
}

/**
 * Orchestrates:
 * 1) Daily problem generation (`oj-search` or `ai-generate`), with complete AI statement summarization
 * 2) Ad-hoc random problem recommendation (`oj-tag` or `ai-nl` natural language search)
 */
export class DailyProblemEngine {
  constructor(
    private readonly problemService: OjProblemService,
    private readonly aiClient: AcmAiClient,
    private readonly summarizer: ProblemSummarizer,
    private readonly logger?: PluginLogger,
  ) {}

  private async enrichAndSummarizeProblem(
    picked: OjProblem,
    options: { includeBrief: boolean; useAiSummary: boolean; maxStatementChars?: number },
  ): Promise<{ problem: OjProblem; summary?: string; summarySource?: 'ai' | 'fallback' }> {
    let finalProblem = picked
    if (!options.includeBrief) {
      return { problem: finalProblem }
    }

    if (!finalProblem.statement) {
      try {
        const enriched = await this.problemService.fetchProblemByRef(
          picked.url || picked.problemId,
          { fetchStatement: true },
        )
        finalProblem = {
          ...picked,
          statement: enriched.statement,
          tags: picked.tags.length > 0 ? picked.tags : enriched.tags,
        }
      } catch (err) {
        this.logger?.debug(`题面拉取跳过 (${picked.problemId}): ${formatErrorMessage(err)}`)
      }
    }

    const summarized = await this.summarizer.summarize(finalProblem, {
      useAi: options.useAiSummary,
      maxStatementChars: options.maxStatementChars,
    })

    return {
      problem: finalProblem,
      summary: summarized?.summary,
      summarySource: summarized?.source,
    }
  }

  /** Generates a daily problem candidate for a group (caller pins it per push-to-push cycle). */
  async generateForGroup(
    dailyConfig: GroupDailyProblemConfig,
    recentHistory: DailyProblemRecord[],
    options: {
      modeOverride?: DailyProblemMode
      extraExcludeKeys?: string[]
      extraExcludeLabels?: string[]
      useAiSummary?: boolean
      hideTags?: boolean
      maxStatementChars?: number
      timeZone?: string
      nowMs?: number
      cycle?: DailyPushCycle
    } = {},
  ): Promise<DailyProblemRecord> {
    const nowMs = options.nowMs ?? Date.now()
    const timeZone = options.timeZone ?? 'Asia/Shanghai'
    const cycle = options.cycle ?? getDailyPushCycle(nowMs, dailyConfig.pushTime, timeZone)
    const dateKey = cycle.dateKey
    const mode = options.modeOverride ?? dailyConfig.mode
    const useAiSummary = options.useAiSummary ?? true
    const hideTags = options.hideTags ?? dailyConfig.hideTags ?? false

    if (mode === 'ai-generate') {
      const generated = await generateDailyProblemWithAi(
        this.aiClient,
        this.problemService,
        dailyConfig,
        recentHistory,
        {
          summarizer: this.summarizer,
          useAiSummary,
          hideTags,
          maxStatementChars: options.maxStatementChars,
          excludeLabels: options.extraExcludeLabels,
          logger: this.logger,
        },
      )
      return {
        dateKey,
        cycleKey: cycle.cycleKey,
        cycleStartAtMs: cycle.startAtMs,
        nextPushAtMs: cycle.nextPushAtMs,
        pushTime: cycle.pushTime,
        pushedAtMs: nowMs,
        mode: 'ai-generate',
        problem: generated.problem,
        aiReason: generated.aiReason,
        aiSummary: generated.aiSummary,
        summarySource: generated.summarySource,
        verified: generated.verified,
        usedBackend: generated.usedBackend,
      }
    }

    // Mode: `oj-search`
    const excludeKeys = [
      ...recentHistory.map((r) => r.problem.key),
      ...(options.extraExcludeKeys ?? []),
    ]
    const picked = await this.problemService.searchRandomProblem({
      source: dailyConfig.source,
      tags: dailyConfig.tags,
      tagMatchMode: dailyConfig.tagMatchMode,
      ratingMin: dailyConfig.ratingMin,
      ratingMax: dailyConfig.ratingMax,
      luoguDifficultyMin: dailyConfig.luoguDifficultyMin,
      luoguDifficultyMax: dailyConfig.luoguDifficultyMax,
      excludeKeys,
    })

    if (!picked) {
      throw new Error(
        `在 ${dailyConfig.source} 题库中未找到满足条件的题目（标签：${dailyConfig.tags.join('、') || '不限'}，难度：${dailyConfig.ratingMin}~${dailyConfig.ratingMax} / 洛谷 ${dailyConfig.luoguDifficultyMin}~${dailyConfig.luoguDifficultyMax}），请适当放宽筛选条件。`,
      )
    }

    const enriched = await this.enrichAndSummarizeProblem(picked, {
      includeBrief: dailyConfig.includeBrief,
      useAiSummary,
      maxStatementChars: options.maxStatementChars,
    })

    return {
      dateKey,
      cycleKey: cycle.cycleKey,
      cycleStartAtMs: cycle.startAtMs,
      nextPushAtMs: cycle.nextPushAtMs,
      pushTime: cycle.pushTime,
      pushedAtMs: nowMs,
      mode: 'oj-search',
      problem: enriched.problem,
      ...(enriched.summary ? { aiSummary: enriched.summary } : {}),
      ...(enriched.summarySource ? { summarySource: enriched.summarySource } : {}),
      verified: true,
    }
  }

  /** Picks an ad-hoc random problem supporting both OJ tag search and AI natural-language search. */
  async pickRandomProblem(
    request: RandomPickRequest,
    fallbackConfig: GroupDailyProblemConfig,
    options: {
      excludeKeys?: string[]
      excludeLabels?: string[]
      useAiSummary?: boolean
      hideTags?: boolean
      maxStatementChars?: number
      nowMs?: number
    } = {},
  ): Promise<RandomPickRecord> {
    const nowMs = options.nowMs ?? Date.now()
    const includeBrief = request.includeBrief ?? fallbackConfig.includeBrief
    const useAiSummary = options.useAiSummary ?? true
    const hideTags = options.hideTags ?? request.hideTags ?? fallbackConfig.hideTags ?? false
    const intent = resolveRandomPickIntent(request, fallbackConfig)

    if (intent.resolvedMode === 'ai-nl') {
      const generated = await recommendProblemByNaturalLanguage(
        this.aiClient,
        this.problemService,
        intent.naturalQuery,
        {
          sourceHint: request.source,
          excludeLabels: options.excludeLabels,
          includeBrief,
          useAiSummary,
          hideTags,
          summarizer: this.summarizer,
          maxStatementChars: options.maxStatementChars,
          logger: this.logger,
        },
      )
      return {
        pickedAtMs: nowMs,
        mode: 'ai-nl',
        queryLabel: intent.queryLabel,
        problem: generated.problem,
        aiReason: generated.aiReason,
        aiSummary: generated.aiSummary,
        summarySource: generated.summarySource,
        verified: generated.verified,
        usedBackend: generated.usedBackend,
      }
    }

    const picked = await this.problemService.searchRandomProblem({
      source: intent.source,
      tags: intent.tags,
      tagMatchMode: intent.tagMatchMode,
      ratingMin: intent.ratingMin,
      ratingMax: intent.ratingMax,
      luoguDifficultyMin: intent.luoguDifficultyMin,
      luoguDifficultyMax: intent.luoguDifficultyMax,
      excludeKeys: options.excludeKeys ?? [],
    })

    if (!picked) {
      throw new Error(
        `在 ${intent.source} 题库中未找到满足条件的题目（${intent.queryLabel}），可放宽难度/标签或改用「随机推题 --ai <自然语言描述>」。`,
      )
    }

    const enriched = await this.enrichAndSummarizeProblem(picked, {
      includeBrief,
      useAiSummary,
      maxStatementChars: options.maxStatementChars,
    })

    return {
      pickedAtMs: nowMs,
      mode: 'oj-tag',
      queryLabel: intent.queryLabel,
      problem: enriched.problem,
      ...(enriched.summary ? { aiSummary: enriched.summary } : {}),
      ...(enriched.summarySource ? { summarySource: enriched.summarySource } : {}),
      verified: true,
    }
  }

  /** Formats the active push-cycle daily problem message for QQ groups. */
  formatDailyProblemMessage(
    record: DailyProblemRecord,
    dailyConfig?: GroupDailyProblemConfig,
    options: { isCachedToday?: boolean; hideTags?: boolean; timeZone?: string } = {},
  ): string {
    const p = record.problem
    const hideTags = options.hideTags ?? dailyConfig?.hideTags ?? false
    const modeBadge =
      record.mode === 'ai-generate'
        ? `🤖 AI 定制出题${record.verified ? '（已核验原题）' : ''}`
        : `📚 OJ 题库随机（${p.platform.toUpperCase()}）`
    const cycleLabel =
      typeof record.cycleStartAtMs === 'number' &&
      typeof record.nextPushAtMs === 'number' &&
      record.nextPushAtMs > record.cycleStartAtMs
        ? formatDailyCycleRange(
            record.cycleStartAtMs,
            record.nextPushAtMs,
            options.timeZone ?? 'Asia/Shanghai',
          )
        : record.dateKey
    const fixedSuffix = options.isCachedToday ? ' · 当前周期固定' : ''

    const lines: string[] = [
      `🎯 每日一题（${cycleLabel}${fixedSuffix}）`,
      `方式：${modeBadge}`,
      `题目：${p.problemId} - ${p.title}`,
    ]

    const metaParts: string[] = []
    if (p.difficultyLabel) metaParts.push(`难度：${p.difficultyLabel}`)
    else if (p.rating) metaParts.push(`难度分：${p.rating}`)
    if (p.solvedCount) metaParts.push(`通过人数：${p.solvedCount}`)
    if (metaParts.length > 0) lines.push(metaParts.join(' | '))

    if (!hideTags) {
      if (p.tags.length > 0) {
        lines.push(`标签：${p.tags.slice(0, 8).join('、')}`)
      } else if (dailyConfig?.tags.length && record.mode === 'oj-search') {
        lines.push(`筛选标签：${dailyConfig.tags.join('、')}`)
      }
    }

    if (record.aiReason) {
      lines.push(`✨ 推荐理由：${record.aiReason}`)
    }

    const summary = record.aiSummary || p.statementSummary
    if (summary) {
      const label = record.summarySource === 'ai' || p.summarySource === 'ai'
        ? '📄 题意简述（AI 总结）：'
        : '📄 题意简述：'
      lines.push(`${label}\n${summary}`)
    }
    if (p.url) {
      lines.push(`🔗 原题链接：${p.url}`)
    }

    lines.push('💬 发送「选题 每日一题」再发送「交做法 <你的思路>」可让 AI 判定做法；想另刷随机题请用「随机推题」。')
    return lines.join('\n')
  }

  /** Formats an ad-hoc random recommended problem message for QQ groups. */
  formatRandomPickMessage(
    record: RandomPickRecord,
    dailyConfig?: GroupDailyProblemConfig,
    options: { hideTags?: boolean } = {},
  ): string {
    const p = record.problem
    const hideTags = options.hideTags ?? dailyConfig?.hideTags ?? false
    const modeBadge =
      record.mode === 'ai-nl'
        ? `🤖 AI 自然语言找题${record.verified ? '（已核验原题）' : ''}`
        : `📚 OJ 标签随机推题（${p.platform.toUpperCase()}）`
    const displayQueryLabel =
      hideTags && record.mode === 'oj-tag'
        ? record.queryLabel
            .split(' | ')
            .filter((part) => !part.startsWith('标签 '))
            .join(' | ')
        : record.queryLabel

    const lines: string[] = [
      `🎲 随机推题`,
      `方式：${modeBadge}`,
      `条件：${displayQueryLabel}`,
      `题目：${p.problemId} - ${p.title}`,
    ]

    const metaParts: string[] = []
    if (p.difficultyLabel) metaParts.push(`难度：${p.difficultyLabel}`)
    else if (p.rating) metaParts.push(`难度分：${p.rating}`)
    if (p.solvedCount) metaParts.push(`通过人数：${p.solvedCount}`)
    if (metaParts.length > 0) lines.push(metaParts.join(' | '))

    if (!hideTags && p.tags.length > 0) {
      lines.push(`标签：${p.tags.slice(0, 8).join('、')}`)
    }
    if (record.aiReason) {
      lines.push(`✨ 推荐理由：${record.aiReason}`)
    }

    const summary = record.aiSummary || p.statementSummary
    if (summary) {
      const label = record.summarySource === 'ai' || p.summarySource === 'ai'
        ? '📄 题意简述（AI 总结）：'
        : '📄 题意简述：'
      lines.push(`${label}\n${summary}`)
    }
    if (p.url) {
      lines.push(`🔗 原题链接：${p.url}`)
    }

    lines.push('💬 发送「选题 随机题」或「选题 ' + p.problemId + '」再发送「交做法 <思路>」即可让 AI 判定！')
    return lines.join('\n')
  }
}
