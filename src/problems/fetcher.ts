import type { PluginConfig } from '../config.js'
import type {
  DailyProblemSource,
  OjPlatform,
  OjProblem,
  PluginLogger,
  ProblemSample,
  ProblemStatement,
  TagMatchMode,
} from '../types.js'
import { SingleflightMap } from '../utils/concurrency.js'
import {
  CUSTOM_OJ_MAX_HTTP_BYTES,
  type AcmHttpClient,
} from '../utils/http.js'
import { decodeHtmlEntities, formatErrorMessage, stripHtmlToText, truncateText } from '../utils/text.js'
import { expandToLuoguTagKeywords, getLuoguDifficultyLabel, normalizeToCfTag } from './tags.js'

const CF_PROBLEMSET_URL = 'https://codeforces.com/api/problemset.problems'
const LUOGU_TAGS_URL = 'https://www.luogu.com.cn/_lfe/tags'
const LUOGU_PROBLEM_LIST_URL = 'https://www.luogu.com.cn/problem/list'
const LUOGU_PROBLEM_SHOW_BASE = 'https://www.luogu.com.cn/problem/'
const KENKOOOO_PROBLEMS_URL = 'https://kenkoooo.com/atcoder/resources/problems.json'
const KENKOOOO_MODELS_URL = 'https://kenkoooo.com/atcoder/resources/problem-models.json'

const CF_CACHE_TTL_MS = 30 * 60 * 1000
const LUOGU_TAGS_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const ATCODER_CACHE_TTL_MS = 60 * 60 * 1000

const LUOGU_HEADERS = { 'x-lentille-request': 'content-only' }

export type ParsedProblemReference =
  | { platform: 'codeforces'; contestId: number; index: string; isGym?: boolean }
  | { platform: 'atcoder'; contestId: string; problemId: string }
  | { platform: 'luogu'; pid: string }
  | { platform: 'custom'; url: string }

/**
 * Parses a problem ID or OJ URL into a normalized reference.
 * Supports Codeforces, AtCoder, Luogu (including Luogu CF/AT mirrors), and arbitrary HTTP(S) URLs.
 */
export function parseProblemReference(rawInput: string): ParsedProblemReference | null {
  const input = rawInput.trim()
  if (!input) return null

  // 1. Codeforces URL
  const cfUrl =
    /^https?:\/\/(?:www\.)?codeforces\.com\/(?:problemset\/problem\/(\d+)\/([A-Za-z]\d?)|(contest|gym)\/(\d+)\/problem\/([A-Za-z]\d?))/i.exec(
      input,
    )
  if (cfUrl) {
    if (cfUrl[1] && cfUrl[2]) {
      return {
        platform: 'codeforces',
        contestId: Number(cfUrl[1]),
        index: cfUrl[2].toUpperCase(),
      }
    }
    if (cfUrl[4] && cfUrl[5]) {
      return {
        platform: 'codeforces',
        contestId: Number(cfUrl[4]),
        index: cfUrl[5].toUpperCase(),
        isGym: cfUrl[3]?.toLowerCase() === 'gym',
      }
    }
  }

  // 2. AtCoder URL
  const atUrl =
    /^https?:\/\/(?:www\.)?atcoder\.jp\/contests\/([a-zA-Z0-9_-]+)\/tasks\/([a-zA-Z0-9_-]+)/i.exec(
      input,
    )
  if (atUrl) {
    return {
      platform: 'atcoder',
      contestId: atUrl[1].toLowerCase(),
      problemId: atUrl[2].toLowerCase(),
    }
  }

  // 3. Luogu URL (also unpacks CF / AT mirrored PIDs)
  const lgUrl = /^https?:\/\/(?:www\.)?luogu\.com\.cn\/problem\/([A-Za-z0-9_-]+)/i.exec(input)
  if (lgUrl) {
    return parseProblemReference(lgUrl[1])
  }

  // 4. Generic URL
  if (/^https?:\/\//i.test(input)) {
    return { platform: 'custom', url: input }
  }

  // 5. Shorthand Codeforces ID: CF1900C, CF 1900 C, 1900C, 1900/C
  const cfShort = /^(?:cf\s*[-_:]?\s*)?(\d{1,5})\s*\/?\s*([A-Za-z]\d?)$/i.exec(input)
  if (cfShort) {
    return {
      platform: 'codeforces',
      contestId: Number(cfShort[1]),
      index: cfShort[2].toUpperCase(),
    }
  }

  // 6. Shorthand AtCoder ID: AT_abc300_d, abc300_d, abc300d, arc160_a, agc060_b
  const atWithUnderscore = /^(?:at[_:-]?)?([a-z]+\d+)[_-]([a-z0-9]+)$/i.exec(input)
  if (atWithUnderscore) {
    const contestId = atWithUnderscore[1].toLowerCase()
    const suffix = atWithUnderscore[2].toLowerCase()
    return {
      platform: 'atcoder',
      contestId,
      problemId: `${contestId}_${suffix}`,
    }
  }
  const atCompact = /^(?:at[_:-]?)?((?:abc|arc|agc|ahc)\d{3,4})([a-z]\d?)$/i.exec(input)
  if (atCompact) {
    const contestId = atCompact[1].toLowerCase()
    const suffix = atCompact[2].toLowerCase()
    return {
      platform: 'atcoder',
      contestId,
      problemId: `${contestId}_${suffix}`,
    }
  }

  // 7. Luogu PID: P1001, B2001, U12345, T12345, SP1, UVA100
  const lgShort = /^((?:P|B|U|T)\d{3,7}|(?:SP|UVA)\d{1,7})$/i.exec(input)
  if (lgShort) {
    return {
      platform: 'luogu',
      pid: lgShort[1].toUpperCase(),
    }
  }

  return null
}

