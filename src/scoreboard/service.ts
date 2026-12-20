import type { PluginConfig } from '../config.js'
import type {
  LLBotPuppeteerService,
  MedalKind,
  PluginLogger,
  ScoreboardQueryOptions,
  ScoreboardQueryResult,
  ScoreboardRenderResult,
  ScoreboardTheme,
  ScoreboardViewMeta,
  XcpcioBoardSnapshot,
  XcpcioContestSummary,
  XcpcioProblemStatus,
  XcpcioTeamStanding,
} from '../types.js'
import { LruCache, SingleflightMap } from '../utils/concurrency.js'
import {
  assertSafePublicUrl,
  SCOREBOARD_MAX_HTTP_BYTES,
  type AcmHttpClient,
} from '../utils/http.js'
import { formatErrorMessage, normalizeMatchText } from '../utils/text.js'
import { formatShortDateTime } from '../utils/time.js'
import {
  ScoreboardImageRenderer,
  type ScoreboardRendererStatus,
} from './renderer.js'
import {
  renderScoreboardHtml,
  type RenderedScoreboardHtml,
} from './template.js'
import {
  computeXcpcioBoardSnapshot,
  flattenContestListTree,
  matchTeamStandingTokens,
  orderTeamHiddenProblemsCcpc,
  parseXcpcioTargetInput,
  resolveScoreboardViewMeta,
  type XcpcioContestTree,
  type XcpcioRawConfig,
  type XcpcioRawRun,
} from './xcpcio.js'

const MEDAL_BADGE: Record<MedalKind, string> = {
  gold: '🥇金',
  silver: '🥈银',
  bronze: '🥉铜',
}

const MAX_SNAPSHOT_CACHE_ENTRIES = 16

interface ContestListCache {
  contests: XcpcioContestSummary[]
  fetchedAtMs: number
}

function getOriginSafe(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).origin.toLowerCase()
  } catch {
    return null
  }
}

/**
 * Fetches live and archived ICPC / CCPC scoreboards from XCPCIO (or custom XCPCIO-format URLs)
 * and supports ranking lookup by team name, school (organization), or contestant name.
 */
export class ScoreboardService {
  private contestListCache: ContestListCache | null = null
  private readonly snapshotCache = new LruCache<string, XcpcioBoardSnapshot>(MAX_SNAPSHOT_CACHE_ENTRIES)
  private readonly inflight = new SingleflightMap()
  readonly renderer: ScoreboardImageRenderer

  constructor(
    private readonly http: AcmHttpClient,
    private readonly getConfig: () => PluginConfig,
    private readonly logger?: PluginLogger,
  ) {
    this.renderer = new ScoreboardImageRenderer(
      () => this.getConfig().scoreboard.browserExecutablePath,
      logger,
    )
  }

  attachPuppeteer(service: LLBotPuppeteerService): () => void {
    return this.renderer.attachPuppeteer(service)
  }

  getRendererStatus(): ScoreboardRendererStatus {
    return this.renderer.getStatus()
  }

  clearCache(): void {
    this.contestListCache = null
    this.snapshotCache.clear()
    this.renderer.clearCache()
  }

  async dispose(): Promise<void> {
    await this.renderer.dispose()
  }

