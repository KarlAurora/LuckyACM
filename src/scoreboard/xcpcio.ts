import type {
  BoardFormatMode,
  BoardRuleset,
  CcpcRevealScope,
  ContestPhase,
  ContestSeries,
  MedalKind,
  PenaltyCalculationMode,
  ScoreboardViewMeta,
  XcpcioBoardSnapshot,
  XcpcioContestSummary,
  XcpcioProblemStatus,
  XcpcioProblemSummary,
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

export interface XcpcioBalloonColor {
  color?: string
  background_color?: string
}

export interface XcpcioRawProblem {
  id?: string | number
  label?: string
  balloon_color?: XcpcioBalloonColor
}

export interface XcpcioRawConfig {
  contest_name?: XcpcioText
  title?: XcpcioText
  start_time?: number | string
  end_time?: number | string
  freeze_time?: number | string
  frozen_time?: number
  penalty?: number
  problems?: XcpcioRawProblem[]
  problem_id?: string[]
  balloon_color?: XcpcioBalloonColor[]
  medal?: Record<string, Record<string, number>> | 'ccpc' | 'icpc' | string
  group?: Record<string, XcpcioText>
  logo?: { preset?: string; url?: string }
  options?: {
    submission_timestamp_unit?: 'millisecond' | 'second' | 'minute' | string
    calculation_of_penalty?: PenaltyCalculationMode | string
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
  team_name?: XcpcioText
  organization?: XcpcioText
  organization_id?: string | number
  group?: string[]
  official?: boolean | number
  unofficial?: boolean | number
  girl?: boolean | number
  members?: Array<string | XcpcioRawMember>
  coaches?: Array<string | XcpcioRawMember>
  coach?: Array<string | XcpcioRawMember>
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

const CCPC_NEW_FORMAT_EPOCH_SEC = Math.floor(Date.parse('2026-01-01T00:00:00Z') / 1000)

const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i
const SAFE_RGB_COLOR_RE = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i
const SAFE_NAMED_COLORS: Record<string, [number, number, number]> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  red: [220, 38, 38],
  green: [22, 163, 74],
  lime: [132, 204, 22],
  blue: [37, 99, 235],
  navy: [30, 58, 138],
  darkblue: [0, 0, 139],
  lightblue: [147, 197, 253],
  skyblue: [56, 189, 248],
  cyan: [6, 182, 212],
  teal: [13, 148, 136],
  yellow: [250, 204, 21],
  gold: [234, 179, 8],
  orange: [249, 115, 22],
  pink: [244, 114, 182],
  purple: [147, 51, 234],
  violet: [139, 92, 246],
  magenta: [217, 70, 239],
  brown: [146, 64, 14],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  silver: [192, 192, 192],
  lightgray: [211, 211, 211],
  lightgrey: [211, 211, 211],
  darkgreen: [0, 100, 0],
  lightgreen: [144, 238, 144],
}

/** Validates a CSS color token against strict hex/rgb/named-color allowlists to prevent style injection. */
export function sanitizeCssColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (SAFE_HEX_COLOR_RE.test(trimmed) || SAFE_RGB_COLOR_RE.test(trimmed)) {
    return trimmed
  }
  const lower = trimmed.toLowerCase()
  if (Object.prototype.hasOwnProperty.call(SAFE_NAMED_COLORS, lower)) {
    return lower
  }
  return undefined
}

function parseColorRgb(color: string): [number, number, number] | null {
  const lower = color.toLowerCase()
  if (Object.prototype.hasOwnProperty.call(SAFE_NAMED_COLORS, lower)) {
    return SAFE_NAMED_COLORS[lower]
  }
  if (lower.startsWith('#')) {
    const hex = lower.slice(1)
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
      ]
    }
    if (hex.length === 6) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
      ]
    }
  }
  const m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/.exec(lower)
  if (m) {
    return [Number(m[1]), Number(m[2]), Number(m[3])]
  }
  return null
}

