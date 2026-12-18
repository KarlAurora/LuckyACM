import type { ContestItem, ContestPlatform } from '../types.js'
import type { AcmHttpClient } from '../utils/http.js'
import { decodeHtmlEntities, stripHtmlToText } from '../utils/text.js'
import { normalizeEpochSeconds, parseOffsetDateTimeToSec } from '../utils/time.js'
import { flattenContestListTree, type XcpcioContestTree } from '../scoreboard/xcpcio.js'

const CF_CONTEST_LIST_URL = 'https://codeforces.com/api/contest.list'
const ATCODER_CONTESTS_URL = 'https://atcoder.jp/contests/'
const KENKOOOO_CONTESTS_URL = 'https://kenkoooo.com/atcoder/resources/contests.json'
const NOWCODER_CONTESTS_URL = 'https://ac.nowcoder.com/acm/contest/vip-index'
const LUOGU_CONTESTS_URL = 'https://www.luogu.com.cn/contest/list?_contentOnly=1'

export const CONTEST_PLATFORM_LABELS: Record<ContestPlatform, string> = {
  codeforces: 'Codeforces',
  atcoder: 'AtCoder',
  nowcoder: '牛客竞赛',
  luogu: '洛谷',
  xcpcio: 'XCPCIO (ICPC/CCPC)',
}

export const CONTEST_PLATFORM_SHORT: Record<ContestPlatform, string> = {
  codeforces: 'CF',
  atcoder: 'AT',
  nowcoder: '牛客',
  luogu: '洛谷',
  xcpcio: 'XCPC',
}

interface CfContestApiRow {
  id: number
  name: string
  type?: string
  phase?: string
  durationSeconds?: number
  startTimeSeconds?: number
}

interface CfContestApiResponse {
  status: string
  result?: CfContestApiRow[]
}

/** Fetches upcoming & active Codeforces contests via the official REST API. */
export async function fetchCodeforcesContests(
  http: AcmHttpClient,
  options: { includeGym?: boolean; nowMs?: number } = {},
): Promise<ContestItem[]> {
  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000)
  const urls = [`${CF_CONTEST_LIST_URL}?gym=false`]
  if (options.includeGym) urls.push(`${CF_CONTEST_LIST_URL}?gym=true`)

  const responses = await Promise.all(
    urls.map(async (url) => ({
      url,
      data: await http.getJson<CfContestApiResponse>(url),
    })),
  )

  const items: ContestItem[] = []
  for (const { url, data } of responses) {
    if (data.status !== 'OK' || !Array.isArray(data.result)) {
      throw new Error('Codeforces API 返回状态异常')
    }
    for (const row of data.result) {
      if (row.phase !== 'BEFORE' && row.phase !== 'CODING') continue
      const startTimeSec = Number(row.startTimeSeconds ?? 0)
      const durationSec = Number(row.durationSeconds ?? 0)
      if (!startTimeSec || !durationSec) continue
      const endTimeSec = startTimeSec + durationSec
      const isGym = url.includes('gym=true')
      items.push({
        id: `cf:${row.id}`,
        platform: 'codeforces',
        name: row.name,
        url: isGym
          ? `https://codeforces.com/gym/${row.id}`
          : `https://codeforces.com/contest/${row.id}`,
        startTimeSec,
        endTimeSec,
        durationSec,
        phase: startTimeSec <= nowSec && nowSec < endTimeSec ? 'running' : 'upcoming',
        extra: row.type,
      })
    }
  }
  return items
}

function parseDurationHmToSec(text: string): number {
  const match = /^(\d{1,3}):(\d{2})$/.exec(text.trim())
  if (!match) return 0
  return (Number(match[1]) * 60 + Number(match[2])) * 60
}

function extractTableBody(html: string, tableContainerId: string): string {
  const startIdx = html.indexOf(`id="${tableContainerId}"`)
  const altStartIdx = startIdx >= 0 ? startIdx : html.indexOf(`id='${tableContainerId}'`)
  if (altStartIdx < 0) return ''
  const tbodyStart = html.indexOf('<tbody', altStartIdx)
  if (tbodyStart < 0) return ''
  const tbodyEnd = html.indexOf('</tbody>', tbodyStart)
  if (tbodyEnd < 0) return ''
  return html.slice(tbodyStart, tbodyEnd)
}