  /** Lists all indexed XCPCIO contests with TTL caching. */
  async listContests(options: {
    status?: 'running' | 'upcoming' | 'finished' | 'all'
    keyword?: string
    limit?: number
    forceRefresh?: boolean
    nowMs?: number
  } = {}): Promise<XcpcioContestSummary[]> {
    const cfg = this.getConfig()
    const nowMs = options.nowMs ?? Date.now()
    const ttlMs = cfg.scoreboard.contestListCacheTtlSec * 1000

    let contests: XcpcioContestSummary[]
    if (!options.forceRefresh && this.contestListCache && nowMs - this.contestListCache.fetchedAtMs < ttlMs) {
      contests = this.contestListCache.contests
    } else {
      const indexUrl = `${cfg.scoreboard.xcpcioDataBaseUrl.replace(/\/+$/, '')}/index/contest_list.json`
      contests = await this.inflight.run(`contest-list:${indexUrl}`, async () => {
        if (!options.forceRefresh && this.contestListCache && nowMs - this.contestListCache.fetchedAtMs < ttlMs) {
          return this.contestListCache.contests
        }
        const tree = await this.http.getJson<XcpcioContestTree>(indexUrl, {
          maxBytes: SCOREBOARD_MAX_HTTP_BYTES,
        })
        const flattened = flattenContestListTree(
          tree,
          cfg.scoreboard.xcpcioDataBaseUrl,
          cfg.scoreboard.xcpcioBoardWebUrl,
          nowMs,
        )
        this.contestListCache = { contests: flattened, fetchedAtMs: nowMs }
        return flattened
      })
    }

    let filtered = contests
    if (options.status && options.status !== 'all') {
      filtered = filtered.filter((c) => c.status === options.status)
    }
    if (options.keyword?.trim()) {
      const tokens = normalizeMatchText(options.keyword).split(' ').filter(Boolean)
      filtered = filtered.filter((c) => {
        const hay = normalizeMatchText(`${c.name} ${c.path} ${c.category}`)
        return tokens.every((t) => hay.includes(t))
      })
    }

    // Prioritize running -> upcoming -> most recently started finished
    const orderWeight = { running: 0, upcoming: 1, finished: 2 } as const
    filtered = [...filtered].sort((a, b) => {
      if (orderWeight[a.status] !== orderWeight[b.status]) {
        return orderWeight[a.status] - orderWeight[b.status]
      }
      if (a.status === 'upcoming') return a.startTimeSec - b.startTimeSec
      return b.startTimeSec - a.startTimeSec
    })

    if (options.limit && options.limit > 0) {
      return filtered.slice(0, options.limit)
    }
    return filtered
  }

  /** Returns currently ongoing ICPC / CCPC contests on XCPCIO. */
  async getRunningContests(options: { forceRefresh?: boolean; nowMs?: number } = {}): Promise<XcpcioContestSummary[]> {
    return this.listContests({ status: 'running', ...options })
  }

  /** Resolves a contest summary from an explicit path/URL, a search keyword, or currently live contests. */
  async resolveContestTargets(
    options: {
      contestPath?: string
      dataBaseUrl?: string
      contestQuery?: string
      forceRefresh?: boolean
      nowMs?: number
    } = {},
  ): Promise<XcpcioContestSummary[]> {
    const cfg = this.getConfig()
    const nowMs = options.nowMs ?? Date.now()

    // 1. Explicit custom dataBaseUrl or board path/URL
    const rawTarget = options.dataBaseUrl?.trim() || options.contestPath?.trim()
    if (rawTarget) {
      const parsed = parseXcpcioTargetInput(
        rawTarget,
        cfg.scoreboard.xcpcioDataBaseUrl,
        cfg.scoreboard.xcpcioBoardWebUrl,
      )
      if (parsed) {
        if (parsed.isCustomHost) {
          await assertSafePublicUrl(parsed.dataBaseUrl)
        }
        // Try enriching with metadata from index when not custom host
        if (!parsed.isCustomHost) {
          const indexed = await this.listContests({ forceRefresh: false, nowMs }).catch(() => [])
          const exact = indexed.find((c) => c.path === parsed.path)
          if (exact) return [exact]
        }
        return [
          {
            key: parsed.path,
            path: parsed.path,
            boardLink: `/${parsed.path}`,
            boardUrl: parsed.boardUrl,
            dataBaseUrl: parsed.dataBaseUrl,
            name: parsed.path,
            category: 'custom',
            startTimeSec: 0,
            endTimeSec: 0,
            frozenTimeSec: 3600,
            status: 'running',
          },
        ]
      }
    }

    // 2. Keyword search in contest index (or URL passed inside contestQuery)
    if (options.contestQuery?.trim()) {
      const asTarget = parseXcpcioTargetInput(
        options.contestQuery,
        cfg.scoreboard.xcpcioDataBaseUrl,
        cfg.scoreboard.xcpcioBoardWebUrl,
      )
      if (asTarget) {
        return this.resolveContestTargets({
          contestPath: asTarget.path,
          dataBaseUrl: asTarget.isCustomHost ? asTarget.dataBaseUrl : undefined,
          forceRefresh: options.forceRefresh,
          nowMs,
        })
      }
      const matched = await this.listContests({
        keyword: options.contestQuery,
        limit: 1,
        forceRefresh: options.forceRefresh,
        nowMs,
      })
      if (matched.length > 0) return matched
      throw new Error(`未在 XCPCIO 索引中找到匹配 "${options.contestQuery}" 的赛事`)
    }

    // 3. Auto-detect ongoing ICPC / CCPC contests
    const running = await this.getRunningContests({
      forceRefresh: options.forceRefresh,
      nowMs,
    })
    return running
  }

