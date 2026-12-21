import type { Context } from '@luckylillia-dev/plugin-sdk'

/** Supported online contest platforms for daily reminders and queries. */
export type ContestPlatform = 'codeforces' | 'atcoder' | 'nowcoder' | 'luogu' | 'xcpcio'

export type ContestPhase = 'upcoming' | 'running' | 'finished'

export interface ContestItem {
  id: string
  platform: ContestPlatform
  name: string
  url: string
  startTimeSec: number
  endTimeSec: number
  durationSec: number
  phase: ContestPhase
  rated?: string
  extra?: string
}

export interface ContestFetchWarning {
  platform: ContestPlatform
  message: string
}

export interface ContestFetchResult {
  contests: ContestItem[]
  warnings: ContestFetchWarning[]
  fetchedAtMs: number
}

/** Normalized XCPCIO contest metadata from `index/contest_list.json` or custom board URLs. */
export interface XcpcioContestSummary {
  key: string
  path: string
  boardLink: string
  boardUrl: string
  dataBaseUrl: string
  name: string
  category: string
  startTimeSec: number
  endTimeSec: number
  frozenTimeSec: number
  status: ContestPhase
}

export interface XcpcioProblemStatus {
  problemId: string
  label: string
  solved: boolean
  solvedTimeMin: number | null
  solvedTimeSec: number | null
  attempts: number
  wrongAttempts: number
  pendingAttempts: number
  lastSubmitSec: number | null
  isFirstBlood: boolean
}

export type ContestSeries = 'icpc' | 'ccpc' | 'other'
export type BoardRuleset = 'icpc' | 'ccpc-new'
export type BoardFormatMode = 'auto' | 'icpc' | 'ccpc-new'
export type PenaltyCalculationMode =
  | 'in_minutes'
  | 'in_seconds'
  | 'accumulate_in_seconds_and_finally_to_the_minute'
export type ScoreboardRenderMode = 'image' | 'text'
export type ScoreboardTheme = 'light' | 'dark'
export type CcpcRevealScope = 'all' | 'official'

export interface XcpcioProblemSummary {
  id: string
  label: string
  balloonBg?: string
  balloonFg?: string
  solvedTeams: number
  attemptedTeams: number
  totalSubmissions: number
  pendingSubmissions: number
  firstBloodSec: number | null
}

export type MedalKind = 'gold' | 'silver' | 'bronze'

export interface XcpcioTeamStanding {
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
  penaltySec: number
  lastSolvedSec: number
  pendingCount: number
  rank: number
  officialRank: number | null
  schoolRank: number | null
  medal: MedalKind | null
  problems: XcpcioProblemStatus[]
}

export interface XcpcioBoardSnapshot {
  contest: XcpcioContestSummary
  contestSeries: ContestSeries
  penaltyMode: PenaltyCalculationMode
  ccpcDefaultNewFormat: boolean
  penaltyPerWrongSec: number
  frozenTimeSec: number
  isFrozen: boolean
  problemLabels: string[]
  problems: XcpcioProblemSummary[]
  medalThresholds: { gold: number; silver: number; bronze: number } | null
  totalTeams: number
  officialTeams: number
  totalRuns: number
  fetchedAtMs: number
  standings: XcpcioTeamStanding[]
}

export interface ScoreboardViewMeta {
  requestedMode: BoardFormatMode
  effectiveRuleset: BoardRuleset
  /** True when CCPC new-format dynamic reveal & per-team hidden problem ordering is active. */
  ccpcNewActive: boolean
  /** True when a live CCPC new-format contest entered final-hour freeze and switched to classic full-label view. */
  isFrozenClassicFallback: boolean
  revealThreshold: number
  revealScope: CcpcRevealScope
  revealBaseCount: number
  revealedIndices: number[]
  unrevealedIndices: number[]
  /** Indices into `snapshot.problems` sorted by live AC team count DESC (CCPC top problem bar). */
  topBarOrder: number[]
}

export interface ScoreboardQueryOptions {
  keyword?: string
  contestQuery?: string
  contestPath?: string
  dataBaseUrl?: string
  officialOnly?: boolean
  limit?: number
  forceRefresh?: boolean
  formatMode?: BoardFormatMode
  revealScope?: CcpcRevealScope
}

export interface ScoreboardQueryResult {
  snapshot: XcpcioBoardSnapshot
  matchedTeams: XcpcioTeamStanding[]
  totalMatched: number
  keyword: string
  officialOnly?: boolean
  view: ScoreboardViewMeta
}

