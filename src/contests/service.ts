import type { PluginConfig } from '../config.js'
import type {
  ContestFetchResult,
  ContestFetchWarning,
  ContestItem,
  ContestPlatform,
  PluginLogger,
} from '../types.js'
import { SingleflightMap } from '../utils/concurrency.js'
import type { AcmHttpClient } from '../utils/http.js'
import { formatErrorMessage } from '../utils/text.js'
import {
  formatDuration,
  formatShortDateTime,
  formatTimeOnly,
  getZonedDateParts,
  isSameZonedDay,
} from '../utils/time.js'
import {
  CONTEST_PLATFORM_SHORT,
  fetchAtCoderContests,
  fetchCodeforcesContests,
  fetchLuoguContests,
  fetchNowCoderContests,
  fetchXcpcioScheduleContests,
} from './providers.js'

interface PlatformCacheEntry {
  contests: ContestItem[]
  fetchedAtMs: number
}

/**
 * Aggregates online competitive programming contests across Codeforces, AtCoder, NowCoder,
 * Luogu, and XCPCIO with per-platform TTL caching and partial-failure resilience.
 */
export class ContestTrackerService {
  private readonly cache = new Map<ContestPlatform, PlatformCacheEntry>()
  private readonly inflight = new SingleflightMap()

  constructor(
    private readonly http: AcmHttpClient,
    private readonly getConfig: () => PluginConfig,
    private readonly logger?: PluginLogger,
  ) {}

  clearCache(): void {
    this.cache.clear()
  }

  /** Fetches active & upcoming contests for the given platforms. */
  async fetchContests(
    platforms: ContestPlatform[],
    options: { nowMs?: number; forceRefresh?: boolean } = {},
  ): Promise<ContestFetchResult> {
    const cfg = this.getConfig()
    const nowMs = options.nowMs ?? Date.now()
    const ttlMs = cfg.contests.cacheTtlSec * 1000
    const uniquePlatforms = [...new Set(platforms)]

    const warnings: ContestFetchWarning[] = []
    const allContests: ContestItem[] = []

    const results = await Promise.allSettled(
      uniquePlatforms.map(async (platform) => {
        const cached = this.cache.get(platform)
        if (!options.forceRefresh && cached && nowMs - cached.fetchedAtMs < ttlMs) {
          return { platform, contests: cached.contests }
        }
        const flightKey = options.forceRefresh ? `fresh:${platform}` : `platform:${platform}`
        const fetched = await this.inflight.run(flightKey, async () => {
          if (!options.forceRefresh) {
            const rechecked = this.cache.get(platform)
            if (rechecked && nowMs - rechecked.fetchedAtMs < ttlMs) {
              return rechecked.contests
            }
          }
          const data = await this.fetchSinglePlatform(platform, nowMs)
          this.cache.set(platform, { contests: data, fetchedAtMs: nowMs })
          return data
        })
        return { platform, contests: fetched }
      }),
    )

    for (let i = 0; i < results.length; i++) {
      const outcome = results[i]
      const platform = uniquePlatforms[i]
      if (outcome.status === 'fulfilled') {
        allContests.push(...outcome.value.contests)
      } else {
        const msg = formatErrorMessage(outcome.reason)
        warnings.push({ platform, message: msg })
        this.logger?.warn(`拉取 ${platform} 比赛列表失败：${msg}`)
        // Fall back to stale cache if available
        const stale = this.cache.get(platform)
        if (stale) allContests.push(...stale.contests)
      }
    }

    const nowSec = Math.floor(nowMs / 1000)
    const normalized = allContests
      .filter((c) => c.endTimeSec > nowSec)
      .map((c) => ({
        ...c,
        phase: c.startTimeSec <= nowSec ? ('running' as const) : ('upcoming' as const),
      }))
      .sort((a, b) => a.startTimeSec - b.startTimeSec || a.name.localeCompare(b.name))

    return {
      contests: normalized,
      warnings,
      fetchedAtMs: nowMs,
    }
  }

  /** Returns contests running right now or starting on today's local date in `config.timezone`. */
  async getTodayContests(
    platforms?: ContestPlatform[],
    options: { nowMs?: number; forceRefresh?: boolean } = {},
  ): Promise<ContestFetchResult> {
    const cfg = this.getConfig()
    const nowMs = options.nowMs ?? Date.now()
    const targetPlatforms = platforms?.length ? platforms : cfg.contests.defaultPlatforms
    const result = await this.fetchContests(targetPlatforms, {
      nowMs,
      forceRefresh: options.forceRefresh,
    })

    const today = result.contests.filter(
      (c) => c.phase === 'running' || isSameZonedDay(c.startTimeSec, nowMs, cfg.timezone),
    )

    return {
      ...result,
      contests: today,
    }
  }