  /** Fetches and computes a full scoreboard snapshot for a specific XCPCIO contest. */
  async fetchBoardSnapshot(
    contest: XcpcioContestSummary,
    options: { forceRefresh?: boolean; nowMs?: number } = {},
  ): Promise<XcpcioBoardSnapshot> {
    const cfg = this.getConfig()
    const nowMs = options.nowMs ?? Date.now()
    const cacheKey = contest.dataBaseUrl
    const cached = this.snapshotCache.get(cacheKey)

    if (!options.forceRefresh && cached) {
      const ttlMs =
        cached.value.contest.status === 'running'
          ? cfg.scoreboard.liveBoardCacheTtlSec * 1000
          : cfg.scoreboard.finishedBoardCacheTtlSec * 1000
      if (nowMs - cached.storedAtMs < ttlMs) {
        return cached.value
      }
    }

    const flightKey = options.forceRefresh ? `board-fresh:${cacheKey}` : `board:${cacheKey}`
    return this.inflight.run(flightKey, async () => {
      if (!options.forceRefresh) {
        const rechecked = this.snapshotCache.get(cacheKey)
        if (rechecked) {
          const ttlMs =
            rechecked.value.contest.status === 'running'
              ? cfg.scoreboard.liveBoardCacheTtlSec * 1000
              : cfg.scoreboard.finishedBoardCacheTtlSec * 1000
          if (nowMs - rechecked.storedAtMs < ttlMs) {
            return rechecked.value
          }
        }
      }

      const base = contest.dataBaseUrl.replace(/\/+$/, '')
      const trustedOrigin = getOriginSafe(cfg.scoreboard.xcpcioDataBaseUrl)
      const targetOrigin = getOriginSafe(base)
      const isCustomHost = !trustedOrigin || !targetOrigin || targetOrigin !== trustedOrigin

      const fetchBoardJson = <T>(url: string, mustUsePublicGuard: boolean): Promise<T> =>
        mustUsePublicGuard
          ? this.http.getPublicJson<T>(url, { maxBytes: SCOREBOARD_MAX_HTTP_BYTES })
          : this.http.getJson<T>(url, { maxBytes: SCOREBOARD_MAX_HTTP_BYTES })

      const [rawConfig, rawTeams, rawRuns] = await Promise.all([
        fetchBoardJson<XcpcioRawConfig>(`${base}/config.json`, isCustomHost),
        fetchBoardJson<unknown>(`${base}/team.json`, isCustomHost),
        fetchBoardJson<XcpcioRawRun[]>(`${base}/run.json`, isCustomHost),
      ])

      let rawOrgs: unknown = undefined
      const orgRelUrl =
        rawConfig.organizations &&
        !Array.isArray(rawConfig.organizations) &&
        typeof rawConfig.organizations.url === 'string'
          ? rawConfig.organizations.url.trim()
          : undefined
      const needsOrgs = Boolean(orgRelUrl || rawConfig.options?.enable_organization)

      if (needsOrgs) {
        let orgUrl: string | null = null
        let orgNeedsPublicGuard = isCustomHost
        if (orgRelUrl && /^https?:\/\//i.test(orgRelUrl)) {
          orgUrl = orgRelUrl
          // Always guard absolute secondary URLs against SSRF / redirect to private hosts
          orgNeedsPublicGuard = true
        } else {
          const cleanRel = (orgRelUrl || 'organizations.json').replace(/^\/+/, '')
          if (!cleanRel.split('/').some((seg) => seg === '..')) {
            orgUrl = `${base}/${cleanRel}`
          } else {
            this.logger?.warn(`已拦截含路径穿越的 organizations.url：${orgRelUrl}`)
          }
        }

        if (orgUrl) {
          try {
            rawOrgs = await fetchBoardJson<unknown>(orgUrl, orgNeedsPublicGuard)
          } catch (err) {
            this.logger?.debug(`可选 organizations.json 未加载 (${orgUrl}): ${formatErrorMessage(err)}`)
          }
        }
      }

      const snapshot = computeXcpcioBoardSnapshot(contest, rawConfig, rawTeams, rawRuns, rawOrgs, nowMs)
      this.snapshotCache.set(cacheKey, snapshot, nowMs)
      return snapshot
    })
  }