export interface ScoreboardRenderResult {
  png: Buffer
  html: string
  width: number
  height: number
  backend: string
  durationMs: number
}

/** Supported OJ platforms for user profile & rating lookup. */
export type UserProfilePlatform = 'codeforces' | 'atcoder'

/** AtCoder rating category (Algorithm vs Heuristic). */
export type AtCoderContestType = 'algo' | 'heuristic'

export type UserOnlineStatusKind = 'online' | 'offline' | 'active_recent' | 'unavailable'

export interface UserOnlineStatus {
  kind: UserOnlineStatusKind
  /** Human-readable Chinese status summary (e.g. "当前在线", "离线 · 2 小时前在线", "官方不公开在线态 · 最近提交于 15 分钟前"). */
  label: string
  /** True when derived from an official real-time online/last-login field (Codeforces); false for AtCoder. */
  isOfficialPresence: boolean
  /** Unix epoch seconds of last official online/login time (Codeforces `lastOnlineTimeSeconds`). */
  lastOnlineAtSec?: number
  /** Unix epoch seconds of latest observable activity (submission or contest participation). */
  lastActivityAtSec?: number
  lastActivitySource?: 'online' | 'submission' | 'contest'
  lastActivityDetail?: string
}

export interface UserRatingChange {
  contestId: string
  contestName: string
  contestUrl?: string
  rank: number
  oldRating: number
  newRating: number
  delta: number
  performance?: number
  timestampSec: number
  isRated: boolean
}

export interface UserAvatarData {
  url: string
  isDefault: boolean
  mimeType?: string
  dataUri?: string
  buffer?: Buffer
}

export interface UserProfileData {
  platform: UserProfilePlatform
  contestType?: AtCoderContestType
  handle: string
  profileUrl: string
  avatar: UserAvatarData
  rating: number | null
  maxRating: number | null
  rankTitle: string
  maxRankTitle?: string
  rankColor: string
  maxRankColor?: string
  isLegendary?: boolean
  globalRank?: string
  ratedMatches: number
  country?: string
  city?: string
  organization?: string
  fullName?: string
  contribution?: number
  friendOfCount?: number
  registeredAtSec?: number
  lastCompetedDate?: string
  onlineStatus: UserOnlineStatus
  /** Chronological ascending rated contest history (used for SVG rating graph). */
  ratingHistory: UserRatingChange[]
  /** Most recent rated contests (newest first, capped by `recentLimit`). */
  recentChanges: UserRatingChange[]
  latestDelta: number | null
  fetchedAtMs: number
}

export interface UserProfileQueryOptions {
  platform: UserProfilePlatform
  handle: string
  contestType?: AtCoderContestType
  recentLimit?: number
  forceRefresh?: boolean
  includeAvatarBytes?: boolean
  renderImage?: boolean
  theme?: ScoreboardTheme
  nowMs?: number
}

export interface UserProfileQueryResult {
  profile: UserProfileData
  message: string
  html: string
  image?: ScoreboardRenderResult
  renderError?: string
}

/** Optional Cordis/Koishi-compatible Puppeteer service shape when available on LLBot. */
export interface LLBotPuppeteerPage {
  setViewport?(viewport: { width: number; height: number; deviceScaleFactor?: number }): Promise<void>
  setContent(html: string, options?: { waitUntil?: string; timeout?: number }): Promise<void>
  evaluate?<T = unknown>(fn: string | ((...args: any[]) => T), ...args: any[]): Promise<T>
  screenshot(options?: Record<string, unknown>): Promise<Buffer | Uint8Array | string>
  close(): Promise<void>
}

export interface LLBotPuppeteerShot {
  buffer: Buffer
  width: number
  height: number
}

export interface LLBotPuppeteerService {
  page?(options?: { width?: number; height?: number; scale?: number }): Promise<LLBotPuppeteerPage>
  withPage?<T>(
    fn: (page: LLBotPuppeteerPage) => Promise<T>,
    options?: { width?: number; height?: number; scale?: number },
  ): Promise<T>
  renderHtml?(
    html: string,
    options?: {
      selector?: string
      width?: number
      scale?: number
      maxHeight?: number
      maxBytes?: number
      timeout?: number
      background?: string
      pruneBrokenImages?: boolean
    },
  ): Promise<LLBotPuppeteerShot | null>
  render?(content: string, callback?: (page: LLBotPuppeteerPage, next: (handle?: unknown) => Promise<string>) => Promise<string>): Promise<string>
}