interface CfProblemRow {
  contestId?: number
  index?: string
  name?: string
  rating?: number
  tags?: string[]
}

interface CfProblemStatRow {
  contestId?: number
  index?: string
  solvedCount?: number
}

interface CfProblemsetResponse {
  status: string
  result?: {
    problems?: CfProblemRow[]
    problemStatistics?: CfProblemStatRow[]
  }
}

interface LuoguTagRow {
  id: number
  name: string
  type?: number
}

interface LuoguProblemContentBlock {
  name?: string
  background?: string | null
  description?: string | null
  formatI?: string | null
  formatO?: string | null
  hint?: string | null
  locale?: string
}

interface LuoguProblemShowResponse {
  data?: {
    problem?: {
      pid?: string
      type?: string
      name?: string
      difficulty?: number
      tags?: number[]
      totalAccepted?: number
      contenu?: LuoguProblemContentBlock | null
      content?: LuoguProblemContentBlock | null
      samples?: Array<[string, string]>
      limits?: {
        time?: number[]
        memory?: number[]
      }
      vjudge?: {
        id?: string
        link?: string
      }
    }
  }
}

interface LuoguProblemListResponse {
  data?: {
    problems?: {
      count?: number
      perPage?: number
      result?: Array<{
        pid: string
        type?: string
        name: string
        difficulty?: number
        tags?: number[]
        totalAccepted?: number
      }>
    }
  }
}

interface KenkooooProblemRow {
  id: string
  contest_id: string
  problem_index?: string
  name?: string
  title?: string
}

interface KenkooooModelRow {
  difficulty?: number
}

export interface OjSearchFilter {
  source: DailyProblemSource
  tags: string[]
  tagMatchMode: TagMatchMode
  ratingMin: number
  ratingMax: number
  luoguDifficultyMin: number
  luoguDifficultyMax: number
  excludeKeys?: string[]
}

/** Converts Kenkoooo's raw IRT difficulty into standard positive AtCoder rating display. */
export function normalizeAtCoderDifficulty(rawDifficulty: number): number {
  if (!Number.isFinite(rawDifficulty)) return 0
  if (rawDifficulty >= 400) return Math.round(rawDifficulty)
  return Math.round(400 / Math.exp((400 - rawDifficulty) / 400))
}

/** Parses Codeforces problem statement HTML into a structured `ProblemStatement`. */
export function parseCodeforcesStatementHtml(html: string): ProblemStatement | null {
  const start = html.indexOf('class="problem-statement"')
  if (start < 0) return null
  const slice = html.slice(start, start + 35000)

  const titleMatch = /class="title"[^>]*>([\s\S]*?)<\/div>/i.exec(slice)
  const tlMatch = /class="time-limit"[^>]*>[\s\S]*?<\/div>([\s\S]*?)<\/div>/i.exec(slice)
  const mlMatch = /class="memory-limit"[^>]*>[\s\S]*?<\/div>([\s\S]*?)<\/div>/i.exec(slice)
  const inputMatch = /class="input-specification"[^>]*>([\s\S]*?)<\/div>\s*<div class="output-specification"/i.exec(
    slice,
  )
  const outputMatch = /class="output-specification"[^>]*>([\s\S]*?)<\/div>\s*<div class="sample-tests"/i.exec(
    slice,
  )
  const noteMatch = /class="note"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/i.exec(slice)

  const samples: ProblemSample[] = []
  const sampleInputs = [...slice.matchAll(/class="input"[^>]*>[\s\S]*?<pre[^>]*>([\s\S]*?)<\/pre>/gi)]
  const sampleOutputs = [...slice.matchAll(/class="output"[^>]*>[\s\S]*?<pre[^>]*>([\s\S]*?)<\/pre>/gi)]
  const sampleCount = Math.min(sampleInputs.length, sampleOutputs.length, 4)
  for (let i = 0; i < sampleCount; i++) {
    samples.push({
      input: stripHtmlToText(sampleInputs[i][1]),
      output: stripHtmlToText(sampleOutputs[i][1]),
    })
  }

  // Extract main description between header and input-specification
  const headerEnd = slice.indexOf('class="output-file"')
  const inputStart = slice.indexOf('class="input-specification"')
  let descHtml = ''
  if (headerEnd >= 0 && inputStart > headerEnd) {
    descHtml = slice.slice(headerEnd, inputStart)
  } else if (inputStart > 0) {
    descHtml = slice.slice(0, inputStart)
  } else {
    descHtml = slice.slice(0, 8000)
  }

  const description = stripHtmlToText(descHtml)
  if (!description) return null

  return {
    title: titleMatch ? stripHtmlToText(titleMatch[1]) : 'Codeforces Problem',
    ...(tlMatch ? { timeLimit: stripHtmlToText(tlMatch[1]) } : {}),
    ...(mlMatch ? { memoryLimit: stripHtmlToText(mlMatch[1]) } : {}),
    description,
    ...(inputMatch ? { inputFormat: stripHtmlToText(inputMatch[1]) } : {}),
    ...(outputMatch ? { outputFormat: stripHtmlToText(outputMatch[1]) } : {}),
    samples,
    ...(noteMatch ? { hint: stripHtmlToText(noteMatch[1]) } : {}),
    sourceLabel: 'Codeforces',
    language: 'en',
  }
}

