import type {
  AtCoderContestType,
  UserAvatarData,
  UserOnlineStatus,
  UserProfileData,
  UserProfilePlatform,
  UserRatingChange,
} from '../types.js'
import {
  AVATAR_MAX_HTTP_BYTES,
  readResponseTextWithLimit,
  type AcmHttpClient,
} from '../utils/http.js'
import { decodeHtmlEntities, stripHtmlToText } from '../utils/text.js'
import { parseOffsetDateTimeToSec } from '../utils/time.js'

const CF_USER_INFO_URL = 'https://codeforces.com/api/user.info'
const CF_USER_RATING_URL = 'https://codeforces.com/api/user.rating'
const ATCODER_USERS_BASE = 'https://atcoder.jp/users'
const KENKOOOO_SUBMISSIONS_URL = 'https://kenkoooo.com/atcoder/atcoder-api/v3/user/submissions'

const CF_ONLINE_THRESHOLD_SEC = 5 * 60 // Codeforces displays "online now" within 5 minutes
const AT_RECENT_ACTIVE_THRESHOLD_SEC = 15 * 60 // Show active_recent if submitted within 15 minutes
const AT_RECENT_SUBMISSIONS_WINDOW_SEC = 30 * 86400 // Last 30 days
const AT_SUBMISSIONS_TIMEOUT_MS = 4500
const AVATAR_FETCH_TIMEOUT_MS = 8000

const TRUSTED_AVATAR_HOST_SUFFIXES = [
  'userpic.codeforces.org',
  'codeforces.org',
  'codeforces.com',
  'img.atcoder.jp',
  'atcoder.jp',
]

export interface ParsedUserTarget {
  platform: UserProfilePlatform
  handle: string
  contestType?: AtCoderContestType
}

/** Validates a Codeforces or AtCoder handle syntax cleanly before making upstream requests. */
export function validateUserHandle(platform: UserProfilePlatform, rawHandle: string): string {
  const handle = rawHandle.trim()
  if (!handle) {
    throw new Error(`请提供 ${platform === 'codeforces' ? 'Codeforces' : 'AtCoder'} 用户名。`)
  }
  if (platform === 'codeforces') {
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(handle)) {
      throw new Error(`无效的 Codeforces 用户名「${handle}」（仅允许字母、数字、点、下划线和连字符）。`)
    }
    return handle
  }
  if (!/^[a-zA-Z0-9_]{1,32}$/.test(handle)) {
    throw new Error(`无效的 AtCoder 用户名「${handle}」（仅允许字母、数字和下划线）。`)
  }
  return handle
}

/**
 * Parses flexible user query input such as:
 * - `cf tourist` / `at jiangly` / `codeforces:Benq` / `atcoder:chokudai`
 * - `https://codeforces.com/profile/tourist`
 * - `https://atcoder.jp/users/tourist?contestType=heuristic`
 */
