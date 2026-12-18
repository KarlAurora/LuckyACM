import type {
  ContestPhase,
  MedalKind,
  XcpcioBoardSnapshot,
  XcpcioContestSummary,
  XcpcioProblemStatus,
  XcpcioTeamStanding,
} from '../types.js'
import { normalizeMatchText } from '../utils/text.js'
import { normalizeEpochSeconds } from '../utils/time.js'

/** Localized string or object as used by XCPCIO 2025/2026 JSON schemas. */
export type XcpcioText =
  | string
  | {
      fallback_lang?: string
      texts?: Record<string, string>
    }
  | null
  | undefined

export interface XcpcioContestTreeLeaf {
  board_link?: string
  config?: {
    contest_name?: XcpcioText
    start_time?: number
    end_time?: number
    frozen_time?: number
  }
}

export type XcpcioContestTree = {
  [key: string]: XcpcioContestTree | XcpcioContestTreeLeaf
}

export interface XcpcioRawProblem {
  id?: string | number
  label?: string
}

export interface XcpcioRawConfig {
  contest_name?: XcpcioText
  title?: XcpcioText
  start_time?: number
  end_time?: number
  frozen_time?: number
  penalty?: number
  problems?: XcpcioRawProblem[]
  problem_id?: string[]
  medal?: Record<string, Record<string, number>>
  group?: Record<string, XcpcioText>
  options?: {
    submission_timestamp_unit?: 'millisecond' | 'second' | 'minute' | string
    enable_organization?: boolean
  }
  organizations?: { url?: string } | XcpcioRawOrganization[]
}

export interface XcpcioRawMember {
  name?: XcpcioText
}

export interface XcpcioRawTeam {
  id?: string | number
  team_id?: string | number
  name?: XcpcioText
  organization?: XcpcioText
  organization_id?: string | number
  group?: string[]
  official?: boolean | number
  unofficial?: boolean | number
  girl?: boolean | number
  members?: Array<string | XcpcioRawMember>
  coaches?: Array<string | XcpcioRawMember>
  location?: string
}

export interface XcpcioRawOrganization {
  id?: string | number
  name?: XcpcioText
}

export interface XcpcioRawRun {
  id?: string | number
  team_id?: string | number
  problem_id?: string | number
  timestamp?: number
  status?: string
  result?: string
  language?: string
}

const ACCEPTED_STATUSES = new Set(['ACCEPTED', 'OK', 'CORRECT', 'AC'])
const IGNORED_STATUSES = new Set([
  'COMPILATION_ERROR',
  'CE',
  'COMPILE_ERROR',
  'UNDEFINED',
  'NO_OUTPUT',
  'IGNORED',
  'UNKNOWN',
])
const PENDING_STATUSES = new Set([
  'PENDING',
  'FROZEN',
  'JUDGING',
  'RUNNING',
  'QUEUED',
  'WAITING',
  'INCORRECT_FROZEN',
])

const UNOFFICIAL_GROUP_TOKENS = new Set(['unofficial', 'observer', 'star', '打星', '友情'])
const OFFICIAL_GROUP_TOKENS = new Set(['official', '正式', '正式队伍'])
const GIRL_GROUP_TOKENS = new Set(['girl', 'girls', 'female', '女队'])