/** Parses an AtCoder task page HTML into a structured `ProblemStatement`. */
export function parseAtCoderStatementHtml(html: string): ProblemStatement | null {
  const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(html)
  const tlMatch = /Time Limit:\s*([^<\n/]+)/i.exec(html)
  const mlMatch = /Memory Limit:\s*([^<\n/]+)/i.exec(html)

  // Prefer English section `<span class="lang-en">` when present
  let statementHtml = ''
  const langEnIdx = html.indexOf('class="lang-en"')
  if (langEnIdx >= 0) {
    const endMarker = html.indexOf('</span>\n</span>', langEnIdx)
    statementHtml = html.slice(langEnIdx, endMarker > langEnIdx ? endMarker : langEnIdx + 25000)
  } else {
    const taskIdx = html.indexOf('id="task-statement"')
    if (taskIdx < 0) return null
    statementHtml = html.slice(taskIdx, taskIdx + 25000)
  }

  const sections = [...statementHtml.matchAll(/<section\b[^>]*>([\s\S]*?)<\/section>/gi)].map((m) =>
    stripHtmlToText(m[1]),
  )

  const samples: ProblemSample[] = []
  let descriptionParts: string[] = []
  let inputFormat: string | undefined
  let outputFormat: string | undefined

  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i]
    if (/^(?:Problem Statement|Constraints|問題文|制約)/i.test(sec)) {
      descriptionParts.push(sec)
    } else if (/^(?:Input|入力)/i.test(sec) && !/^Sample/i.test(sec)) {
      inputFormat = sec
    } else if (/^(?:Output|出力)/i.test(sec) && !/^Sample/i.test(sec)) {
      outputFormat = sec
    } else if (/^Sample Input\s*\d+/i.test(sec)) {
      const nextSec = sections[i + 1]
      if (nextSec && /^Sample Output\s*\d+/i.test(nextSec)) {
        samples.push({
          input: sec.replace(/^Sample Input\s*\d+\s*/i, '').trim(),
          output: nextSec.replace(/^Sample Output\s*\d+\s*/i, '').trim(),
        })
        i++
      }
    }
  }

  const description =
    descriptionParts.length > 0
      ? descriptionParts.join('\n\n')
      : stripHtmlToText(statementHtml).slice(0, 8000)

  if (!description) return null

  return {
    title: titleMatch ? decodeHtmlEntities(stripHtmlToText(titleMatch[1])) : 'AtCoder Problem',
    ...(tlMatch ? { timeLimit: stripHtmlToText(tlMatch[1]) } : {}),
    ...(mlMatch ? { memoryLimit: stripHtmlToText(mlMatch[1]) } : {}),
    description,
    ...(inputFormat ? { inputFormat } : {}),
    ...(outputFormat ? { outputFormat } : {}),
    samples: samples.slice(0, 4),
    sourceLabel: 'AtCoder',
    language: langEnIdx >= 0 ? 'en' : 'ja',
  }
}

function buildLuoguStatement(problem: NonNullable<NonNullable<LuoguProblemShowResponse['data']>['problem']>): ProblemStatement | null {
  // Prefer Chinese translation (`contenu`) when available, else original `content`
  const block =
    (problem.contenu?.description ? problem.contenu : null) ??
    (problem.content?.description ? problem.content : null) ??
    problem.contenu ??
    problem.content

  if (!block) return null
  const description = (block.description ?? '').trim()
  if (!description && !block.background) return null

  const timeMs = problem.limits?.time?.[0]
  const memKb = problem.limits?.memory?.[0]
  const samples: ProblemSample[] = Array.isArray(problem.samples)
    ? problem.samples
        .filter((pair) => Array.isArray(pair) && pair.length >= 2)
        .slice(0, 4)
        .map(([inp, out]) => ({ input: String(inp ?? '').trim(), output: String(out ?? '').trim() }))
    : []

  return {
    title: block.name || problem.name || problem.pid || 'Luogu Problem',
    ...(timeMs ? { timeLimit: `${(timeMs / 1000).toFixed(timeMs % 1000 === 0 ? 0 : 2)}s` } : {}),
    ...(memKb ? { memoryLimit: `${Math.round(memKb / 1024)} MB` } : {}),
    ...(block.background?.trim() ? { background: block.background.trim() } : {}),
    description,
    ...(block.formatI?.trim() ? { inputFormat: block.formatI.trim() } : {}),
    ...(block.formatO?.trim() ? { outputFormat: block.formatO.trim() } : {}),
    samples,
    ...(block.hint?.trim() ? { hint: block.hint.trim() } : {}),
    sourceLabel: 'Luogu',
    language: block.locale ?? 'zh-CN',
  }
}

