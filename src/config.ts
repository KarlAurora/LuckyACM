import { Schema } from '@luckylillia-dev/plugin-sdk'
import type {
  AiModelSelection,
  AiProviderSource,
  BoardFormatMode,
  CcpcRevealScope,
  ContestPlatform,
  DailyProblemMode,
  DailyProblemSource,
  ScoreboardRenderMode,
  ScoreboardTheme,
  TagMatchMode,
} from './types.js'

export const ALL_CONTEST_PLATFORMS: readonly ContestPlatform[] = [
  'codeforces',
  'atcoder',
  'nowcoder',
  'luogu',
  'xcpcio',
] as const

export const DEFAULT_AI_DAILY_REQUIREMENT =
  '推荐一道适合 ICPC/CCPC 区域赛铜牌到银牌训练水平的经典算法题（优先 Codeforces 1500-2000 或 AtCoder ABC D~F / ARC A~C 或洛谷提高+/省选-），偏向思维、动态规划、图论或数据结构，附一句精炼的推荐理由（不要剧透解法）。'

export interface ContestConfig {
  defaultPlatforms: ContestPlatform[]
  defaultPushTime: string
  defaultPreAlertMinutes: number
  defaultNotifyWhenEmpty: boolean
  cacheTtlSec: number
  includeCodeforcesGym: boolean
}

export interface ScoreboardConfig {
  xcpcioDataBaseUrl: string
  xcpcioBoardWebUrl: string
  contestListCacheTtlSec: number
  liveBoardCacheTtlSec: number
  finishedBoardCacheTtlSec: number
  defaultTopCount: number
  maxSearchResults: number
  renderMode: ScoreboardRenderMode
  defaultFormatMode: BoardFormatMode
  ccpcRevealScope: CcpcRevealScope
  imageTheme: ScoreboardTheme
  imageScale: number
  browserExecutablePath: string
}

export interface DailyProblemConfig {
  defaultPushTime: string
  defaultMode: DailyProblemMode
  defaultSource: DailyProblemSource
  defaultTags: string[]
  defaultTagMatchMode: TagMatchMode
  defaultRatingMin: number
  defaultRatingMax: number
  defaultLuoguDifficultyMin: number
  defaultLuoguDifficultyMax: number
  defaultAiRequirement: string
  defaultIncludeBrief: boolean
  hideTags: boolean
  useAiProblemSummary: boolean
  historyLimit: number
}

export interface JudgeConfig {
  maxStatementChars: number
  maxApproachChars: number
  allowCustomUrl: boolean
  allowMemberSelect: boolean
  includeTagsInJudgePrompt: boolean
  maxAttemptsPerSession: number
}

export interface AiConfig {
  providerSource: AiProviderSource
  aiModel: AiModelSelection
  apiBaseUrl: string
  apiKey: string
  model: string
  temperature: number
  maxTokens: number
  timeoutMs: number
}

export interface HttpSettings {
  timeoutMs: number
  userAgent: string
}

export interface UserProfileConfig {
  cacheTtlSec: number
  defaultRecentCount: number
  renderMode: ScoreboardRenderMode
  imageTheme: ScoreboardTheme
  fetchAtCoderRecentSubmissions: boolean
}

export interface SeedGroupConfig {
  groupId: string
  botSid: string
  contestReminderEnabled: boolean
  dailyProblemEnabled: boolean
}

export interface PluginConfig {
  enabled: boolean
  timezone: string
  commandName: string
  allowNaturalLanguageConfig: boolean
  requireAdminForConfig: boolean
  contests: ContestConfig
  scoreboard: ScoreboardConfig
  dailyProblem: DailyProblemConfig
  userProfile: UserProfileConfig
  judge: JudgeConfig
  ai: AiConfig
  http: HttpSettings
  seedGroups: SeedGroupConfig[]
}

const ContestPlatformSchema: Schema<ContestPlatform> = Schema.union([
  Schema.const('codeforces').description('Codeforces'),
  Schema.const('atcoder').description('AtCoder'),
  Schema.const('nowcoder').description('牛客竞赛 (NowCoder)'),
  Schema.const('luogu').description('洛谷 (Luogu)'),
  Schema.const('xcpcio').description('XCPCIO (ICPC / CCPC)'),
])