/** Extracts a readable string from XCPCIO's string-or-i18n text shape. */
export function resolveLocalizedText(value: XcpcioText, preferredLang = 'zh-CN'): string {
  if (typeof value === 'string') return value.trim()
  if (!value || typeof value !== 'object') return ''
  const texts = value.texts
  if (texts && typeof texts === 'object') {
    if (typeof texts[preferredLang] === 'string' && texts[preferredLang].trim()) {
      return texts[preferredLang].trim()
    }
    if (value.fallback_lang && typeof texts[value.fallback_lang] === 'string' && texts[value.fallback_lang].trim()) {
      return texts[value.fallback_lang].trim()
    }
    for (const lang of ['zh-CN', 'zh', 'en']) {
      if (typeof texts[lang] === 'string' && texts[lang].trim()) {
        return texts[lang].trim()
      }
    }
    for (const v of Object.values(texts)) {
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
  }
  return ''
}

function classifyPhase(startSec: number, endSec: number, nowSec: number): ContestPhase {
  if (startSec <= 0 || endSec <= 0) return 'finished'
  if (nowSec < startSec) return 'upcoming'
  if (nowSec <= endSec) return 'running'
  return 'finished'
}

/** Recursively flattens XCPCIO's nested `contest_list.json` tree into normalized contest summaries. */
export function flattenContestListTree(
  tree: XcpcioContestTree,
  dataBaseUrl: string,
  boardWebUrl: string,
  nowMs = Date.now(),
): XcpcioContestSummary[] {
  const nowSec = Math.floor(nowMs / 1000)
  const cleanDataBase = dataBaseUrl.replace(/\/+$/, '')
  const cleanWebBase = boardWebUrl.replace(/\/+$/, '')
  const results: XcpcioContestSummary[] = []

  const walk = (node: unknown, segments: string[]): void => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return
    const record = node as Record<string, unknown>

    if (typeof record.board_link === 'string' && record.config && typeof record.config === 'object') {
      const leaf = record as unknown as XcpcioContestTreeLeaf
      const relPath = (leaf.board_link ?? segments.join('/')).replace(/^\/+|\/+$/g, '')
      const startTimeSec = normalizeEpochSeconds(leaf.config?.start_time)
      const endTimeSec = normalizeEpochSeconds(leaf.config?.end_time)
      const rawFrozen = Number(leaf.config?.frozen_time ?? 3600)
      const frozenTimeSec = rawFrozen >= 100_000 ? Math.floor(rawFrozen / 1000) : Math.max(0, Math.floor(rawFrozen))
      const name = resolveLocalizedText(leaf.config?.contest_name) || relPath

      results.push({
        key: relPath,
        path: relPath,
        boardLink: `/${relPath}`,
        boardUrl: `${cleanWebBase}/${relPath}`,
        dataBaseUrl: `${cleanDataBase}/${relPath}/`,
        name,
        category: segments[0] ?? 'other',
        startTimeSec,
        endTimeSec,
        frozenTimeSec,
        status: classifyPhase(startTimeSec, endTimeSec, nowSec),
      })
      return
    }

    for (const [childKey, childValue] of Object.entries(record)) {
      if (childValue && typeof childValue === 'object' && !Array.isArray(childValue)) {
        walk(childValue, [...segments, childKey])
      }
    }
  }

  walk(tree, [])
  return results.sort((a, b) => b.startTimeSec - a.startTimeSec)
}

export interface ParsedXcpcioTarget {
  path: string
  dataBaseUrl: string
  boardUrl: string
  isCustomHost: boolean
}

/**
 * Parses a user-supplied XCPCIO board reference into `{ path, dataBaseUrl, boardUrl }`.
 * Accepts:
 * - Official web URL: `https://board.xcpcio.com/icpc/51st/shanghai`
 * - Official data URL: `https://board-data.xcpcio.com/data/icpc/51st/shanghai/`
 * - Relative path: `icpc/51st/shanghai` or `/ccpc/12th/xiamen`
 * - Custom self-hosted XCPCIO data URL: `https://example.com/board/data/`
 */
export function parseXcpcioTargetInput(
  rawInput: string,
  defaultDataBaseUrl: string,
  defaultBoardWebUrl: string,
): ParsedXcpcioTarget | null {
  const input = rawInput.trim()
  if (!input) return null

  const cleanDataBase = defaultDataBaseUrl.replace(/\/+$/, '')
  const cleanWebBase = defaultBoardWebUrl.replace(/\/+$/, '')

  if (/^https?:\/\//i.test(input)) {
    try {
      const parsed = new URL(input)
      const host = parsed.hostname.toLowerCase()
      const cleanPath = parsed.pathname
        .replace(/\/(?:config|team|run|organizations)\.json$/i, '')
        .replace(/^\/+|\/+$/g, '')

      if (host === 'board.xcpcio.com' || host === 'xcpcio.com') {
        const rel = cleanPath.replace(/^(?:zh\/)?board\/?/i, '').replace(/^data\/?/i, '')
        if (!rel) return null
        return {
          path: rel,
          dataBaseUrl: `${cleanDataBase}/${rel}/`,
          boardUrl: `${cleanWebBase}/${rel}`,
          isCustomHost: false,
        }
      }

      if (host === 'board-data.xcpcio.com') {
        const rel = cleanPath.replace(/^data\/?/i, '')
        if (!rel) return null
        return {
          path: rel,
          dataBaseUrl: `${cleanDataBase}/${rel}/`,
          boardUrl: `${cleanWebBase}/${rel}`,
          isCustomHost: false,
        }
      }

      // Custom self-hosted XCPCIO board data directory
      const baseDir = `${parsed.origin}/${cleanPath ? `${cleanPath}/` : ''}`
      return {
        path: cleanPath || host,
        dataBaseUrl: baseDir,
        boardUrl: input,
        isCustomHost: true,
      }
    } catch {
      return null
    }
  }

  // Relative path such as `icpc/51st/shanghai` (reject `..` traversal segments)
  if (/^\/?[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_.-]+)+$/.test(input)) {
    const rel = input.replace(/^\/+|\/+$/g, '')
    if (rel.split('/').some((seg) => seg === '.' || seg === '..')) {
      return null
    }
    return {
      path: rel,
      dataBaseUrl: `${cleanDataBase}/${rel}/`,
      boardUrl: `${cleanWebBase}/${rel}`,
      isCustomHost: false,
    }
  }

  return null
}