/**
 * Provides OJ problembank random search (Codeforces, Luogu, AtCoder) and full statement fetching
 * for both daily problem pushes and AI solution judging.
 */
export class OjProblemService {
  private cfCache: {
    problems: OjProblem[]
    byKey: Map<string, OjProblem>
    tagSets: Map<string, ReadonlySet<string>>
    fetchedAtMs: number
  } | null = null
  private luoguTagsCache: { tags: LuoguTagRow[]; byId: Map<number, string>; fetchedAtMs: number } | null = null
  private atCoderCache: {
    problems: OjProblem[]
    byProblemId: Map<string, OjProblem>
    fetchedAtMs: number
  } | null = null
  private readonly inflight = new SingleflightMap()

  constructor(
    private readonly http: AcmHttpClient,
    private readonly getConfig: () => PluginConfig,
    private readonly logger?: PluginLogger,
    private readonly rng: () => number = Math.random,
  ) {}

  clearCache(): void {
    this.cfCache = null
    this.luoguTagsCache = null
    this.atCoderCache = null
  }

  /** Searches the requested online OJ problem bank and returns a random matching problem. */
  async searchRandomProblem(filter: OjSearchFilter): Promise<OjProblem | null> {
    const excludeSet = new Set((filter.excludeKeys ?? []).map((k) => k.toLowerCase()))

    if (filter.source === 'any') {
      const candidates: Array<'codeforces' | 'luogu' | 'atcoder'> = ['codeforces', 'luogu', 'atcoder']
      // Shuffle starting order via rng
      for (let i = candidates.length - 1; i > 0; i--) {
        const j = Math.floor(this.rng() * (i + 1))
        ;[candidates[i], candidates[j]] = [candidates[j], candidates[i]]
      }
      for (const src of candidates) {
        try {
          const picked = await this.searchRandomProblem({ ...filter, source: src })
          if (picked) return picked
        } catch (err) {
          this.logger?.warn(`OJ 题库 ${src} 搜题失败，尝试下一来源：${formatErrorMessage(err)}`)
        }
      }
      return null
    }

    if (filter.source === 'codeforces') {
      return this.searchCodeforcesRandom(filter, excludeSet)
    }
    if (filter.source === 'luogu') {
      return this.searchLuoguRandom(filter, excludeSet)
    }
    return this.searchAtCoderRandom(filter, excludeSet)
  }

  /** Fetches full metadata & problem statement for a Codeforces, AtCoder, Luogu, or custom OJ reference. */
  async fetchProblemByRef(
    rawRef: string,
    options: { fetchStatement?: boolean } = {},
  ): Promise<OjProblem> {
    const shouldFetchStatement = options.fetchStatement ?? true
    const parsed = parseProblemReference(rawRef)
    if (!parsed) {
      throw new Error(
        `无法识别题目编号或链接：「${rawRef}」。支持如 CF1900C、P1001、abc300_d 或在线 OJ 题目链接。`,
      )
    }

    if (parsed.platform === 'codeforces') {
      return this.fetchCodeforcesProblem(parsed.contestId, parsed.index, Boolean(parsed.isGym), shouldFetchStatement)
    }
    if (parsed.platform === 'atcoder') {
      return this.fetchAtCoderProblem(parsed.contestId, parsed.problemId, shouldFetchStatement)
    }
    if (parsed.platform === 'luogu') {
      return this.fetchLuoguProblem(parsed.pid)
    }
    return this.fetchCustomUrlProblem(parsed.url)
  }