export function parseUserQueryTarget(
  rawInput: string,
  explicitPlatform?: UserProfilePlatform,
): ParsedUserTarget | null {
  const trimmed = rawInput.trim()
  if (!trimmed) return null

  // 1. Direct profile URL (Codeforces or AtCoder)
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed)
      const host = url.hostname.toLowerCase()
      if (host === 'codeforces.com' || host.endsWith('.codeforces.com') || host === 'codeforces.ml') {
        const match = /^\/profile\/([^/?#]+)/i.exec(url.pathname)
        if (match) {
          return {
            platform: 'codeforces',
            handle: decodeURIComponent(match[1]),
          }
        }
      }
      if (host === 'atcoder.jp' || host.endsWith('.atcoder.jp')) {
        const match = /^\/users\/([^/?#]+)/i.exec(url.pathname)
        if (match) {
          const ct = url.searchParams.get('contestType')?.toLowerCase()
          return {
            platform: 'atcoder',
            handle: decodeURIComponent(match[1]),
            ...(ct === 'heuristic' ? { contestType: 'heuristic' as const } : {}),
          }
        }
      }
    } catch {
      // Fall through to token parsing
    }
    return null
  }

  // 2. Colon prefix e.g. `cf:tourist` or `at:jiangly`
  const colonMatch = /^(cf|codeforces|at|atcoder)[:：]([^\s]+)$/i.exec(trimmed)
  if (colonMatch) {
    const platform: UserProfilePlatform = /^(?:at|atcoder)$/i.test(colonMatch[1])
      ? 'atcoder'
      : 'codeforces'
    return { platform, handle: colonMatch[2].trim() }
  }

  // 3. Space-separated `<platform> <handle>`
  const parts = trimmed.split(/\s+/).filter(Boolean)
  if (parts.length >= 2) {
    const head = parts[0].toLowerCase()
    if (head === 'cf' || head === 'codeforces') {
      return { platform: 'codeforces', handle: parts[1] }
    }
    if (head === 'at' || head === 'atcoder') {
      const rest = parts.slice(1)
      let contestType: AtCoderContestType | undefined
      const filtered = rest.filter((tok) => {
        if (/^(?:heuristic|ahc|h)$/i.test(tok)) {
          contestType = 'heuristic'
          return false
        }
        if (/^(?:algo|algorithm|abc|arc|agc)$/i.test(tok)) {
          contestType = 'algo'
          return false
        }
        return true
      })
      const handle = filtered[0] ?? parts[1]
      return { platform: 'atcoder', handle, ...(contestType ? { contestType } : {}) }
    }
  }

  // 4. Explicit platform supplied (e.g. `cf tourist` command passes `explicitPlatform = 'codeforces'`)
  if (explicitPlatform) {
    return { platform: explicitPlatform, handle: parts[0] }
  }

  return null
}

/** Formats an elapsed duration in seconds into concise Chinese relative time (e.g. `3 分钟`, `2 小时`, `5 天`). */
export function formatRelativeTimeZh(diffSec: number): string {
  const safe = Math.max(0, Math.floor(diffSec))
  if (safe < 60) return `${Math.max(1, safe)} 秒`
  const mins = Math.floor(safe / 60)
  if (mins < 60) return `${mins} 分钟`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months} 个月`
  const years = Math.floor(days / 365)
  const remMonths = Math.floor((days % 365) / 30)
  return remMonths > 0 ? `${years} 年 ${remMonths} 个月` : `${years} 年`
}

function normalizeImageUrl(raw: unknown): string {
  const str = typeof raw === 'string' ? raw.trim() : ''
  if (!str) return ''
  if (str.startsWith('//')) return `https:${str}`
  if (str.startsWith('http://')) return `https://${str.slice('http://'.length)}`
  if (str.startsWith('https://')) return str
  return ''
}

