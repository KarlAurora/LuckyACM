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

/** Grace window (minutes) during which a due daily problem push may still fire after `pushTime`. */
export const DAILY_PROBLEM_GRACE_MINUTES = 30

export interface DailyPushCycle {
  /** Local calendar date (`YYYY-MM-DD`) on which this push-to-push cycle began. */
  dateKey: string
  /** Canonical push-cycle identifier (`YYYY-MM-DD@HH:MM`). */
  cycleKey: string
  /** Normalized `HH:MM` push boundary used to calculate this cycle. */
  pushTime: string
  /** Epoch ms when this push cycle started (`dateKey` at `pushTime` in `timeZone`). */
  startAtMs: number
  /** Epoch ms when the next push cycle starts (`nextPushDateKey` at `pushTime` in `timeZone`). */
  nextPushAtMs: number
  /** Local calendar date (`YYYY-MM-DD`) of the next push boundary. */
  nextPushDateKey: string
}

function addDaysToYmd(
  year: number,
  month: number,
  day: number,
  deltaDays: number,
): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays))
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  }
}

function formatYmd(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** Adds `deltaDays` (positive or negative) to a `YYYY-MM-DD` date key cleanly across month/year/leap boundaries. */
export function addDaysToDateKey(dateKey: string, deltaDays: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim())
  if (!match) return dateKey
  const next = addDaysToYmd(Number(match[1]), Number(match[2]), Number(match[3]), deltaDays)
  return formatYmd(next.year, next.month, next.day)
}

/**
 * Converts a local wall-clock `(year, month, day, hour, minute)` in an IANA `timeZone`
 * into UTC epoch milliseconds (exact for both fixed-offset and DST timezones).
 */
export function zonedDateTimeToEpochMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone = 'Asia/Shanghai',
): number {
  const tz = resolveSafeTimeZone(timeZone)
  const targetUtcAsLocal = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  let guess = targetUtcAsLocal
  for (let i = 0; i < 4; i++) {
    const p = getZonedDateParts(guess, tz)
    const guessAsLocal = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0)
    const diff = targetUtcAsLocal - guessAsLocal
    if (diff === 0) break
    guess += diff
  }
  return guess
}

/** Converts a local `YYYY-MM-DD` date key and `HH:MM` push time in `timeZone` into UTC epoch milliseconds. */
export function getZonedDateTimeMs(
  dateKey: string,
  hm: string,
  timeZone = 'Asia/Shanghai',
): number | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim())
  const mins = parseHmToMinutes(hm)
  if (!dateMatch || mins === null) return null
  const hour = Math.floor(mins / 60)
  const minute = mins % 60
  return zonedDateTimeToEpochMs(
    Number(dateMatch[1]),
    Number(dateMatch[2]),
    Number(dateMatch[3]),
    hour,
    minute,
    timeZone,
  )
}

/**
 * Computes the active push-to-push daily cycle `[startAtMs, nextPushAtMs)` containing `nowMs`.
 *
 * A "daily problem day" runs from this scheduled push (`pushTime`) until the next day's `pushTime`:
 * - If local clock at `nowMs` is at or after `pushTime`, the cycle started today at `pushTime` and
 *   runs until tomorrow at `pushTime`.
 * - If local clock at `nowMs` is before `pushTime`, today's push has not happened yet, so the active
 *   cycle started yesterday at `pushTime` and runs until today at `pushTime`.
 */
export function getDailyPushCycle(
  nowMs: number,
  pushTime: string,
  timeZone = 'Asia/Shanghai',
): DailyPushCycle {
  const tz = resolveSafeTimeZone(timeZone)
  const normalizedPushTime = normalizePushTime(pushTime) ?? '09:00'
  const pushMinutes = parseHmToMinutes(normalizedPushTime) ?? 9 * 60
  const pushHour = Math.floor(pushMinutes / 60)
  const pushMin = pushMinutes % 60

  const zoned = getZonedDateParts(nowMs, tz)
  const currentMinutes = zoned.hour * 60 + zoned.minute

  let startYmd =
    currentMinutes >= pushMinutes
      ? { year: zoned.year, month: zoned.month, day: zoned.day }
      : addDaysToYmd(zoned.year, zoned.month, zoned.day, -1)
  let endYmd = addDaysToYmd(startYmd.year, startYmd.month, startYmd.day, 1)

  let startAtMs = zonedDateTimeToEpochMs(
    startYmd.year,
    startYmd.month,
    startYmd.day,
    pushHour,
    pushMin,
    tz,
  )
  let nextPushAtMs = zonedDateTimeToEpochMs(
    endYmd.year,
    endYmd.month,
    endYmd.day,
    pushHour,
    pushMin,
    tz,
  )

  // Safety guard around DST spring-forward transitions when wall-clock hour shifts slightly
  if (nowMs < startAtMs) {
    endYmd = startYmd
    startYmd = addDaysToYmd(startYmd.year, startYmd.month, startYmd.day, -1)
    nextPushAtMs = startAtMs
    startAtMs = zonedDateTimeToEpochMs(
      startYmd.year,
      startYmd.month,
      startYmd.day,
      pushHour,
      pushMin,
      tz,
    )
  } else if (nowMs >= nextPushAtMs) {
    startYmd = endYmd
    endYmd = addDaysToYmd(endYmd.year, endYmd.month, endYmd.day, 1)
    startAtMs = nextPushAtMs
    nextPushAtMs = zonedDateTimeToEpochMs(
      endYmd.year,
      endYmd.month,
      endYmd.day,
      pushHour,
      pushMin,
      tz,
    )
  }

  const dateKey = formatYmd(startYmd.year, startYmd.month, startYmd.day)
  const nextPushDateKey = formatYmd(endYmd.year, endYmd.month, endYmd.day)
  return {
    dateKey,
    cycleKey: `${dateKey}@${normalizedPushTime}`,
    pushTime: normalizedPushTime,
    startAtMs,
    nextPushAtMs,
    nextPushDateKey,
  }
}

/** Formats a push-to-push daily cycle window as `YYYY-MM-DD HH:MM ~ MM-DD HH:MM` (or includes end year across year-end). */
export function formatDailyCycleRange(
  startAtMs: number,
  nextPushAtMs: number,
  timeZone = 'Asia/Shanghai',
): string {
  const start = getZonedDateParts(startAtMs, timeZone)
  const end = getZonedDateParts(nextPushAtMs, timeZone)
  if (start.year === end.year) {
    const endMd = `${String(end.month).padStart(2, '0')}-${String(end.day).padStart(2, '0')}`
    return `${start.dateKey} ${start.hm} ~ ${endMd} ${end.hm}`
  }
  return `${start.dateKey} ${start.hm} ~ ${end.dateKey} ${end.hm}`
}
