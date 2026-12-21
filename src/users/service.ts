import type { PluginConfig } from '../config.js'
import type { ScoreboardImageRenderer } from '../scoreboard/renderer.js'
import type {
  AtCoderContestType,
  PluginLogger,
  ScoreboardRenderResult,
  ScoreboardTheme,
  UserProfileData,
  UserProfileQueryOptions,
  UserProfileQueryResult,
} from '../types.js'
import { LruCache, SingleflightMap } from '../utils/concurrency.js'
import type { AcmHttpClient } from '../utils/http.js'
import { formatErrorMessage } from '../utils/text.js'
import { getZonedDateParts } from '../utils/time.js'
import {
  fetchAtCoderUserProfile,
  fetchCodeforcesUserProfile,
  fetchTrustedAvatarImage,
  validateUserHandle,
} from './providers.js'
import { renderUserProfileHtml, type RenderedUserProfileHtml } from './template.js'

const MAX_PROFILE_CACHE_ENTRIES = 64
const MAX_AVATAR_CACHE_ENTRIES = 64
const AVATAR_CACHE_TTL_MS = 10 * 60 * 1000

interface CachedAvatar {
  buffer: Buffer
  mimeType: string
  dataUri: string
}

function formatDateTime(epochSec: number, timeZone: string): string {
  const p = getZonedDateParts(epochSec * 1000, timeZone)
  return `${p.dateKey} ${p.hm}`
}

function formatDateOnly(epochSec: number, timeZone: string): string {
  return getZonedDateParts(epochSec * 1000, timeZone).dateKey
}

function formatSignedDelta(delta: number): string {
  return delta > 0 ? `+${delta}` : String(delta)
}

/**
 * Queries Codeforces & AtCoder user profiles (avatar, rating, login/activity status,
 * and recent rating changes) with LRU caching, singleflight deduplication, plain-text
 * formatting, and high-DPI HTML-to-PNG card rendering.
 */
export class UserProfileService {
  private readonly profileCache = new LruCache<string, UserProfileData>(MAX_PROFILE_CACHE_ENTRIES)
  private readonly avatarCache = new LruCache<string, CachedAvatar>(MAX_AVATAR_CACHE_ENTRIES)
  private readonly inflight = new SingleflightMap()

  constructor(
    private readonly http: AcmHttpClient,
    private readonly getConfig: () => PluginConfig,
    private readonly renderer?: ScoreboardImageRenderer,
    private readonly logger?: PluginLogger,
    private readonly options: { skipAvatarDnsCheck?: boolean } = {},
  ) {}

  clearCache(): void {
    this.profileCache.clear()
    this.avatarCache.clear()
  }

  private async resolveAvatarBytes(
    avatarUrl: string,
    forceRefresh: boolean,
    nowMs: number,
  ): Promise<CachedAvatar | null> {
    if (!avatarUrl) return null
    if (!forceRefresh) {
      const cached = this.avatarCache.get(avatarUrl)
      if (cached && nowMs - cached.storedAtMs < AVATAR_CACHE_TTL_MS) {
        return cached.value
      }
    }
    return this.inflight.run(`avatar:${avatarUrl}`, async () => {
      if (!forceRefresh) {
        const rechecked = this.avatarCache.get(avatarUrl)
        if (rechecked && nowMs - rechecked.storedAtMs < AVATAR_CACHE_TTL_MS) {
          return rechecked.value
        }
      }
      const fetched = await fetchTrustedAvatarImage(this.http, avatarUrl, {
        skipDnsCheck: this.options.skipAvatarDnsCheck,
      })
      if (fetched) {
        this.avatarCache.set(avatarUrl, fetched, Date.now())
      }
      return fetched
    })
  }