function titleCaseRank(raw?: string): string {
  if (!raw || !raw.trim()) return 'Unrated'
  return raw
    .trim()
    .split(/\s+/)
    .map((w) => (w.length > 0 ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ')
}

/** Resolves official Codeforces rank tier, color, and Legendary Grandmaster styling. */
export function resolveCodeforcesRankStyle(
  rating: number | null,
  rawRank?: string,
): { title: string; color: string; isLegendary: boolean } {
  const rankLower = (rawRank ?? '').trim().toLowerCase()
  if (rankLower === 'headquarters') {
    return { title: 'Headquarters', color: '#334155', isLegendary: false }
  }
  if (rating === null || !Number.isFinite(rating)) {
    return {
      title: rawRank?.trim() ? titleCaseRank(rawRank) : 'Unrated',
      color: '#64748b',
      isLegendary: false,
    }
  }
  if (rating >= 3000) {
    return {
      title: rawRank?.trim() ? titleCaseRank(rawRank) : 'Legendary Grandmaster',
      color: '#ef0000',
      isLegendary: true,
    }
  }
  if (rating >= 2600) {
    return {
      title: rawRank?.trim() ? titleCaseRank(rawRank) : 'International Grandmaster',
      color: '#ef0000',
      isLegendary: false,
    }
  }
  if (rating >= 2400) {
    return {
      title: rawRank?.trim() ? titleCaseRank(rawRank) : 'Grandmaster',
      color: '#ef0000',
      isLegendary: false,
    }
  }
  if (rating >= 2300) {
    return {
      title: rawRank?.trim() ? titleCaseRank(rawRank) : 'International Master',
      color: '#ff8c00',
      isLegendary: false,
    }
  }
  if (rating >= 2100) {
    return {
      title: rawRank?.trim() ? titleCaseRank(rawRank) : 'Master',
      color: '#ff8c00',
      isLegendary: false,
    }
  }
  if (rating >= 1900) {
    return {
      title: rawRank?.trim() ? titleCaseRank(rawRank) : 'Candidate Master',
      color: '#aa00aa',
      isLegendary: false,
    }
  }
  if (rating >= 1600) {
    return {
      title: rawRank?.trim() ? titleCaseRank(rawRank) : 'Expert',
      color: '#0000ff',
      isLegendary: false,
    }
  }
  if (rating >= 1400) {
    return {
      title: rawRank?.trim() ? titleCaseRank(rawRank) : 'Specialist',
      color: '#03a89e',
      isLegendary: false,
    }
  }
  if (rating >= 1200) {
    return {
      title: rawRank?.trim() ? titleCaseRank(rawRank) : 'Pupil',
      color: '#008000',
      isLegendary: false,
    }
  }
  return {
    title: rawRank?.trim() ? titleCaseRank(rawRank) : 'Newbie',
    color: '#808080',
    isLegendary: false,
  }
}

/** Resolves official AtCoder rating color and tier label (optionally combining Dan/Kyu badge). */
export function resolveAtCoderRankStyle(
  rating: number | null,
  danTitle?: string,
): { title: string; color: string; tierName: string } {
  if (rating === null || !Number.isFinite(rating) || rating <= 0) {
    return { title: 'Unrated', color: '#64748b', tierName: 'Unrated' }
  }
  let tierName: string
  let color: string
  if (rating >= 2800) {
    tierName = 'Red'
    color = '#e60000'
  } else if (rating >= 2400) {
    tierName = 'Orange'
    color = '#ff8000'
  } else if (rating >= 2000) {
    tierName = 'Yellow'
    color = '#c0a000'
  } else if (rating >= 1600) {
    tierName = 'Blue'
    color = '#0044ff'
  } else if (rating >= 1200) {
    tierName = 'Cyan'
    color = '#00a8a8'
  } else if (rating >= 800) {
    tierName = 'Green'
    color = '#008000'
  } else if (rating >= 400) {
    tierName = 'Brown'
    color = '#804000'
  } else {
    tierName = 'Gray'
    color = '#808080'
  }
  const cleanDan = danTitle?.trim()
  return {
    title: cleanDan ? `${tierName} · ${cleanDan}` : tierName,
    color,
    tierName,
  }
}

/** Detects validated raster image MIME type by magic bytes (never trusts Content-Type alone). */
export function detectRasterImageMime(buf: Buffer): string | null {
  if (buf.length < 12) return null
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png'
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg'
  }
  // GIF: GIF87a / GIF89a
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'image/gif'
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

function isTrustedAvatarUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
    const host = parsed.hostname.toLowerCase()
    return TRUSTED_AVATAR_HOST_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`),
    )
  } catch {
    return false
  }
}

/** Downloads an official CF/AtCoder avatar safely, validating SSRF boundaries, byte cap, and raster magic bytes. */
export async function fetchTrustedAvatarImage(
  http: AcmHttpClient,
  avatarUrl: string,
  options: { skipDnsCheck?: boolean } = {},
): Promise<{ buffer: Buffer; mimeType: string; dataUri: string } | null> {
  if (!avatarUrl || !isTrustedAvatarUrl(avatarUrl)) return null
  try {
    const { buffer } = await http.getPublicBuffer(avatarUrl, {
      timeoutMs: AVATAR_FETCH_TIMEOUT_MS,
      maxBytes: AVATAR_MAX_HTTP_BYTES,
      skipDnsCheck: options.skipDnsCheck,
    })
    const mimeType = detectRasterImageMime(buffer)
    if (!mimeType) return null
    return {
      buffer,
      mimeType,
      dataUri: `data:${mimeType};base64,${buffer.toString('base64')}`,
    }
  } catch {
    return null
  }
}

// =============================================================================
// Codeforces Provider
// =============================================================================

interface CfApiEnvelope<T> {
  status: string
  comment?: string
  result?: T
}

interface CfUserInfoRow {
  handle: string
  firstName?: string
  lastName?: string
  country?: string
  city?: string
  organization?: string
  contribution?: number
  rank?: string
  rating?: number
  maxRank?: string
  maxRating?: number
  lastOnlineTimeSeconds?: number
  registrationTimeSeconds?: number
  friendOfCount?: number
  avatar?: string
  titlePhoto?: string
}

interface CfRatingChangeRow {
  contestId: number
  contestName: string
  handle: string
  rank: number
  ratingUpdateTimeSeconds: number
  oldRating: number
  newRating: number
}

async function fetchCfApiJson<T>(
  http: AcmHttpClient,
  url: string,
): Promise<{ ok: boolean; status: number; data: CfApiEnvelope<T> | null }> {
  const res = await http.fetchResponse(url, { method: 'GET' })
  const text = await readResponseTextWithLimit(
    res,
    res.ok ? 8 * 1024 * 1024 : 64 * 1024,
    url,
  )
  let data: CfApiEnvelope<T> | null = null
  try {
    data = JSON.parse(text) as CfApiEnvelope<T>
  } catch {
    data = null
  }
  return { ok: res.ok, status: res.status, data }
}

function buildCodeforcesOnlineStatus(
  lastOnlineTimeSeconds: number | undefined,
  nowSec: number,
): UserOnlineStatus {
  if (typeof lastOnlineTimeSeconds !== 'number' || !Number.isFinite(lastOnlineTimeSeconds) || lastOnlineTimeSeconds <= 0) {
    return {
      kind: 'unavailable',
      label: '未知（未返回最近在线时间）',
      isOfficialPresence: true,
    }
  }
  const diffSec = Math.max(0, nowSec - Math.floor(lastOnlineTimeSeconds))
  if (diffSec <= CF_ONLINE_THRESHOLD_SEC) {
    return {
      kind: 'online',
      label: '当前在线',
      isOfficialPresence: true,
      lastOnlineAtSec: Math.floor(lastOnlineTimeSeconds),
      lastActivityAtSec: Math.floor(lastOnlineTimeSeconds),
      lastActivitySource: 'online',
    }
  }
  return {
    kind: 'offline',
    label: `离线（上次在线：${formatRelativeTimeZh(diffSec)}前）`,
    isOfficialPresence: true,
    lastOnlineAtSec: Math.floor(lastOnlineTimeSeconds),
    lastActivityAtSec: Math.floor(lastOnlineTimeSeconds),
    lastActivitySource: 'online',
  }
}

function mapCfRatingRows(rows: CfRatingChangeRow[]): UserRatingChange[] {
  return rows
    .filter((r) => r && Number.isFinite(r.newRating) && Number.isFinite(r.oldRating))
    .map((r) => ({
      contestId: String(r.contestId),
      contestName: String(r.contestName ?? `Contest ${r.contestId}`).trim(),
      contestUrl: `https://codeforces.com/contest/${r.contestId}`,
      rank: Number.isFinite(r.rank) ? Math.floor(r.rank) : 0,
      oldRating: Math.round(r.oldRating),
      newRating: Math.round(r.newRating),
      delta: Math.round(r.newRating - r.oldRating),
      timestampSec: Math.floor(Number(r.ratingUpdateTimeSeconds) || 0),
      isRated: true,
    }))
    .sort((a, b) => a.timestampSec - b.timestampSec)
}