  /**
   * Queries team/school/member rankings across live ICPC/CCPC contests or a specified/bound contest.
   */
  async queryStandings(
    options: ScoreboardQueryOptions & { nowMs?: number } = {},
  ): Promise<ScoreboardQueryResult[]> {
    const cfg = this.getConfig()
    const nowMs = options.nowMs ?? Date.now()
    const keyword = (options.keyword ?? '').trim()
    const limit = Math.max(
      1,
      Math.min(
        30,
        options.limit ?? (keyword ? cfg.scoreboard.maxSearchResults : cfg.scoreboard.defaultTopCount),
      ),
    )

    const targets = await this.resolveContestTargets({
      contestPath: options.contestPath,
      dataBaseUrl: options.dataBaseUrl,
      contestQuery: options.contestQuery,
      forceRefresh: options.forceRefresh,
      nowMs,
    })

    if (targets.length === 0) {
      return []
    }

    const keywordTokens = keyword ? normalizeMatchText(keyword).split(' ').filter(Boolean) : []
    const snapshots = await Promise.all(
      targets.slice(0, 4).map((target) =>
        this.fetchBoardSnapshot(target, {
          forceRefresh: options.forceRefresh,
          nowMs,
        }),
      ),
    )

    const formatMode = options.formatMode ?? cfg.scoreboard.defaultFormatMode
    const revealScope = options.revealScope ?? cfg.scoreboard.ccpcRevealScope

    const results: ScoreboardQueryResult[] = snapshots.map((snapshot) => {
      let pool = snapshot.standings
      if (options.officialOnly) {
        pool = pool.filter((t) => t.isOfficial)
      }
      const matched =
        keywordTokens.length > 0
          ? pool.filter((t) => matchTeamStandingTokens(t, keywordTokens))
          : pool
      const view = resolveScoreboardViewMeta(snapshot, { formatMode, revealScope })
      return {
        snapshot,
        matchedTeams: matched.slice(0, limit),
        totalMatched: matched.length,
        keyword,
        officialOnly: Boolean(options.officialOnly),
        view,
      }
    })

    // If multiple live contests were searched with a keyword, keep those that matched first
    if (keyword && results.length > 1) {
      const nonEmpty = results.filter((r) => r.matchedTeams.length > 0)
      if (nonEmpty.length > 0) return nonEmpty
    }

    return results
  }

  private formatProblemToken(p: XcpcioProblemStatus, displayLabel: string): string | null {
    if (p.solved) {
      const tries = p.wrongAttempts > 0 ? `+${p.wrongAttempts}` : '+'
      return `${displayLabel}${tries}${p.isFirstBlood ? '★' : ''}`
    }
    if (p.pendingAttempts > 0) {
      return `${displayLabel}?${p.pendingAttempts}`
    }
    if (p.wrongAttempts > 0) {
      return `${displayLabel}-${p.wrongAttempts}`
    }
    return null
  }