  /** Fetches (or returns cached) profile data for a Codeforces or AtCoder username. */
  async fetchProfile(options: UserProfileQueryOptions): Promise<UserProfileData> {
    const cfg = this.getConfig()
    const handle = validateUserHandle(options.platform, options.handle)
    const contestType: AtCoderContestType | undefined =
      options.platform === 'atcoder'
        ? options.contestType === 'heuristic'
          ? 'heuristic'
          : 'algo'
        : undefined
    const recentLimit = Math.min(
      15,
      Math.max(1, Math.round(options.recentLimit ?? cfg.userProfile.defaultRecentCount)),
    )
    const nowMs = options.nowMs ?? Date.now()
    const ttlMs = cfg.userProfile.cacheTtlSec * 1000
    const cacheKey = `${options.platform}:${contestType ?? 'default'}:${handle.toLowerCase()}`

    const sliceProfile = (base: UserProfileData): UserProfileData => {
      const recentChanges = [...base.ratingHistory].reverse().slice(0, recentLimit)
      return {
        ...base,
        recentChanges,
        latestDelta: recentChanges[0]?.delta ?? null,
      }
    }

    let profile: UserProfileData | undefined
    if (!options.forceRefresh) {
      const cached = this.profileCache.get(cacheKey)
      if (cached && nowMs - cached.storedAtMs < ttlMs) {
        profile = sliceProfile(cached.value)
      }
    }

    if (!profile) {
      const flightKey = options.forceRefresh ? `profile-fresh:${cacheKey}` : `profile:${cacheKey}`
      const fetched = await this.inflight.run(flightKey, async () => {
        if (!options.forceRefresh) {
          const rechecked = this.profileCache.get(cacheKey)
          if (rechecked && nowMs - rechecked.storedAtMs < ttlMs) {
            return rechecked.value
          }
        }
        const data =
          options.platform === 'codeforces'
            ? await fetchCodeforcesUserProfile(this.http, handle, { recentLimit: 15, nowMs })
            : await fetchAtCoderUserProfile(this.http, handle, {
                contestType,
                recentLimit: 15,
                fetchRecentSubmissions: cfg.userProfile.fetchAtCoderRecentSubmissions,
                nowMs,
              })
        this.profileCache.set(cacheKey, data, nowMs)
        return data
      })
      profile = sliceProfile(fetched)
    }

    if (options.includeAvatarBytes !== false && profile.avatar.url && !profile.avatar.dataUri) {
      const avatarBytes = await this.resolveAvatarBytes(
        profile.avatar.url,
        Boolean(options.forceRefresh),
        nowMs,
      )
      if (avatarBytes) {
        profile = {
          ...profile,
          avatar: {
            ...profile.avatar,
            mimeType: avatarBytes.mimeType,
            dataUri: avatarBytes.dataUri,
            buffer: avatarBytes.buffer,
          },
        }
      }
    }

    return profile
  }

  /** Renders a user profile to a self-contained HTML card document. */
  renderProfileHtml(
    profile: UserProfileData,
    options: { theme?: ScoreboardTheme; timeZone?: string } = {},
  ): RenderedUserProfileHtml {
    const cfg = this.getConfig()
    return renderUserProfileHtml(profile, {
      theme: options.theme ?? cfg.userProfile.imageTheme,
      timeZone: options.timeZone ?? cfg.timezone,
      generatedAtMs: profile.fetchedAtMs,
    })
  }

  /** Renders a user profile HTML card into a crisp PNG Buffer using the shared headless renderer. */
  async renderProfileImage(
    profile: UserProfileData,
    options: { theme?: ScoreboardTheme; timeZone?: string } = {},
  ): Promise<ScoreboardRenderResult> {
    if (!this.renderer) {
      throw new Error('图片渲染器未初始化')
    }
    const cfg = this.getConfig()
    const theme = options.theme ?? cfg.userProfile.imageTheme
    const timeZone = options.timeZone ?? cfg.timezone
    const { html, suggestedWidth, rootId } = this.renderProfileHtml(profile, { theme, timeZone })
    const cacheKey = [
      'user-profile',
      profile.platform,
      profile.contestType ?? 'default',
      profile.handle.toLowerCase(),
      theme,
      profile.recentChanges.length,
      profile.fetchedAtMs,
      cfg.scoreboard.imageScale,
    ].join('|')

    const estimatedHeight = 460 + (profile.ratingHistory.length >= 2 ? 270 : 0) + profile.recentChanges.length * 64
    return this.renderer.renderHtmlToPng(html, {
      width: suggestedWidth,
      scale: cfg.scoreboard.imageScale,
      estimatedHeight,
      cacheKey,
      cacheTtlMs: cfg.userProfile.cacheTtlSec * 1000,
      rootId,
    })
  }