/** Supported online judge platforms for problem search and solution judging. */
export type OjPlatform = 'codeforces' | 'atcoder' | 'luogu' | 'custom'

export interface ProblemSample {
  input: string
  output: string
}

export interface ProblemStatement {
  title: string
  timeLimit?: string
  memoryLimit?: string
  background?: string
  description: string
  inputFormat?: string
  outputFormat?: string
  samples: ProblemSample[]
  hint?: string
  sourceLabel: string
  language?: string
}

export interface OjProblem {
  /** Canonical unique key such as `codeforces:1900C`, `luogu:P1001`, `atcoder:abc300_d`. */
  key: string
  platform: OjPlatform
  problemId: string
  title: string
  url: string
  rating?: number
  difficultyLabel?: string
  tags: string[]
  solvedCount?: number
  statement?: ProblemStatement
  /** Cached complete problem brief (AI-summarized or structured fallback) including constraints. */
  statementSummary?: string
  summarySource?: 'ai' | 'fallback'
}

export type DailyProblemMode = 'oj-search' | 'ai-generate'
export type DailyProblemSource = 'codeforces' | 'luogu' | 'atcoder' | 'any'
export type TagMatchMode = 'any' | 'all'

export interface DailyProblemRecord {
  /** Local date (`YYYY-MM-DD`) on which this push cycle began (kept as `dateKey` for backward compatibility). */
  dateKey: string
  /** Canonical push-cycle identifier (`YYYY-MM-DD@HH:MM`), representing one push-to-push day. */
  cycleKey?: string
  /** Epoch ms when this push cycle started (current push boundary). */
  cycleStartAtMs?: number
  /** Epoch ms when the next scheduled push starts (end of this cycle). */
  nextPushAtMs?: number
  /** Normalized `HH:MM` push time active for this cycle. */
  pushTime?: string
  pushedAtMs: number
  mode: DailyProblemMode
  problem: OjProblem
  aiReason?: string
  aiSummary?: string
  summarySource?: 'ai' | 'fallback'
  verified?: boolean
  usedBackend?: string
}

export type RandomPickMode = 'auto' | 'oj-tag' | 'ai-nl'

export interface RandomPickRequest {
  query?: string
  mode?: RandomPickMode
  source?: DailyProblemSource
  tags?: string[]
  tagMatchMode?: TagMatchMode
  ratingMin?: number
  ratingMax?: number
  luoguDifficultyMin?: number
  luoguDifficultyMax?: number
  includeBrief?: boolean
  hideTags?: boolean
}

export interface RandomPickRecord {
  pickedAtMs: number
  mode: 'oj-tag' | 'ai-nl'
  queryLabel: string
  problem: OjProblem
  aiReason?: string
  aiSummary?: string
  summarySource?: 'ai' | 'fallback'
  verified?: boolean
  usedBackend?: string
}

export type JudgeVerdict = 'AC' | 'PARTIAL' | 'TLE_MLE' | 'WA' | 'UNCLEAR'

export interface JudgeResult {
  verdict: JudgeVerdict
  score: number
  timeComplexity?: string
  spaceComplexity?: string
  summary: string
  strengths: string[]
  issues: string[]
  counterexample?: string
  hint?: string
  rawText: string
  usedBackend: string
  statementVerified: boolean
}

export interface JudgeAttempt {
  id: string
  userId: string
  userName: string
  approach: string
  result: JudgeResult
  submittedAtMs: number
}

export interface ActiveJudgeSession {
  problem: OjProblem
  selectedByUserId: string
  selectedByUserName: string
  selectedAtMs: number
  statementLoaded: boolean
  attempts: JudgeAttempt[]
}

export interface GroupContestReminderConfig {
  enabled: boolean
  pushTime: string
  platforms: ContestPlatform[]
  preAlertMinutes: number
  notifyWhenEmpty: boolean
  lastDailyDate?: string
  alertedContestKeys: string[]
}

export interface GroupScoreboardConfig {
  boundContestPath?: string
  boundContestName?: string
  boundDataBaseUrl?: string
  watchedKeywords: string[]
}

export interface GroupDailyProblemConfig {
  enabled: boolean
  pushTime: string
  mode: DailyProblemMode
  source: DailyProblemSource
  tags: string[]
  tagMatchMode: TagMatchMode
  ratingMin: number
  ratingMax: number
  luoguDifficultyMin: number
  luoguDifficultyMax: number
  aiRequirement: string
  includeBrief: boolean
  /** Optional per-group override for hiding problem tags in daily & random pick messages (`undefined` inherits global plugin setting). */
  hideTags?: boolean
  /** Cycle start date (`YYYY-MM-DD`) of the last scheduled push. */
  lastPushedDate?: string
  /** Canonical cycle key (`YYYY-MM-DD@HH:MM`) of the last scheduled push. */
  lastPushedCycleKey?: string
}