  /** Returns running and upcoming contests within the next `days` days (default 3). */
  async getUpcomingContests(
    platforms?: ContestPlatform[],
    options: { days?: number; nowMs?: number; forceRefresh?: boolean } = {},
  ): Promise<ContestFetchResult> {
    const cfg = this.getConfig()
    const nowMs = options.nowMs ?? Date.now()
    const days = Math.max(1, Math.min(30, Math.round(options.days ?? 3)))
    const limitSec = Math.floor(nowMs / 1000) + days * 86400
    const targetPlatforms = platforms?.length ? platforms : cfg.contests.defaultPlatforms

    const result = await this.fetchContests(targetPlatforms, {
      nowMs,
      forceRefresh: options.forceRefresh,
    })

    return {
      ...result,
      contests: result.contests.filter((c) => c.phase === 'running' || c.startTimeSec <= limitSec),
    }
  }

  /** Formats a contest list into a readable QQ message. */
  formatContestMessage(
    contests: ContestItem[],
    options: {
      title?: string
      warnings?: ContestFetchWarning[]
      timeZone?: string
      nowMs?: number
      includeDate?: boolean
      maxItems?: number
    } = {},
  ): string {
    const tz = options.timeZone ?? this.getConfig().timezone
    const nowMs = options.nowMs ?? Date.now()
    const zoned = getZonedDateParts(nowMs, tz)
    const header = options.title ?? `📅 今日在线比赛日程（${zoned.dateKey} ${zoned.weekday}）`
    const maxItems = options.maxItems ?? 18

    if (contests.length === 0) {
      const lines = [header, '今天暂无符合条件的在线比赛，安心补题吧！']
      if (options.warnings && options.warnings.length > 0) {
        lines.push(`⚠️ 部分平台拉取失败：${options.warnings.map((w) => w.platform).join(', ')}`)
      }
      return lines.join('\n')
    }

    const lines: string[] = [header]
    const shown = contests.slice(0, maxItems)
    shown.forEach((contest, idx) => {
      const badge = CONTEST_PLATFORM_SHORT[contest.platform] ?? contest.platform.toUpperCase()
      const statusTag = contest.phase === 'running' ? '🔴 进行中' : '⏰ 未开始'
      const timeRange = options.includeDate
        ? `${formatShortDateTime(contest.startTimeSec, tz)} ~ ${formatTimeOnly(contest.endTimeSec, tz)}`
        : `${formatTimeOnly(contest.startTimeSec, tz)} ~ ${formatTimeOnly(contest.endTimeSec, tz)}`
      const duration = formatDuration(contest.durationSec)
      const ratedPart = contest.rated ? ` | ${contest.rated}` : ''
      lines.push(
        `${idx + 1}. [${badge}] ${contest.name}`,
        `   ${statusTag} | ${timeRange}（${duration}）${ratedPart}`,
        `   🔗 ${contest.url}`,
      )
    })

    if (contests.length > shown.length) {
      lines.push(`……其余 ${contests.length - shown.length} 场比赛已省略`)
    }

    if (options.warnings && options.warnings.length > 0) {
      lines.push(`⚠️ 部分平台暂不可用：${options.warnings.map((w) => w.platform).join(', ')}`)
    }

    return lines.join('\n')
  }

  /** Formats a pre-contest countdown alert message. */
  formatPreAlertMessage(contest: ContestItem, minutesBefore: number, timeZone?: string): string {
    const tz = timeZone ?? this.getConfig().timezone
    const badge = CONTEST_PLATFORM_SHORT[contest.platform] ?? contest.platform.toUpperCase()
    return [
      `🔔 赛前提醒：距离开赛约 ${minutesBefore} 分钟！`,
      `[${badge}] ${contest.name}`,
      `⏰ 时间：${formatShortDateTime(contest.startTimeSec, tz)} ~ ${formatTimeOnly(contest.endTimeSec, tz)}（${formatDuration(contest.durationSec)}）`,
      `🔗 ${contest.url}`,
    ].join('\n')
  }

  private async fetchSinglePlatform(
    platform: ContestPlatform,
    nowMs: number,
  ): Promise<ContestItem[]> {
    const cfg = this.getConfig()
    switch (platform) {
      case 'codeforces':
        return fetchCodeforcesContests(this.http, {
          includeGym: cfg.contests.includeCodeforcesGym,
          nowMs,
        })
      case 'atcoder':
        return fetchAtCoderContests(this.http, { nowMs })
      case 'nowcoder':
        return fetchNowCoderContests(this.http, { nowMs })
      case 'luogu':
        return fetchLuoguContests(this.http, { nowMs })
      case 'xcpcio':
        return fetchXcpcioScheduleContests(this.http, {
          dataBaseUrl: cfg.scoreboard.xcpcioDataBaseUrl,
          boardWebUrl: cfg.scoreboard.xcpcioBoardWebUrl,
          nowMs,
        })
    }
  }
}