  /** Formats a problem statement concisely for AI judge prompts within `maxChars`. */
  formatStatementForPrompt(
    problem: OjProblem,
    options: { maxChars?: number; includeTags?: boolean } = {},
  ): string {
    const cfg = this.getConfig()
    const maxChars = options.maxChars ?? cfg.judge.maxStatementChars
    const includeTags = options.includeTags ?? cfg.judge.includeTagsInJudgePrompt
    const st = problem.statement

    const lines: string[] = [
      `平台：${problem.platform}`,
      `题号：${problem.problemId}`,
      `标题：${problem.title}`,
      `链接：${problem.url}`,
    ]
    if (problem.rating) lines.push(`难度分：${problem.rating}`)
    else if (problem.difficultyLabel) lines.push(`难度：${problem.difficultyLabel}`)
    if (includeTags && problem.tags.length > 0) {
      lines.push(`官方标签：${problem.tags.join(', ')}`)
    }

    if (!st) {
      lines.push('【注意】未能自动拉取到完整题面文本，请结合题号/标题谨慎评估，并明确提示可能缺少完整约束。')
      return lines.join('\n')
    }

    if (st.timeLimit) lines.push(`时间限制：${st.timeLimit}`)
    if (st.memoryLimit) lines.push(`空间限制：${st.memoryLimit}`)
    if (st.background) lines.push(`\n## 题目背景\n${st.background}`)
    lines.push(`\n## 题目描述\n${st.description}`)
    if (st.inputFormat) lines.push(`\n## 输入格式\n${st.inputFormat}`)
    if (st.outputFormat) lines.push(`\n## 输出格式\n${st.outputFormat}`)
    if (st.samples.length > 0) {
      lines.push('\n## 样例')
      st.samples.slice(0, 2).forEach((s, idx) => {
        lines.push(`样例 ${idx + 1} 输入：\n${s.input}\n样例 ${idx + 1} 输出：\n${s.output}`)
      })
    }
    if (st.hint) lines.push(`\n## 数据范围与提示\n${st.hint}`)

    return truncateText(lines.join('\n'), maxChars)
  }

  /** Produces a short 1-paragraph readable brief of a problem statement for QQ daily pushes. */
  buildShortBrief(problem: OjProblem, maxChars = 220): string | undefined {
    const st = problem.statement
    if (!st) return undefined
    const raw = (st.description || st.background || '').replace(/\s+/g, ' ').trim()
    if (!raw) return undefined
    return truncateText(raw, maxChars)
  }

  private async getCodeforcesCatalogEntry(): Promise<{
    problems: OjProblem[]
    byKey: Map<string, OjProblem>
    tagSets: Map<string, ReadonlySet<string>>
  }> {
    const nowMs = Date.now()
    if (this.cfCache && nowMs - this.cfCache.fetchedAtMs < CF_CACHE_TTL_MS) {
      return this.cfCache
    }

    return this.inflight.run('cf-catalog', async () => {
      const innerNow = Date.now()
      if (this.cfCache && innerNow - this.cfCache.fetchedAtMs < CF_CACHE_TTL_MS) {
        return this.cfCache
      }

      const res = await this.http.getJson<CfProblemsetResponse>(CF_PROBLEMSET_URL, {
        maxBytes: 24 * 1024 * 1024,
      })
      if (res.status !== 'OK' || !Array.isArray(res.result?.problems)) {
        throw new Error('Codeforces 题库 API 返回异常')
      }

      const solvedMap = new Map<string, number>()
      for (const stat of res.result.problemStatistics ?? []) {
        if (stat.contestId && stat.index && typeof stat.solvedCount === 'number') {
          solvedMap.set(`${stat.contestId}${stat.index.toUpperCase()}`, stat.solvedCount)
        }
      }

      const problems: OjProblem[] = []
      const byKey = new Map<string, OjProblem>()
      const tagSets = new Map<string, ReadonlySet<string>>()

      for (const p of res.result.problems) {
        if (!p.contestId || !p.index || !p.name) continue
        const idx = p.index.toUpperCase()
        const problemId = `CF${p.contestId}${idx}`
        const rawKey = `${p.contestId}${idx}`
        const key = `codeforces:${rawKey.toLowerCase()}`
        const tags = Array.isArray(p.tags) ? p.tags : []
        const item: OjProblem = {
          key,
          platform: 'codeforces',
          problemId,
          title: p.name,
          url: `https://codeforces.com/problemset/problem/${p.contestId}/${idx}`,
          ...(typeof p.rating === 'number' ? { rating: p.rating, difficultyLabel: `CF ${p.rating}` } : {}),
          tags,
          solvedCount: solvedMap.get(rawKey),
        }
        problems.push(item)
        byKey.set(key, item)
        tagSets.set(key, new Set(tags.map((t) => t.toLowerCase())))
      }

      this.cfCache = { problems, byKey, tagSets, fetchedAtMs: innerNow }
      return this.cfCache
    })
  }

  private async searchCodeforcesRandom(
    filter: OjSearchFilter,
    excludeSet: Set<string>,
  ): Promise<OjProblem | null> {
    const { problems: catalog, tagSets } = await this.getCodeforcesCatalogEntry()
    const normalizedTags = filter.tags.map(normalizeToCfTag).filter(Boolean)

    const matchList = (ignoreExclude: boolean): OjProblem[] =>
      catalog.filter((p) => {
        if (!ignoreExclude && excludeSet.has(p.key.toLowerCase())) return false
        if (filter.ratingMin > 0 || filter.ratingMax < 4000) {
          if (typeof p.rating !== 'number') return false
          if (p.rating < filter.ratingMin || p.rating > filter.ratingMax) return false
        }
        if (normalizedTags.length > 0) {
          const pTags = tagSets.get(p.key)
          if (!pTags) return false
          if (filter.tagMatchMode === 'all') {
            if (!normalizedTags.every((t) => pTags.has(t))) return false
          } else {
            if (!normalizedTags.some((t) => pTags.has(t))) return false
          }
        }
        return true
      })

    let pool = matchList(false)
    if (pool.length === 0 && excludeSet.size > 0) {
      pool = matchList(true)
    }
    if (pool.length === 0) return null

    const picked = pool[Math.floor(this.rng() * pool.length)]
    return { ...picked }
  }