function extractPersonNames(list: Array<string | XcpcioRawMember> | undefined): string[] {
  if (!Array.isArray(list)) return []
  const names: string[] = []
  for (const item of list) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed) names.push(trimmed)
    } else if (item && typeof item === 'object') {
      const resolved = resolveLocalizedText(item.name)
      if (resolved) names.push(resolved)
    }
  }
  return names
}

function resolveProblems(config: XcpcioRawConfig): Array<{ id: string; label: string; aliases: string[] }> {
  if (Array.isArray(config.problems) && config.problems.length > 0) {
    return config.problems.map((p, index) => {
      const label = (p.label ?? String.fromCharCode(65 + index)).trim()
      const id = p.id !== undefined ? String(p.id) : String(index)
      const aliases = [...new Set([id, String(index), label, label.toUpperCase()])]
      return { id, label, aliases }
    })
  }
  if (Array.isArray(config.problem_id) && config.problem_id.length > 0) {
    return config.problem_id.map((label, index) => {
      const clean = String(label).trim() || String.fromCharCode(65 + index)
      return {
        id: String(index),
        label: clean,
        aliases: [...new Set([String(index), clean, clean.toUpperCase()])],
      }
    })
  }
  return []
}

function buildOrgMap(rawOrgs: unknown): Map<string, string> {
  const map = new Map<string, string>()
  if (Array.isArray(rawOrgs)) {
    for (const item of rawOrgs as XcpcioRawOrganization[]) {
      if (!item || typeof item !== 'object') continue
      const id = item.id !== undefined ? String(item.id) : ''
      const name = resolveLocalizedText(item.name)
      if (id && name) map.set(id, name)
    }
  } else if (rawOrgs && typeof rawOrgs === 'object') {
    for (const [id, value] of Object.entries(rawOrgs as Record<string, unknown>)) {
      if (typeof value === 'string') {
        map.set(id, value.trim())
      } else if (value && typeof value === 'object') {
        const obj = value as XcpcioRawOrganization
        const name = resolveLocalizedText(obj.name)
        if (name) map.set(id, name)
      }
    }
  }
  return map
}

function normalizeTeamsList(rawTeams: unknown): Array<{ id: string; raw: XcpcioRawTeam }> {
  if (Array.isArray(rawTeams)) {
    return (rawTeams as XcpcioRawTeam[])
      .filter((t) => t && typeof t === 'object')
      .map((raw, idx) => ({
        id: String(raw.id ?? raw.team_id ?? idx),
        raw,
      }))
  }
  if (rawTeams && typeof rawTeams === 'object') {
    return Object.entries(rawTeams as Record<string, XcpcioRawTeam>)
      .filter(([, v]) => v && typeof v === 'object')
      .map(([key, raw]) => ({
        id: String(raw.id ?? raw.team_id ?? key),
        raw,
      }))
  }
  return []
}

function detectTimestampDivisor(
  config: XcpcioRawConfig,
  runs: XcpcioRawRun[],
  durationSec: number,
): number {
  const unit = config.options?.submission_timestamp_unit?.toLowerCase()
  if (unit === 'millisecond' || unit === 'ms') return 1000
  if (unit === 'second' || unit === 's') return 1
  if (unit === 'minute' || unit === 'min') return 1 / 60

  let maxTs = 0
  for (const run of runs) {
    const ts = Number(run.timestamp ?? 0)
    if (Number.isFinite(ts) && ts > maxTs) maxTs = ts
  }
  const refDuration = durationSec > 0 ? durationSec : 18000
  if (maxTs > refDuration * 10) return 1000
  return 1
}