/** Fetches Codeforces user profile, avatar URL, online/login status, and rating history via official API. */
export async function fetchCodeforcesUserProfile(
  http: AcmHttpClient,
  rawHandle: string,
  options: { recentLimit?: number; nowMs?: number } = {},
): Promise<UserProfileData> {
  const handle = validateUserHandle('codeforces', rawHandle)
  const recentLimit = Math.min(15, Math.max(1, Math.round(options.recentLimit ?? 6)))
  const nowMs = options.nowMs ?? Date.now()
  const nowSec = Math.floor(nowMs / 1000)

  const infoUrl = `${CF_USER_INFO_URL}?handles=${encodeURIComponent(handle)}&checkHistoricHandles=true`
  const ratingUrl = `${CF_USER_RATING_URL}?handle=${encodeURIComponent(handle)}`

  const [infoRes, initialRatingRes] = await Promise.all([
    fetchCfApiJson<CfUserInfoRow[]>(http, infoUrl),
    fetchCfApiJson<CfRatingChangeRow[]>(http, ratingUrl).catch(() => ({
      ok: false,
      status: 0,
      data: null,
    })),
  ])

  if (!infoRes.ok || infoRes.data?.status !== 'OK' || !Array.isArray(infoRes.data.result) || infoRes.data.result.length === 0) {
    const comment = infoRes.data?.comment ?? ''
    if (/not found/i.test(comment) || infoRes.status === 400) {
      throw new Error(`未找到 Codeforces 用户「${handle}」，请检查用户名拼写。`)
    }
    throw new Error(
      comment ? `Codeforces API 错误：${comment}` : `Codeforces API 请求失败 (HTTP ${infoRes.status})`,
    )
  }

  const user = infoRes.data.result[0]
  const canonicalHandle = String(user.handle || handle).trim()

  // If historic handle resolved to a renamed handle and initial rating fetch failed, re-fetch with canonical handle
  let ratingRows: CfRatingChangeRow[] =
    initialRatingRes.ok && initialRatingRes.data?.status === 'OK' && Array.isArray(initialRatingRes.data.result)
      ? initialRatingRes.data.result
      : []
  if (
    ratingRows.length === 0 &&
    canonicalHandle.toLowerCase() !== handle.toLowerCase() &&
    (!initialRatingRes.ok || initialRatingRes.data?.status !== 'OK')
  ) {
    const retryRes = await fetchCfApiJson<CfRatingChangeRow[]>(
      http,
      `${CF_USER_RATING_URL}?handle=${encodeURIComponent(canonicalHandle)}`,
    ).catch(() => null)
    if (retryRes?.ok && retryRes.data?.status === 'OK' && Array.isArray(retryRes.data.result)) {
      ratingRows = retryRes.data.result
    }
  }

  const ratingHistory = mapCfRatingRows(ratingRows)
  const recentChanges = [...ratingHistory].reverse().slice(0, recentLimit)
  const rating = typeof user.rating === 'number' && Number.isFinite(user.rating) ? Math.round(user.rating) : null
  const maxRating =
    typeof user.maxRating === 'number' && Number.isFinite(user.maxRating)
      ? Math.round(user.maxRating)
      : rating

  const rankStyle = resolveCodeforcesRankStyle(rating, user.rank)
  const maxRankStyle = resolveCodeforcesRankStyle(maxRating, user.maxRank)

  const titlePhoto = normalizeImageUrl(user.titlePhoto)
  const smallAvatar = normalizeImageUrl(user.avatar)
  const titleIsDefault = !titlePhoto || /\/no-title\.(?:jpg|png)$/i.test(titlePhoto)
  const smallIsDefault = !smallAvatar || /\/no-avatar\.(?:jpg|png)$/i.test(smallAvatar)
  const chosenAvatarUrl = !titleIsDefault
    ? titlePhoto
    : !smallIsDefault
      ? smallAvatar
      : smallAvatar || titlePhoto || 'https://userpic.codeforces.org/no-avatar.jpg'
  const avatarIsDefault = titleIsDefault && smallIsDefault

  const fullName = [user.firstName?.trim(), user.lastName?.trim()].filter(Boolean).join(' ') || undefined
  const onlineStatus = buildCodeforcesOnlineStatus(user.lastOnlineTimeSeconds, nowSec)

  return {
    platform: 'codeforces',
    handle: canonicalHandle,
    profileUrl: `https://codeforces.com/profile/${encodeURIComponent(canonicalHandle)}`,
    avatar: {
      url: chosenAvatarUrl,
      isDefault: avatarIsDefault,
    },
    rating,
    maxRating,
    rankTitle: rankStyle.title,
    maxRankTitle: maxRating !== null ? maxRankStyle.title : undefined,
    rankColor: rankStyle.color,
    maxRankColor: maxRating !== null ? maxRankStyle.color : undefined,
    isLegendary: rankStyle.isLegendary,
    ratedMatches: ratingHistory.length,
    country: user.country?.trim() || undefined,
    city: user.city?.trim() || undefined,
    organization: user.organization?.trim() || undefined,
    fullName,
    contribution:
      typeof user.contribution === 'number' && Number.isFinite(user.contribution)
        ? Math.round(user.contribution)
        : undefined,
    friendOfCount:
      typeof user.friendOfCount === 'number' && Number.isFinite(user.friendOfCount)
        ? Math.round(user.friendOfCount)
        : undefined,
    registeredAtSec:
      typeof user.registrationTimeSeconds === 'number' && Number.isFinite(user.registrationTimeSeconds)
        ? Math.floor(user.registrationTimeSeconds)
        : undefined,
    onlineStatus,
    ratingHistory,
    recentChanges,
    latestDelta: recentChanges[0]?.delta ?? null,
    fetchedAtMs: nowMs,
  }
}