  /**
   * Formats a compact per-problem progress summary like `A+(FB) B+1 C-2 D?1`.
   * When CCPC new-format dynamic reveal is active, hidden problems never leak their
   * real labels and are ordered strictly by the per-team CCPC new-format rule.
   */
  formatTeamProblemSummary(team: XcpcioTeamStanding, view?: ScoreboardViewMeta): string {
    const tokens: string[] = []
    if (view?.ccpcNewActive) {
      for (const idx of view.revealedIndices) {
        const p = team.problems[idx]
        if (!p) continue
        const tok = this.formatProblemToken(p, p.label)
        if (tok) tokens.push(tok)
      }
      for (const item of orderTeamHiddenProblemsCcpc(team, view.unrevealedIndices)) {
        const tok = this.formatProblemToken(item.status, '?')
        if (tok) tokens.push(tok)
      }
    } else {
      for (const p of team.problems) {
        const tok = this.formatProblemToken(p, p.label)
        if (tok) tokens.push(tok)
      }
    }
    return tokens.length > 0 ? tokens.join(' ') : '暂无有效提交'
  }

  /** Renders scoreboard query results into a standalone HTML document (ICPC & CCPC new format). */
  renderQueryResultsHtml(
    results: ScoreboardQueryResult[],
    options: { theme?: ScoreboardTheme; timeZone?: string } = {},
  ): RenderedScoreboardHtml {
    const cfg = this.getConfig()
    return renderScoreboardHtml(results, {
      theme: options.theme ?? cfg.scoreboard.imageTheme,
      timeZone: options.timeZone ?? cfg.timezone,
    })
  }

  /** Renders scoreboard query results as a crisp PNG image via HTML -> headless browser export. */
  async renderQueryResultsImage(
    results: ScoreboardQueryResult[],
    options: { theme?: ScoreboardTheme; scale?: number; timeZone?: string } = {},
  ): Promise<ScoreboardRenderResult> {
    const cfg = this.getConfig()
    const theme = options.theme ?? cfg.scoreboard.imageTheme
    const scale = options.scale ?? cfg.scoreboard.imageScale
    const timeZone = options.timeZone ?? cfg.timezone
    const { html, suggestedWidth } = renderScoreboardHtml(results, { theme, timeZone })

    const totalRows = results.reduce((sum, r) => sum + Math.max(1, r.matchedTeams.length), 0)
    const estimatedHeight = Math.min(11_500, Math.max(480, 320 * results.length + totalRows * 190))

    const cacheKey = [
      theme,
      scale,
      timeZone,
      ...results.map((r) =>
        [
          r.snapshot.contest.path,
          r.snapshot.fetchedAtMs,
          r.keyword,
          r.officialOnly ? 'off' : 'all',
          r.view.effectiveRuleset,
          r.view.ccpcNewActive ? `ccpc:${r.view.revealScope}:${r.view.revealThreshold}` : 'classic',
          r.matchedTeams.map((t) => `${t.teamId}:${t.solved}:${t.penaltySec}`).join(','),
        ].join('|'),
      ),
    ].join('##')

    const hasLive = results.some((r) => r.snapshot.contest.status === 'running')
    const cacheTtlMs = hasLive
      ? cfg.scoreboard.liveBoardCacheTtlSec * 1000
      : cfg.scoreboard.finishedBoardCacheTtlSec * 1000

    return this.renderer.renderHtmlToPng(html, {
      width: suggestedWidth,
      scale,
      estimatedHeight,
      cacheKey,
      cacheTtlMs,
    })
  }