/** Picks a high-contrast foreground color (#0f172a or #ffffff) for a given safe background color. */
export function pickContrastingTextColor(bgColor: string | undefined): string {
  if (!bgColor) return '#0f172a'
  const rgb = parseColorRgb(bgColor)
  if (!rgb) return '#0f172a'
  const [r, g, b] = rgb.map((c) => {
    const s = Math.min(255, Math.max(0, c)) / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
  return luminance > 0.36 ? '#0f172a' : '#ffffff'
}

function parseFlexibleEpochSec(value: number | string | undefined): number {
  if (typeof value === 'number') return normalizeEpochSeconds(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return 0
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return normalizeEpochSeconds(Number(trimmed))
    }
    const parsedMs = Date.parse(trimmed)
    if (Number.isFinite(parsedMs) && parsedMs > 0) {
      return Math.floor(parsedMs / 1000)
    }
  }
  return 0
}

function normalizePenaltyMode(raw: string | undefined): PenaltyCalculationMode {
  const val = String(raw ?? '').trim().toLowerCase()
  if (val === 'accumulate_in_seconds_and_finally_to_the_minute') {
    return 'accumulate_in_seconds_and_finally_to_the_minute'
  }
  if (val === 'in_seconds') {
    return 'in_seconds'
  }
  return 'in_minutes'
}

function detectContestSeries(
  contest: XcpcioContestSummary,
  rawConfig: XcpcioRawConfig,
  resolvedName: string,
): ContestSeries {
  const preset = String(rawConfig.logo?.preset ?? '').trim().toLowerCase()
  if (preset === 'ccpc') return 'ccpc'
  if (preset === 'icpc') return 'icpc'

  const medalPreset = typeof rawConfig.medal === 'string' ? rawConfig.medal.trim().toLowerCase() : ''
  if (medalPreset === 'ccpc') return 'ccpc'
  if (medalPreset === 'icpc') return 'icpc'

  const cat = contest.category.toLowerCase()
  const pathLower = contest.path.toLowerCase()
  if (cat === 'ccpc' || pathLower.startsWith('ccpc/')) return 'ccpc'
  if (cat === 'icpc' || pathLower.startsWith('icpc/')) return 'icpc'

  const hay = `${resolvedName} ${contest.path}`.toLowerCase()
  if (hay.includes('ccpc') || hay.includes('中国大学生程序设计竞赛')) return 'ccpc'
  if (hay.includes('icpc')) return 'icpc'
  return 'other'
}

function detectCcpcNewFormatDefault(
  series: ContestSeries,
  contest: XcpcioContestSummary,
  startTimeSec: number,
): boolean {
  if (series !== 'ccpc') return false
  if (startTimeSec >= CCPC_NEW_FORMAT_EPOCH_SEC) return true
  // Detect 12th+ CCPC editions from path/name when start_time is absent
  const editionMatch = /(?:^|\/)(\d+)(?:th|st|nd|rd)(?:\/|$)/i.exec(contest.path)
  if (editionMatch && Number(editionMatch[1]) >= 12) return true
  const zhEdition = /第\s*(\d+)\s*届/.exec(contest.name)
  if (zhEdition && Number(zhEdition[1]) >= 12) return true
  return false
}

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

interface ResolvedProblemMeta {
  id: string
  label: string
  aliases: string[]
  balloonBg?: string
  balloonFg?: string
}

function resolveProblems(config: XcpcioRawConfig): ResolvedProblemMeta[] {
  const fallbackColors = Array.isArray(config.balloon_color) ? config.balloon_color : []
  if (Array.isArray(config.problems) && config.problems.length > 0) {
    return config.problems.map((p, index) => {
      const label = (p.label ?? String.fromCharCode(65 + index)).trim()
      const id = p.id !== undefined ? String(p.id) : String(index)
      const aliases = [...new Set([id, String(index), label, label.toUpperCase()])]
      const rawBalloon = p.balloon_color ?? fallbackColors[index]
      const balloonBg = sanitizeCssColor(rawBalloon?.background_color)
      const balloonFg = balloonBg ? pickContrastingTextColor(balloonBg) : undefined
      return { id, label, aliases, balloonBg, balloonFg }
    })
  }
  if (Array.isArray(config.problem_id) && config.problem_id.length > 0) {
    return config.problem_id.map((label, index) => {
      const clean = String(label).trim() || String.fromCharCode(65 + index)
      const rawBalloon = fallbackColors[index]
      const balloonBg = sanitizeCssColor(rawBalloon?.background_color)
      const balloonFg = balloonBg ? pickContrastingTextColor(balloonBg) : undefined
      return {
        id: String(index),
        label: clean,
        aliases: [...new Set([String(index), clean, clean.toUpperCase()])],
        balloonBg,
        balloonFg,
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
  effectiveOfficialCount: number,
): { gold: number; silver: number; bronze: number } | null {
  const medalRaw = config.medal
  if (!medalRaw) return null

  // XCPCIO string preset: "ccpc" / "icpc" (10% gold, 20% silver, 30% bronze)
  if (typeof medalRaw === 'string') {
    const preset = medalRaw.trim().toLowerCase()
    if (preset === 'ccpc' || preset === 'icpc') {
      const base = effectiveOfficialCount > 0 ? effectiveOfficialCount : officialCount
      if (base <= 0) return null
      const goldMax = Math.ceil(base * 0.1)
      const silverMax = Math.ceil(base * 0.3)
      const bronzeMax = Math.ceil(base * 0.6)
      return {
        gold: goldMax,
        silver: Math.max(0, silverMax - goldMax),
        bronze: Math.max(0, bronzeMax - silverMax),
      }
    }
    return null
  }

  if (typeof medalRaw !== 'object') return null

  const bucket =
    medalRaw.official ??
    medalRaw.all ??
    Object.values(medalRaw).find((v) => v && typeof v === 'object')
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
 * Supports all three XCPCIO penalty modes (`in_minutes`, `in_seconds`, and
 * CCPC 12th `accumulate_in_seconds_and_finally_to_the_minute`).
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
  const startTimeSec = parseFlexibleEpochSec(rawConfig.start_time) || contestSummary.startTimeSec
  const endTimeSec = parseFlexibleEpochSec(rawConfig.end_time) || contestSummary.endTimeSec
  const durationSec = Math.max(0, endTimeSec - startTimeSec)

  let frozenTimeSec = Math.max(0, Math.floor(contestSummary.frozenTimeSec ?? 3600))
  if (rawConfig.frozen_time !== undefined) {
    const rawFrozen = Number(rawConfig.frozen_time)
    frozenTimeSec =
      Number.isFinite(rawFrozen) && rawFrozen >= 0
        ? rawFrozen >= 100_000
          ? Math.floor(rawFrozen / 1000)
          : Math.floor(rawFrozen)
        : frozenTimeSec
  } else if (rawConfig.freeze_time !== undefined && endTimeSec > 0) {
    const freezeEpoch = parseFlexibleEpochSec(rawConfig.freeze_time)
    if (freezeEpoch > 0 && endTimeSec >= freezeEpoch) {
      frozenTimeSec = endTimeSec - freezeEpoch
    }
  }

  const penaltyPerWrongSec = Math.max(0, Number(rawConfig.penalty ?? 1200))
  const penaltyMode = normalizePenaltyMode(rawConfig.options?.calculation_of_penalty)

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

  const contestSeries = detectContestSeries(contest, rawConfig, resolvedContestName)
  const ccpcDefaultNewFormat = detectCcpcNewFormatDefault(contestSeries, contest, startTimeSec)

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
    penaltySec: number
    penaltyMin: number
    lastSolvedSec: number
    pendingCount: number
    hasValidAttempt: boolean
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
      name: resolveLocalizedText(raw.name) || resolveLocalizedText(raw.team_name) || id,
      organization,
      members: extractPersonNames(raw.members),
      coaches: extractPersonNames(raw.coaches ?? raw.coach),
      location: typeof raw.location === 'string' && raw.location.trim() ? raw.location.trim() : undefined,
      groups,
      isOfficial,
      isGirl,
      solved: 0,
      penaltySec: 0,
      penaltyMin: 0,
      lastSolvedSec: 0,
      pendingCount: 0,
      hasValidAttempt: false,
      problems: problems.map((p) => ({
        problemId: p.id,
        label: p.label,
        solved: false,
        solvedTimeMin: null,
        solvedTimeSec: null,
        attempts: 0,
        wrongAttempts: 0,
        pendingAttempts: 0,
        lastSubmitSec: null,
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

  const firstBloodSecByProblem = new Map<number, number>()
  const solvedTeamsPerProblem = problems.map(() => new Set<string>())
  const attemptedTeamsPerProblem = problems.map(() => new Set<string>())
  const totalSubsPerProblem = problems.map(() => 0)
  const pendingSubsPerProblem = problems.map(() => 0)
  let hasFrozenRuns = false

  for (const run of normalizedRuns) {
    const team = teamMap.get(run.teamId)
    if (!team) continue
    const pIdx =
      problemIndexByAlias.get(run.problemKey) ??
      problemIndexByAlias.get(run.problemKey.toUpperCase())
    if (pIdx === undefined) continue

    const cell = team.problems[pIdx]
    // Ignore submissions after AC (both classic ICPC & CCPC Rule 4)
    if (cell.solved) continue
    if (IGNORED_STATUSES.has(run.status)) continue

    team.hasValidAttempt = true
    attemptedTeamsPerProblem[pIdx].add(team.teamId)
    totalSubsPerProblem[pIdx] += 1
    const runSecInt = Math.floor(run.relSec)
    cell.lastSubmitSec = runSecInt

    if (PENDING_STATUSES.has(run.status)) {
      hasFrozenRuns = true
      cell.attempts += 1
      cell.pendingAttempts += 1
      team.pendingCount += 1
      pendingSubsPerProblem[pIdx] += 1
      continue
    }

    if (ACCEPTED_STATUSES.has(run.status)) {
      cell.attempts += 1
      cell.solved = true
      const solvedMin = Math.floor(runSecInt / 60)
      cell.solvedTimeMin = solvedMin
      cell.solvedTimeSec = runSecInt
      team.solved += 1
      solvedTeamsPerProblem[pIdx].add(team.teamId)

      if (
        penaltyMode === 'in_seconds' ||
        penaltyMode === 'accumulate_in_seconds_and_finally_to_the_minute'
      ) {
        team.penaltySec += runSecInt + cell.wrongAttempts * penaltyPerWrongSec
      } else {
        team.penaltySec += solvedMin * 60 + cell.wrongAttempts * penaltyPerWrongSec
      }

      if (run.relSec > team.lastSolvedSec) {
        team.lastSolvedSec = run.relSec
      }

      const existingFb = firstBloodSecByProblem.get(pIdx)
      if (existingFb === undefined || existingFb === runSecInt) {
        firstBloodSecByProblem.set(pIdx, runSecInt)
        cell.isFirstBlood = true
      }
      continue
    }

    // Standard rejected verdict (WA/TLE/MLE/RE/OLE/PE)
    cell.attempts += 1
    cell.wrongAttempts += 1
  }

  // Finalize penalty according to penaltyMode
  for (const team of teamMap.values()) {
    if (penaltyMode === 'accumulate_in_seconds_and_finally_to_the_minute') {
      team.penaltySec = Math.floor(team.penaltySec / 60) * 60
    }
    team.penaltyMin = Math.floor(team.penaltySec / 60)
  }

  const comparePenaltyKey = (t: MutableTeamState) =>
    penaltyMode === 'in_seconds' ? t.penaltySec : t.penaltyMin

  const sortedTeams = [...teamMap.values()].sort((a, b) => {
    if (b.solved !== a.solved) return b.solved - a.solved
    const penDiff = comparePenaltyKey(a) - comparePenaltyKey(b)
    if (penDiff !== 0) return penDiff
    if (a.lastSolvedSec !== b.lastSolvedSec) return a.lastSolvedSec - b.lastSolvedSec
    return a.teamId.localeCompare(b.teamId)
  })

  const officialTotal = sortedTeams.filter((t) => t.isOfficial).length
  const effectiveOfficialTotal = sortedTeams.filter((t) => t.isOfficial && t.hasValidAttempt).length
  const medals = resolveMedalThresholds(rawConfig, officialTotal, effectiveOfficialTotal)
  const seenOfficialSchools = new Set<string>()

  let prevAllSolved = -1
  let prevAllPenalty = -1
  let currentAllRank = 0

  let officialSeen = 0
  let prevOffSolved = -1
  let prevOffPenalty = -1
  let currentOffRank = 0

  const standings: XcpcioTeamStanding[] = sortedTeams.map((team, idx) => {
    const teamPenKey = comparePenaltyKey(team)
    if (team.solved !== prevAllSolved || teamPenKey !== prevAllPenalty) {
      currentAllRank = idx + 1
      prevAllSolved = team.solved
      prevAllPenalty = teamPenKey
    }

    let officialRank: number | null = null
    let schoolRank: number | null = null
    let medal: MedalKind | null = null

    if (team.isOfficial) {
      officialSeen += 1
      if (team.solved !== prevOffSolved || teamPenKey !== prevOffPenalty) {
        currentOffRank = officialSeen
        prevOffSolved = team.solved
        prevOffPenalty = teamPenKey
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
      penaltySec: team.penaltySec,
      lastSolvedSec: Math.floor(team.lastSolvedSec),
      pendingCount: team.pendingCount,
      rank: currentAllRank,
      officialRank,
      schoolRank,
      medal,
      problems: team.problems,
    }
  })

  const problemSummaries: XcpcioProblemSummary[] = problems.map((p, idx) => ({
    id: p.id,
    label: p.label,
    ...(p.balloonBg ? { balloonBg: p.balloonBg } : {}),
    ...(p.balloonFg ? { balloonFg: p.balloonFg } : {}),
    solvedTeams: solvedTeamsPerProblem[idx].size,
    attemptedTeams: attemptedTeamsPerProblem[idx].size,
    totalSubmissions: totalSubsPerProblem[idx],
    pendingSubmissions: pendingSubsPerProblem[idx],
    firstBloodSec: firstBloodSecByProblem.get(idx) ?? null,
  }))

  const isFrozenByClock =
    contest.status === 'running' &&
    frozenTimeSec > 0 &&
    endTimeSec > 0 &&
    nowSec >= endTimeSec - frozenTimeSec

  return {
    contest,
    contestSeries,
    penaltyMode,
    ccpcDefaultNewFormat,
    penaltyPerWrongSec,
    frozenTimeSec,
    isFrozen: hasFrozenRuns || isFrozenByClock,
    problemLabels: problems.map((p) => p.label),
    problems: problemSummaries,
    medalThresholds: medals,
    totalTeams: standings.length,
    officialTeams: officialTotal,
    totalRuns: runs.length,
    fetchedAtMs: nowMs,
    standings,
  }
}

/**
 * Computes the CCPC new-format problem reveal threshold:
 * `max(1, min(floor(N * ratio), cap))`, where `ratio = 0.2` and `cap = 50`.
 */
export function computeCcpcRevealThreshold(
  teamCount: number,
  ratio = 0.2,
  cap = 50,
): number {
  const safeN = Math.max(0, Math.floor(teamCount))
  return Math.max(1, Math.min(Math.floor(safeN * ratio), cap))
}

/**
 * Resolves the active board ruleset and CCPC new-format reveal state for a snapshot.
 *
 * - `icpc`: classic fixed A..M columns, all labels always visible.
 * - `ccpc-new` (forced): activates dynamic reveal threshold & per-team hidden problem ordering.
 * - `auto`: activates CCPC new-format dynamic reveal on live un-frozen CCPC 2026+ contests;
 *   automatically switches to classic full-label view during the final-hour freeze or after finish.
 */
export function resolveScoreboardViewMeta(
  snapshot: XcpcioBoardSnapshot,
  options: {
    formatMode?: BoardFormatMode
    revealScope?: CcpcRevealScope
  } = {},
): ScoreboardViewMeta {
  const requestedMode: BoardFormatMode = options.formatMode ?? 'auto'
  const revealScope: CcpcRevealScope = options.revealScope ?? 'all'
  const revealBaseCount =
    revealScope === 'official' ? snapshot.officialTeams : snapshot.totalTeams
  const revealThreshold = computeCcpcRevealThreshold(revealBaseCount)

  let effectiveRuleset: BoardRuleset
  let ccpcNewActive = false
  let isFrozenClassicFallback = false

  if (requestedMode === 'icpc') {
    effectiveRuleset = 'icpc'
    ccpcNewActive = false
  } else if (requestedMode === 'ccpc-new') {
    effectiveRuleset = 'ccpc-new'
    ccpcNewActive = true
  } else {
    // Auto-detect
    if (snapshot.contestSeries === 'ccpc' && snapshot.ccpcDefaultNewFormat) {
      effectiveRuleset = 'ccpc-new'
      if (snapshot.contest.status === 'running') {
        if (snapshot.isFrozen) {
          ccpcNewActive = false
          isFrozenClassicFallback = true
        } else {
          ccpcNewActive = true
        }
      } else {
        ccpcNewActive = false
      }
    } else {
      effectiveRuleset = 'icpc'
      ccpcNewActive = false
    }
  }

  // Count distinct solving teams per problem under the chosen revealScope
  const solvedCountByIndex = snapshot.problems.map((p, idx) => {
    if (revealScope === 'all') return p.solvedTeams
    let count = 0
    for (const team of snapshot.standings) {
      if (team.isOfficial && team.problems[idx]?.solved) count += 1
    }
    return count
  })

  const revealedIndices: number[] = []
  const unrevealedIndices: number[] = []

  snapshot.problems.forEach((p, idx) => {
    const labelAlreadyMasked = p.label === '?' || p.label === ''
    if (!ccpcNewActive) {
      if (labelAlreadyMasked) unrevealedIndices.push(idx)
      else revealedIndices.push(idx)
      return
    }
    if (!labelAlreadyMasked && solvedCountByIndex[idx] >= revealThreshold) {
      revealedIndices.push(idx)
    } else {
      unrevealedIndices.push(idx)
    }
  })

  // Top bar order: live AC count DESC, tie-break by original problem index ASC
  const topBarOrder = snapshot.problems
    .map((_, idx) => idx)
    .sort((a, b) => {
      const diff = snapshot.problems[b].solvedTeams - snapshot.problems[a].solvedTeams
      return diff !== 0 ? diff : a - b
    })

  return {
    requestedMode,
    effectiveRuleset,
    ccpcNewActive,
    isFrozenClassicFallback,
    revealThreshold,
    revealScope,
    revealBaseCount,
    revealedIndices,
    unrevealedIndices,
    topBarOrder,
  }
}

/**
 * Orders a team's unrevealed problems strictly according to the CCPC new-format per-team rule:
 * 1) Solved unrevealed problems sorted by AC timestamp ascending
 * 2) Attempted (unsolved / pending) unrevealed problems sorted by last submission timestamp ascending
 * 3) Untouched unrevealed problems sorted by original index ascending
 */
export function orderTeamHiddenProblemsCcpc(
  team: XcpcioTeamStanding,
  unrevealedIndices: readonly number[],
): Array<{ index: number; status: XcpcioProblemStatus }> {
  const entries = unrevealedIndices
    .map((index) => ({ index, status: team.problems[index] }))
    .filter((item): item is { index: number; status: XcpcioProblemStatus } => Boolean(item.status))

  const bucketOf = (s: XcpcioProblemStatus): number => {
    if (s.solved) return 0
    if (s.attempts > 0 || s.wrongAttempts > 0 || s.pendingAttempts > 0) return 1
    return 2
  }

  return entries.sort((a, b) => {
    const ba = bucketOf(a.status)
    const bb = bucketOf(b.status)
    if (ba !== bb) return ba - bb
    if (ba === 0) {
      const ta = a.status.solvedTimeSec ?? (a.status.solvedTimeMin ?? 0) * 60
      const tb = b.status.solvedTimeSec ?? (b.status.solvedTimeMin ?? 0) * 60
      if (ta !== tb) return ta - tb
    } else if (ba === 1) {
      const la = a.status.lastSubmitSec ?? Number.MAX_SAFE_INTEGER
      const lb = b.status.lastSubmitSec ?? Number.MAX_SAFE_INTEGER
      if (la !== lb) return la - lb
    }
    return a.index - b.index
  })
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
