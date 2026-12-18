import type { Command, Context, Session } from '@luckylillia-dev/plugin-sdk'
import { isLikelyNaturalLanguageConfigIntent } from './ai/config-parser.js'
import { ALL_CONTEST_PLATFORMS } from './config.js'
import { parseNumericRangeToken } from './problems/daily.js'
import { parseProblemReference } from './problems/fetcher.js'
import { parseXcpcioTargetInput } from './scoreboard/xcpcio.js'
import type { LuckyAcmService } from './service.js'
import type { ContestPlatform, DailyProblemSource, RandomPickMode } from './types.js'
import { asPlainMessage, formatErrorMessage, stripSatoriMarkup } from './utils/text.js'
import { normalizePushTime } from './utils/time.js'

const VALID_PLATFORM_SET = new Set<ContestPlatform>(ALL_CONTEST_PLATFORMS)

function getGroupKey(session: Session): string {
  return session.guildId || session.channelId || `direct:${session.userId ?? 'unknown'}`
}

function getDisplayName(session: Session): string {
  const nick = session.event?.member?.nick
  const userName = session.event?.user?.name || session.event?.user?.nick
  return (nick || userName || session.userId || '匿名成员').trim()
}

function isGroupAdminSession(session: Session): boolean {
  if (session.isDirect) return true
  const roles = session.event?.member?.roles ?? []
  return roles.some((r) => {
    const id = String(r.id ?? '').toLowerCase()
    const name = String(r.name ?? '').toLowerCase()
    return (
      id === 'owner' ||
      id === 'admin' ||
      id === 'administrator' ||
      name.includes('owner') ||
      name.includes('admin') ||
      name.includes('群主') ||
      name.includes('管理')
    )
  })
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

function buildHelpMessage(cmd: string): string {
  return [
    `🏆 LuckyACM 竞赛助手指令指南`,
    `1️⃣ 比赛日程与每日提醒`,
    `• 今日比赛 / ${cmd}.contest [-d 天数] [-p cf,at,nc,lg,xcpc] [-f]`,
    `• ${cmd}.contest on [HH:MM] / off — 开启或关闭本群每日比赛提醒`,
    `2️⃣ ICPC / CCPC 实时外榜查排名`,
    `• 外榜 / ${cmd}.board [top数量 | 列表 | 搜索关键词]`,
    `• 查榜 <队名/学校/选手> [-c 赛事路径或关键词] [-o 仅正式队]`,
    `• 绑定外榜 <XCPCIO路径或链接 | clear> — 为本群固定赛事外榜`,
    `3️⃣ 每日一题（当日固定）与随机推题（Tag / AI 自然语言）`,
    `• 每日一题 [status | history | on | off | 换题] — 当日固定同一题，重复查询结果一致`,
    `• 随机推题 [标签/难度 或 自然语言描述] [-s cf|luogu|atcoder] [-t 标签] [-r 1600-1900] [--ai | --oj]`,
    `  示例：随机推题 dp 图论 1600-1900 / 随机推题 一道适合区域赛银牌的反悔贪心思维题`,
    `• 配置每日一题 <自然语言要求> — 调用 AI 插件通过群聊直接修改本群配置`,
    `4️⃣ 在线 OJ 选题与 AI 做法判定`,
    `• 选题 <题号或链接 | 每日一题 | 随机题 | clear>（支持 CF1900C / P1001 / abc300_d / OJ 链接）`,
    `• 交做法 <你的解题思路>（也可直接「交做法 CF1900C 你的思路」）`,
    `• 给提示 [1|2|3] — 获取当前题目的分步不剧透提示`,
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
            botSid: session.bot.sid,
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
        const group = service.store.getOrCreateGroup(groupId, { botSid: session.bot.sid })

        // Quick toggle subcommands: `on [08:30]` / `off`
        const toggleMatch = /^(on|开启|打开|off|关闭)(?:\s+(.+))?$/i.exec(action)
        if (toggleMatch) {
          if (service.config.requireAdminForConfig && !isGroupAdminSession(session)) {
            return asPlainMessage('需要群管理员权限才能修改本群比赛提醒设置。')
          }
          const enable = /^(?:on|开启|打开)$/i.test(toggleMatch[1])
          const timeArg = toggleMatch[2]?.trim()
          const pushTime = timeArg ? normalizePushTime(timeArg) : undefined
          if (timeArg && !pushTime) {
            return asPlainMessage(`无法识别提醒时间「${timeArg}」，请使用如 08:30 或 早上8点半。`)
          }
          const { changes } = await service.updateGroupConfig(groupId, {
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
      .command(`${prefix}.board [arg:text]`, '查看进行中的 ICPC/CCPC 实时外榜或赛事列表')
      .alias('外榜', '实时外榜', 'icpc外榜', 'ccpc外榜')
      .option('contest', '-c <contest:string> 指定赛事路径或关键词')
      .option('top', '-t <top:number> 展示前 N 支队伍')
      .option('list', '-l 列出近期 XCPCIO 赛事索引')
      .option('fresh', '-f 强制刷新外榜数据')
      .action(async ({ session, options }, rawArg) => {
        const arg = typeof rawArg === 'string' ? stripSatoriMarkup(rawArg) : ''
        const groupId = getGroupKey(session)

        try {
          if (options.list || /^(?:list|列表|赛事)$/i.test(arg)) {
            const list = await service.scoreboard.listContests({
              limit: 12,
              forceRefresh: Boolean(options.fresh),
            })
            return asPlainMessage(service.scoreboard.formatContestListMessage(list))
          }

          if (/^(?:搜索|search)\s+(.+)$/i.test(arg)) {
            const kw = arg.replace(/^(?:搜索|search)\s+/i, '').trim()
            const list = await service.scoreboard.listContests({
              keyword: kw,
              limit: 12,
              forceRefresh: Boolean(options.fresh),
            })
            return asPlainMessage(
              service.scoreboard.formatContestListMessage(list, {
                title: `📋 XCPCIO 赛事搜索：「${kw}」`,
              }),
            )
          }

          const topNum = /^\d+$/.test(arg) ? Number(arg) : Number(options.top)
          const { message } = await service.queryScoreboardForGroup(groupId, {
            contestQuery: typeof options.contest === 'string' ? options.contest : undefined,
            limit: Number.isFinite(topNum) && topNum > 0 ? topNum : undefined,
            forceRefresh: Boolean(options.fresh),
          })
          return asPlainMessage(message)
        } catch (err) {
          return asPlainMessage(`❌ 获取实时外榜失败：${formatErrorMessage(err)}`)
        }
      }),
  )

  // 2b. Query team/school/contestant rank on ICPC/CCPC scoreboard
  addCmd(
    ctx
      .command(`${prefix}.rank [keyword:text]`, '在 ICPC/CCPC 外榜查询指定队名/学校/选手排名')
      .alias('查榜', '查排名', '外榜查排名')
      .option('contest', '-c <contest:string> 指定赛事路径、链接或关键词')
      .option('official', '-o 仅显示正式队伍（排除打星）')
      .option('limit', '-n <limit:number> 最多返回队伍数量')
      .option('fresh', '-f 强制刷新实时榜单')
      .action(async ({ session, options }, rawKeyword) => {
        await service.waitUntilReady()
        const keyword = typeof rawKeyword === 'string' ? stripSatoriMarkup(rawKeyword) : ''
        const groupId = getGroupKey(session)
        const group = service.store.getGroup(groupId)

        try {
          // If user didn't supply keyword, check group's watched keywords first
          const effectiveKeyword = keyword || group?.scoreboard.watchedKeywords[0] || ''
          const limitNum = Number(options.limit)
          const { message } = await service.queryScoreboardForGroup(groupId, {
            keyword: effectiveKeyword,
            contestQuery: typeof options.contest === 'string' ? options.contest : undefined,
            officialOnly: Boolean(options.official),
            limit: Number.isFinite(limitNum) && limitNum > 0 ? limitNum : undefined,
            forceRefresh: Boolean(options.fresh),
          })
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
          const group = service.store.getOrCreateGroup(groupId, { botSid: session.bot.sid })
          return asPlainMessage(
            group.scoreboard.boundContestPath
              ? `📌 本群当前绑定外榜：${group.scoreboard.boundContestName || group.scoreboard.boundContestPath}\n路径：${group.scoreboard.boundContestPath}\n发送「绑定外榜 clear」可恢复自动检测进行中赛事。`
              : 'ℹ️ 本群当前未固定绑定外榜，将自动抓取进行中的 ICPC/CCPC 赛事。\n用法：绑定外榜 <XCPCIO 路径/链接/赛事关键词>',
          )
        }

        if (/^(?:clear|unbind|reset|解绑|清除|取消)$/i.test(target)) {
          await service.updateGroupConfig(groupId, {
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

  // 3a. Daily problem command (pinned per calendar day per group)
  addCmd(
    ctx
      .command(`${prefix}.daily [action:text]`, '获取今日固定每日一题、查看配置、换题或开关定时推送')
      .alias('每日一题', '今日一题')
      .option('ai', '--ai 首次生成或换题时使用 AI 插件出题')
      .option('oj', '--oj 首次生成或换题时从在线 OJ 题库随机搜题')
      .option('refresh', '-r 强制重新抽取并替换今日每日一题（管理员）')
      .action(async ({ session, options }, rawAction) => {
        await service.waitUntilReady()
        const action = typeof rawAction === 'string' ? stripSatoriMarkup(rawAction) : ''
        const groupId = getGroupKey(session)
        const group = service.store.getOrCreateGroup(groupId, { botSid: session.bot.sid })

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
            lines.push(
              `${i + 1}. [${rec.dateKey}] ${rec.problem.problemId} - ${rec.problem.title} (${rec.mode === 'ai-generate' ? 'AI' : 'OJ'})`,
            )
          })
          return asPlainMessage(lines.join('\n'))
        }

        const toggleMatch = /^(on|开启|打开|off|关闭)(?:\s+(.+))?$/i.exec(action)
        if (toggleMatch) {
          if (service.config.requireAdminForConfig && !isGroupAdminSession(session)) {
            return asPlainMessage('需要群管理员权限才能开关本群每日一题定时推送。')
          }
          const enable = /^(?:on|开启|打开)$/i.test(toggleMatch[1])
          const timeArg = toggleMatch[2]?.trim()
          const pushTime = timeArg ? normalizePushTime(timeArg) : undefined
          if (timeArg && !pushTime) {
            return asPlainMessage(`无法识别推送时间「${timeArg}」，请使用如 09:00 或 早上9点。`)
          }
          const { changes } = await service.updateGroupConfig(groupId, {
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
        if (forceRegenerate && service.config.requireAdminForConfig && !isGroupAdminSession(session)) {
          return asPlainMessage('重新抽取并替换今日每日一题需要群管理员权限；如需额外随机刷题请使用「随机推题」。')
        }

        try {
          const modeHint = refreshMatch?.[1]?.toLowerCase()
          const modeOverride =
            options.ai || modeHint === 'ai' || /^ai$/i.test(action)
              ? 'ai-generate'
              : options.oj || modeHint === 'oj' || /^oj$/i.test(action)
                ? 'oj-search'
                : undefined
          const { message } = await service.generateDailyProblemForGroup(groupId, {
            modeOverride,
            forceRegenerate,
            push: false,
            recordHistory: true,
            botSid: session.bot.sid,
          })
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

        try {
          const { message } = await service.pickRandomProblemForGroup(
            groupId,
            {
              query,
              mode,
              source,
              tags,
              tagMatchMode: options.all ? 'all' : undefined,
              ratingMin,
              ratingMax,
              luoguDifficultyMin,
              luoguDifficultyMax,
            },
            { botSid: session.bot.sid },
          )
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
          const group = service.store.getOrCreateGroup(groupId, { botSid: session.bot.sid })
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
          const { replyText } = await service.configureGroupByNaturalLanguage(groupId, instruction, {
            botSid: session.bot.sid,
          })
          return asPlainMessage(replyText)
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
          const { cardText } = await service.selectProblemForGroup(groupId, target, {
            userId: session.userId ?? 'unknown',
            userName: getDisplayName(session),
            botSid: session.bot.sid,
          })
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
          const { replyText } = await service.judgeSolutionForGroup(
            groupId,
            approach,
            {
              userId: session.userId ?? 'unknown',
              userName: getDisplayName(session),
              botSid: session.bot.sid,
            },
            { inlineProblemRef },
          )
          return asPlainMessage(replyText)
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
          const text = await service.getHintForGroup(groupId, level)
          return asPlainMessage(text)
        } catch (err) {
          return asPlainMessage(`❌ 获取提示失败：${formatErrorMessage(err)}`)
        }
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
          botSid: session.bot.sid,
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
    if (service.config.requireAdminForConfig && !isGroupAdminSession(session)) {
      await session.reply(asPlainMessage('修改本群 LuckyACM 定时/题库配置需要群管理员权限哦。'))
      return
    }

    try {
      const { replyText } = await service.configureGroupByNaturalLanguage(getGroupKey(session), text, {
        botSid: session.bot.sid,
      })
      await session.reply(asPlainMessage(replyText))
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