  /** Formats a concise, readable plain-text summary (used for `-T` mode and fallback). */
  formatProfileMessage(
    profile: UserProfileData,
    options: { timeZone?: string } = {},
  ): string {
    const timeZone = options.timeZone ?? this.getConfig().timezone
    const platformLabel =
      profile.platform === 'codeforces'
        ? 'Codeforces'
        : `AtCoder (${profile.contestType === 'heuristic' ? 'Heuristic' : 'Algorithm'})`

    const lines: string[] = [`👤 ${platformLabel} 用户信息：${profile.handle}`]

    // Rating summary
    if (profile.rating !== null) {
      const deltaPart = profile.latestDelta !== null ? `（最近 ${formatSignedDelta(profile.latestDelta)}）` : ''
      const maxPart =
        profile.maxRating !== null
          ? ` | 最高 ${profile.maxRating}${profile.maxRankTitle ? ` (${profile.maxRankTitle})` : ''}`
          : ''
      lines.push(`🏅 Rating：${profile.rating} [${profile.rankTitle}]${deltaPart}${maxPart}`)
    } else {
      lines.push(`🏅 Rating：Unrated（暂无 Rated 比赛记录）`)
    }

    // Meta line
    const metaParts: string[] = []
    if (profile.globalRank) metaParts.push(`排名 ${profile.globalRank}`)
    metaParts.push(`Rated 场次 ${profile.ratedMatches}`)
    if (profile.organization) metaParts.push(profile.organization)
    if (profile.country) metaParts.push(profile.country)
    if (typeof profile.contribution === 'number') {
      metaParts.push(`贡献 ${formatSignedDelta(profile.contribution)}`)
    }
    if (metaParts.length > 0) {
      lines.push(`📌 资料：${metaParts.join(' | ')}`)
    }

    // Login / Online status
    const st = profile.onlineStatus
    if (st.isOfficialPresence) {
      const icon = st.kind === 'online' ? '🟢' : '⚪'
      const tsNote = st.lastOnlineAtSec ? `（${formatDateTime(st.lastOnlineAtSec, timeZone)}）` : ''
      lines.push(`${icon} 登录状态：${st.label}${tsNote}`)
    } else {
      const icon = st.kind === 'active_recent' ? '🟡' : 'ℹ️'
      const detailParts: string[] = [st.label]
      if (st.lastActivityAtSec) {
        detailParts.push(formatDateTime(st.lastActivityAtSec, timeZone))
      }
      if (st.lastActivityDetail) {
        detailParts.push(st.lastActivityDetail)
      }
      lines.push(`${icon} 活跃状态：${detailParts.join(' · ')}`)
    }

    // Avatar URL reference
    if (profile.avatar.url) {
      lines.push(`🖼️ 头像：${profile.avatar.url}`)
    }

    // Recent rating changes
    if (profile.recentChanges.length > 0) {
      lines.push(`📈 最近 ${profile.recentChanges.length} 场 Rating 变化：`)
      for (const ch of profile.recentChanges) {
        const dateStr = ch.timestampSec > 0 ? formatDateOnly(ch.timestampSec, timeZone) : '—'
        const rankStr = ch.rank > 0 ? `#${ch.rank}` : '-'
        const perfStr = typeof ch.performance === 'number' ? ` Perf ${ch.performance}` : ''
        lines.push(
          `• [${dateStr}] ${ch.contestName} (${rankStr}${perfStr})：${ch.oldRating} → ${ch.newRating} (${formatSignedDelta(ch.delta)})`,
        )
      }
    } else {
      lines.push('📈 最近 Rating 变化：暂无 Rated 比赛记录')
    }

    lines.push(`🔗 主页：${profile.profileUrl}`)
    return lines.join('\n')
  }

  /** High-level query returning profile data, text summary, HTML card, and optional PNG screenshot. */
  async queryUser(options: UserProfileQueryOptions): Promise<UserProfileQueryResult> {
    const cfg = this.getConfig()
    const profile = await this.fetchProfile(options)
    const message = this.formatProfileMessage(profile, { timeZone: cfg.timezone })
    const { html } = this.renderProfileHtml(profile, {
      theme: options.theme,
      timeZone: cfg.timezone,
    })

    const shouldRenderImage = options.renderImage ?? cfg.userProfile.renderMode === 'image'
    let image: ScoreboardRenderResult | undefined
    let renderError: string | undefined

    if (shouldRenderImage && this.renderer) {
      try {
        image = await this.renderProfileImage(profile, {
          theme: options.theme,
          timeZone: cfg.timezone,
        })
      } catch (err) {
        renderError = formatErrorMessage(err)
        this.logger?.warn(`用户信息卡片渲染失败，已自动回退头像+文本发送：${renderError}`)
      }
    }

    return { profile, message, html, image, renderError }
  }
}
