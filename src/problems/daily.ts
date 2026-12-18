import type {
  DailyProblemMode,
  DailyProblemRecord,
  GroupDailyProblemConfig,
  PluginLogger,
} from '../types.js'
import { formatErrorMessage } from '../utils/text.js'
import { getZonedDateParts } from '../utils/time.js'
import type { AcmAiClient } from '../ai/client.js'
import { generateDailyProblemWithAi } from '../ai/problem-generator.js'
import type { OjProblemService } from './fetcher.js'

/**
 * Orchestrates daily problem generation via either:
 * 1) `oj-search`: searching online OJ problem banks by tag & difficulty and picking randomly
 * 2) `ai-generate`: asking the attached AI plugin (`ctx.ai` / OpenAI) to pick/create a problem
 */
export class DailyProblemEngine {
  constructor(
    private readonly problemService: OjProblemService,
    private readonly aiClient: AcmAiClient,
    private readonly logger?: PluginLogger,
  ) {}

  async generateForGroup(
    dailyConfig: GroupDailyProblemConfig,
    recentHistory: DailyProblemRecord[],
    options: {
      modeOverride?: DailyProblemMode
      timeZone?: string
      nowMs?: number
    } = {},
  ): Promise<DailyProblemRecord> {
    const nowMs = options.nowMs ?? Date.now()
    const dateKey = getZonedDateParts(nowMs, options.timeZone ?? 'Asia/Shanghai').dateKey
    const mode = options.modeOverride ?? dailyConfig.mode

    if (mode === 'ai-generate') {
      const generated = await generateDailyProblemWithAi(
        this.aiClient,
        this.problemService,
        dailyConfig,
        recentHistory,
        this.logger,
      )
      return {
        dateKey,
        pushedAtMs: nowMs,
        mode: 'ai-generate',
        problem: generated.problem,
        aiReason: generated.aiReason,
        aiSummary: generated.aiSummary,
        verified: generated.verified,
        usedBackend: generated.usedBackend,
      }
    }

    // Mode: `oj-search`
    const excludeKeys = recentHistory.map((r) => r.problem.key)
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

    let finalProblem = picked
    let brief: string | undefined
    if (dailyConfig.includeBrief) {
      try {
        const enriched = await this.problemService.fetchProblemByRef(picked.url || picked.problemId, {
          fetchStatement: true,
        })
        finalProblem = {
          ...picked,
          statement: enriched.statement,
          tags: picked.tags.length > 0 ? picked.tags : enriched.tags,
        }
        brief = this.problemService.buildShortBrief(finalProblem)
      } catch (err) {
        this.logger?.debug(`每日一题摘要拉取跳过 (${picked.problemId}): ${formatErrorMessage(err)}`)
      }
    }

    return {
      dateKey,
      pushedAtMs: nowMs,
      mode: 'oj-search',
      problem: finalProblem,
      ...(brief ? { aiSummary: brief } : {}),
      verified: true,
    }
  }

  /** Formats a daily problem push message for QQ groups. */
  formatDailyProblemMessage(record: DailyProblemRecord, dailyConfig?: GroupDailyProblemConfig): string {
    const p = record.problem
    const modeBadge =
      record.mode === 'ai-generate'
        ? `🤖 AI 定制出题${record.verified ? '（已核验原题）' : ''}`
        : `📚 OJ 题库随机（${p.platform.toUpperCase()}）`

    const lines: string[] = [
      `🎯 今日每日一题（${record.dateKey}）`,
      `方式：${modeBadge}`,
      `题目：${p.problemId} - ${p.title}`,
    ]

    const metaParts: string[] = []
    if (p.difficultyLabel) metaParts.push(`难度：${p.difficultyLabel}`)
    else if (p.rating) metaParts.push(`难度分：${p.rating}`)
    if (p.solvedCount) metaParts.push(`通过人数：${p.solvedCount}`)
    if (metaParts.length > 0) lines.push(metaParts.join(' | '))

    if (p.tags.length > 0) {
      lines.push(`标签：${p.tags.slice(0, 8).join('、')}`)
    } else if (dailyConfig?.tags.length && record.mode === 'oj-search') {
      lines.push(`筛选标签：${dailyConfig.tags.join('、')}`)
    }

    if (record.aiReason) {
      lines.push(`✨ 推荐理由：${record.aiReason}`)
    }
    if (record.aiSummary) {
      lines.push(`📄 题意概览：${record.aiSummary}`)
    }
    if (p.url) {
      lines.push(`🔗 原题链接：${p.url}`)
    }

    lines.push('💬 发送「选题 每日一题」再发送「交做法 <你的思路>」，即可让 AI 判定做法是否正确！')
    return lines.join('\n')
  }
}