  /** Formats scoreboard query results as a clean QQ plain-text message (also used as fallback). */
  formatQueryResultsMessage(
    results: ScoreboardQueryResult[],
    options: { timeZone?: string } = {},
  ): string {
    const tz = options.timeZone ?? this.getConfig().timezone
    if (results.length === 0) {
      return [
        '📊 当前暂无进行中的 ICPC / CCPC 实时外榜。',
        '提示：可使用「外榜 列表」查看近期赛事，或「绑定外榜 <赛事路径或XCPCIO链接>」绑定指定榜单后查榜。',
      ].join('\n')
    }

    const blocks: string[] = []
    for (const res of results) {
      const { snapshot, matchedTeams, totalMatched, keyword, view } = res
      const statusLabel =
        snapshot.contest.status === 'running'
          ? snapshot.isFrozen
            ? '❄️ 进行中（已封榜）'
            : '🔴 实时进行中'
          : snapshot.contest.status === 'upcoming'
            ? '⏳ 未开始'
            : '🏁 已结束'

      const rulesetLabel = view.ccpcNewActive
        ? `CCPC 新赛制（揭示门限 ≥${view.revealThreshold}队，已揭示 ${view.revealedIndices.length}/${snapshot.problems.length}）`
        : view.isFrozenClassicFallback
          ? 'CCPC 新赛制（封榜恢复全题号）'
          : snapshot.contestSeries === 'ccpc'
            ? 'CCPC 赛制'
            : 'ICPC 赛制'

      const lines: string[] = [
        `🏆 ${snapshot.contest.name}`,
        `赛制：${rulesetLabel} | 状态：${statusLabel}`,
        `队伍：${snapshot.officialTeams}/${snapshot.totalTeams}（正式/总计）| 提交：${snapshot.totalRuns}`,
      ]
      if (snapshot.contest.startTimeSec > 0) {
        lines.push(
          `时间：${formatShortDateTime(snapshot.contest.startTimeSec, tz)} ~ ${formatShortDateTime(snapshot.contest.endTimeSec, tz)}`,
        )
      }

      if (matchedTeams.length === 0) {
        lines.push(`未找到匹配「${keyword}」的队伍/学校/选手。`)
      } else {
        if (keyword) {
          lines.push(`🔍 关键词「${keyword}」共匹配 ${totalMatched} 支队伍（展示前 ${matchedTeams.length} 支）：`)
        } else {
          lines.push(`📊 当前榜单 Top ${matchedTeams.length}：`)
        }

        for (const team of matchedTeams) {
          const rankParts = [`总#${team.rank}`]
          if (team.officialRank !== null) {
            rankParts.push(`正式#${team.officialRank}`)
          } else {
            rankParts.push('打星')
          }
          if (team.schoolRank !== null) {
            rankParts.push(`校#${team.schoolRank}`)
          }
          if (team.medal) {
            rankParts.push(MEDAL_BADGE[team.medal])
          }
          const orgPart = team.organization ? `【${team.organization}】` : ''
          const memberPart = team.members.length > 0 ? `\n   成员：${team.members.join(' / ')}` : ''
          const pendingPart = team.pendingCount > 0 ? `（封榜待测 ${team.pendingCount}）` : ''
          lines.push(
            `• ${rankParts.join(' | ')} ${orgPart}${team.name}`,
            `   过题：${team.solved} 题 | 罚时：${team.penaltyMin} 分钟${pendingPart}${memberPart}`,
            `   题况：${this.formatTeamProblemSummary(team, view)}`,
          )
        }
        if (totalMatched > matchedTeams.length) {
          lines.push(`……还有 ${totalMatched - matchedTeams.length} 支匹配队伍，可加更精确关键词筛选`)
        }
      }

      lines.push(`🔗 外榜：${snapshot.contest.boardUrl}`)
      blocks.push(lines.join('\n'))
    }

    return blocks.join('\n\n')
  }

  /** Formats a list of XCPCIO contests (ongoing + recent). */
  formatContestListMessage(
    contests: XcpcioContestSummary[],
    options: { title?: string; timeZone?: string } = {},
  ): string {
    const tz = options.timeZone ?? this.getConfig().timezone
    const header = options.title ?? '📋 XCPCIO ICPC / CCPC 赛事外榜列表'
    if (contests.length === 0) {
      return `${header}\n暂无匹配的赛事记录。`
    }
    const statusIcon = { running: '🔴 进行中', upcoming: '⏳ 未开始', finished: '🏁 已结束' } as const
    const lines = [header]
    contests.forEach((c, idx) => {
      const timeStr = c.startTimeSec > 0 ? formatShortDateTime(c.startTimeSec, tz) : '未知时间'
      lines.push(
        `${idx + 1}. ${statusIcon[c.status]} ${c.name}`,
        `   路径：${c.path} | 时间：${timeStr}`,
      )
    })
    lines.push('提示：发送「查榜 -c <路径或关键词> <队名/学校/选手>」或「外榜 绑定 <路径>」查询具体排名。')
    return lines.join('\n')
  }
}