/** Parses active and upcoming contests from AtCoder's `/contests/` HTML page. */
export function parseAtCoderContestsHtml(html: string, nowMs = Date.now()): ContestItem[] {
  const nowSec = Math.floor(nowMs / 1000)
  const sections: Array<{ id: string; defaultPhase: 'running' | 'upcoming' }> = [
    { id: 'contest-table-action', defaultPhase: 'running' },
    { id: 'contest-table-upcoming', defaultPhase: 'upcoming' },
  ]
  const seen = new Set<string>()
  const contests: ContestItem[] = []

  for (const section of sections) {
    const tbody = extractTableBody(html, section.id)
    if (!tbody) continue

    const rowRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi
    let rowMatch: RegExpExecArray | null
    while ((rowMatch = rowRegex.exec(tbody)) !== null) {
      const rowHtml = rowMatch[1]
      const cells = [...rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1])
      if (cells.length < 3) continue

      const timeMatch = /<time[^>]*>([\s\S]*?)<\/time>/i.exec(cells[0])
      const linkMatch = /<a\s+[^>]*href=["'](\/contests\/([a-zA-Z0-9_-]+))["'][^>]*>([\s\S]*?)<\/a>/i.exec(
        cells[1],
      )
      if (!timeMatch || !linkMatch) continue

      const startTimeSec = parseOffsetDateTimeToSec(stripHtmlToText(timeMatch[1]), '+09:00')
      const durationSec = parseDurationHmToSec(stripHtmlToText(cells[2]))
      if (!startTimeSec || !durationSec) continue

      const slug = linkMatch[2]
      if (seen.has(slug)) continue
      seen.add(slug)

      const name = decodeHtmlEntities(stripHtmlToText(linkMatch[3]))
      const rated = cells[3] ? stripHtmlToText(cells[3]) : undefined
      const endTimeSec = startTimeSec + durationSec
      const phase =
        nowSec >= startTimeSec && nowSec < endTimeSec
          ? 'running'
          : nowSec < startTimeSec
            ? 'upcoming'
            : section.defaultPhase

      contests.push({
        id: `atcoder:${slug}`,
        platform: 'atcoder',
        name,
        url: `https://atcoder.jp${linkMatch[1]}`,
        startTimeSec,
        endTimeSec,
        durationSec,
        phase,
        ...(rated && rated !== '-' ? { rated } : {}),
      })
    }
  }

  return contests
}

interface KenkooooContestRow {
  id: string
  start_epoch_second: number
  duration_second: number
  title: string
  rate_change?: string
}

/** Fetches upcoming & active AtCoder contests (HTML primary, Kenkoooo JSON fallback). */
export async function fetchAtCoderContests(
  http: AcmHttpClient,
  options: { nowMs?: number } = {},
): Promise<ContestItem[]> {
  const nowMs = options.nowMs ?? Date.now()
  try {
    const html = await http.getText(ATCODER_CONTESTS_URL)
    const parsed = parseAtCoderContestsHtml(html, nowMs)
    if (parsed.length > 0 || html.includes('contest-table-upcoming')) {
      return parsed
    }
  } catch {
    // Fall back to Kenkoooo static resource JSON
  }

  const nowSec = Math.floor(nowMs / 1000)
  const rows = await http.getJson<KenkooooContestRow[]>(KENKOOOO_CONTESTS_URL)
  if (!Array.isArray(rows)) return []
  return rows
    .filter((row) => row.start_epoch_second + row.duration_second > nowSec)
    .map((row) => {
      const endTimeSec = row.start_epoch_second + row.duration_second
      return {
        id: `atcoder:${row.id}`,
        platform: 'atcoder' as const,
        name: row.title,
        url: `https://atcoder.jp/contests/${row.id}`,
        startTimeSec: row.start_epoch_second,
        endTimeSec,
        durationSec: row.duration_second,
        phase: row.start_epoch_second <= nowSec ? ('running' as const) : ('upcoming' as const),
        ...(row.rate_change && row.rate_change !== '-' ? { rated: row.rate_change } : {}),
      }
    })
}

