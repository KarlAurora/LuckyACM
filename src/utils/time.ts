/** Timezone-aware date/time formatting and daily schedule window helpers. */

export interface ZonedDateParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  dateKey: string
  hm: string
  weekday: string
}

const WEEKDAY_ZH: Record<string, string> = {
  Sun: '周日',
  Mon: '周一',
  Tue: '周二',
  Wed: '周三',
  Thu: '周四',
  Fri: '周五',
  Sat: '周六',
}

const MAX_FORMATTER_CACHE = 64
const formatterCache = new Map<string, Intl.DateTimeFormat>()
const validatedTzCache = new Map<string, string>()

function getCachedFormatter(timeZone: string): Intl.DateTimeFormat {
  const tz = resolveSafeTimeZone(timeZone)
  const cached = formatterCache.get(tz)
  if (cached) return cached

  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  })
  if (formatterCache.size >= MAX_FORMATTER_CACHE) {
    const oldest = formatterCache.keys().next().value
    if (oldest !== undefined) formatterCache.delete(oldest)
  }
  formatterCache.set(tz, fmt)
  return fmt
}

/** Validates an IANA timezone string, falling back to `Asia/Shanghai` if invalid (memoized). */
export function resolveSafeTimeZone(timeZone: string): string {
  const key = String(timeZone || '').trim() || 'Asia/Shanghai'
  const cached = validatedTzCache.get(key)
  if (cached) return cached

  let resolved = 'Asia/Shanghai'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: key })
    resolved = key
  } catch {
    resolved = 'Asia/Shanghai'
  }
  if (validatedTzCache.size >= MAX_FORMATTER_CACHE) {
    const oldest = validatedTzCache.keys().next().value
    if (oldest !== undefined) validatedTzCache.delete(oldest)
  }
  validatedTzCache.set(key, resolved)
  return resolved
}

/** Breaks a timestamp (ms) into calendar & clock components in the target IANA timezone. */
export function getZonedDateParts(timestampMs: number, timeZone = 'Asia/Shanghai'): ZonedDateParts {
  const formatter = getCachedFormatter(timeZone)
  const parts = formatter.formatToParts(new Date(timestampMs))
  const map = new Map<string, string>()
  for (const part of parts) {
    map.set(part.type, part.value)
  }

  const year = Number(map.get('year') ?? 1970)
  const month = Number(map.get('month') ?? 1)
  const day = Number(map.get('day') ?? 1)
  const rawHour = Number(map.get('hour') ?? 0)
  const hour = rawHour === 24 ? 0 : rawHour
  const minute = Number(map.get('minute') ?? 0)
  const second = Number(map.get('second') ?? 0)
  const wdRaw = map.get('weekday') ?? ''

  const mm = String(month).padStart(2, '0')
  const dd = String(day).padStart(2, '0')
  const hh = String(hour).padStart(2, '0')
  const mi = String(minute).padStart(2, '0')

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dateKey: `${year}-${mm}-${dd}`,
    hm: `${hh}:${mi}`,
    weekday: WEEKDAY_ZH[wdRaw] ?? wdRaw,
  }
}

/** Normalizes user-supplied `HH:MM` (including `9:00`, `09:05`, `9点半`, `早上8点`) into `HH:MM`. */
export function normalizePushTime(input: string): string | null {
  const trimmed = input.trim()
  const direct = /^([01]?\d|2[0-3])[:：]([0-5]\d)$/.exec(trimmed)
  if (direct) {
    return `${direct[1].padStart(2, '0')}:${direct[2]}`
  }
  const chinese = /^(?:(早上|上午|清晨|中午|下午|晚上|傍晚)\s*)?(\d{1,2})\s*[点时](?:\s*(半|(\d{1,2})\s*分?))?$/.exec(
    trimmed,
  )
  if (chinese) {
    const period = chinese[1] ?? ''
    let hour = Number(chinese[2])
    const minute = chinese[3] === '半' ? 30 : chinese[4] ? Number(chinese[4]) : 0
    if (period === '下午' || period === '晚上' || period === '傍晚') {
      if (hour >= 1 && hour <= 11) hour += 12
    }
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
    }
  }
  return null
}

/** Checks whether `currentHm` is at or past `targetHm` within a `graceMinutes` trigger window. */
export function isWithinDailyScheduleWindow(
  currentHm: string,
  targetHm: string,
  graceMinutes = 10,
): boolean {
  const cur = parseHmToMinutes(currentHm)
  const target = parseHmToMinutes(targetHm)
  if (cur === null || target === null) return false
  return cur >= target && cur <= target + graceMinutes
}

export function parseHmToMinutes(hm: string): number | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(hm.trim())
  if (!match) return null
  return Number(match[1]) * 60 + Number(match[2])
}

/** Formats epoch seconds into `MM-DD HH:MM` in the configured timezone. */
export function formatShortDateTime(epochSec: number, timeZone = 'Asia/Shanghai'): string {
  const p = getZonedDateParts(epochSec * 1000, timeZone)
  return `${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${p.hm}`
}

/** Formats epoch seconds into `HH:MM` in the configured timezone. */
export function formatTimeOnly(epochSec: number, timeZone = 'Asia/Shanghai'): string {
  return getZonedDateParts(epochSec * 1000, timeZone).hm
}

/** Formats duration in seconds as human-readable Chinese (`2h30m` / `1h40m` / `5h`). */
export function formatDuration(durationSec: number): string {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return '未知'
  const totalMin = Math.round(durationSec / 60)
  const days = Math.floor(totalMin / (24 * 60))
  const hours = Math.floor((totalMin % (24 * 60)) / 60)
  const mins = totalMin % 60
  const parts: string[] = []
  if (days > 0) parts.push(`${days}天`)
  if (hours > 0) parts.push(`${hours}小时`)
  if (mins > 0 || parts.length === 0) parts.push(`${mins}分`)
  return parts.join('')
}

/** Normalizes an epoch timestamp that may be either seconds or milliseconds into seconds. */
export function normalizeEpochSeconds(raw: unknown): number {
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0) return 0
  return num >= 1e12 ? Math.floor(num / 1000) : Math.floor(num)
}

/**
 * Parses a local datetime string like `2026-12-18 19:00` with an explicit UTC offset (default `+08:00`)
 * into Unix epoch seconds.
 */
export function parseOffsetDateTimeToSec(text: string, defaultOffset = '+08:00'): number | null {
  const cleaned = text.trim().replace(/\s+/g, ' ')
  // Already contains offset like +0900, +09:00, Z
  const hasOffset = /(?:[+-]\d{2}:?\d{2}|Z)$/i.test(cleaned)
  let iso = cleaned.replace(' ', 'T')
  if (!hasOffset) {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(iso)) {
      iso = `${iso}:00${defaultOffset}`
    } else {
      iso = `${iso}${defaultOffset}`
    }
  } else {
    iso = iso.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
  }
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
}

/** Returns true if an event's start time falls on the same local calendar day as `nowMs` (or is currently running). */
export function isSameZonedDay(epochSec: number, nowMs: number, timeZone = 'Asia/Shanghai'): boolean {
  const eventDay = getZonedDateParts(epochSec * 1000, timeZone).dateKey
  const today = getZonedDateParts(nowMs, timeZone).dateKey
  return eventDay === today
}