export interface GroupAcmSettings {
  groupId: string
  /** Optional target channel ID when guildId !== channelId (e.g., QQ Guild / Discord / KOOK). */
  channelId?: string
  botSid?: string
  groupName?: string
  contestReminder: GroupContestReminderConfig
  scoreboard: GroupScoreboardConfig
  dailyProblem: GroupDailyProblemConfig
  updatedAtMs: number
}

export interface GroupConfigPatch {
  channelId?: string
  botSid?: string
  groupName?: string
  contestReminder?: Partial<Omit<GroupContestReminderConfig, 'alertedContestKeys'>>
  scoreboard?: Partial<GroupScoreboardConfig>
  dailyProblem?: Partial<Omit<GroupDailyProblemConfig, 'hideTags'>> & {
    /** `true` hides tags, `false` shows tags, `null` clears per-group override to inherit global setting. */
    hideTags?: boolean | null
  }
}

export interface AiConfigParseResult {
  patch: GroupConfigPatch
  summary: string
  changes: string[]
  warnings: string[]
  needsClarification: boolean
  clarificationQuestion?: string
  usedBackend: string
}

/** Compatible subset of `@luckylillia/plugin-aiprovider` & LuckyGemini `ctx.ai`. */
export interface LLBotAiInfo {
  name: string
  models: string[]
  model?: string
  proxy?: boolean
  provider?: string
}

export interface AiModelSelection {
  ai: string
  model: string
}

export type AiProviderSource = 'auto' | 'llbot-ai' | 'openai'

export interface LLBotAiChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface LLBotAiChatOptions {
  ai?: string
  model?: string
  temperature?: number
  maxTokens?: number
  timeout?: number
  signal?: AbortSignal
  body?: Record<string, unknown>
}

export interface LLBotAiChatResult {
  text: string
  ai: string
  model: string
  usage?: {
    input: number
    output: number
  }
  finishReason?: string
  reasoning?: string
  raw?: Record<string, unknown>
}

export interface LLBotAiProvider {
  list(): LLBotAiInfo[]
  get(name?: string): LLBotAiInfo | undefined
  defaultName?(): string
  chat(input: string | LLBotAiChatMessage[], options?: LLBotAiChatOptions): Promise<LLBotAiChatResult>
}

export interface AiBackendStatus {
  providerSource: AiProviderSource
  isLlbotAiAvailable: boolean
  llbotAiServices: LLBotAiInfo[]
  selectedAi: string
  selectedModel: string
  isOpenAiConfigured: boolean
  activeBackendLabel: string
  isReady: boolean
}

export interface LogEntry {
  at: number
  level: 'debug' | 'info' | 'warn' | 'error'
  message: string
}

export interface PluginLogger {
  debug(message: string): void
  info(message: string): void
  warn(message: string): void
  error(message: string, err?: unknown): void
}

export interface PersistedSummaryEntry {
  summary: string
  source: 'ai' | 'fallback'
  usedBackend?: string
  updatedAtMs: number
}

export interface StateMeta {
  schemaVersion: number
  pluginVersion: string
  updatedAtMs: number
}

export interface AcmStateSnapshot {
  format: 'lucky-acm-state-backup'
  schemaVersion: number
  pluginVersion: string
  exportedAtMs: number
  reason?: string
  groups: Record<string, GroupAcmSettings>
  dailyHistory: Record<string, DailyProblemRecord[]>
  randomHistory: Record<string, RandomPickRecord[]>
  judgeSessions: Record<string, ActiveJudgeSession>
  summaryCache: Record<string, PersistedSummaryEntry>
}

export interface StateBackupInfo {
  fileName: string
  createdAtMs: number
  sizeBytes: number
  reason?: string
  pluginVersion?: string
  groupCount: number
  judgeSessionCount: number
}

export interface StateImportResult {
  mode: 'merge' | 'replace'
  groupsImported: number
  dailyHistoryGroups: number
  randomHistoryGroups: number
  judgeSessionsImported: number
  summariesImported: number
  preImportBackupFile?: string
}

export interface AcmContext extends Context {
  ai?: LLBotAiProvider
  puppeteer?: LLBotPuppeteerService
  baseUrl?: string
}