// =============================================================================
// AtCoder Provider
// =============================================================================

export interface ParsedAtCoderUserPage {
  handle?: string
  avatarUrl: string
  avatarIsDefault: boolean
  country?: string
  organization?: string
  globalRank?: string
  rating: number | null
  maxRating: number | null
  danTitle?: string
  ratedMatches: number | null
  lastCompetedDate?: string
}

/** Parses an AtCoder `/users/<handle>?lang=en` profile HTML page safely in linear time. */
export function parseAtCoderUserPageHtml(html: string): ParsedAtCoderUserPage {
  const bounded = html.length > 512_000 ? html.slice(0, 512_000) : html

  // Canonical username
  let handle: string | undefined
  const userLinkMatch =
    /<a\s+[^>]*href=["']\/users\/([^"'?#]+)["'][^>]*class=["'][^"']*username[^"']*["']/i.exec(bounded) ||
    /<a\s+[^>]*class=["'][^"']*username[^"']*["'][^>]*href=["']\/users\/([^"'?#]+)["']/i.exec(bounded)
  if (userLinkMatch) {
    try {
      handle = decodeURIComponent(userLinkMatch[1]).trim()
    } catch {
      handle = userLinkMatch[1].trim()
    }
  }

  // Avatar <img class='avatar' src='...'> (handles any attribute order & quote style)
  let avatarUrl = ''
  const imgTagRegex = /<img\b[^>]{1,600}>/gi
  let imgMatch: RegExpExecArray | null
  while ((imgMatch = imgTagRegex.exec(bounded)) !== null) {
    const tag = imgMatch[0]
    if (!/\bclass=["'][^"']*\bavatar\b[^"']*["']/i.test(tag)) continue
    const srcMatch = /\bsrc=["']([^"']+)["']/i.exec(tag)
    if (srcMatch) {
      avatarUrl = normalizeImageUrl(srcMatch[1])
      if (avatarUrl) break
    }
  }
  const avatarIsDefault = !avatarUrl || /\/assets\/icon\/avatar\.png/i.test(avatarUrl)
  if (!avatarUrl) {
    avatarUrl = 'https://img.atcoder.jp/assets/icon/avatar.png'
  }

  // Dan / Kyu header title e.g. <h3> <b>King</b><br> ...
  let danTitle: string | undefined
  const h3Bold = /<h3[^>]*>\s*<b>([^<]{1,40})<\/b>\s*<br\s*\/?>/i.exec(bounded)
  if (h3Bold) {
    danTitle = decodeHtmlEntities(h3Bold[1]).trim() || undefined
  }

  let country: string | undefined
  let organization: string | undefined
  let globalRank: string | undefined
  let rating: number | null = null
  let maxRating: number | null = null
  let ratedMatches: number | null = null
  let lastCompetedDate: string | undefined

  const tableRegex = /<table\b[^>]*class=["'][^"']*dl-table[^"']*["'][^>]*>([\s\S]*?)<\/table>/gi
  let tableMatch: RegExpExecArray | null
  while ((tableMatch = tableRegex.exec(bounded)) !== null) {
    const tableBody = tableMatch[1]
    const rowRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi
    let rowMatch: RegExpExecArray | null
    while ((rowMatch = rowRegex.exec(tableBody)) !== null) {
      const thMatch = /<th\b[^>]*>([\s\S]*?)<\/th>/i.exec(rowMatch[1])
      const tdMatch = /<td\b[^>]*>([\s\S]*?)<\/td>/i.exec(rowMatch[1])
      if (!thMatch || !tdMatch) continue

      const label = stripHtmlToText(thMatch[1]).toLowerCase()
      const valueText = stripHtmlToText(tdMatch[1])
      if (!valueText) continue

      if (label.startsWith('country')) {
        country = valueText
      } else if (label === 'affiliation') {
        organization = valueText
      } else if (label === 'rank') {
        globalRank = valueText
      } else if (label === 'rating') {
        const num = /^(\d{1,5})\b/.exec(valueText)
        if (num) rating = Number(num[1])
      } else if (label === 'highest rating') {
        const num = /^(\d{1,5})\b/.exec(valueText)
        if (num) maxRating = Number(num[1])
        const boldMatch = /<span[^>]*class=["'][^"']*bold[^"']*["'][^>]*>([^<]{1,40})<\/span>/i.exec(
          tdMatch[1],
        )
        if (boldMatch && !danTitle) {
          danTitle = decodeHtmlEntities(boldMatch[1]).trim() || undefined
        }
      } else if (label.startsWith('rated matches')) {
        const num = /^(\d{1,5})\b/.exec(valueText)
        if (num) ratedMatches = Number(num[1])
      } else if (label === 'last competed') {
        lastCompetedDate = valueText
      }
    }
  }

  return {
    handle,
    avatarUrl,
    avatarIsDefault,
    country,
    organization,
    globalRank,
    rating,
    maxRating,
    danTitle,
    ratedMatches,
    lastCompetedDate,
  }
}

export interface AtCoderHistoryEntryRaw {
  IsRated: boolean
  Place: number
  OldRating: number
  NewRating: number
  Performance?: number
  InnerPerformance?: number
  ContestScreenName: string
  ContestName: string
  ContestNameEn?: string
  StartTime?: string
  EndTime?: string
  Division?: number
}

interface KenkooooSubmissionRow {
  id: number
  epoch_second: number
  problem_id: string
  contest_id: string
  user_id: string
  result?: string
}

/** Parses AtCoder `/users/<handle>/history/json` into rated changes and latest contest participation timestamp. */
export function parseAtCoderRatingHistory(rows: AtCoderHistoryEntryRaw[]): {
  ratingHistory: UserRatingChange[]
  latestContestSec?: number
  latestContestName?: string
} {
  if (!Array.isArray(rows)) {
    return { ratingHistory: [] }
  }

  let latestContestSec: number | undefined
  let latestContestName: string | undefined
  const ratingHistory: UserRatingChange[] = []

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const screenName = String(row.ContestScreenName ?? '').trim()
    const slug = screenName.split('.')[0] || screenName
    const contestName = String(row.ContestNameEn || row.ContestName || slug || 'AtCoder Contest').trim()
    const timeStr = row.EndTime || row.StartTime || ''
    const tsSec = (timeStr ? parseOffsetDateTimeToSec(timeStr, '+09:00') : null) ?? 0

    if (tsSec > 0 && (latestContestSec === undefined || tsSec > latestContestSec)) {
      latestContestSec = tsSec
      latestContestName = contestName
    }

    if (!row.IsRated) continue
    if (!Number.isFinite(row.NewRating) || !Number.isFinite(row.OldRating)) continue

    ratingHistory.push({
      contestId: slug,
      contestName,
      contestUrl: slug ? `https://atcoder.jp/contests/${encodeURIComponent(slug)}` : undefined,
      rank: Number.isFinite(row.Place) ? Math.floor(row.Place) : 0,
      oldRating: Math.round(row.OldRating),
      newRating: Math.round(row.NewRating),
      delta: Math.round(row.NewRating - row.OldRating),
      performance:
        typeof row.Performance === 'number' && Number.isFinite(row.Performance)
          ? Math.round(row.Performance)
          : undefined,
      timestampSec: tsSec,
      isRated: true,
    })
  }

  ratingHistory.sort((a, b) => a.timestampSec - b.timestampSec)
  return { ratingHistory, latestContestSec, latestContestName }
}

function buildAtCoderOnlineStatus(
  options: {
    latestSubmission?: KenkooooSubmissionRow
    latestContestSec?: number
    latestContestName?: string
    lastCompetedDate?: string
    nowSec: number
  },
): UserOnlineStatus {
  const { latestSubmission, latestContestSec, latestContestName, lastCompetedDate, nowSec } = options

  const subSec =
    latestSubmission && Number.isFinite(latestSubmission.epoch_second) && latestSubmission.epoch_second > 0
      ? Math.floor(latestSubmission.epoch_second)
      : undefined
  const contestSec =
    typeof latestContestSec === 'number' && latestContestSec > 0
      ? Math.floor(latestContestSec)
      : undefined

  // Prefer whichever activity is more recent: public submission vs contest participation
  if (subSec !== undefined && (contestSec === undefined || subSec >= contestSec)) {
    const diffSec = Math.max(0, nowSec - subSec)
    const detail = `${latestSubmission!.problem_id}${latestSubmission!.result ? ` (${latestSubmission!.result})` : ''}`
    if (diffSec <= AT_RECENT_ACTIVE_THRESHOLD_SEC) {
      return {
        kind: 'active_recent',
        label: `近期活跃（${formatRelativeTimeZh(diffSec)}前提交 · 官方不公开实时登录态）`,
        isOfficialPresence: false,
        lastActivityAtSec: subSec,
        lastActivitySource: 'submission',
        lastActivityDetail: detail,
      }
    }
    return {
      kind: 'unavailable',
      label: `官方不公开在线状态 · 最近提交：${formatRelativeTimeZh(diffSec)}前`,
      isOfficialPresence: false,
      lastActivityAtSec: subSec,
      lastActivitySource: 'submission',
      lastActivityDetail: detail,
    }
  }

  if (contestSec !== undefined) {
    const diffSec = Math.max(0, nowSec - contestSec)
    return {
      kind: 'unavailable',
      label: `官方不公开在线状态 · 最近参赛：${formatRelativeTimeZh(diffSec)}前`,
      isOfficialPresence: false,
      lastActivityAtSec: contestSec,
      lastActivitySource: 'contest',
      lastActivityDetail: latestContestName,
    }
  }

  if (lastCompetedDate) {
    return {
      kind: 'unavailable',
      label: `官方不公开在线状态 · 最近参赛：${lastCompetedDate}`,
      isOfficialPresence: false,
      lastActivitySource: 'contest',
    }
  }

  return {
    kind: 'unavailable',
    label: 'AtCoder 官方不公开在线/登录状态（暂无近期公开活动）',
    isOfficialPresence: false,
  }
}

/** Fetches AtCoder user profile, avatar URL, rating history, and best-effort recent submission activity. */
export async function fetchAtCoderUserProfile(
  http: AcmHttpClient,
  rawHandle: string,
  options: {
    contestType?: AtCoderContestType
    recentLimit?: number
    fetchRecentSubmissions?: boolean
    nowMs?: number
  } = {},
): Promise<UserProfileData> {
  const handle = validateUserHandle('atcoder', rawHandle)
  const contestType: AtCoderContestType = options.contestType === 'heuristic' ? 'heuristic' : 'algo'
  const recentLimit = Math.min(15, Math.max(1, Math.round(options.recentLimit ?? 6)))
  const nowMs = options.nowMs ?? Date.now()
  const nowSec = Math.floor(nowMs / 1000)

  const profileUrl =
    contestType === 'heuristic'
      ? `${ATCODER_USERS_BASE}/${encodeURIComponent(handle)}?contestType=heuristic&lang=en`
      : `${ATCODER_USERS_BASE}/${encodeURIComponent(handle)}?lang=en`
  const historyUrl =
    contestType === 'heuristic'
      ? `${ATCODER_USERS_BASE}/${encodeURIComponent(handle)}/history/json?contestType=heuristic`
      : `${ATCODER_USERS_BASE}/${encodeURIComponent(handle)}/history/json`

  const fromSec = Math.max(0, nowSec - AT_RECENT_SUBMISSIONS_WINDOW_SEC)
  const submissionsPromise: Promise<KenkooooSubmissionRow[]> =
    options.fetchRecentSubmissions !== false
      ? http
          .getJson<KenkooooSubmissionRow[]>(
            `${KENKOOOO_SUBMISSIONS_URL}?user=${encodeURIComponent(handle)}&from_second=${fromSec}`,
            { timeoutMs: AT_SUBMISSIONS_TIMEOUT_MS, maxBytes: 4 * 1024 * 1024 },
          )
          .then((rows) => (Array.isArray(rows) ? rows : []))
          .catch(() => [])
      : Promise.resolve([])

  const [pageRes, historyRows, submissions] = await Promise.all([
    http.fetchResponse(profileUrl, { method: 'GET' }),
    http.getJson<AtCoderHistoryEntryRaw[]>(historyUrl).catch(() => [] as AtCoderHistoryEntryRaw[]),
    submissionsPromise,
  ])

  if (pageRes.status === 404) {
    try {
      await pageRes.body?.cancel()
    } catch {
      // Ignore cancel error
    }
    throw new Error(`未找到 AtCoder 用户「${handle}」，请检查用户名拼写。`)
  }
  if (!pageRes.ok) {
    try {
      await pageRes.body?.cancel()
    } catch {
      // Ignore cancel error
    }
    throw new Error(`AtCoder 页面请求失败 (HTTP ${pageRes.status})`)
  }

  const pageHtml = await readResponseTextWithLimit(pageRes, 2 * 1024 * 1024, profileUrl)
  const parsedPage = parseAtCoderUserPageHtml(pageHtml)
  const { ratingHistory, latestContestSec, latestContestName } = parseAtCoderRatingHistory(historyRows)
  const recentChanges = [...ratingHistory].reverse().slice(0, recentLimit)

  const canonicalHandle = parsedPage.handle || handle
  const historyLatestRating =
    ratingHistory.length > 0 ? ratingHistory[ratingHistory.length - 1].newRating : null
  const historyMaxRating =
    ratingHistory.length > 0
      ? ratingHistory.reduce((acc, item) => Math.max(acc, item.newRating), 0)
      : null

  const rating = parsedPage.rating ?? historyLatestRating
  const maxRating = parsedPage.maxRating ?? historyMaxRating ?? rating
  const ratedMatches = parsedPage.ratedMatches ?? ratingHistory.length

  const rankStyle = resolveAtCoderRankStyle(rating, parsedPage.danTitle)
  const maxRankStyle = resolveAtCoderRankStyle(maxRating, parsedPage.danTitle)

  let latestSubmission: KenkooooSubmissionRow | undefined
  for (const sub of submissions) {
    if (!sub || !Number.isFinite(sub.epoch_second)) continue
    if (!latestSubmission || sub.epoch_second > latestSubmission.epoch_second) {
      latestSubmission = sub
    }
  }

  const onlineStatus = buildAtCoderOnlineStatus({
    latestSubmission,
    latestContestSec,
    latestContestName,
    lastCompetedDate: parsedPage.lastCompetedDate,
    nowSec,
  })

  const avatar: UserAvatarData = {
    url: parsedPage.avatarUrl,
    isDefault: parsedPage.avatarIsDefault,
  }

  return {
    platform: 'atcoder',
    contestType,
    handle: canonicalHandle,
    profileUrl:
      contestType === 'heuristic'
        ? `${ATCODER_USERS_BASE}/${encodeURIComponent(canonicalHandle)}?contestType=heuristic`
        : `${ATCODER_USERS_BASE}/${encodeURIComponent(canonicalHandle)}`,
    avatar,
    rating,
    maxRating,
    rankTitle: rankStyle.title,
    maxRankTitle: maxRating !== null ? maxRankStyle.title : undefined,
    rankColor: rankStyle.color,
    maxRankColor: maxRating !== null ? maxRankStyle.color : undefined,
    globalRank: parsedPage.globalRank,
    ratedMatches,
    country: parsedPage.country,
    organization: parsedPage.organization,
    lastCompetedDate: parsedPage.lastCompetedDate,
    onlineStatus,
    ratingHistory,
    recentChanges,
    latestDelta: recentChanges[0]?.delta ?? null,
    fetchedAtMs: nowMs,
  }
}
