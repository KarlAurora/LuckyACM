import { h, type Command, type Context, type Session } from '@luckylillia-dev/plugin-sdk'
import { isLikelyNaturalLanguageConfigIntent } from './ai/config-parser.js'
import { ALL_CONTEST_PLATFORMS } from './config.js'
import { parseNumericRangeToken, resolveRandomPickIntent } from './problems/daily.js'
import { parseProblemReference } from './problems/fetcher.js'
import { parseXcpcioTargetInput } from './scoreboard/xcpcio.js'
import type { LuckyAcmService } from './service.js'
import type {
  AtCoderContestType,
  BoardFormatMode,
  ContestPlatform,
  DailyProblemSource,
  PluginLogger,
  RandomPickMode,
  UserProfilePlatform,
} from './types.js'
import { parseUserQueryTarget } from './users/providers.js'
import { asPlainMessage, formatErrorMessage, stripSatoriMarkup } from './utils/text.js'
import { normalizePushTime } from './utils/time.js'

const VALID_PLATFORM_SET = new Set<ContestPlatform>(ALL_CONTEST_PLATFORMS)
const FRESH_COOLDOWN_MS = 15_000
const AI_USER_COOLDOWN_MS = 10_000
const AI_GROUP_MAX_CONCURRENCY = 2

type MemberRoleVerdict = 'admin' | 'member' | 'unknown'

const ADMIN_ROLE_EXACT_SET = new Set([
  'owner',
  'admin',
  'administrator',
  'creator',
  'master',
  '群主',
  '管理员',
  '群管理',
  '群管理员',
  '频道主',
  '频道管理员',
  '超级管理员',
  '管理',
])

const MEMBER_ROLE_EXACT_SET = new Set([
  'member',
  'normal',
  'user',
  'guest',
  '成员',
  '普通成员',
  '群员',
  '群成员',
])

const QQ_GUILD_ADMIN_ROLE_IDS = new Set(['2', '4', '5'])

function getGroupKey(session: Session): string {
  return session.guildId || session.channelId || `direct:${session.userId ?? 'unknown'}`
}

function getDisplayName(session: Session): string {
  const nick = session.event?.member?.nick
  const userName = session.event?.user?.name || session.event?.user?.nick
  return (nick || userName || session.userId || '匿名成员').trim()
}

function normalizePlatformName(platform: string | undefined): string {
  const p = String(platform ?? '').trim().toLowerCase()
  return p === 'luckylillia' ? 'ntqq' : p
}

function normalizeOwnerEntry(entry: string): string {
  const trimmed = entry.trim()
  const colonIdx = trimmed.indexOf(':')
  if (colonIdx <= 0) return trimmed
  const platform = normalizePlatformName(trimmed.slice(0, colonIdx))
  return `${platform}:${trimmed.slice(colonIdx + 1)}`
}

function classifyRoleToken(token: unknown, allowQqGuildNumericIds: boolean): MemberRoleVerdict {
  if (typeof token !== 'string') return 'unknown'
  const normalized = token.trim().toLowerCase()
  if (!normalized) return 'unknown'
  if (ADMIN_ROLE_EXACT_SET.has(normalized)) return 'admin'
  if (allowQqGuildNumericIds && QQ_GUILD_ADMIN_ROLE_IDS.has(normalized)) return 'admin'
  if (
    normalized.includes('owner') ||
    normalized.includes('admin') ||
    normalized.includes('群主') ||
    normalized.includes('管理员') ||
    normalized.includes('群管理') ||
    normalized.includes('频道主')
  ) {
    return 'admin'
  }
  if (MEMBER_ROLE_EXACT_SET.has(normalized)) return 'member'
  if (allowQqGuildNumericIds && normalized === '1') return 'member'
  return 'unknown'
}

function classifyRoleEntry(entry: unknown, allowQqGuildNumericIds: boolean): MemberRoleVerdict {
  if (typeof entry === 'string') {
    return classifyRoleToken(entry, allowQqGuildNumericIds)
  }
  if (typeof entry === 'number' && allowQqGuildNumericIds) {
    return classifyRoleToken(String(entry), true)
  }
  if (!entry || typeof entry !== 'object') return 'unknown'

  const rec = entry as Record<string, unknown>
  const candidates: string[] = []
  if (typeof rec.id === 'string' || typeof rec.id === 'number') candidates.push(String(rec.id))
  if (typeof rec.name === 'string') candidates.push(rec.name)
  if (typeof rec.role === 'string') candidates.push(rec.role)

  let sawMember = false
  for (const candidate of candidates) {
    const verdict = classifyRoleToken(candidate, allowQqGuildNumericIds)
    if (verdict === 'admin') return 'admin'
    if (verdict === 'member') sawMember = true
  }
  return sawMember ? 'member' : 'unknown'
}

export function evaluateMemberRole(
  raw: unknown,
  opts: { platform?: string; guildId?: string; allowNumericNtqqRole?: boolean } = {},
  depth = 0,
): MemberRoleVerdict {
  if (!raw || typeof raw !== 'object') return 'unknown'
  const obj = raw as Record<string, unknown>

  if (
    obj.is_owner === true ||
    obj.isOwner === true ||
    obj.is_admin === true ||
    obj.isAdmin === true
  ) {
    return 'admin'
  }

  const platform = normalizePlatformName(opts.platform)
  const allowQqGuildNumericIds =
    platform === 'qqguild' || Boolean(opts.guildId?.startsWith('qqguild:'))
  const allowNumericNtqqRole =
    Boolean(opts.allowNumericNtqqRole) ||
    platform === 'ntqq' ||
    platform === 'onebot'

  let sawMember = false

  if (Array.isArray(obj.roles)) {
    for (const entry of obj.roles) {
      const verdict = classifyRoleEntry(entry, allowQqGuildNumericIds)
      if (verdict === 'admin') return 'admin'
      if (verdict === 'member') sawMember = true
    }
  }

  if (typeof obj.role === 'string') {
    const verdict = classifyRoleToken(obj.role, allowQqGuildNumericIds)
    if (verdict === 'admin') return 'admin'
    if (verdict === 'member') sawMember = true
  } else if (typeof obj.role === 'number' && allowNumericNtqqRole) {
    // NTQQ GroupMemberRole enum: 4 = owner, 3 = admin, 2 = normal member
    if (obj.role === 4 || obj.role === 3) return 'admin'
    if (obj.role === 2) sawMember = true
  }

  if (depth < 1 && obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
    const nested = evaluateMemberRole(obj.data, opts, depth + 1)
    if (nested === 'admin') return 'admin'
    if (nested === 'member') sawMember = true
  }

  return sawMember ? 'member' : 'unknown'
}

function isBotOwnerSession(ctx: Context, session: Session): boolean {
  const commands = ctx.commands as unknown as
    | {
        isOwner?: (s: Session) => boolean
        settings?: { current?: { owners?: string[] } }
      }
    | undefined

  if (commands && typeof commands.isOwner === 'function') {
    try {
      if (commands.isOwner(session)) return true
    } catch {
      // Fall through to settings inspection
    }
  }

  const userId = String(
    session.userId ?? session.event?.user?.id ?? session.event?.member?.user?.id ?? '',
  ).trim()
  const owners = commands?.settings?.current?.owners
  if (!userId || !Array.isArray(owners) || owners.length === 0) return false

  const platform = normalizePlatformName(session.platform || session.bot?.platform)
  const scopedId = platform ? `${platform}:${userId}` : ''
  return owners.some((raw) => {
    if (typeof raw !== 'string') return false
    const trimmed = raw.trim()
    if (!trimmed) return false
    return trimmed === userId || (scopedId !== '' && normalizeOwnerEntry(trimmed) === scopedId)
  })
}