function resolveMedalThresholds(
  config: XcpcioRawConfig,
  officialCount: number,
): { gold: number; silver: number; bronze: number } | null {
  const medalObj = config.medal
  if (!medalObj || typeof medalObj !== 'object') return null

  const bucket =
    medalObj.official ??
    medalObj.all ??
    Object.values(medalObj).find((v) => v && typeof v === 'object')
  if (!bucket || typeof bucket !== 'object') return null

  const rawGold = Number(bucket.gold ?? 0)
  const rawSilver = Number(bucket.silver ?? 0)
  const rawBronze = Number(bucket.bronze ?? 0)
  if (!Number.isFinite(rawGold) && !Number.isFinite(rawSilver) && !Number.isFinite(rawBronze)) {
    return null
  }

  // Handle percentage/ratio format (0 < v <= 1) vs absolute counts
  const isRatio = rawGold > 0 && rawGold < 1 && rawSilver < 1 && rawBronze < 1
  if (isRatio) {
    const g = Math.ceil(officialCount * rawGold)
    const s = Math.ceil(officialCount * rawSilver)
    const b = Math.ceil(officialCount * rawBronze)
    return { gold: g, silver: s, bronze: b }
  }
  if (rawGold <= 0 && rawSilver <= 0 && rawBronze <= 0) return null
  return {
    gold: Math.max(0, Math.round(rawGold)),
    silver: Math.max(0, Math.round(rawSilver)),
    bronze: Math.max(0, Math.round(rawBronze)),
  }
}

/**
 * Computes full ICPC/CCPC real-time standings from raw XCPCIO JSON payloads
 * (`config.json`, `team.json`, `run.json`, and optional `organizations.json`).
 */