  private async getLuoguTags(): Promise<{ tags: LuoguTagRow[]; byId: Map<number, string> }> {
    const nowMs = Date.now()
    if (this.luoguTagsCache && nowMs - this.luoguTagsCache.fetchedAtMs < LUOGU_TAGS_CACHE_TTL_MS) {
      return this.luoguTagsCache
    }
    return this.inflight.run('luogu-tags', async () => {
      const innerNow = Date.now()
      if (this.luoguTagsCache && innerNow - this.luoguTagsCache.fetchedAtMs < LUOGU_TAGS_CACHE_TTL_MS) {
        return this.luoguTagsCache
      }
      const res = await this.http.getJson<{ tags?: LuoguTagRow[] }>(LUOGU_TAGS_URL)
      const tags = Array.isArray(res.tags) ? res.tags : []
      const byId = new Map<number, string>()
      for (const t of tags) {
        byId.set(t.id, t.name)
      }
      this.luoguTagsCache = { tags, byId, fetchedAtMs: innerNow }
      return this.luoguTagsCache
    })
  }

  private async resolveLuoguTagIds(userTags: string[]): Promise<number[]> {
    if (userTags.length === 0) return []
    const { tags } = await this.getLuoguTags()
    const matchedIds = new Set<number>()

    for (const rawTag of userTags) {
      const keywords = expandToLuoguTagKeywords(rawTag)
      for (const row of tags) {
        const lowerName = row.name.toLowerCase()
        if (keywords.some((kw) => lowerName === kw || lowerName.includes(kw))) {
          matchedIds.add(row.id)
        }
      }
    }
    return [...matchedIds]
  }

  private async searchLuoguRandom(
    filter: OjSearchFilter,
    excludeSet: Set<string>,
  ): Promise<OjProblem | null> {
    const tagIds = await this.resolveLuoguTagIds(filter.tags).catch(() => [] as number[])
    const { byId } = await this.getLuoguTags().catch(() => ({ tags: [], byId: new Map<number, string>() }))

    const diffSpan = Math.max(1, filter.luoguDifficultyMax - filter.luoguDifficultyMin + 1)
    const chosenDiff = filter.luoguDifficultyMin + Math.floor(this.rng() * diffSpan)

    const params = new URLSearchParams({
      _contentOnly: '1',
      type: 'P',
      difficulty: String(chosenDiff),
      page: '1',
    })
    if (tagIds.length > 0) {
      // In 'any' mode pick one of the matched tag IDs randomly so Luogu's AND tag filter doesn't over-constrain
      const selectedIds =
        filter.tagMatchMode === 'all'
          ? tagIds.slice(0, 4)
          : [tagIds[Math.floor(this.rng() * tagIds.length)]]
      params.set('tag', selectedIds.join(','))
    }

    const firstPage = await this.http.getJson<LuoguProblemListResponse>(
      `${LUOGU_PROBLEM_LIST_URL}?${params.toString()}`,
      { headers: LUOGU_HEADERS },
    )
    const totalCount = firstPage.data?.problems?.count ?? 0
    const perPage = firstPage.data?.problems?.perPage ?? 50
    let rows = firstPage.data?.problems?.result ?? []

    // Randomly sample a deeper page if many problems match
    const totalPages = Math.min(20, Math.max(1, Math.ceil(totalCount / Math.max(1, perPage))))
    if (totalPages > 1) {
      const randomPage = 1 + Math.floor(this.rng() * totalPages)
      if (randomPage > 1) {
        params.set('page', String(randomPage))
        const nextPage = await this.http.getJson<LuoguProblemListResponse>(
          `${LUOGU_PROBLEM_LIST_URL}?${params.toString()}`,
          { headers: LUOGU_HEADERS },
        )
        if (nextPage.data?.problems?.result?.length) {
          rows = nextPage.data.problems.result
        }
      }
    }

    const mapped: OjProblem[] = rows.map((row) => ({
      key: `luogu:${row.pid.toLowerCase()}`,
      platform: 'luogu',
      problemId: row.pid,
      title: row.name,
      url: `${LUOGU_PROBLEM_SHOW_BASE}${row.pid}`,
      difficultyLabel: getLuoguDifficultyLabel(row.difficulty ?? 0),
      tags: (row.tags ?? []).map((id) => byId.get(id) ?? `#${id}`),
      solvedCount: row.totalAccepted,
    }))

    let pool = mapped.filter((p) => !excludeSet.has(p.key.toLowerCase()))
    if (pool.length === 0) pool = mapped
    if (pool.length === 0) return null

    return pool[Math.floor(this.rng() * pool.length)]
  }