/**
 * Checks whether the current session belongs to a direct chat, an LLBot command owner,
 * or a group owner/admin. Matches LLBot's native `CommandService.permitted()` flow by
 * falling back to `bot.getGuildMember` (plus Satori role list and OneBot/NTQQ internal
 * `getGroupMemberInfo`) when incoming message events omit `event.member.roles`.
 */
export async function hasGroupAdminPermission(
  ctx: Context,
  session: Session,
  logger?: PluginLogger,
): Promise<boolean> {
  if (session.isDirect) return true
  if (!session.guildId && session.channelId?.startsWith('private:')) return true
  if (isBotOwnerSession(ctx, session)) return true

  const guildId = session.guildId || (!session.channelId?.startsWith('private:') ? session.channelId : undefined)
  const userId = session.userId || session.event?.user?.id || session.event?.member?.user?.id
  const platform = session.platform || session.bot?.platform
  const roleOpts = { platform, guildId }

  // 1. Fast path: inspect role info already attached on the incoming event
  const rawEvent = session.event as Record<string, unknown> | undefined
  const rawData =
    rawEvent?._data && typeof rawEvent._data === 'object'
      ? (rawEvent._data as Record<string, unknown>)
      : undefined
  const eventSources: unknown[] = [rawEvent?.member, rawEvent?.sender, rawData?.sender]
  for (const src of eventSources) {
    if (evaluateMemberRole(src, roleOpts) === 'admin') {
      return true
    }
  }

  if (!guildId || !userId || !session.bot) {
    return false
  }

  // 2. Primary LLBot/Satori API: fetch guild member info (NTQQ message events omit member.roles)
  let resolvedVerdict: MemberRoleVerdict = 'unknown'
  if (typeof session.bot.getGuildMember === 'function') {
    try {
      const member = await session.bot.getGuildMember(guildId, userId)
      resolvedVerdict = evaluateMemberRole(member, roleOpts)
      if (resolvedVerdict === 'admin') return true
      if (resolvedVerdict === 'member') return false
    } catch (err) {
      logger?.debug(
        `读取群成员信息失败 (getGuildMember ${guildId}/${userId})：${formatErrorMessage(err)}`,
      )
    }
  }

  // 3. Secondary Satori API: member role list if implemented by adapter
  const botWithRoleList = session.bot as unknown as {
    getGuildMemberRoleList?: (gId: string, uId: string) => Promise<{ data?: unknown[] } | unknown[]>
  }
  if (resolvedVerdict === 'unknown' && typeof botWithRoleList.getGuildMemberRoleList === 'function') {
    try {
      const list = await botWithRoleList.getGuildMemberRoleList(guildId, userId)
      const roles = Array.isArray(list) ? list : list?.data
      resolvedVerdict = evaluateMemberRole({ roles }, roleOpts)
      if (resolvedVerdict === 'admin') return true
      if (resolvedVerdict === 'member') return false
    } catch (err) {
      logger?.debug(
        `读取群成员角色列表失败 (getGuildMemberRoleList ${guildId}/${userId})：${formatErrorMessage(err)}`,
      )
    }
  }

  // 4. Tertiary fallback: NTQQ / OneBot-compatible `bot.internal.getGroupMemberInfo`
  const internal = session.bot.internal as
    | { getGroupMemberInfo?: (params: Record<string, unknown>) => Promise<unknown> }
    | undefined
  if (resolvedVerdict === 'unknown' && typeof internal?.getGroupMemberInfo === 'function') {
    try {
      let info: unknown
      try {
        info = await internal.getGroupMemberInfo({ group_id: guildId, user_id: userId })
      } catch (firstErr) {
        if (/^\d{1,15}$/.test(guildId) && /^\d{1,15}$/.test(userId)) {
          info = await internal.getGroupMemberInfo({
            group_id: Number(guildId),
            user_id: Number(userId),
          })
        } else {
          throw firstErr
        }
      }
      const verdict = evaluateMemberRole(info, { ...roleOpts, allowNumericNtqqRole: true })
      if (verdict === 'admin') return true
      if (verdict === 'member') return false
    } catch (err) {
      logger?.debug(
        `读取群成员信息失败 (internal.getGroupMemberInfo ${guildId}/${userId})：${formatErrorMessage(err)}`,
      )
    }
  }

  return false
}

/**
 * Checks whether the current session is allowed to fetch arbitrary custom external domains
 * (custom OJ URLs or self-hosted XCPCIO hosts). Strictly restricted to group admins/owners
 * or bot owners (non-owner private/direct chats are denied).
 */
export async function hasCustomDomainPermission(
  ctx: Context,
  session: Session,
  logger?: PluginLogger,
): Promise<boolean> {
  if (isBotOwnerSession(ctx, session)) return true
  if (session.isDirect) return false
  if (!session.guildId && session.channelId?.startsWith('private:')) return false
  return hasGroupAdminPermission(ctx, session, logger)
}

function getUserKey(session: Session): string {
  return String(session.userId ?? session.event?.user?.id ?? 'unknown')
}

function formatWaitSeconds(remainMs: number): number {
  return Math.max(1, Math.ceil(remainMs / 1000))
}

function checkFreshRefreshCooldown(
  service: LuckyAcmService,
  ctx: Context,
  session: Session,
  scopeKey: string,
): string | null {
  if (isBotOwnerSession(ctx, session)) return null
  const remainMs = service.rateLimiter.tryConsumeCooldown(`fresh:${scopeKey}`, FRESH_COOLDOWN_MS)
  if (remainMs > 0) {
    return `⏳ 强制刷新冷却中，请 ${formatWaitSeconds(remainMs)} 秒后再试（或去掉 -f 直接查询缓存结果）。`
  }
  return null
}

async function runWithAiRateLimit<T>(
  service: LuckyAcmService,
  bucket: string,
  groupId: string,
  userId: string,
  fn: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
  const remainMs = service.rateLimiter.tryConsumeCooldown(
    `ai:${bucket}:${groupId}:${userId}`,
    AI_USER_COOLDOWN_MS,
  )
  if (remainMs > 0) {
    return {
      ok: false,
      message: `⏳ AI 指令冷却中，请 ${formatWaitSeconds(remainMs)} 秒后再试。`,
    }
  }
  const release = service.rateLimiter.tryAcquireSlot(`ai-group:${groupId}`, AI_GROUP_MAX_CONCURRENCY)
  if (!release) {
    return {
      ok: false,
      message: `⏳ 本群当前已有 ${AI_GROUP_MAX_CONCURRENCY} 个 AI 请求正在处理，请稍候再试。`,
    }
  }
  try {
    return { ok: true, value: await fn() }
  } finally {
    release()
  }
}