export const Config: Schema<PluginConfig> = Schema.object({
  enabled: Schema.boolean().default(true).description('启用 LuckyACM 插件'),
  timezone: Schema.string().default('Asia/Shanghai').description('定时提醒与时间展示使用的时区（IANA 名称，如 Asia/Shanghai）'),
  commandName: Schema.string().default('acm').description('主指令前缀名称（默认 acm，同时注册中文快捷别名）'),
  allowNaturalLanguageConfig: Schema.boolean()
    .default(true)
    .description('允许在群内 @机器人 用自然语言调整每日一题/比赛提醒配置（调用 AI 解析配置补丁）'),
  requireAdminForConfig: Schema.boolean()
    .default(true)
    .description('修改群配置（含自然语言配置与绑定外榜）是否要求群管理员或机器人主人权限'),

  contests: Schema.object({
    defaultPlatforms: Schema.array(ContestPlatformSchema)
      .default(['codeforces', 'atcoder', 'nowcoder', 'luogu', 'xcpcio'])
      .description('默认监控的在线比赛平台列表'),
    defaultPushTime: Schema.string()
      .default('08:30')
      .description('每日比赛日程推送默认时间（HH:MM，24 小时制）'),
    defaultPreAlertMinutes: Schema.number()
      .min(0)
      .max(180)
      .default(30)
      .description('赛前倒计时提醒提前分钟数（0 表示默认不发赛前提醒）'),
    defaultNotifyWhenEmpty: Schema.boolean()
      .default(false)
      .description('当日没有任何比赛时是否仍然发送空日程提醒'),
    cacheTtlSec: Schema.number()
      .min(60)
      .max(3600)
      .default(600)
      .description('比赛日程列表缓存秒数'),
    includeCodeforcesGym: Schema.boolean()
      .default(false)
      .description('是否包含 Codeforces Gym 赛事'),
  }).description('在线比赛提醒默认设置'),

  scoreboard: Schema.object({
    xcpcioDataBaseUrl: Schema.string()
      .default('https://board-data.xcpcio.com/data/')
      .description('XCPCIO 外榜数据源根地址'),
    xcpcioBoardWebUrl: Schema.string()
      .default('https://board.xcpcio.com')
      .description('XCPCIO 网页外榜链接根地址'),
    contestListCacheTtlSec: Schema.number()
      .min(60)
      .max(3600)
      .default(300)
      .description('XCPCIO 赛事索引缓存秒数'),
    liveBoardCacheTtlSec: Schema.number()
      .min(10)
      .max(300)
      .default(30)
      .description('进行中比赛实时外榜缓存秒数'),
    finishedBoardCacheTtlSec: Schema.number()
      .min(60)
      .max(86400)
      .default(600)
      .description('已结束比赛外榜缓存秒数'),
    defaultTopCount: Schema.number()
      .min(3)
      .max(30)
      .default(10)
      .description('查看榜单前排时默认展示的队伍数量'),
    maxSearchResults: Schema.number()
      .min(1)
      .max(20)
      .default(8)
      .description('按队名/学校/选手查询时单次最多展示的匹配队伍数'),
    renderMode: Schema.union([
      Schema.const('image').description('HTML 渲染为高清图片发送（推荐，无可用浏览器时自动回退纯文本）'),
      Schema.const('text').description('仅以纯文本发送'),
    ])
      .default('image')
      .description('榜单发送形式'),
    defaultFormatMode: Schema.union([
      Schema.const('auto').description('自动识别（ICPC 经典赛制 / CCPC 新赛制动态揭榜与封榜切换）'),
      Schema.const('icpc').description('强制按 ICPC 经典赛制展示（固定 A~M 题号列）'),
      Schema.const('ccpc-new').description('强制按 CCPC 新赛制展示（动态题号揭示 + 顶部过题排序栏 + 逐队隐题顺序）'),
    ])
      .default('auto')
      .description('默认榜单赛制视图模式'),
    ccpcRevealScope: Schema.union([
      Schema.const('all').description('全部参赛队伍（含打星）'),
      Schema.const('official').description('仅正式队伍'),
    ])
      .default('all')
      .description('CCPC 新赛制题号揭示门限 min(⌊N×20%⌋, 50) 的队伍统计口径'),
    imageTheme: Schema.union([
      Schema.const('light').description('清爽亮色（推荐，移动端高对比清晰易读）'),
      Schema.const('dark').description('深色电竞风'),
    ])
      .default('light')
      .description('榜单图片视觉主题'),
    imageScale: Schema.number()
      .min(1)
      .max(3)
      .step(0.5)
      .default(2.5)
      .description('榜单图片渲染清晰度倍率（推荐 2.5~3x 超清）'),
    browserExecutablePath: Schema.string()
      .default('')
      .description('自定义 Chrome / Edge / Chromium 可执行文件路径（留空则优先使用 ctx.puppeteer 或自动探测本机浏览器）'),
  }).description('ICPC / CCPC 实时外榜设置'),

  dailyProblem: Schema.object({
    defaultPushTime: Schema.string()
      .default('09:00')
      .description('每日一题默认推送时间（HH:MM，24 小时制）'),
    defaultMode: Schema.union([
      Schema.const('oj-search').description('在线 OJ 题库按标签与难度随机搜题'),
      Schema.const('ai-generate').description('由 AI 插件根据要求直接推荐/生成题目'),
    ])
      .default('oj-search')
      .description('每日一题默认获取方式'),
    defaultSource: Schema.union([
      Schema.const('codeforces').description('Codeforces'),
      Schema.const('luogu').description('洛谷 (Luogu)'),
      Schema.const('atcoder').description('AtCoder'),
      Schema.const('any').description('自动随机（CF / 洛谷 / AtCoder）'),
    ])
      .default('codeforces')
      .description('OJ 搜题模式默认题库来源'),
    defaultTags: Schema.array(Schema.string())
      .default(['dp', 'graphs'])
      .description('OJ 搜题模式默认标签（支持中英文，如 dp、图论、数据结构、greedy）'),
    defaultTagMatchMode: Schema.union([
      Schema.const('any').description('命中任一标签即可（OR）'),
      Schema.const('all').description('必须同时包含全部标签（AND）'),
    ])
      .default('any')
      .description('多标签匹配逻辑'),
    defaultRatingMin: Schema.number()
      .min(0)
      .max(3500)
      .default(1400)
      .description('Codeforces / AtCoder 难度下限'),
    defaultRatingMax: Schema.number()
      .min(0)
      .max(4000)
      .default(1900)
      .description('Codeforces / AtCoder 难度上限'),
    defaultLuoguDifficultyMin: Schema.number()
      .min(1)
      .max(7)
      .default(3)
      .description('洛谷难度下限（1入门 2普及- 3普及/提高- 4普及+/提高 5提高+/省选- 6省选/NOI- 7NOI+）'),
    defaultLuoguDifficultyMax: Schema.number()
      .min(1)
      .max(7)
      .default(5)
      .description('洛谷难度上限（1~7）'),
    defaultAiRequirement: Schema.string()
      .role('textarea')
      .default(DEFAULT_AI_DAILY_REQUIREMENT)
      .description('AI 出题模式默认题目要求提示'),
    defaultIncludeBrief: Schema.boolean()
      .default(true)
      .description('推送每日一题与随机推题时附带完整题意简述（含数据范围与时空限制）'),
    hideTags: Schema.boolean()
      .default(false)
      .description('隐藏每日一题与随机推题消息中的题目标签（避免做题前剧透算法分类；未单独配置的分群默认跟随此设置）'),
    useAiProblemSummary: Schema.boolean()
      .default(true)
      .description('优先使用 AI 总结并简述题意（确保题意完整且包含数据范围等关键约束；AI 不可用时自动回退结构化摘要）'),
    historyLimit: Schema.number()
      .min(10)
      .max(500)
      .default(120)
      .description('每个群保留的每日一题去重历史条数'),
  }).description('每日一题默认设置'),

  userProfile: Schema.object({
    cacheTtlSec: Schema.number()
      .min(30)
      .max(3600)
      .default(120)
      .description('CF / AtCoder 用户信息查询缓存秒数'),
    defaultRecentCount: Schema.number()
      .min(1)
      .max(15)
      .default(6)
      .description('查询用户时默认展示的最近 Rating 变化场次数'),
    renderMode: Schema.union([
      Schema.const('image').description('渲染为高清卡片图片发送（含头像、Rating 曲线与最近变化，无浏览器自动回退头像+文本）'),
      Schema.const('text').description('仅发送用户头像与纯文本摘要'),
    ])
      .default('image')
      .description('CF / AtCoder 用户信息发送形式'),
    imageTheme: Schema.union([
      Schema.const('light').description('清爽亮色（推荐，高对比清晰易读）'),
      Schema.const('dark').description('深色电竞风'),
    ])
      .default('light')
      .description('用户信息卡片视觉主题'),
    fetchAtCoderRecentSubmissions: Schema.boolean()
      .default(true)
      .description('查询 AtCoder 用户时附带检查近 30 天公开提交记录（Kenkoooo）以补充活跃状态'),
  }).description('CF / AtCoder 用户信息查询设置'),

  judge: Schema.object({
    maxStatementChars: Schema.number()
      .min(1000)
      .max(20000)
      .default(6000)
      .description('喂给 AI 判题时的题面最大字符数'),
    maxApproachChars: Schema.number()
      .min(200)
      .max(10000)
      .default(3000)
      .description('成员单次提交做法描述的最大字符数'),
    allowCustomUrl: Schema.boolean()
      .default(true)
      .description('允许通过任意在线 OJ 网页链接选题并抓取题面（仅群管理员/机器人主人可用，含内网 SSRF 与重定向防护）'),
    allowMemberSelect: Schema.boolean()
      .default(true)
      .description('允许普通群成员自由切换当前讨论题目（关闭后仅管理员可选题）'),
    includeTagsInJudgePrompt: Schema.boolean()
      .default(false)
      .description('向 AI 判定模型附带官方算法标签（默认关闭以防先入为主误判非常规正解）'),
    maxAttemptsPerSession: Schema.number()
      .min(5)
      .max(200)
      .default(50)
      .description('单个选题会话最多记录的提交做法次数'),
  }).description('AI 做法判定设置'),

  ai: Schema.object({
    providerSource: Schema.union([
      Schema.const('auto').description('自动选择（优先 LuckyGemini / LLBot AI 服务 ctx.ai → 内置 OpenAI 兼容接口）'),
      Schema.const('llbot-ai').description('仅使用 LuckyGemini / LLBot 统一 AI 服务 (ctx.ai)'),
      Schema.const('openai').description('仅使用下方 OpenAI 兼容 HTTP 接口'),
    ])
      .default('auto')
      .description('AI 服务来源'),
    aiModel: Schema.object({
      ai: Schema.string().default('').description('AI 服务名称（留空则使用默认服务，如 LuckyGemini 的 agy-cli）'),
      model: Schema.string().default('').description('模型 ID（留空则使用默认模型）'),
    })
      .role('ai-model')
      .description('LuckyGemini / LLBot AI 服务模型选择（已阻断 Claude / Anthropic 系列模型）'),
    apiBaseUrl: Schema.string()
      .default('https://api.openai.com/v1')
      .description('OpenAI 兼容接口地址（如 https://api.openai.com/v1、本地桥 http://127.0.0.1:8789/v1）'),
    apiKey: Schema.string()
      .role('secret')
      .default('')
      .description('OpenAI 兼容 API Key（使用 ctx.ai 或本地无鉴权桥时可留空）'),
    model: Schema.string()
      .default('gpt-4o-mini')
      .description('内置 OpenAI 接口使用的模型名称（禁止使用 Claude / Anthropic 系列模型）'),
    temperature: Schema.number()
      .min(0)
      .max(1.5)
      .default(0.3)
      .description('AI 推理温度（推荐 0.2~0.4，保证判题与 JSON 配置解析稳定）'),
    maxTokens: Schema.number()
      .min(256)
      .max(8192)
      .default(1800)
      .description('AI 最大输出 Token 数'),
    timeoutMs: Schema.number()
      .min(5000)
      .max(300000)
      .default(120000)
      .description('AI 单次请求超时毫秒数（agy-cli 与高推理模型建议 120000ms 以上，与 LuckyGemini 默认超时对齐）'),
  }).description('AI 插件与模型接入设置'),

  http: Schema.object({
    timeoutMs: Schema.number()
      .min(3000)
      .max(60000)
      .default(15000)
      .description('访问 OJ / 外榜接口的 HTTP 超时毫秒数'),
    userAgent: Schema.string()
      .default('LuckyACM/0.1 (+https://github.com/LuckyLilliaDev/LuckyLilliaBot)')
      .description('访问外部 OJ 与外榜接口的 User-Agent（注意洛谷不支持 python-requests/Mozilla 前缀）'),
  }).description('网络请求设置'),

  seedGroups: Schema.array(
    Schema.object({
      groupId: Schema.string().default('').description('QQ 群号 / 频道 ID'),
      botSid: Schema.string().default('').description('指定发送机器人 SID（留空则自动选择在线机器人）'),
      contestReminderEnabled: Schema.boolean().default(true).description('启用每日比赛提醒'),
      dailyProblemEnabled: Schema.boolean().default(true).description('启用每日一题推送'),
    }),
  )
    .default([])
    .description('初始化预设群列表（也可直接在 WebUI 控制台或群内对话动态增改）'),
})

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const num = Number(val)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, Math.round(num)))
}