export function computeXcpcioBoardSnapshot(
  contestSummary: XcpcioContestSummary,
  rawConfig: XcpcioRawConfig,
  rawTeams: unknown,
  rawRuns: XcpcioRawRun[],
  rawOrgs?: unknown,
  nowMs = Date.now(),
): XcpcioBoardSnapshot {
  const nowSec = Math.floor(nowMs / 1000)
  const startTimeSec = normalizeEpochSeconds(rawConfig.start_time) || contestSummary.startTimeSec
  const endTimeSec = normalizeEpochSeconds(rawConfig.end_time) || contestSummary.endTimeSec
  const durationSec = Math.max(0, endTimeSec - startTimeSec)
  const rawFrozen = Number(rawConfig.frozen_time ?? contestSummary.frozenTimeSec ?? 3600)
  const frozenTimeSec = rawFrozen >= 100_000 ? Math.floor(rawFrozen / 1000) : Math.max(0, Math.floor(rawFrozen))
  const penaltyPerWrongSec = Math.max(0, Number(rawConfig.penalty ?? 1200))
  const penaltyPerWrongMin = Math.round(penaltyPerWrongSec / 60)

  const resolvedContestName =
    resolveLocalizedText(rawConfig.contest_name) ||
    resolveLocalizedText(rawConfig.title) ||
    contestSummary.name

  const contest: XcpcioContestSummary = {
    ...contestSummary,
    name: resolvedContestName,
    startTimeSec,
    endTimeSec,
    frozenTimeSec,
    status: classifyPhase(startTimeSec, endTimeSec, nowSec),
  }

  const problems = resolveProblems(rawConfig)
  const problemIndexByAlias = new Map<string, number>()
  problems.forEach((p, idx) => {
    for (const alias of p.aliases) {
      problemIndexByAlias.set(alias, idx)
    }
  })

  // If config omitted problems, infer from runs
  const runs = Array.isArray(rawRuns) ? rawRuns : []
  if (problems.length === 0 && runs.length > 0) {
    const inferredIds = [...new Set(runs.map((r) => String(r.problem_id ?? '')).filter(Boolean))].sort(
      (a, b) => Number(a) - Number(b) || a.localeCompare(b),
    )
    inferredIds.forEach((id, idx) => {
      const label = /^[A-Z]$/i.test(id) ? id.toUpperCase() : String.fromCharCode(65 + idx)
      problems.push({ id, label, aliases: [id, label] })
      problemIndexByAlias.set(id, idx)
      problemIndexByAlias.set(label, idx)
    })
  }

  const orgMap = buildOrgMap(rawOrgs ?? (Array.isArray(rawConfig.organizations) ? rawConfig.organizations : undefined))
  const teamEntries = normalizeTeamsList(rawTeams)
  const tsDivisor = detectTimestampDivisor(rawConfig, runs, durationSec)

  interface MutableTeamState {
    teamId: string
    name: string
    organization: string
    members: string[]
    coaches: string[]
    location?: string
    groups: string[]
    isOfficial: boolean
    isGirl: boolean
    solved: number
    penaltyMin: number
    lastSolvedSec: number
    pendingCount: number
    problems: XcpcioProblemStatus[]
  }

  const teamMap = new Map<string, MutableTeamState>()
  for (const { id, raw } of teamEntries) {
    const groups = Array.isArray(raw.group) ? raw.group.map((g) => String(g).trim()).filter(Boolean) : []
    const lowerGroups = groups.map((g) => g.toLowerCase())

    let isOfficial = true
    if (raw.unofficial === true || raw.unofficial === 1 || raw.official === false || raw.official === 0) {
      isOfficial = false
    } else if (lowerGroups.some((g) => UNOFFICIAL_GROUP_TOKENS.has(g))) {
      isOfficial = false
    } else if (lowerGroups.some((g) => OFFICIAL_GROUP_TOKENS.has(g))) {
      isOfficial = true
    }

    const isGirl =
      raw.girl === true || raw.girl === 1 || lowerGroups.some((g) => GIRL_GROUP_TOKENS.has(g))

    const orgId = raw.organization_id !== undefined ? String(raw.organization_id) : ''
    const organization =
      resolveLocalizedText(raw.organization) || (orgId ? orgMap.get(orgId) ?? '' : '')

    teamMap.set(id, {
      teamId: id,
      name: resolveLocalizedText(raw.name) || id,
      organization,
      members: extractPersonNames(raw.members),
      coaches: extractPersonNames(raw.coaches),
      location: typeof raw.location === 'string' && raw.location.trim() ? raw.location.trim() : undefined,
      groups,
      isOfficial,
      isGirl,
      solved: 0,
      penaltyMin: 0,
      lastSolvedSec: 0,
      pendingCount: 0,
      problems: problems.map((p) => ({
        problemId: p.id,
        label: p.label,
        solved: false,
        solvedTimeMin: null,
        attempts: 0,
        wrongAttempts: 0,
        pendingAttempts: 0,
        isFirstBlood: false,
      })),
    })
  }

  // Sort runs chronologically by relative timestamp
  const normalizedRuns = runs
    .map((r, orderIdx) => {
      const rawTs = Number(r.timestamp ?? 0)
      const relSec = Number.isFinite(rawTs) ? Math.max(0, rawTs / tsDivisor) : 0
      const status = String(r.status ?? r.result ?? '').trim().toUpperCase()
      return {
        teamId: String(r.team_id ?? ''),
        problemKey: String(r.problem_id ?? ''),
        relSec,
        status,
        orderIdx,
      }
    })
    .sort((a, b) => a.relSec - b.relSec || a.orderIdx - b.orderIdx)

  const firstBloodRecorded = new Set<number>()
  let hasFrozenRuns = false

  for (const run of normalizedRuns) {
    const team = teamMap.get(run.teamId)
    if (!team) continue
    const pIdx =
      problemIndexByAlias.get(run.problemKey) ??
      problemIndexByAlias.get(run.problemKey.toUpperCase())
    if (pIdx === undefined) continue

    const cell = team.problems[pIdx]
    if (cell.solved) continue
    if (IGNORED_STATUSES.has(run.status)) continue

    if (PENDING_STATUSES.has(run.status)) {
      hasFrozenRuns = true
      cell.attempts += 1
      cell.pendingAttempts += 1
      team.pendingCount += 1
      continue
    }

    if (ACCEPTED_STATUSES.has(run.status)) {
      cell.attempts += 1
      cell.solved = true
      const solvedMin = Math.floor(run.relSec / 60)
      cell.solvedTimeMin = solvedMin
      team.solved += 1
      team.penaltyMin += solvedMin + cell.wrongAttempts * penaltyPerWrongMin
      if (run.relSec > team.lastSolvedSec) {
        team.lastSolvedSec = run.relSec
      }
      if (!firstBloodRecorded.has(pIdx)) {
        firstBloodRecorded.add(pIdx)
        cell.isFirstBlood = true
      }
      continue
    }

    // Standard rejected verdict (WA/TLE/MLE/RE/OLE/PE)
    cell.attempts += 1
    cell.wrongAttempts += 1
  }

  const sortedTeams = [...teamMap.values()].sort((a, b) => {
    if (b.solved !== a.solved) return b.solved - a.solved
    if (a.penaltyMin !== b.penaltyMin) return a.penaltyMin - b.penaltyMin
    if (a.lastSolvedSec !== b.lastSolvedSec) return a.lastSolvedSec - b.lastSolvedSec
    return a.teamId.localeCompare(b.teamId)
  })

  const officialTotal = sortedTeams.filter((t) => t.isOfficial).length
  const medals = resolveMedalThresholds(rawConfig, officialTotal)
  const seenOfficialSchools = new Set<string>()

  let prevAllSolved = -1
  let prevAllPenalty = -1
  let currentAllRank = 0

  let officialSeen = 0
  let prevOffSolved = -1
  let prevOffPenalty = -1
  let currentOffRank = 0

  const standings: XcpcioTeamStanding[] = sortedTeams.map((team, idx) => {
    if (team.solved !== prevAllSolved || team.penaltyMin !== prevAllPenalty) {
      currentAllRank = idx + 1
      prevAllSolved = team.solved
      prevAllPenalty = team.penaltyMin
    }

    let officialRank: number | null = null
    let schoolRank: number | null = null
    let medal: MedalKind | null = null

    if (team.isOfficial) {
      officialSeen += 1
      if (team.solved !== prevOffSolved || team.penaltyMin !== prevOffPenalty) {
        currentOffRank = officialSeen
        prevOffSolved = team.solved
        prevOffPenalty = team.penaltyMin
      }
      officialRank = currentOffRank

      if (team.organization) {
        const orgKey = normalizeMatchText(team.organization)
        if (!seenOfficialSchools.has(orgKey)) {
          seenOfficialSchools.add(orgKey)
          schoolRank = seenOfficialSchools.size
        }
      }

      if (medals && team.solved > 0) {
        if (officialRank <= medals.gold) medal = 'gold'
        else if (officialRank <= medals.gold + medals.silver) medal = 'silver'
        else if (officialRank <= medals.gold + medals.silver + medals.bronze) medal = 'bronze'
      }
    }

    return {
      teamId: team.teamId,
      name: team.name,
      organization: team.organization,
      members: team.members,
      coaches: team.coaches,
      ...(team.location ? { location: team.location } : {}),
      groups: team.groups,
      isOfficial: team.isOfficial,
      isGirl: team.isGirl,
      solved: team.solved,
      penaltyMin: team.penaltyMin,
      pendingCount: team.pendingCount,
      rank: currentAllRank,
      officialRank,
      schoolRank,
      medal,
      problems: team.problems,
    }
  })

  const isFrozenByClock =
    contest.status === 'running' &&
    frozenTimeSec > 0 &&
    endTimeSec > 0 &&
    nowSec >= endTimeSec - frozenTimeSec

  return {
    contest,
    penaltyPerWrongSec,
    frozenTimeSec,
    isFrozen: hasFrozenRuns || isFrozenByClock,
    problemLabels: problems.map((p) => p.label),
    totalTeams: standings.length,
    officialTeams: officialTotal,
    totalRuns: runs.length,
    fetchedAtMs: nowMs,
    standings,
  }
}

const teamSearchHaystackCache = new WeakMap<XcpcioTeamStanding, string>()

function getTeamSearchHaystack(team: XcpcioTeamStanding): string {
  const cached = teamSearchHaystackCache.get(team)
  if (cached !== undefined) return cached
  const haystack = normalizeMatchText(
    [
      team.name,
      team.organization,
      team.teamId,
      team.location ?? '',
      ...team.members,
      ...team.coaches,
    ].join(' '),
  )
  teamSearchHaystackCache.set(team, haystack)
  return haystack
}

/** Matches a team standing against pre-tokenized search terms (AND semantics). */
export function matchTeamStandingTokens(team: XcpcioTeamStanding, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true
  const haystack = getTeamSearchHaystack(team)
  return tokens.every((token) => haystack.includes(token))
}

/** Matches a team standing against a query string (supporting space-separated multi-token AND matching). */
export function matchTeamStanding(team: XcpcioTeamStanding, keyword: string): boolean {
  const tokens = normalizeMatchText(keyword).split(' ').filter(Boolean)
  return matchTeamStandingTokens(team, tokens)
}