function parsePlatformsArg(raw: string): ContestPlatform[] {
  const aliases: Record<string, ContestPlatform> = {
    cf: 'codeforces',
    codeforces: 'codeforces',
    at: 'atcoder',
    atcoder: 'atcoder',
    nc: 'nowcoder',
    nowcoder: 'nowcoder',
    牛客: 'nowcoder',
    lg: 'luogu',
    luogu: 'luogu',
    洛谷: 'luogu',
    xcpc: 'xcpcio',
    xcpcio: 'xcpcio',
    icpc: 'xcpcio',
    ccpc: 'xcpcio',
  }
  const tokens = raw
    .split(/[,，\s]+/)
    .map((s) => aliases[s.trim().toLowerCase()])
    .filter((p): p is ContestPlatform => Boolean(p) && VALID_PLATFORM_SET.has(p))
  return [...new Set(tokens)]
}

function parseBoardFormatModeArg(raw: unknown): BoardFormatMode | undefined {
  if (typeof raw !== 'string') return undefined
  const val = raw.trim().toLowerCase()
  if (!val) return undefined
  if (val === 'auto' || val === '自动') return 'auto'
  if (val === 'icpc' || val === 'classic' || val === '经典' || val === '传统') return 'icpc'
  if (val === 'ccpc' || val === 'ccpc-new' || val === 'ccpcnew' || val === 'new' || val === '新赛制') {
    return 'ccpc-new'
  }
  return undefined
}

function buildHelpMessage(cmd: string): string {
  return [
    `🏆 LuckyACM 竞赛助手指令指南`,
    `1️⃣ 比赛日程与每日提醒`,
    `• 今日比赛 / ${cmd}.contest [-d 天数] [-p cf,at,nc,lg,xcpc] [-f]`,
    `• ${cmd}.contest on [HH:MM] / off — 开启或关闭本群每日比赛提醒`,
    `2️⃣ ICPC / CCPC 实时外榜查排名（支持高清图片渲染与 ICPC/CCPC 新赛制兼容）`,
    `• 外榜 / ${cmd}.board [top数量 | 列表 | 搜索关键词] [-m auto|icpc|ccpc] [-T 纯文本]`,
    `• 查榜 <队名/学校/选手> [-c 赛事路径或关键词] [-o 仅正式队] [-m icpc|ccpc] [-T 纯文本]`,
    `• 绑定外榜 <XCPCIO路径或链接 | clear> — 为本群固定赛事外榜`,
    `3️⃣ 每日一题（按推送周期固定）与随机推题（Tag / AI 自然语言）`,
    `• 每日一题 [status | history | on | off | 换题] — 本次推送至下次推送固定同一题，推送前不会提前抽新题`,
    `• 随机推题 [标签/难度 或 自然语言描述] [-s cf|luogu|atcoder] [-t 标签] [-r 1600-1900] [--ai | --oj]`,
    `  示例：随机推题 dp 图论 1600-1900 / 随机推题 一道适合区域赛银牌的反悔贪心思维题`,
    `• 配置每日一题 <自然语言要求> — 调用 AI 插件通过群聊直接修改本群配置`,
    `4️⃣ 在线 OJ 选题与 AI 做法判定`,
    `• 选题 <题号或链接 | 每日一题 | 随机题 | clear>（支持 CF1900C / P1001 / abc300_d / OJ 链接）`,
    `• 交做法 <你的解题思路>（也可直接「交做法 CF1900C 你的思路」）`,
    `• 给提示 [1|2|3] — 获取当前题目的分步不剧透提示`,
    `5️⃣ Codeforces / AtCoder 用户信息查询（头像、Rating、登录状态与最近变化）`,
    `• cf <用户名> [-n 场次数] [-T 文字+头像] [-f 刷新] — 查询 Codeforces 用户`,
    `• at <用户名> [-H Heuristic] [-n 场次数] [-T 文字+头像] [-f 刷新] — 查询 AtCoder 用户`,
    `• 查用户 <cf|at> <用户名> 或主页链接（别名：查分 / rating / ${cmd}.user）`,
    `• ${cmd}.status — 查看本群配置与 AI 接入状态`,
  ].join('\n')
}

export interface CommandRegistrationHandle {
  dispose(): void
}

/**
 * Registers all LuckyACM commands (English dotted subcommands + Chinese aliases)
 * and the optional `@Bot` natural-language configuration listener.
 */
