import type {
  DailyProblemRecord,
  GroupDailyProblemConfig,
  OjPlatform,
  OjProblem,
  PluginLogger,
} from '../types.js'
import { extractJsonObject, formatErrorMessage, truncateText } from '../utils/text.js'
import type { OjProblemService } from '../problems/fetcher.js'
import type { AcmAiClient } from './client.js'

const AI_DAILY_SYSTEM_PROMPT = `你是一位经验丰富的 ACM/ICPC 教练。请根据群组的要求推荐一道高质量的算法竞赛每日一题（优先真实存在于 Codeforces / AtCoder / 洛谷 的经典题目；若要求明确指出原创或自定义题也可以给出清晰题面）。

请严格只输出一个 JSON 对象，不要包含额外解释：
{
  "platform": "codeforces" | "atcoder" | "luogu" | "custom",
  "problemId": "精确题号，如 CF1900C、P1048、abc300_d（原创题可写 AI-DAILY）",
  "title": "题目标题",
  "url": "题目链接（如 https://codeforces.com/problemset/problem/1900/C 或 https://www.luogu.com.cn/problem/P1048）",
  "rating": 1700,
  "difficultyLabel": "如 CF 1700 / 提高+/省选- / ABC E",
  "tags": ["dp", "trees"],
  "reason": "1~2 句推荐理由与训练价值（严禁剧透核心做法或转移方程）",
  "summary": "2~4 句简明题意概括（不要包含解法）"
}

要求：
1. 务必避开下方列出的“近期已推送题目”。
2. 优先挑选你确信题号和标题真实存在的经典题目。
3. 严禁在 reason 或 summary 中直接剧透做法、关键结论或状态设计。`

interface RawAiProblemJson {
  platform?: string
  problemId?: string
  title?: string
  url?: string
  rating?: number
  difficultyLabel?: string
  tags?: unknown[]
  reason?: string
  summary?: string
}

export interface AiGeneratedProblemOutput {
  problem: OjProblem
  aiReason?: string
  aiSummary?: string
  verified: boolean
  usedBackend: string
}

function normalizePlatform(raw: unknown): OjPlatform {
  const s = String(raw ?? '').toLowerCase().trim()
  if (s === 'codeforces' || s === 'cf') return 'codeforces'
  if (s === 'atcoder' || s === 'at') return 'atcoder'
  if (s === 'luogu' || s === '洛谷') return 'luogu'
  return 'custom'
}

/**
 * Generates a daily problem via the AI plugin according to group requirements,
 * and cross-verifies/enriches real OJ metadata when a CF / AtCoder / Luogu ID is returned.
 */
export async function generateDailyProblemWithAi(
  aiClient: AcmAiClient,
  problemService: OjProblemService,
  dailyConfig: GroupDailyProblemConfig,
  recentHistory: DailyProblemRecord[],
  logger?: PluginLogger,
): Promise<AiGeneratedProblemOutput> {
  const recentList = recentHistory
    .slice(0, 25)
    .map((r) => `${r.problem.problemId} (${r.problem.title})`)

  const userLines: string[] = [
    `出题要求：${dailyConfig.aiRequirement}`,
  ]
  if (dailyConfig.tags.length > 0) {
    userLines.push(`参考标签偏好：${dailyConfig.tags.join('、')}`)
  }
  if (dailyConfig.source !== 'any') {
    userLines.push(`参考平台偏好：${dailyConfig.source}`)
  }
  userLines.push(
    `参考难度区间：CF/AtCoder ${dailyConfig.ratingMin}~${dailyConfig.ratingMax}，洛谷难度 ${dailyConfig.luoguDifficultyMin}~${dailyConfig.luoguDifficultyMax}`,
  )
  if (recentList.length > 0) {
    userLines.push(`近期已推送题目（请勿重复）：${recentList.join('；')}`)
  }

  const completion = await aiClient.complete(
    [
      { role: 'system', content: AI_DAILY_SYSTEM_PROMPT },
      { role: 'user', content: userLines.join('\n') },
    ],
    { temperature: 0.7, maxTokens: 1200 },
  )

  const parsed = extractJsonObject<RawAiProblemJson>(completion.text)
  if (!parsed || (!parsed.problemId && !parsed.title)) {
    throw new Error('AI 插件返回的每日一题内容格式无法解析为题目 JSON')
  }

  const aiReason =
    typeof parsed.reason === 'string' && parsed.reason.trim()
      ? truncateText(parsed.reason.trim(), 300)
      : undefined
  const aiSummary =
    typeof parsed.summary === 'string' && parsed.summary.trim()
      ? truncateText(parsed.summary.trim(), 500)
      : undefined

  // Cross-verify against live OJ when AI gives a CF / AtCoder / Luogu reference
  const refCandidate =
    (typeof parsed.url === 'string' && /^https?:\/\//i.test(parsed.url) && parsed.url.trim()) ||
    (typeof parsed.problemId === 'string' && parsed.problemId.trim()) ||
    ''

  const declaredPlatform = normalizePlatform(parsed.platform)
  if (refCandidate && declaredPlatform !== 'custom') {
    try {
      const realProblem = await problemService.fetchProblemByRef(refCandidate, {
        fetchStatement: dailyConfig.includeBrief,
      })
      return {
        problem: realProblem,
        aiReason,
        aiSummary: aiSummary ?? problemService.buildShortBrief(realProblem),
        verified: true,
        usedBackend: completion.backendLabel,
      }
    } catch (err) {
      logger?.debug(
        `AI 推荐题号在线核验未命中 (${refCandidate})，使用 AI 返回信息：${formatErrorMessage(err)}`,
      )
    }
  }

  const problemId = (parsed.problemId ?? 'AI-DAILY').trim()
  const title = (parsed.title ?? problemId).trim()
  const url =
    typeof parsed.url === 'string' && /^https?:\/\//i.test(parsed.url.trim())
      ? parsed.url.trim()
      : ''
  const tags = Array.isArray(parsed.tags)
    ? [...new Set(parsed.tags.map((t) => String(t ?? '').trim()).filter(Boolean))].slice(0, 10)
    : []

  const fallbackProblem: OjProblem = {
    key: `${declaredPlatform}:${problemId.toLowerCase()}`,
    platform: declaredPlatform,
    problemId,
    title,
    url,
    ...(typeof parsed.rating === 'number' && Number.isFinite(parsed.rating)
      ? { rating: Math.round(parsed.rating) }
      : {}),
    ...(typeof parsed.difficultyLabel === 'string' && parsed.difficultyLabel.trim()
      ? { difficultyLabel: parsed.difficultyLabel.trim() }
      : {}),
    tags,
    ...(aiSummary
      ? {
          statement: {
            title,
            description: aiSummary,
            samples: [],
            sourceLabel: 'AI Recommendation',
          },
        }
      : {}),
  }

  return {
    problem: fallbackProblem,
    aiReason,
    aiSummary,
    verified: false,
    usedBackend: completion.backendLabel,
  }
}