  private async getAtCoderCatalogEntry(): Promise<{
    problems: OjProblem[]
    byProblemId: Map<string, OjProblem>
  }> {
    const nowMs = Date.now()
    if (this.atCoderCache && nowMs - this.atCoderCache.fetchedAtMs < ATCODER_CACHE_TTL_MS) {
      return this.atCoderCache
    }
    return this.inflight.run('atcoder-catalog', async () => {
      const innerNow = Date.now()
      if (this.atCoderCache && innerNow - this.atCoderCache.fetchedAtMs < ATCODER_CACHE_TTL_MS) {
        return this.atCoderCache
      }
      const [problemsRaw, modelsRaw] = await Promise.all([
        this.http.getJson<KenkooooProblemRow[]>(KENKOOOO_PROBLEMS_URL, { maxBytes: 16 * 1024 * 1024 }),
        this.http.getJson<Record<string, KenkooooModelRow>>(KENKOOOO_MODELS_URL, {
          maxBytes: 16 * 1024 * 1024,
        }),
      ])
      const problems: OjProblem[] = []
      const byProblemId = new Map<string, OjProblem>()
      for (const p of Array.isArray(problemsRaw) ? problemsRaw : []) {
        if (!p.id || !p.contest_id) continue
        const model = modelsRaw?.[p.id]
        const rating =
          typeof model?.difficulty === 'number' ? normalizeAtCoderDifficulty(model.difficulty) : undefined
        const lowerId = p.id.toLowerCase()
        const item: OjProblem = {
          key: `atcoder:${lowerId}`,
          platform: 'atcoder',
          problemId: p.id,
          title: p.title || p.name || p.id,
          url: `https://atcoder.jp/contests/${p.contest_id}/tasks/${p.id}`,
          ...(rating !== undefined ? { rating, difficultyLabel: `AtCoder ~${rating}` } : {}),
          tags: [],
        }
        problems.push(item)
        byProblemId.set(lowerId, item)
      }
      this.atCoderCache = { problems, byProblemId, fetchedAtMs: innerNow }
      return this.atCoderCache
    })
  }

  private async searchAtCoderRandom(
    filter: OjSearchFilter,
    excludeSet: Set<string>,
  ): Promise<OjProblem | null> {
    const { problems: catalog } = await this.getAtCoderCatalogEntry()
    const matchList = (ignoreExclude: boolean): OjProblem[] =>
      catalog.filter((p) => {
        if (!ignoreExclude && excludeSet.has(p.key.toLowerCase())) return false
        if (typeof p.rating !== 'number') return false
        return p.rating >= filter.ratingMin && p.rating <= filter.ratingMax
      })

    let pool = matchList(false)
    if (pool.length === 0 && excludeSet.size > 0) {
      pool = matchList(true)
    }
    if (pool.length === 0) return null
    return { ...pool[Math.floor(this.rng() * pool.length)] }
  }

  private async fetchCodeforcesProblem(
    contestId: number,
    index: string,
    isGym: boolean,
    fetchStatement: boolean,
  ): Promise<OjProblem> {
    const idx = index.toUpperCase()
    const problemId = `CF${contestId}${idx}`
    const url = isGym
      ? `https://codeforces.com/gym/${contestId}/problem/${idx}`
      : `https://codeforces.com/problemset/problem/${contestId}/${idx}`

    // Try metadata from CF problemset catalog via O(1) index
    let meta: OjProblem | undefined
    if (!isGym) {
      try {
        const { byKey } = await this.getCodeforcesCatalogEntry()
        meta = byKey.get(`codeforces:${contestId}${idx.toLowerCase()}`)
      } catch {
        // Non-fatal
      }
    }

    let statement: ProblemStatement | undefined
    let title = meta?.title ?? problemId

    if (fetchStatement) {
      // 1. Prefer Luogu CF mirror (clean JSON Markdown + Chinese translation & English original)
      if (!isGym) {
        try {
          const lg = await this.http.getJson<LuoguProblemShowResponse>(
            `${LUOGU_PROBLEM_SHOW_BASE}CF${contestId}${idx}?_contentOnly=1`,
            { headers: LUOGU_HEADERS },
          )
          const lgProb = lg.data?.problem
          if (lgProb) {
            const st = buildLuoguStatement(lgProb)
            if (st) {
              statement = st
              if (!meta && lgProb.name) title = lgProb.name
            }
          }
        } catch {
          // Fall back to direct CF HTML
        }
      }

      // 2. Fallback: direct Codeforces HTML statement
      if (!statement) {
        try {
          const html = await this.http.getText(url)
          const parsed = parseCodeforcesStatementHtml(html)
          if (parsed) {
            statement = parsed
            if (!meta && parsed.title) title = parsed.title
          }
        } catch (err) {
          this.logger?.warn(`直连 Codeforces 题面失败 (${problemId}): ${formatErrorMessage(err)}`)
        }
      }
    }

    return {
      key: `codeforces:${contestId}${idx.toLowerCase()}`,
      platform: 'codeforces',
      problemId,
      title,
      url,
      rating: meta?.rating,
      difficultyLabel: meta?.difficultyLabel,
      tags: meta?.tags ?? [],
      solvedCount: meta?.solvedCount,
      ...(statement ? { statement } : {}),
    }
  }