function clampFloat(val: unknown, fallback: number, min: number, max: number): number {
  const num = Number(val)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, num))
}

function sanitizeTime(val: unknown, fallback: string): string {
  const text = typeof val === 'string' ? val.trim() : ''
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text)
  if (!match) return fallback
  return `${match[1].padStart(2, '0')}:${match[2]}`
}

function sanitizePlatforms(val: unknown, fallback: ContestPlatform[]): ContestPlatform[] {
  if (!Array.isArray(val)) return [...fallback]
  const valid = new Set<ContestPlatform>(ALL_CONTEST_PLATFORMS)
  const list = [...new Set(val.filter((item): item is ContestPlatform => valid.has(item as ContestPlatform)))]
  return list.length > 0 ? list : [...fallback]
}

function sanitizeStringList(val: unknown, fallback: string[]): string[] {
  if (!Array.isArray(val)) return [...fallback]
  const list = [...new Set(val.map((s) => String(s ?? '').trim()).filter(Boolean))]
  return list
}

function normalizeBaseUrl(val: unknown, fallback: string, trailingSlash: boolean): string {
  const raw = typeof val === 'string' && val.trim() ? val.trim() : fallback
  const trimmed = raw.replace(/\/+$/, '')
  return trailingSlash ? `${trimmed}/` : trimmed
}