export function registerAcmCommands(
  ctx: Context,
  service: LuckyAcmService,
): CommandRegistrationHandle {
  const prefix = service.config.commandName || 'acm'
  const configAuthority = service.config.requireAdminForConfig ? 'admin' : 'everyone'
  const selectAuthority = service.config.judge.allowMemberSelect ? 'everyone' : 'admin'
  const disposers: Array<() => void> = []

  const addCmd = (cmd: Command) => {
    disposers.push(() => cmd.dispose())
    return cmd
  }

  // Root help command
  addCmd(
    ctx
      .command(`${prefix} [sub:text]`, 'LuckyACM 竞赛助手帮助')
      .alias('acm帮助', '竞赛助手')
      .action(async ({ session }, sub) => {
        const text = typeof sub === 'string' ? stripSatoriMarkup(sub) : ''
        if (text === 'status' || text === '状态') {
          await service.waitUntilReady()
          const group = service.store.getOrCreateGroup(getGroupKey(session), {
            channelId: session.channelId,
            botSid: session.bot.sid,
            persist: false,
          })
          const aiStatus = service.ai.getStatus()
          return asPlainMessage(
            `${service.formatGroupConfigSummary(group)}\n🤖 AI 引擎：${aiStatus.activeBackendLabel}`,
          )
        }
        return asPlainMessage(buildHelpMessage(prefix))
      }),
  )

  // 1. Contest schedule & daily reminder toggle
  addCmd(
    ctx
      .command(`${prefix}.contest [action:text]`, '查看今日/近期在线比赛日程或开关每日提醒')
      .alias('今日比赛', '比赛日程', '比赛', 'acm比赛')
      .option('days', '-d <days:number> 查看未来几天内的比赛（默认仅今日）')
      .option('platforms', '-p <platforms:string> 筛选平台，如 cf,at,nc,lg,xcpc')
      .option('fresh', '-f 强制刷新缓存')
      .action(async ({ session, options }, rawAction) => {
        await service.waitUntilReady()
        const action = typeof rawAction === 'string' ? stripSatoriMarkup(rawAction) : ''
        const groupId = getGroupKey(session)
        const group = service.store.getOrCreateGroup(groupId, {
          channelId: session.channelId,
          botSid: session.bot.sid,
          persist: false,
        })

        // Quick toggle subcommands: `on [08:30]` / `off`
        const toggleMatch = /^(on|开启|打开|off|关闭)(?:\s+(.+))?$/i.exec(action)
        if (toggleMatch) {
          if (
            service.config.requireAdminForConfig &&
            !(await hasGroupAdminPermission(ctx, session, service.logger))
          ) {
            return asPlainMessage('需要群管理员权限（或机器人主人）才能修改本群比赛提醒设置。')
          }
          const enable = /^(?:on|开启|打开)$/i.test(toggleMatch[1])
          const timeArg = toggleMatch[2]?.trim()
          const pushTime = timeArg ? normalizePushTime(timeArg) : undefined
          if (timeArg && !pushTime) {
            return asPlainMessage(`无法识别提醒时间「${timeArg}」，请使用如 08:30 或 早上8点半。`)
          }
          const { changes } = await service.updateGroupConfig(groupId, {
            channelId: session.channelId,
            botSid: session.bot.sid,
            contestReminder: {
              enabled: enable,
              ...(pushTime ? { pushTime } : {}),
            },
          })
          return asPlainMessage(
            changes.length > 0
              ? `✅ 本群比赛提醒设置已更新：\n${changes.map((c) => `• ${c}`).join('\n')}`
              : `ℹ️ 本群比赛提醒当前已是${enable ? '开启' : '关闭'}状态（推送时间 ${group.contestReminder.pushTime}）。`,
          )
        }

        try {
          const platforms =
            typeof options.platforms === 'string' && options.platforms.trim()
              ? parsePlatformsArg(options.platforms)
              : group.contestReminder.platforms
          const forceRefresh = Boolean(options.fresh)
          if (forceRefresh) {
            const limited = checkFreshRefreshCooldown(
              service,
              ctx,
              session,
              `contest:${[...platforms].sort().join(',')}`,
            )
            if (limited) return asPlainMessage(limited)
          }
          const daysNum = Number(options.days)
          const wantUpcoming =
            (Number.isFinite(daysNum) && daysNum > 0) || /^(?:upcoming|近期|未来|全部)$/i.test(action)

          if (wantUpcoming) {
            const days = Number.isFinite(daysNum) && daysNum > 0 ? Math.min(30, Math.round(daysNum)) : 3
            const result = await service.contests.getUpcomingContests(platforms, {
              days,
              forceRefresh,
            })
            return asPlainMessage(
              service.contests.formatContestMessage(result.contests, {
                title: `📅 未来 ${days} 天在线比赛日程`,
                warnings: result.warnings,
                includeDate: true,
              }),
            )
          }

          const result = await service.contests.getTodayContests(platforms, { forceRefresh })
          return asPlainMessage(
            service.contests.formatContestMessage(result.contests, {
              warnings: result.warnings,
            }),
          )
        } catch (err) {
          return asPlainMessage(`❌ 获取比赛日程失败：${formatErrorMessage(err)}`)
        }
      }),
  )

  // 2a. Live ICPC/CCPC scoreboard overview / list
  addCmd(
    ctx
      .command(`${prefix}.board [arg:text]`, '查看进行中的 ICPC/CCPC 实时外榜（图片渲染）或赛事列表')
      .alias('外榜', '实时外榜', 'icpc外榜', 'ccpc外榜')
      .option('contest', '-c <contest:string> 指定赛事路径或关键词')
      .option('top', '-t <top:number> 展示前 N 支队伍')
      .option('list', '-l 列出近期 XCPCIO 赛事索引')
      .option('mode', '-m <mode:string> 赛制视图：auto（自动）| icpc | ccpc（CCPC新赛制）')
      .option('text', '-T 仅以纯文本发送（跳过图片渲染）')
      .option('fresh', '-f 强制刷新外榜数据')
      .action(async ({ session, options }, rawArg) => {
        const arg = typeof rawArg === 'string' ? stripSatoriMarkup(rawArg) : ''
        const groupId = getGroupKey(session)
        const forceRefresh = Boolean(options.fresh)
        const contestQuery = typeof options.contest === 'string' ? options.contest : undefined
        const formatMode = parseBoardFormatModeArg(options.mode)
        const forceText = Boolean(options.text)

        if (forceRefresh) {
          const limited = checkFreshRefreshCooldown(
            service,
            ctx,
            session,
            `board:${contestQuery || groupId}`,
          )
          if (limited) return asPlainMessage(limited)
        }

        try {
          if (options.list || /^(?:list|列表|赛事)$/i.test(arg)) {
            const list = await service.scoreboard.listContests({
              limit: 12,
              forceRefresh,
            })
            return asPlainMessage(service.scoreboard.formatContestListMessage(list))
          }

          if (/^(?:搜索|search)\s+(.+)$/i.test(arg)) {
            const kw = arg.replace(/^(?:搜索|search)\s+/i, '').trim()
            const list = await service.scoreboard.listContests({
              keyword: kw,
              limit: 12,
              forceRefresh,
            })
            return asPlainMessage(
              service.scoreboard.formatContestListMessage(list, {
                title: `📋 XCPCIO 赛事搜索：「${kw}」`,
              }),
            )
          }

          let allowCustomHost = true
          if (contestQuery) {
            const parsed = parseXcpcioTargetInput(
              contestQuery,
              service.config.scoreboard.xcpcioDataBaseUrl,
              service.config.scoreboard.xcpcioBoardWebUrl,
            )
            if (parsed?.isCustomHost) {
              allowCustomHost = await hasCustomDomainPermission(ctx, session, service.logger)
            }
          }

          const topNum = /^\d+$/.test(arg) ? Number(arg) : Number(options.top)
          const { message, image } = await service.queryScoreboardForGroup(groupId, {
            contestQuery,
            limit: Number.isFinite(topNum) && topNum > 0 ? topNum : undefined,
            forceRefresh,
            formatMode,
            renderImage: forceText ? false : undefined,
            allowCustomHost,
          })
          if (image && !forceText) {
            return h.image(image.png, 'image/png')
          }
          return asPlainMessage(message)
        } catch (err) {
          return asPlainMessage(`❌ 获取实时外榜失败：${formatErrorMessage(err)}`)
        }
      }),
  )

  // 2b. Query team/school/contestant rank on ICPC/CCPC scoreboard
  addCmd(
    ctx
      .command(`${prefix}.rank [keyword:text]`, '在 ICPC/CCPC 外榜查询指定队名/学校/选手排名（支持图片渲染）')
      .alias('查榜', '查排名', '外榜查排名')
      .option('contest', '-c <contest:string> 指定赛事路径、链接或关键词')
      .option('official', '-o 仅显示正式队伍（排除打星）')
      .option('limit', '-n <limit:number> 最多返回队伍数量')
      .option('mode', '-m <mode:string> 赛制视图：auto（自动）| icpc | ccpc（CCPC新赛制）')
      .option('text', '-T 仅以纯文本发送（跳过图片渲染）')
      .option('fresh', '-f 强制刷新实时榜单')
      .action(async ({ session, options }, rawKeyword) => {
        await service.waitUntilReady()
        const keyword = typeof rawKeyword === 'string' ? stripSatoriMarkup(rawKeyword) : ''
        const groupId = getGroupKey(session)
        const group = service.store.getGroup(groupId)
        const forceRefresh = Boolean(options.fresh)
        const contestQuery = typeof options.contest === 'string' ? options.contest : undefined
        const formatMode = parseBoardFormatModeArg(options.mode)
        const forceText = Boolean(options.text)

        if (forceRefresh) {
          const limited = checkFreshRefreshCooldown(
            service,
            ctx,
            session,
            `rank:${contestQuery || groupId}`,
          )
          if (limited) return asPlainMessage(limited)
        }

        try {
          let allowCustomHost = true
          if (contestQuery) {
            const parsed = parseXcpcioTargetInput(
              contestQuery,
              service.config.scoreboard.xcpcioDataBaseUrl,
              service.config.scoreboard.xcpcioBoardWebUrl,
            )
            if (parsed?.isCustomHost) {
              allowCustomHost = await hasCustomDomainPermission(ctx, session, service.logger)
            }
          }

          // If user didn't supply keyword, check group's watched keywords first
          const effectiveKeyword = keyword || group?.scoreboard.watchedKeywords[0] || ''
          const limitNum = Number(options.limit)
          const { message, image } = await service.queryScoreboardForGroup(groupId, {
            keyword: effectiveKeyword,
            contestQuery,
            officialOnly: Boolean(options.official),
            limit: Number.isFinite(limitNum) && limitNum > 0 ? limitNum : undefined,
            forceRefresh,
            formatMode,
            renderImage: forceText ? false : undefined,
            allowCustomHost,
          })
          if (image && !forceText) {
            return h.image(image.png, 'image/png')
          }
          return asPlainMessage(message)
        } catch (err) {
          return asPlainMessage(`❌ 外榜查询失败：${formatErrorMessage(err)}`)
        }
      }),
  )

  // 2c. Bind / unbind XCPCIO board for current group
  addCmd(
    ctx
      .command(`${prefix}.bind [target:text]`, '为本群绑定或解绑指定 XCPCIO 赛事外榜', {
        authority: configAuthority,
      })
      .alias('绑定外榜', '外榜绑定')
      .action(async ({ session }, rawTarget) => {
        await service.waitUntilReady()
        const target = typeof rawTarget === 'string' ? stripSatoriMarkup(rawTarget) : ''
        const groupId = getGroupKey(session)

        if (!target) {
          const group = service.store.getOrCreateGroup(groupId, {
            channelId: session.channelId,
            botSid: session.bot.sid,
            persist: false,
          })
          return asPlainMessage(
            group.scoreboard.boundContestPath
              ? `📌 本群当前绑定外榜：${group.scoreboard.boundContestName || group.scoreboard.boundContestPath}\n路径：${group.scoreboard.boundContestPath}\n发送「绑定外榜 clear」可恢复自动检测进行中赛事。`
              : 'ℹ️ 本群当前未固定绑定外榜，将自动抓取进行中的 ICPC/CCPC 赛事。\n用法：绑定外榜 <XCPCIO 路径/链接/赛事关键词>',
          )
        }

        if (/^(?:clear|unbind|reset|解绑|清除|取消)$/i.test(target)) {
          await service.updateGroupConfig(groupId, {
            channelId: session.channelId,
            botSid: session.bot.sid,
            scoreboard: {
              boundContestPath: '',
              boundContestName: '',
              boundDataBaseUrl: '',
            },
          })
          return asPlainMessage('✅ 已解除本群外榜绑定，将自动检测进行中的 ICPC / CCPC 赛事。')
        }

        try {
          const parsed = parseXcpcioTargetInput(
            target,
            service.config.scoreboard.xcpcioDataBaseUrl,
            service.config.scoreboard.xcpcioBoardWebUrl,
          )
          if (parsed?.isCustomHost && !(await hasCustomDomainPermission(ctx, session, service.logger))) {
            return asPlainMessage(
              '❌ 出于安全限制，绑定自定义外榜域名仅限群管理员或机器人主人操作。',
            )
          }
          const targets = await service.scoreboard.resolveContestTargets({
            contestPath: parsed?.path,
            dataBaseUrl: parsed?.isCustomHost ? parsed.dataBaseUrl : undefined,
            contestQuery: parsed ? undefined : target,
          })
          if (targets.length === 0) {
            return asPlainMessage(`❌ 未找到匹配的 XCPCIO 赛事：「${target}」`)
          }
          const chosen = targets[0]
          await service.updateGroupConfig(groupId, {
            channelId: session.channelId,
            botSid: session.bot.sid,
            scoreboard: {
              boundContestPath: chosen.path,
              boundContestName: chosen.name,
              boundDataBaseUrl: parsed?.isCustomHost ? chosen.dataBaseUrl : '',
            },
          })
          return asPlainMessage(
            `✅ 本群已绑定外榜：${chosen.name}\n路径：${chosen.path}\n现在群内可直接发送「查榜 <队名/学校/选手>」查询排名！`,
          )
        } catch (err) {
          return asPlainMessage(`❌ 绑定外榜失败：${formatErrorMessage(err)}`)
        }
      }),
  )

  // 3a. Daily problem command (pinned per push-to-push cycle per group)
  addCmd(
    ctx
      .command(`${prefix}.daily [action:text]`, '获取当前推送周期每日一题、查看配置、换题或开关定时推送')
      .alias('每日一题', '今日一题')
      .option('ai', '--ai 首次生成或换题时使用 AI 插件出题')
      .option('oj', '--oj 首次生成或换题时从在线 OJ 题库随机搜题')
      .option('refresh', '-r 强制重新抽取并替换当前周期的每日一题（管理员）')
      .action(async ({ session, options }, rawAction) => {
        await service.waitUntilReady()
        const action = typeof rawAction === 'string' ? stripSatoriMarkup(rawAction) : ''
        const groupId = getGroupKey(session)
        const group = service.store.getOrCreateGroup(groupId, {
          channelId: session.channelId,
          botSid: session.bot.sid,
          persist: false,
        })

        if (/^(?:status|状态|配置)$/i.test(action)) {
          return asPlainMessage(service.formatGroupConfigSummary(group))
        }

        if (/^(?:history|历史|记录)$/i.test(action)) {
          const history = service.store.getDailyHistory(groupId).slice(0, 8)
          if (history.length === 0) {
            return asPlainMessage('📚 本群暂无每日一题推送记录。')
          }
          const lines = ['📚 本群近期每日一题记录：']
          history.forEach((rec, i) => {
            const label = rec.pushTime ? `${rec.dateKey} ${rec.pushTime}` : rec.dateKey
            lines.push(
              `${i + 1}. [${label}] ${rec.problem.problemId} - ${rec.problem.title} (${rec.mode === 'ai-generate' ? 'AI' : 'OJ'})`,
            )
          })
          return asPlainMessage(lines.join('\n'))
        }

        const toggleMatch = /^(on|开启|打开|off|关闭)(?:\s+(.+))?$/i.exec(action)
        if (toggleMatch) {
          if (
            service.config.requireAdminForConfig &&
            !(await hasGroupAdminPermission(ctx, session, service.logger))
          ) {
            return asPlainMessage('需要群管理员权限（或机器人主人）才能开关本群每日一题定时推送。')
          }
          const enable = /^(?:on|开启|打开)$/i.test(toggleMatch[1])
          const timeArg = toggleMatch[2]?.trim()
          const pushTime = timeArg ? normalizePushTime(timeArg) : undefined
          if (timeArg && !pushTime) {
            return asPlainMessage(`无法识别推送时间「${timeArg}」，请使用如 09:00 或 早上9点。`)
          }
          const { changes } = await service.updateGroupConfig(groupId, {
            channelId: session.channelId,
            botSid: session.bot.sid,
            dailyProblem: {
              enabled: enable,
              ...(pushTime ? { pushTime } : {}),
            },
          })
          return asPlainMessage(
            changes.length > 0
              ? `✅ 本群每日一题设置已更新：\n${changes.map((c) => `• ${c}`).join('\n')}`
              : `ℹ️ 本群每日一题当前已是${enable ? '开启' : '关闭'}状态（推送时间 ${group.dailyProblem.pushTime}）。`,
          )
        }

        const refreshMatch = /^(?:refresh|reroll|换题|重抽|重新抽取)(?:\s+(ai|oj))?$/i.exec(action)
        const forceRegenerate = Boolean(options.refresh || refreshMatch)
        if (
          forceRegenerate &&
          service.config.requireAdminForConfig &&
          !(await hasGroupAdminPermission(ctx, session, service.logger))
        ) {
          return asPlainMessage(
            '重新抽取并替换当前周期每日一题需要群管理员权限（或机器人主人）；如需额外随机刷题请使用「随机推题」。',
          )
        }

        try {
          const modeHint = refreshMatch?.[1]?.toLowerCase()
          const modeOverride =
            options.ai || modeHint === 'ai' || /^ai$/i.test(action)
              ? 'ai-generate'
              : options.oj || modeHint === 'oj' || /^oj$/i.test(action)
                ? 'oj-search'
                : undefined
          const effectiveMode = modeOverride ?? group.dailyProblem.mode
          const hasActiveDaily = Boolean(
            service.store.getCurrentDailyProblem(groupId, {
              deferToPendingScheduledPush: true,
            }),
          )
          const willCallAi = effectiveMode === 'ai-generate' && (forceRegenerate || !hasActiveDaily)
          const runDaily = () =>
            service.generateDailyProblemForGroup(groupId, {
              modeOverride,
              forceRegenerate,
              push: false,
              recordHistory: true,
              botSid: session.bot.sid,
              channelId: session.channelId,
            })
          if (willCallAi) {
            const limited = await runWithAiRateLimit(
              service,
              'daily',
              groupId,
              getUserKey(session),
              runDaily,
            )
            if (!limited.ok) return asPlainMessage(limited.message)
            return asPlainMessage(limited.value.message)
          }
          const { message } = await runDaily()
          return asPlainMessage(message)
        } catch (err) {
          return asPlainMessage(`❌ 获取每日一题失败：${formatErrorMessage(err)}`)
        }
      }),
  )

  // 3b. Random problem recommendation command (supports OJ tag search & AI natural-language search)
  addCmd(
    ctx
      .command(`${prefix}.random [query:text]`, '随机推题，支持 OJ 标签/难度搜索与 AI 自然语言搜索')
      .alias('随机推题', '推题', '抽题', '随机一题', '找题', `${prefix}.pick`)
      .option('source', '-s <source:string> 指定 OJ 平台（cf/luogu/atcoder/any）')
      .option('tags', '-t <tags:string> 指定算法标签（逗号分隔，支持中英文）')
      .option('rating', '-r <range:string> 指定难度范围（如 1600-1900 或洛谷 3-5）')
      .option('all', '--all 多标签须全部命中 (AND)')
      .option('ai', '--ai 强制使用 AI 自然语言找题')
      .option('oj', '--oj 强制使用在线 OJ 标签搜题')
      .action(async ({ session, options }, rawQuery) => {
        const query = typeof rawQuery === 'string' ? stripSatoriMarkup(rawQuery) : ''
        const groupId = getGroupKey(session)

        const sourceAliases: Record<string, DailyProblemSource> = {
          cf: 'codeforces',
          codeforces: 'codeforces',
          lg: 'luogu',
          luogu: 'luogu',
          洛谷: 'luogu',
          at: 'atcoder',
          atcoder: 'atcoder',
          any: 'any',
        }
        const source =
          typeof options.source === 'string'
            ? sourceAliases[options.source.trim().toLowerCase()]
            : undefined

        const tags =
          typeof options.tags === 'string' && options.tags.trim()
            ? options.tags
                .split(/[,，、\s]+/)
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined

        let ratingMin: number | undefined
        let ratingMax: number | undefined
        let luoguDifficultyMin: number | undefined
        let luoguDifficultyMax: number | undefined
        if (typeof options.rating === 'string' && options.rating.trim()) {
          const parsedRange = parseNumericRangeToken(options.rating)
          if (!parsedRange) {
            return asPlainMessage(
              `无法解析难度范围「${options.rating}」，支持如 1600-1900、1800+、<=1500 或洛谷难度 3-5。`,
            )
          }
          if (parsedRange.max <= 7 && parsedRange.min >= 1) {
            luoguDifficultyMin = parsedRange.min
            luoguDifficultyMax = parsedRange.max
          } else {
            ratingMin = parsedRange.min
            ratingMax = parsedRange.max
          }
        }

        const mode: RandomPickMode = options.ai ? 'ai-nl' : options.oj ? 'oj-tag' : 'auto'
        const pickReq = {
          query,
          mode,
          source,
          tags,
          tagMatchMode: options.all ? ('all' as const) : undefined,
          ratingMin,
          ratingMax,
          luoguDifficultyMin,
          luoguDifficultyMax,
        }

        await service.waitUntilReady()
        const group = service.store.getOrCreateGroup(groupId, {
          channelId: session.channelId,
          botSid: session.bot.sid,
          persist: false,
        })
        const resolvedIntent = resolveRandomPickIntent(pickReq, group.dailyProblem)
        const runPick = () =>
          service.pickRandomProblemForGroup(groupId, pickReq, { botSid: session.bot.sid })

        try {
          if (resolvedIntent.resolvedMode === 'ai-nl') {
            const limited = await runWithAiRateLimit(
              service,
              'random',
              groupId,
              getUserKey(session),
              runPick,
            )
            if (!limited.ok) return asPlainMessage(limited.message)
            return asPlainMessage(limited.value.message)
          }
          const { message } = await runPick()
          return asPlainMessage(message)
        } catch (err) {
          return asPlainMessage(`❌ 随机推题失败：${formatErrorMessage(err)}`)
        }
      }),
  )

  // 3b. Conversational AI config command (supports single-turn or interactive prompt)
  addCmd(
    ctx
      .command(`${prefix}.config [instruction:text]`, '通过 AI 对话自然语言配置本群每日一题与比赛提醒', {
        authority: configAuthority,
      })
      .alias('配置每日一题', '每日一题配置', 'acm配置', '配置acm')
      .action(async ({ session }, rawInstruction) => {
        await service.waitUntilReady()
        const groupId = getGroupKey(session)
        let instruction = typeof rawInstruction === 'string' ? stripSatoriMarkup(rawInstruction) : ''

        if (!instruction) {
          const group = service.store.getOrCreateGroup(groupId, {
            channelId: session.channelId,
            botSid: session.bot.sid,
            persist: false,
          })
          await session.send(
            asPlainMessage(
              [
                service.formatGroupConfigSummary(group),
                '',
                '💬 请在 60 秒内直接回复你想要的修改（用自然语言即可，例如：“每天早上9点推一道CF 1600-1900分的dp或图论题”，或“改成让AI每天晚上8点挑一道区域赛铜牌构造题”）；回复「取消」退出。',
              ].join('\n'),
            ),
          )
          const reply = await session.prompt(60_000)
          if (!reply) return asPlainMessage('⏱️ 等待配置回复超时，本次未做更改。')
          const cleaned = stripSatoriMarkup(reply)
          if (!cleaned || /^(?:取消|算了|退出|cancel)$/i.test(cleaned)) {
            return asPlainMessage('已取消配置。')
          }
          instruction = cleaned
        }

        try {
          const limited = await runWithAiRateLimit(
            service,
            'config',
            groupId,
            getUserKey(session),
            () =>
              service.configureGroupByNaturalLanguage(groupId, instruction, {
                channelId: session.channelId,
                botSid: session.bot.sid,
              }),
          )
          if (!limited.ok) return asPlainMessage(limited.message)
          return asPlainMessage(limited.value.replyText)
        } catch (err) {
          return asPlainMessage(`❌ AI 配置解析失败：${formatErrorMessage(err)}`)
        }
      }),
  )

  // 4a. Select an OJ problem for group approach discussion & judging
  addCmd(
    ctx
      .command(`${prefix}.select [target:text]`, '选定一道在线 OJ 题目供群成员提交做法并由 AI 判定', {
        authority: selectAuthority,
      })
      .alias('选题', '选择题目', '当前题目')
      .action(async ({ session }, rawTarget) => {
        await service.waitUntilReady()
        const target = typeof rawTarget === 'string' ? stripSatoriMarkup(rawTarget) : ''
        const groupId = getGroupKey(session)

        if (!target) {
          const current = service.store.getJudgeSession(groupId)
          if (!current) {
            return asPlainMessage(
              'ℹ️ 本群当前未选定题目。\n用法：选题 <题号或链接>（如 选题 CF1900C、选题 P1001、选题 abc300_d、选题 每日一题）',
            )
          }
          const acCount = current.attempts.filter((a) => a.result.verdict === 'AC').length
          return asPlainMessage(
            [
              `📌 当前讨论题目：${current.problem.problemId} - ${current.problem.title}`,
              `选题人：${current.selectedByUserName} | 已提交做法：${current.attempts.length} 次（AC ${acCount} 次）`,
              current.problem.url ? `🔗 ${current.problem.url}` : '',
              '发送「交做法 <你的思路>」让 AI 判定，或「选题 clear」结束本轮讨论。',
            ]
              .filter(Boolean)
              .join('\n'),
          )
        }

        if (/^(?:clear|end|close|结束|清除|清空)$/i.test(target)) {
          const cleared = await service.store.clearJudgeSession(groupId)
          return asPlainMessage(cleared ? '✅ 已结束本群当前选题讨论。' : 'ℹ️ 当前没有进行中的选题会话。')
        }

        try {
          const parsedTarget = parseProblemReference(target)
          let allowCustomUrl = true
          if (parsedTarget?.platform === 'custom') {
            allowCustomUrl = await hasCustomDomainPermission(ctx, session, service.logger)
          }
          const { cardText } = await service.selectProblemForGroup(
            groupId,
            target,
            {
              userId: session.userId ?? 'unknown',
              userName: getDisplayName(session),
              botSid: session.bot.sid,
              channelId: session.channelId,
            },
            { allowCustomUrl },
          )
          return asPlainMessage(cardText)
        } catch (err) {
          return asPlainMessage(`❌ 选题失败：${formatErrorMessage(err)}`)
        }
      }),
  )

  // 4b. Submit solution approach for AI judging
  addCmd(
    ctx
      .command(`${prefix}.judge [approach:text]`, '提交解题做法简述，由 AI 判定是否正确')
      .alias('交做法', '做法', '判做法', '验证做法')
      .option('problem', '-p <problem:string> 临时指定题号或 OJ 链接')
      .action(async ({ session, options }, rawApproach) => {
        const groupId = getGroupKey(session)
        let approach = typeof rawApproach === 'string' ? stripSatoriMarkup(rawApproach) : ''
        let inlineProblemRef = typeof options.problem === 'string' ? options.problem.trim() : undefined

        // Allow convenience syntax: `交做法 CF1900C 我们可以从根做DFS...`
        if (!inlineProblemRef && approach) {
          const firstSpace = approach.search(/\s+/)
          if (firstSpace > 0) {
            const head = approach.slice(0, firstSpace).trim()
            const tail = approach.slice(firstSpace).trim()
            if (tail.length >= 6 && parseProblemReference(head)) {
              inlineProblemRef = head
              approach = tail
            }
          }
        }

        if (!approach) {
          return asPlainMessage(
            '请附上你的解题思路简述，例如：「交做法 设 dp[i] 表示前 i 个元素的最优值，用单调队列优化到 O(n)」。',
          )
        }

        try {
          let allowCustomUrl = true
          if (inlineProblemRef && parseProblemReference(inlineProblemRef)?.platform === 'custom') {
            allowCustomUrl = await hasCustomDomainPermission(ctx, session, service.logger)
            if (!allowCustomUrl) {
              return asPlainMessage(
                '❌ 做法判定失败：出于安全限制，使用自定义外部域名链接选题仅限群管理员或机器人主人操作；请使用 Codeforces / AtCoder / 洛谷题号或官方链接。',
              )
            }
          }
          const limited = await runWithAiRateLimit(
            service,
            'judge',
            groupId,
            getUserKey(session),
            () =>
              service.judgeSolutionForGroup(
                groupId,
                approach,
                {
                  userId: session.userId ?? 'unknown',
                  userName: getDisplayName(session),
                  botSid: session.bot.sid,
                  channelId: session.channelId,
                },
                { inlineProblemRef, allowCustomUrl },
              ),
          )
          if (!limited.ok) return asPlainMessage(limited.message)
          return asPlainMessage(limited.value.replyText)
        } catch (err) {
          return asPlainMessage(`❌ 做法判定失败：${formatErrorMessage(err)}`)
        }
      }),
  )

  // 4c. Progressive hint for active problem
  addCmd(
    ctx
      .command(`${prefix}.hint [level:number]`, '获取当前选定题目的启发式提示（1~3级）')
      .alias('给提示', '题解提示', '题目提示')
      .action(async ({ session }, rawLevel) => {
        const groupId = getGroupKey(session)
        const num = Number(rawLevel)
        const level: 1 | 2 | 3 = num === 2 ? 2 : num === 3 ? 3 : 1
        try {
          const limited = await runWithAiRateLimit(
            service,
            'hint',
            groupId,
            getUserKey(session),
            () => service.getHintForGroup(groupId, level),
          )
          if (!limited.ok) return asPlainMessage(limited.message)
          return asPlainMessage(limited.value)
        } catch (err) {
          return asPlainMessage(`❌ 获取提示失败：${formatErrorMessage(err)}`)
        }
      }),
  )

  // 5. Codeforces / AtCoder user profile query (avatar, rating, login/activity status, recent rating changes)
  const executeUserProfileQuery = async (
    session: Session,
    platform: UserProfilePlatform,
    handle: string,
    opts: {
      contestType?: AtCoderContestType
      recentLimit?: number
      forceRefresh?: boolean
      forceText?: boolean
    },
  ): Promise<h.Fragment> => {
    const forceRefresh = Boolean(opts.forceRefresh)
    if (forceRefresh) {
      const limited = checkFreshRefreshCooldown(
        service,
        ctx,
        session,
        `user:${platform}:${handle.toLowerCase()}`,
      )
      if (limited) return asPlainMessage(limited)
    }

    try {
      const result = await service.queryUserProfile({
        platform,
        handle,
        contestType: opts.contestType,
        recentLimit: opts.recentLimit,
        forceRefresh,
        renderImage: opts.forceText ? false : undefined,
      })

      if (result.image && !opts.forceText) {
        return h.image(result.image.png, 'image/png')
      }

      if (result.profile.avatar.buffer && result.profile.avatar.mimeType) {
        return [
          h.image(result.profile.avatar.buffer, result.profile.avatar.mimeType),
          h.text(`\n${result.message}`),
        ]
      }
      return asPlainMessage(result.message)
    } catch (err) {
      return asPlainMessage(`❌ 查询用户失败：${formatErrorMessage(err)}`)
    }
  }

  addCmd(
    ctx
      .command(`${prefix}.cf [handle:text]`, '查询 Codeforces 用户头像、Rating、登录状态与最近 Rating 变化')
      .alias('cf', '查cf', 'cf查询')
      .option('recent', '-n <count:number> 展示最近 N 场 Rating 变化（1~15）')
      .option('text', '-T 仅发送头像与纯文本（跳过卡片图片渲染）')
      .option('fresh', '-f 强制刷新缓存')
      .action(async ({ session, options }, rawHandle) => {
        const cleaned = typeof rawHandle === 'string' ? stripSatoriMarkup(rawHandle) : ''
        const parsed = parseUserQueryTarget(cleaned, 'codeforces')
        if (!parsed || !parsed.handle) {
          return asPlainMessage(
            '用法：cf <Codeforces 用户名或主页链接> [-n 场次数] [-T 纯文本] [-f 刷新]\n示例：cf tourist / cf jiangly -n 8',
          )
        }
        const recentNum = Number(options.recent)
        return executeUserProfileQuery(session, 'codeforces', parsed.handle, {
          recentLimit: Number.isFinite(recentNum) && recentNum > 0 ? recentNum : undefined,
          forceRefresh: Boolean(options.fresh),
          forceText: Boolean(options.text),
        })
      }),
  )

  addCmd(
    ctx
      .command(`${prefix}.at [handle:text]`, '查询 AtCoder 用户头像、Rating、活跃状态与最近 Rating 变化')
      .alias('at', 'atcoder', '查at', 'at查询')
      .option('heuristic', '-H 查看 Heuristic 赛制 Rating 与变化（默认 Algorithm）')
      .option('recent', '-n <count:number> 展示最近 N 场 Rating 变化（1~15）')
      .option('text', '-T 仅发送头像与纯文本（跳过卡片图片渲染）')
      .option('fresh', '-f 强制刷新缓存')
      .action(async ({ session, options }, rawHandle) => {
        const cleaned = typeof rawHandle === 'string' ? stripSatoriMarkup(rawHandle) : ''
        const tokens = cleaned.split(/\s+/).filter(Boolean)
        let contestType: AtCoderContestType | undefined = options.heuristic ? 'heuristic' : undefined
        let handleInput = cleaned
        if (tokens.length >= 2 && /^(?:heuristic|ahc|h)$/i.test(tokens[1])) {
          contestType = 'heuristic'
          handleInput = tokens[0]
        }
        const parsed = parseUserQueryTarget(handleInput, 'atcoder')
        if (!parsed || !parsed.handle) {
          return asPlainMessage(
            '用法：at <AtCoder 用户名或主页链接> [-H Heuristic] [-n 场次数] [-T 纯文本] [-f 刷新]\n示例：at tourist / at chokudai -H',
          )
        }
        const recentNum = Number(options.recent)
        return executeUserProfileQuery(session, 'atcoder', parsed.handle, {
          contestType: contestType ?? parsed.contestType ?? 'algo',
          recentLimit: Number.isFinite(recentNum) && recentNum > 0 ? recentNum : undefined,
          forceRefresh: Boolean(options.fresh),
          forceText: Boolean(options.text),
        })
      }),
  )

  addCmd(
    ctx
      .command(`${prefix}.user [target:text]`, '查询 Codeforces / AtCoder 用户头像、Rating、登录状态与最近变化')
      .alias('查用户', '查分', 'rating')
      .option('platform', '-p <platform:string> 指定平台（cf 或 at）')
      .option('heuristic', '-H 查看 AtCoder Heuristic 赛制 Rating')
      .option('recent', '-n <count:number> 展示最近 N 场 Rating 变化（1~15）')
      .option('text', '-T 仅发送头像与纯文本（跳过卡片图片渲染）')
      .option('fresh', '-f 强制刷新缓存')
      .action(async ({ session, options }, rawTarget) => {
        const cleaned = typeof rawTarget === 'string' ? stripSatoriMarkup(rawTarget) : ''
        const explicitRaw = typeof options.platform === 'string' ? options.platform.trim().toLowerCase() : ''
        const explicitPlatform: UserProfilePlatform | undefined =
          explicitRaw === 'cf' || explicitRaw === 'codeforces'
            ? 'codeforces'
            : explicitRaw === 'at' || explicitRaw === 'atcoder'
              ? 'atcoder'
              : undefined

        const parsed = parseUserQueryTarget(cleaned, explicitPlatform)
        if (!parsed || !parsed.handle) {
          return asPlainMessage(
            [
              '用法：查用户 <cf|at> <用户名>（或直接粘贴 CF / AtCoder 个人主页链接）',
              '快捷指令：cf <用户名> / at <用户名> [-H] [-n 场次数] [-T] [-f]',
              '示例：查用户 cf tourist / 查用户 at jiangly / cf tourist',
            ].join('\n'),
          )
        }
        const recentNum = Number(options.recent)
        return executeUserProfileQuery(session, parsed.platform, parsed.handle, {
          contestType:
            parsed.platform === 'atcoder'
              ? options.heuristic
                ? 'heuristic'
                : parsed.contestType ?? 'algo'
              : undefined,
          recentLimit: Number.isFinite(recentNum) && recentNum > 0 ? recentNum : undefined,
          forceRefresh: Boolean(options.fresh),
          forceText: Boolean(options.text),
        })
      }),
  )

  // Status command
  addCmd(
    ctx
      .command(`${prefix}.status`, '查看本群 LuckyACM 配置与运行状态')
      .alias('acm状态')
      .action(async ({ session }) => {
        await service.waitUntilReady()
        const group = service.store.getOrCreateGroup(getGroupKey(session), {
          channelId: session.channelId,
          botSid: session.bot.sid,
          persist: false,
        })
        const aiStatus = service.ai.getStatus()
        const persist = service.store.getPersistenceInfo()
        return asPlainMessage(
          `${service.formatGroupConfigSummary(group)}\n🤖 AI 后端：${aiStatus.activeBackendLabel}\n💾 持久化：${persist.isPersistent ? '已挂载（重载/更新保留状态）' : '仅内存模式（未挂载数据目录）'}`,
        )
      }),
  )

  // Optional @Bot natural-language config middleware (never intercepts normal chats!)
  const disposeMsg = ctx.on('bot/message', async (session, next) => {
    if (!service.config.enabled || !service.config.allowNaturalLanguageConfig) {
      return next()
    }
    if (session.isDirect || !session.stripped?.atSelf) {
      return next()
    }
    const text = stripSatoriMarkup(session.stripped.content)
    if (!isLikelyNaturalLanguageConfigIntent(text)) {
      return next()
    }
    if (
      service.config.requireAdminForConfig &&
      !(await hasGroupAdminPermission(ctx, session, service.logger))
    ) {
      await session.reply(asPlainMessage('修改本群 LuckyACM 定时/题库配置需要群管理员权限（或机器人主人）哦。'))
      return
    }

    try {
      const groupId = getGroupKey(session)
      const limited = await runWithAiRateLimit(
        service,
        'config',
        groupId,
        getUserKey(session),
        () =>
          service.configureGroupByNaturalLanguage(groupId, text, {
            channelId: session.channelId,
            botSid: session.bot.sid,
          }),
      )
      await session.reply(asPlainMessage(limited.ok ? limited.value.replyText : limited.message))
    } catch (err) {
      await session.reply(asPlainMessage(`❌ AI 解析配置失败：${formatErrorMessage(err)}`))
    }
  })
  disposers.push(disposeMsg)

  return {
    dispose() {
      for (const fn of disposers.splice(0)) {
        try {
          fn()
        } catch {
          // Ignore double-dispose
        }
      }
    },
  }
}