  private async fetchAtCoderProblem(
    contestId: string,
    problemId: string,
    fetchStatement: boolean,
  ): Promise<OjProblem> {
    const url = `https://atcoder.jp/contests/${contestId}/tasks/${problemId}`
    let title = problemId
    let rating: number | undefined
    let difficultyLabel: string | undefined

    try {
      const { byProblemId } = await this.getAtCoderCatalogEntry()
      const meta = byProblemId.get(problemId.toLowerCase())
      if (meta) {
        title = meta.title
        rating = meta.rating
        difficultyLabel = meta.difficultyLabel
      }
    } catch {
      // Optional enrichment
    }

    let statement: ProblemStatement | undefined
    if (fetchStatement) {
      // 1. Try Luogu AT mirror for clean Chinese Markdown first if available, else direct AtCoder HTML
      try {
        const html = await this.http.getText(url)
        const parsed = parseAtCoderStatementHtml(html)
        if (parsed) {
          statement = parsed
          if (title === problemId && parsed.title) title = parsed.title
        }
      } catch (err) {
        this.logger?.debug(`直连 AtCoder 题面失败 (${problemId}): ${formatErrorMessage(err)}`)
      }

      if (!statement) {
        try {
          const lg = await this.http.getJson<LuoguProblemShowResponse>(
            `${LUOGU_PROBLEM_SHOW_BASE}AT_${problemId}?_contentOnly=1`,
            { headers: LUOGU_HEADERS },
          )
          const lgProb = lg.data?.problem
          if (lgProb) {
            const st = buildLuoguStatement(lgProb)
            if (st) {
              statement = st
              if (title === problemId && lgProb.name) title = lgProb.name
            }
          }
        } catch {
          // Non-fatal
        }
      }
    }

    return {
      key: `atcoder:${problemId.toLowerCase()}`,
      platform: 'atcoder',
      problemId,
      title,
      url,
      rating,
      difficultyLabel,
      tags: [],
      ...(statement ? { statement } : {}),
    }
  }

  private async fetchLuoguProblem(pid: string): Promise<OjProblem> {
    const upper = pid.toUpperCase()
    const url = `${LUOGU_PROBLEM_SHOW_BASE}${upper}`
    const [showRes, tagInfo] = await Promise.all([
      this.http.getJson<LuoguProblemShowResponse>(`${url}?_contentOnly=1`, { headers: LUOGU_HEADERS }),
      this.getLuoguTags().catch(() => ({ tags: [], byId: new Map<number, string>() })),
    ])
    const prob = showRes.data?.problem
    if (!prob) {
      throw new Error(`洛谷未找到题目：${upper}`)
    }
    const statement = buildLuoguStatement(prob) ?? undefined
    return {
      key: `luogu:${upper.toLowerCase()}`,
      platform: 'luogu',
      problemId: prob.pid || upper,
      title: prob.name || upper,
      url,
      difficultyLabel: getLuoguDifficultyLabel(prob.difficulty ?? 0),
      tags: (prob.tags ?? []).map((id) => tagInfo.byId.get(id) ?? `#${id}`),
      solvedCount: prob.totalAccepted,
      ...(statement ? { statement } : {}),
    }
  }

  private async fetchCustomUrlProblem(rawUrl: string): Promise<OjProblem> {
    if (!this.getConfig().judge.allowCustomUrl) {
      throw new Error('插件配置已禁止自定义 OJ 链接抓取，请使用 Codeforces / AtCoder / 洛谷题号。')
    }
    const { text: html, finalUrl: safeUrl } = await this.http.getPublicText(rawUrl, {
      maxBytes: CUSTOM_OJ_MAX_HTTP_BYTES,
    })
    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
    const title = titleMatch ? decodeHtmlEntities(stripHtmlToText(titleMatch[1])) : safeUrl.hostname

    // Prefer <main> or <article> block if present
    const mainMatch = /<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)>/i.exec(html)
    const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html)
    const text = stripHtmlToText(mainMatch?.[1] ?? bodyMatch?.[1] ?? html)

    const statement: ProblemStatement | undefined = text
      ? {
          title,
          description: truncateText(text, 8000),
          samples: [],
          sourceLabel: safeUrl.hostname,
        }
      : undefined

    const cleanId = `${safeUrl.hostname}${safeUrl.pathname}`.replace(/\/+$/, '')
    return {
      key: `custom:${safeUrl.href.toLowerCase()}`,
      platform: 'custom' as OjPlatform,
      problemId: truncateText(cleanId, 60),
      title: truncateText(title, 120),
      url: safeUrl.href,
      tags: [],
      ...(statement ? { statement } : {}),
    }
  }
}