/** Parses upcoming & running ACM contests from NowCoder's `vip-index` HTML. */
export function parseNowCoderContestsHtml(html: string, nowMs = Date.now()): ContestItem[] {
  const nowSec = Math.floor(nowMs / 1000)
  const contests: ContestItem[] = []
  const seen = new Set<string>()

  const blocks = html.split('platform-item-cont')
  for (let i = 1; i < blocks.length; i++) {
    const block = blocks[i].slice(0, 2600)
    const linkMatch = /<a\s+[^>]*href=["'](\/acm\/contest\/(\d+))["'][^>]*>([\s\S]*?)<\/a>/i.exec(
      block,
    )
    if (!linkMatch) continue

    const contestId = linkMatch[2]
    if (seen.has(contestId)) continue

    const timeMatch =
      /比赛时间[：:]\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s*至\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})/.exec(
        block,
      )
    if (!timeMatch) continue

    const startTimeSec = parseOffsetDateTimeToSec(timeMatch[1], '+08:00')
    const endTimeSec = parseOffsetDateTimeToSec(timeMatch[2], '+08:00')
    if (!startTimeSec || !endTimeSec || endTimeSec <= startTimeSec) continue
    if (endTimeSec <= nowSec) continue

    seen.add(contestId)
    const name = decodeHtmlEntities(stripHtmlToText(linkMatch[3]))
    const isRated = /<span>Rated<\/span>/i.test(block)
    const durationSec = endTimeSec - startTimeSec

    contests.push({
      id: `nowcoder:${contestId}`,
      platform: 'nowcoder',
      name,
      url: `https://ac.nowcoder.com${linkMatch[1]}`,
      startTimeSec,
      endTimeSec,
      durationSec,
      phase: startTimeSec <= nowSec ? 'running' : 'upcoming',
      ...(isRated ? { rated: 'Rated' } : {}),
    })
  }

  return contests
}

/** Fetches upcoming & active NowCoder ACM contests. */
export async function fetchNowCoderContests(
  http: AcmHttpClient,
  options: { nowMs?: number } = {},
): Promise<ContestItem[]> {
  const html = await http.getText(NOWCODER_CONTESTS_URL)
  return parseNowCoderContestsHtml(html, options.nowMs ?? Date.now())
}

interface LuoguContestRow {
  id: number
  name: string
  startTime: number
  endTime: number
  rated?: number
  visibility?: number
}

interface LuoguContestListResponse {
  data?: {
    contests?: {
      result?: LuoguContestRow[]
    }
  }
}

/** Fetches upcoming & active public Luogu contests via `_contentOnly=1`. */
export async function fetchLuoguContests(
  http: AcmHttpClient,
  options: { nowMs?: number } = {},
): Promise<ContestItem[]> {
  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000)
  const data = await http.getJson<LuoguContestListResponse>(LUOGU_CONTESTS_URL, {
    headers: { 'x-lentille-request': 'content-only' },
  })
  const rows = data.data?.contests?.result ?? []
  const items: ContestItem[] = []
  for (const row of rows) {
    const startTimeSec = normalizeEpochSeconds(row.startTime)
    const endTimeSec = normalizeEpochSeconds(row.endTime)
    if (!startTimeSec || !endTimeSec || endTimeSec <= nowSec) continue
    items.push({
      id: `luogu:${row.id}`,
      platform: 'luogu',
      name: row.name,
      url: `https://www.luogu.com.cn/contest/${row.id}`,
      startTimeSec,
      endTimeSec,
      durationSec: Math.max(0, endTimeSec - startTimeSec),
      phase: startTimeSec <= nowSec ? 'running' : 'upcoming',
      ...(row.rated ? { rated: 'Rated' } : {}),
    })
  }
  return items
}

/** Fetches upcoming & running ICPC/CCPC contests indexed by XCPCIO. */
export async function fetchXcpcioScheduleContests(
  http: AcmHttpClient,
  options: { dataBaseUrl: string; boardWebUrl: string; nowMs?: number },
): Promise<ContestItem[]> {
  const nowMs = options.nowMs ?? Date.now()
  const indexUrl = `${options.dataBaseUrl.replace(/\/+$/, '')}/index/contest_list.json`
  const tree = await http.getJson<XcpcioContestTree>(indexUrl)
  const summaries = flattenContestListTree(tree, options.dataBaseUrl, options.boardWebUrl, nowMs)
  return summaries
    .filter((item) => item.status === 'running' || item.status === 'upcoming')
    .map((item) => ({
      id: `xcpcio:${item.path}`,
      platform: 'xcpcio' as const,
      name: item.name,
      url: item.boardUrl,
      startTimeSec: item.startTimeSec,
      endTimeSec: item.endTimeSec,
      durationSec: Math.max(0, item.endTimeSec - item.startTimeSec),
      phase: item.status === 'running' ? ('running' as const) : ('upcoming' as const),
      extra: item.category,
    }))
}