function sanitizeCommandName(val: unknown): string {
  const raw = typeof val === 'string' ? val.trim() : ''
  if (/^[a-zA-Z0-9_\u4e00-\u9fa5-]{1,24}$/.test(raw)) {
    return raw
  }
  return 'acm'
}

/** Applies safe defaults and bounds to partial raw configuration input. */
export function normalizeConfig(raw: Partial<PluginConfig> = {}): PluginConfig {
  const contestsRaw: Partial<ContestConfig> = raw.contests ?? {}
  const scoreboardRaw: Partial<ScoreboardConfig> = raw.scoreboard ?? {}
  const dailyRaw: Partial<DailyProblemConfig> = raw.dailyProblem ?? {}
  const userProfileRaw: Partial<UserProfileConfig> = raw.userProfile ?? {}
  const judgeRaw: Partial<JudgeConfig> = raw.judge ?? {}
  const aiRaw: Partial<AiConfig> = raw.ai ?? {}
  const httpRaw: Partial<HttpSettings> = raw.http ?? {}

  const ratingMin = clampInt(dailyRaw.defaultRatingMin, 1400, 0, 3500)
  const ratingMax = Math.max(ratingMin, clampInt(dailyRaw.defaultRatingMax, 1900, 0, 4000))
  const luoguMin = clampInt(dailyRaw.defaultLuoguDifficultyMin, 3, 1, 7)
  const luoguMax = Math.max(luoguMin, clampInt(dailyRaw.defaultLuoguDifficultyMax, 5, 1, 7))

  return {
    enabled: raw.enabled ?? true,
    timezone: typeof raw.timezone === 'string' && raw.timezone.trim() ? raw.timezone.trim() : 'Asia/Shanghai',
    commandName: sanitizeCommandName(raw.commandName),
    allowNaturalLanguageConfig: raw.allowNaturalLanguageConfig ?? true,
    requireAdminForConfig: raw.requireAdminForConfig ?? true,
    contests: {
      defaultPlatforms: sanitizePlatforms(contestsRaw.defaultPlatforms, [
        'codeforces',
        'atcoder',
        'nowcoder',
        'luogu',
        'xcpcio',
      ]),
      defaultPushTime: sanitizeTime(contestsRaw.defaultPushTime, '08:30'),
      defaultPreAlertMinutes: clampInt(contestsRaw.defaultPreAlertMinutes, 30, 0, 180),
      defaultNotifyWhenEmpty: contestsRaw.defaultNotifyWhenEmpty ?? false,
      cacheTtlSec: clampInt(contestsRaw.cacheTtlSec, 600, 60, 3600),
      includeCodeforcesGym: contestsRaw.includeCodeforcesGym ?? false,
    },
    scoreboard: {
      xcpcioDataBaseUrl: normalizeBaseUrl(
        scoreboardRaw.xcpcioDataBaseUrl,
        'https://board-data.xcpcio.com/data/',
        true,
      ),
      xcpcioBoardWebUrl: normalizeBaseUrl(
        scoreboardRaw.xcpcioBoardWebUrl,
        'https://board.xcpcio.com',
        false,
      ),
      contestListCacheTtlSec: clampInt(scoreboardRaw.contestListCacheTtlSec, 300, 60, 3600),
      liveBoardCacheTtlSec: clampInt(scoreboardRaw.liveBoardCacheTtlSec, 30, 10, 300),
      finishedBoardCacheTtlSec: clampInt(scoreboardRaw.finishedBoardCacheTtlSec, 600, 60, 86400),
      defaultTopCount: clampInt(scoreboardRaw.defaultTopCount, 10, 3, 30),
      maxSearchResults: clampInt(scoreboardRaw.maxSearchResults, 8, 1, 20),
      renderMode: scoreboardRaw.renderMode === 'text' ? 'text' : 'image',
      defaultFormatMode:
        scoreboardRaw.defaultFormatMode === 'icpc' || scoreboardRaw.defaultFormatMode === 'ccpc-new'
          ? scoreboardRaw.defaultFormatMode
          : 'auto',
      ccpcRevealScope: scoreboardRaw.ccpcRevealScope === 'official' ? 'official' : 'all',
      imageTheme: scoreboardRaw.imageTheme === 'dark' ? 'dark' : 'light',
      imageScale: clampFloat(scoreboardRaw.imageScale, 2.5, 1, 3),
      browserExecutablePath:
        typeof scoreboardRaw.browserExecutablePath === 'string'
          ? scoreboardRaw.browserExecutablePath.trim()
          : '',
    },
    dailyProblem: {
      defaultPushTime: sanitizeTime(dailyRaw.defaultPushTime, '09:00'),
      defaultMode: dailyRaw.defaultMode === 'ai-generate' ? 'ai-generate' : 'oj-search',
      defaultSource:
        dailyRaw.defaultSource === 'luogu' ||
        dailyRaw.defaultSource === 'atcoder' ||
        dailyRaw.defaultSource === 'any'
          ? dailyRaw.defaultSource
          : 'codeforces',
      defaultTags: sanitizeStringList(dailyRaw.defaultTags, ['dp', 'graphs']),
      defaultTagMatchMode: dailyRaw.defaultTagMatchMode === 'all' ? 'all' : 'any',
      defaultRatingMin: ratingMin,
      defaultRatingMax: ratingMax,
      defaultLuoguDifficultyMin: luoguMin,
      defaultLuoguDifficultyMax: luoguMax,
      defaultAiRequirement:
        typeof dailyRaw.defaultAiRequirement === 'string' && dailyRaw.defaultAiRequirement.trim()
          ? dailyRaw.defaultAiRequirement.trim()
          : DEFAULT_AI_DAILY_REQUIREMENT,
      defaultIncludeBrief: dailyRaw.defaultIncludeBrief ?? true,
      hideTags: dailyRaw.hideTags ?? false,
      useAiProblemSummary: dailyRaw.useAiProblemSummary ?? true,
      historyLimit: clampInt(dailyRaw.historyLimit, 120, 10, 500),
    },
    userProfile: {
      cacheTtlSec: clampInt(userProfileRaw.cacheTtlSec, 120, 30, 3600),
      defaultRecentCount: clampInt(userProfileRaw.defaultRecentCount, 6, 1, 15),
      renderMode: userProfileRaw.renderMode === 'text' ? 'text' : 'image',
      imageTheme: userProfileRaw.imageTheme === 'dark' ? 'dark' : 'light',
      fetchAtCoderRecentSubmissions: userProfileRaw.fetchAtCoderRecentSubmissions ?? true,
    },
    judge: {
      maxStatementChars: clampInt(judgeRaw.maxStatementChars, 6000, 1000, 20000),
      maxApproachChars: clampInt(judgeRaw.maxApproachChars, 3000, 200, 10000),
      allowCustomUrl: judgeRaw.allowCustomUrl ?? true,
      allowMemberSelect: judgeRaw.allowMemberSelect ?? true,
      includeTagsInJudgePrompt: judgeRaw.includeTagsInJudgePrompt ?? false,
      maxAttemptsPerSession: clampInt(judgeRaw.maxAttemptsPerSession, 50, 5, 200),
    },
    ai: {
      providerSource:
        aiRaw.providerSource === 'llbot-ai' || aiRaw.providerSource === 'openai'
          ? aiRaw.providerSource
          : 'auto',
      aiModel: {
        ai: typeof aiRaw.aiModel?.ai === 'string' ? aiRaw.aiModel.ai.trim() : '',
        model: typeof aiRaw.aiModel?.model === 'string' ? aiRaw.aiModel.model.trim() : '',
      },
      apiBaseUrl:
        typeof aiRaw.apiBaseUrl === 'string' && aiRaw.apiBaseUrl.trim()
          ? aiRaw.apiBaseUrl.trim()
          : 'https://api.openai.com/v1',
      apiKey: typeof aiRaw.apiKey === 'string' ? aiRaw.apiKey.trim() : '',
      model:
        typeof aiRaw.model === 'string' && aiRaw.model.trim() ? aiRaw.model.trim() : 'gpt-4o-mini',
      temperature: clampFloat(aiRaw.temperature, 0.3, 0, 1.5),
      maxTokens: clampInt(aiRaw.maxTokens, 1800, 256, 8192),
      timeoutMs: clampInt(aiRaw.timeoutMs, 120000, 5000, 300000),
    },
    http: {
      timeoutMs: clampInt(httpRaw.timeoutMs, 15000, 3000, 60000),
      userAgent:
        typeof httpRaw.userAgent === 'string' && httpRaw.userAgent.trim()
          ? httpRaw.userAgent.trim()
          : 'LuckyACM/0.1 (+https://github.com/LuckyLilliaDev/LuckyLilliaBot)',
    },
    seedGroups: Array.isArray(raw.seedGroups)
      ? raw.seedGroups
          .map((item) => ({
            groupId: String(item?.groupId ?? '').trim(),
            botSid: String(item?.botSid ?? '').trim(),
            contestReminderEnabled: item?.contestReminderEnabled ?? true,
            dailyProblemEnabled: item?.dailyProblemEnabled ?? true,
          }))
          .filter((item) => item.groupId.length > 0)
      : [],
  }
}
