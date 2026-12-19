import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@luckylillia-dev/plugin-sdk'
import { afterEach, describe, expect, it } from 'vitest'
import * as acmPlugin from '../src/index.js'
import { apply, formatDailyCycleRange, getDailyPushCycle, WEBUI_API_PREFIX } from '../src/index.js'
import { createJsonResponse, createMockContext } from './helpers/mock-context.js'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lucky-acm-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Scheduler, group commands, NL @Bot config, and WebUI API integration', () => {
  it('runs daily contest reminder, pre-contest alert, and daily problem push with deduplication', async () => {
    const dataDir = makeTempDir()
    const morningMs = Date.parse('2026-12-18T08:30:00+08:00')
    const contestStartSec = Math.floor(Date.parse('2026-12-18T08:50:00+08:00') / 1000)

    const harness = createMockContext({
      storageDir: dataDir,
      httpRules: [
        {
          match: 'codeforces.com/api/contest.list',
          handler: () =>
            createJsonResponse({
              status: 'OK',
              result: [
                {
                  id: 2310,
                  name: 'Codeforces Morning Round',
                  type: 'CF',
                  phase: 'BEFORE',
                  durationSeconds: 7200,
                  startTimeSeconds: contestStartSec,
                },
              ],
            }),
        },
        {
          match: 'codeforces.com/api/problemset.problems',
          handler: () =>
            createJsonResponse({
              status: 'OK',
              result: {
                problems: [
                  { contestId: 1900, index: 'C', name: "Anji's Binary Tree", rating: 1500, tags: ['dp', 'trees'] },
                ],
                problemStatistics: [{ contestId: 1900, index: 'C', solvedCount: 15000 }],
              },
            }),
        },
      ],
    })

    const service = apply(
      harness.ctx,
      {
        timezone: 'Asia/Shanghai',
        contests: {
          defaultPlatforms: ['codeforces'],
          defaultPushTime: '08:30',
          defaultPreAlertMinutes: 30,
          defaultNotifyWhenEmpty: false,
          cacheTtlSec: 600,
          includeCodeforcesGym: false,
        },
        dailyProblem: {
          defaultPushTime: '08:30',
          defaultMode: 'oj-search',
          defaultSource: 'codeforces',
          defaultTags: ['dp'],
          defaultTagMatchMode: 'any',
          defaultRatingMin: 1200,
          defaultRatingMax: 1800,
          defaultLuoguDifficultyMin: 2,
          defaultLuoguDifficultyMax: 5,
          defaultAiRequirement: 'DP',
          defaultIncludeBrief: false,
          hideTags: false,
          useAiProblemSummary: true,
          historyLimit: 50,
        },
      },
      { dataDir, rng: () => 0 },
    )

    await service.updateGroupConfig('group-100', {
      contestReminder: { enabled: true, pushTime: '08:30', platforms: ['codeforces'], preAlertMinutes: 30 },
      dailyProblem: { enabled: true, pushTime: '08:30', mode: 'oj-search', source: 'codeforces', tags: ['dp'], includeBrief: false },
    })

    const tick1 = await service.scheduler.tick(morningMs)
    expect(tick1.dailyContestsSent).toBe(1)
    expect(tick1.preAlertsSent).toBe(1)
    expect(tick1.dailyProblemsSent).toBe(1)
    expect(harness.sentMessages).toHaveLength(3)

    // Second tick 1 minute later must not double-send any of the 3 messages!
    const tick2 = await service.scheduler.tick(morningMs + 60_000)
    expect(tick2.dailyContestsSent).toBe(0)
    expect(tick2.preAlertsSent).toBe(0)
    expect(tick2.dailyProblemsSent).toBe(0)
    expect(harness.sentMessages).toHaveLength(3)

    harness.disposeAll()
  })

  it('handles full chat workflow: NL AI config -> daily push -> select daily -> judge approach + WebUI API', async () => {
    const dataDir = makeTempDir()
    const harness = createMockContext({
      storageDir: dataDir,
      httpRules: [
        {
          match: 'codeforces.com/api/problemset.problems',
          handler: () =>
            createJsonResponse({
              status: 'OK',
              result: {
                problems: [{ contestId: 1, index: 'A', name: 'Theatre Square', rating: 1000, tags: ['math'] }],
                problemStatistics: [{ contestId: 1, index: 'A', solvedCount: 99999 }],
              },
            }),
        },
        {
          match: 'luogu.com.cn/problem/CF1A',
          handler: () =>
            createJsonResponse({
              data: {
                problem: {
                  pid: 'CF1A',
                  name: 'Theatre Square',
                  contenu: {
                    description: '铺满 n x m 广场所需 a x a 石板最少数量。',
                    formatI: 'n m a <= 10^9',
                    formatO: '最少数量',
                    locale: 'zh-CN',
                  },
                  samples: [['6 6 4', '4']],
                  limits: { time: [1000], memory: [256000] },
                },
              },
            }),
        },
      ],
      aiChat: async (messages) => {
        const sys = Array.isArray(messages) ? messages[0]?.content ?? '' : ''
        if (sys.includes('配置解析器')) {
          return {
            text: JSON.stringify({
              needsClarification: false,
              summary: '开启每日一题，每天 09:30 从 CF 抽取数学题',
              patch: {
                dailyProblem: {
                  enabled: true,
                  pushTime: '09:30',
                  mode: 'oj-search',
                  source: 'codeforces',
                  tags: ['math'],
                  ratingMin: 800,
                  ratingMax: 1200,
                },
              },
            }),
            ai: 'agy-cli',
            model: 'gemini-2.5-pro',
          }
        }
        return {
          text: JSON.stringify({
            verdict: 'AC',
            score: 100,
            timeComplexity: 'O(1)',
            spaceComplexity: 'O(1)',
            summary: '完全正确！',
            strengths: ['正确处理向上取整与 64 位整数'],
            issues: [],
          }),
          ai: 'agy-cli',
          model: 'gemini-2.5-pro',
        }
      },
    })

    const service = apply(harness.ctx, {}, { dataDir, rng: () => 0 })
    await service.initialize()

    // 1. Admin uses @Bot natural language to configure daily problem
    const nlAdmin = await harness.emitBotMessage({
      groupId: 'group-200',
      isAdmin: true,
      atSelf: true,
      content: '帮我把每日一题改成每天早上9点半推一道CF 800到1200分的数学题',
    })
    expect(nlAdmin.passedThrough).toBe(false)
    expect(nlAdmin.replies[0]).toContain('09:30')
    expect(service.store.getGroup('group-200')?.dailyProblem.tags).toEqual(['math'])

    // Ordinary @Bot chat must pass through untouched!
    const normalChat = await harness.emitBotMessage({
      groupId: 'group-200',
      isAdmin: false,
      atSelf: true,
      content: '你好呀，陪我聊聊天',
    })
    expect(normalChat.passedThrough).toBe(true)

    // 2. Fetch daily problem via command
    const dailyRes = await harness.runCommand('每日一题', [''], {}, { groupId: 'group-200' })
    expect(dailyRes.returned).toContain('CF1A')
    expect(dailyRes.returned).toContain('Theatre Square')

    // 3. Select today's daily problem for judging
    const selRes = await harness.runCommand('选题', ['每日一题'], {}, { groupId: 'group-200', userName: '队长' })
    expect(selRes.returned).toContain('已选定当前讨论题目：CF1A')

    // 4. Member submits approach -> AI judges AC
    const judgeRes = await harness.runCommand(
      '交做法',
      ['分别对 n 和 m 除以 a 向上取整再相乘，用 int64 存答案'],
      {},
      { groupId: 'group-200', userName: '队员A' },
    )
    expect(judgeRes.returned).toContain('✅ AC')
    expect(service.store.getJudgeSession('group-200')?.attempts).toHaveLength(1)

    // 5. Verify WebUI API endpoints
    const webHandler = harness.webuiRoutes.get(WEBUI_API_PREFIX)
    expect(webHandler).toBeDefined()

    const statusResp = await webHandler!.fetch(new Request(`http://localhost${WEBUI_API_PREFIX}/status`))
    const statusJson = (await statusResp.json()) as any
    expect(statusJson.success).toBe(true)
    expect(statusJson.data.ai.isReady).toBe(true)
    expect(statusJson.data.groupCount).toBe(1)

    const groupsResp = await webHandler!.fetch(new Request(`http://localhost${WEBUI_API_PREFIX}/groups`))
    const groupsJson = (await groupsResp.json()) as any
    expect(groupsJson.data.groups[0].groupId).toBe('group-200')

    harness.disposeAll()
  })

  it('loads cleanly on real Cordis 4 Context, registers ctx.acm, validates Config schema, and disposes cleanly', async () => {
    const root = new Context()
    const directStorageDir = makeTempDir()
    const harness = createMockContext({
      aiChat: async () => ({ text: 'ok', ai: 'agy-cli', model: 'gemini-2.5-pro' }),
    })

    // Provide required & optional LLBot services on a real Cordis 4 Context
    root.provide('bots', harness.ctx.bots)
    root.provide('commands', harness.ctx.commands)
    root.provide('http', harness.ctx.http)
    root.provide('timer', (harness.ctx as any).timer)
    root.provide('ai', (harness.ctx as any).ai)
    root.provide('webuiServer', (harness.ctx as any).webuiServer)
    // LLBot 9.x attaches `ctx.storage` directly on ctx without Cordis `provide('storage')`
    ;(root as any).storage = { dir: async () => directStorageDir }
    ;(root as any).command = harness.ctx.command
    const noopLogger = Object.assign(() => ({ debug() {}, info() {}, warn() {}, error() {} }), {
      debug() {},
      info() {},
      warn() {},
      error() {},
    })
    ;(root as any).logger = noopLogger

    const validatedConfig = acmPlugin.Config({})
    expect(validatedConfig.enabled).toBe(true)
    expect(validatedConfig.timezone).toBe('Asia/Shanghai')
    expect(validatedConfig.dailyProblem.hideTags).toBe(false)
    expect(validatedConfig.ai.timeoutMs).toBe(120_000)

    const fork = root.plugin(acmPlugin as any, validatedConfig)
    await new Promise((r) => setTimeout(r, 20))

    expect((root as any).acm).toBeDefined()
    expect((root as any).acm.ai.hasLlbotAi).toBe(true)
    expect((root as any).acm.store.getDataDir()).toBe(directStorageDir)
    expect(harness.commands.has('今日比赛')).toBe(true)
    expect(harness.commands.has('查榜')).toBe(true)
    expect(harness.commands.has('每日一题')).toBe(true)
    expect(harness.commands.has('随机推题')).toBe(true)
    expect(harness.commands.has('配置每日一题')).toBe(true)
    expect(harness.commands.has('选题')).toBe(true)
    expect(harness.commands.has('交做法')).toBe(true)
    expect(harness.webuiRoutes.has(WEBUI_API_PREFIX)).toBe(true)

    await fork.dispose()
    expect(harness.commands.has('今日比赛')).toBe(false)
    expect(harness.commands.has('随机推题')).toBe(false)
    expect(harness.webuiRoutes.has(WEBUI_API_PREFIX)).toBe(false)
  })

  it('pins daily problem per day across repeated queries & scheduler, supports admin refresh and random pick (tag + AI NL)', async () => {
    const dataDir = makeTempDir()
    let rngToggle = 0
    const rotatingRng = () => {
      rngToggle = (rngToggle + 1) % 3
      return rngToggle / 3
    }

    const harness = createMockContext({
      storageDir: dataDir,
      httpRules: [
        {
          match: 'codeforces.com/api/problemset.problems',
          handler: () =>
            createJsonResponse({
              status: 'OK',
              result: {
                problems: [
                  { contestId: 1900, index: 'C', name: "Anji's Binary Tree", rating: 1500, tags: ['dp', 'trees'] },
                  { contestId: 1901, index: 'D', name: 'Yet Another Monster Fight', rating: 1700, tags: ['dp', 'greedy'] },
                  { contestId: 1902, index: 'E', name: 'Collapsing Strings', rating: 1900, tags: ['strings', 'trees'] },
                ],
                problemStatistics: [
                  { contestId: 1900, index: 'C', solvedCount: 15000 },
                  { contestId: 1901, index: 'D', solvedCount: 12000 },
                  { contestId: 1902, index: 'E', solvedCount: 8000 },
                ],
              },
            }),
        },
        {
          match: 'luogu.com.cn/problem/CF190',
          handler: (url) =>
            createJsonResponse({
              data: {
                problem: {
                  pid: url.includes('1901D') ? 'CF1901D' : url.includes('1902E') ? 'CF1902E' : 'CF1900C',
                  name: 'Sample CF Problem',
                  contenu: {
                    description: '给定长度为 n 的序列或树，求最小代价。',
                    formatI: '1 <= n <= 3*10^5，1 <= a_i <= 10^9。',
                    formatO: '输出一个整数表示最小代价。',
                    locale: 'zh-CN',
                  },
                  samples: [['3\n1 2 3', '3']],
                  limits: { time: [2000], memory: [256000] },
                },
              },
            }),
        },
      ],
      aiChat: async (messages) => {
        const sys = Array.isArray(messages) ? messages[0]?.content ?? '' : ''
        if (sys.includes('题面精简助手')) {
          return {
            text: '给定长度为 n 的序列，求满足要求的最小代价。\n数据范围：1 ≤ n ≤ 3×10^5，1 ≤ a_i ≤ 10^9；时间 2s，空间 256MB。',
            ai: 'agy-cli',
            model: 'gemini-2.5-pro',
          }
        }
        return {
          text: JSON.stringify({
            platform: 'codeforces',
            problemId: 'CF1902E',
            title: 'Collapsing Strings',
            url: 'https://codeforces.com/problemset/problem/1902/E',
            rating: 1900,
            tags: ['strings', 'trees'],
            reason: '经典字符串 Trie 计数思维题。',
            summary: '给定 n 个字符串，求两两拼接消除后的总长度之和，∑|s_i| ≤ 10^6。',
          }),
          ai: 'agy-cli',
          model: 'gemini-2.5-pro',
        }
      },
    })

    const service = apply(harness.ctx, {}, { dataDir, rng: rotatingRng })
    await service.initialize()
    await service.updateGroupConfig('group-300', {
      dailyProblem: {
        enabled: true,
        pushTime: '09:00',
        mode: 'oj-search',
        source: 'codeforces',
        tags: ['dp'],
        ratingMin: 1400,
        ratingMax: 1900,
        includeBrief: true,
      },
    })

    // 1. Repeated `每日一题` requests on the same day return the EXACT same pinned problem
    const r1 = await harness.runCommand('每日一题', [''], {}, { groupId: 'group-300' })
    const r2 = await harness.runCommand('每日一题', [''], {}, { groupId: 'group-300' })
    const pinnedFirst = service.store.getLatestDailyProblem('group-300')
    expect(pinnedFirst).toBeDefined()
    expect(r1.returned).toContain(pinnedFirst!.problem.problemId)
    expect(r2.returned).toContain(pinnedFirst!.problem.problemId)
    expect(r2.returned).toContain('当前周期固定')
    expect(r1.returned).toContain('题意简述（AI 总结）')
    expect(r1.returned).toContain('1 ≤ n ≤ 3×10^5')

    // 2. Non-admin cannot reroll today's pinned daily problem; admin can!
    const nonAdminRefresh = await harness.runCommand('每日一题', ['换题'], {}, { groupId: 'group-300', isAdmin: false })
    expect(nonAdminRefresh.returned).toContain('需要群管理员权限')
    expect(service.store.getLatestDailyProblem('group-300')?.problem.problemId).toBe(pinnedFirst!.problem.problemId)

    const adminRefresh = await harness.runCommand('每日一题', ['换题'], {}, { groupId: 'group-300', isAdmin: true })
    const pinnedAfterRefresh = service.store.getLatestDailyProblem('group-300')
    expect(pinnedAfterRefresh?.problem.problemId).not.toBe(pinnedFirst!.problem.problemId)
    expect(adminRefresh.returned).toContain(pinnedAfterRefresh!.problem.problemId)

    // 3. Random pick (tag search & AI natural-language search) does NOT alter today's pinned daily problem
    const randTag = await harness.runCommand('随机推题', ['cf strings 1800-2000'], {}, { groupId: 'group-300' })
    expect(randTag.returned).toContain('🎲 随机推题')
    expect(randTag.returned).toContain('OJ 标签随机推题')
    expect(randTag.returned).toContain('CF1902E')
    expect(service.store.getLatestDailyProblem('group-300')?.problem.problemId).toBe(
      pinnedAfterRefresh!.problem.problemId,
    )

    const randAi = await harness.runCommand(
      '随机推题',
      ['找一道适合区域赛银牌的字符串前缀消除计数思维题'],
      {},
      { groupId: 'group-300' },
    )
    expect(randAi.returned).toContain('AI 自然语言找题')
    expect(randAi.returned).toContain('CF1902E')
    expect(randAi.returned).toContain('题意简述（AI 总结）')

    // 4. `选题 随机题` selects the latest random-picked problem cleanly
    const selRand = await harness.runCommand('选题', ['随机题'], {}, { groupId: 'group-300', userName: '队员B' })
    expect(selRand.returned).toContain('已选定当前讨论题目：CF1902E')
    expect(selRand.returned).toContain('题意简述（AI 总结）')

    // 5. WebUI API `/problems/random` works end-to-end
    const webHandler = harness.webuiRoutes.get(WEBUI_API_PREFIX)!
    const randApiResp = await webHandler.fetch(
      new Request(`http://localhost${WEBUI_API_PREFIX}/problems/random`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ groupId: 'group-300', query: 'cf dp 1400-1800' }),
      }),
    )
    const randApiJson = (await randApiResp.json()) as any
    expect(randApiJson.success).toBe(true)
    expect(randApiJson.data.record.mode).toBe('oj-tag')

    harness.disposeAll()
  })

  it('applies global dailyProblem.hideTags live to existing groups & scheduler and supports per-group override via WebUI API', async () => {
    const dataDir = makeTempDir()
    const morningMs = Date.parse('2026-12-18T09:00:00+08:00')
    const harness = createMockContext({
      storageDir: dataDir,
      httpRules: [
        {
          match: 'codeforces.com/api/problemset.problems',
          handler: () =>
            createJsonResponse({
              status: 'OK',
              result: {
                problems: [
                  { contestId: 1900, index: 'C', name: "Anji's Binary Tree", rating: 1500, tags: ['dp', 'trees'] },
                ],
                problemStatistics: [{ contestId: 1900, index: 'C', solvedCount: 15000 }],
              },
            }),
        },
      ],
    })

    const service = apply(harness.ctx, {}, { dataDir, rng: () => 0 })
    await service.initialize()

    await service.updateGroupConfig('group-hide', {
      dailyProblem: {
        enabled: true,
        pushTime: '09:00',
        mode: 'oj-search',
        source: 'codeforces',
        tags: ['dp'],
        includeBrief: false,
      },
    })

    // 1. Default global setting shows tags on both daily problem and random pick
    const before = await harness.runCommand('每日一题', [''], {}, { groupId: 'group-hide' })
    expect(before.returned).toContain('标签：dp、trees')
    const beforeRandom = await harness.runCommand('随机推题', [''], {}, { groupId: 'group-hide' })
    expect(beforeRandom.returned).toContain('标签：dp、trees')
    expect(beforeRandom.returned).toContain('标签 dp')

    // 2. Enabling global hideTags immediately hides tags on daily problem, random pick & scheduler push
    await service.updateConfig({
      dailyProblem: {
        ...service.config.dailyProblem,
        hideTags: true,
      },
    })

    const afterGlobalHide = await harness.runCommand('每日一题', [''], {}, { groupId: 'group-hide' })
    expect(afterGlobalHide.returned).toContain('CF1900C')
    expect(afterGlobalHide.returned).not.toContain('标签：')
    expect(afterGlobalHide.returned).not.toContain('trees')

    const afterGlobalHideRandom = await harness.runCommand('随机推题', [''], {}, { groupId: 'group-hide' })
    expect(afterGlobalHideRandom.returned).toContain('CF1900C')
    expect(afterGlobalHideRandom.returned).not.toContain('标签：')
    expect(afterGlobalHideRandom.returned).not.toContain('标签 dp')
    expect(afterGlobalHideRandom.returned).not.toContain('trees')

    const statusCmd = await harness.runCommand('每日一题', ['status'], {}, { groupId: 'group-hide' })
    expect(statusCmd.returned).toContain('题目标签：隐藏（跟随全局）')

    const tick = await service.scheduler.tick(morningMs)
    expect(tick.dailyProblemsSent).toBe(1)
    expect(harness.sentMessages[0].content).not.toContain('标签：')

    // 3. WebUI API reports dailyHideTags and allows per-group override (show) & reset (inherit)
    const webHandler = harness.webuiRoutes.get(WEBUI_API_PREFIX)!
    const statusJson = (await (
      await webHandler.fetch(new Request(`http://localhost${WEBUI_API_PREFIX}/status`))
    ).json()) as any
    expect(statusJson.data.dailyHideTags).toBe(true)

    await webHandler.fetch(
      new Request(`http://localhost${WEBUI_API_PREFIX}/groups/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          groupId: 'group-hide',
          patch: { dailyProblem: { hideTags: false } },
        }),
      }),
    )

    const overriddenShow = await harness.runCommand('每日一题', [''], {}, { groupId: 'group-hide' })
    expect(overriddenShow.returned).toContain('标签：dp、trees')
    const overriddenShowRandom = await harness.runCommand('随机推题', [''], {}, { groupId: 'group-hide' })
    expect(overriddenShowRandom.returned).toContain('标签：dp、trees')

    // Persist & reload from disk on a fresh context keeps per-group override intact
    await service.store.flush()
    const reloadedHarness = createMockContext({
      storageDir: dataDir,
      httpRules: [
        {
          match: 'codeforces.com/api/problemset.problems',
          handler: () =>
            createJsonResponse({
              status: 'OK',
              result: {
                problems: [
                  { contestId: 1900, index: 'C', name: "Anji's Binary Tree", rating: 1500, tags: ['dp', 'trees'] },
                ],
                problemStatistics: [{ contestId: 1900, index: 'C', solvedCount: 15000 }],
              },
            }),
        },
      ],
    })
    const reloaded = apply(
      reloadedHarness.ctx,
      { dailyProblem: { ...service.config.dailyProblem, hideTags: true } },
      { dataDir, rng: () => 0 },
    )
    await reloaded.waitUntilReady()
    expect(reloaded.store.getGroup('group-hide')?.dailyProblem.hideTags).toBe(false)

    // Clearing override with null falls back to global hideTags = true
    const reloadedWebHandler = reloadedHarness.webuiRoutes.get(WEBUI_API_PREFIX)!
    await reloadedWebHandler.fetch(
      new Request(`http://localhost${WEBUI_API_PREFIX}/groups/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          groupId: 'group-hide',
          patch: { dailyProblem: { hideTags: null } },
        }),
      }),
    )
    const backToHidden = await reloadedHarness.runCommand('每日一题', [''], {}, { groupId: 'group-hide' })
    expect(backToHidden.returned).not.toContain('标签：')

    const randomApiHidden = (await (
      await reloadedWebHandler.fetch(
        new Request(`http://localhost${WEBUI_API_PREFIX}/problems/random`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ groupId: 'group-hide' }),
        }),
      )
    ).json()) as any
    expect(randomApiHidden.success).toBe(true)
    expect(randomApiHidden.data.message).not.toContain('标签：')
    expect(randomApiHidden.data.message).not.toContain('标签 dp')

    reloadedHarness.disposeAll()
    harness.disposeAll()
  })

  it('stores current daily problem per push-to-push cycle instead of calendar day and prevents premature pre-push fetching', async () => {
    // 1. Direct push-cycle boundary math (including before-push, exact-push, and year-end rollover)
    const beforePush = getDailyPushCycle(Date.parse('2026-12-19T00:05:00+08:00'), '20:00', 'Asia/Shanghai')
    expect(beforePush.dateKey).toBe('2026-12-18')
    expect(beforePush.cycleKey).toBe('2026-12-18@20:00')
    expect(beforePush.startAtMs).toBe(Date.parse('2026-12-18T20:00:00+08:00'))
    expect(beforePush.nextPushAtMs).toBe(Date.parse('2026-12-19T20:00:00+08:00'))
    expect(formatDailyCycleRange(beforePush.startAtMs, beforePush.nextPushAtMs, 'Asia/Shanghai')).toBe(
      '2026-12-18 20:00 ~ 12-19 20:00',
    )

    const atPush = getDailyPushCycle(Date.parse('2026-12-19T20:00:00+08:00'), '20:00', 'Asia/Shanghai')
    expect(atPush.dateKey).toBe('2026-12-19')
    expect(atPush.cycleKey).toBe('2026-12-19@20:00')
    expect(atPush.startAtMs).toBe(Date.parse('2026-12-19T20:00:00+08:00'))
    expect(atPush.nextPushAtMs).toBe(Date.parse('2026-12-20T20:00:00+08:00'))

    const yearRollover = getDailyPushCycle(Date.parse('2027-01-01T08:59:00+08:00'), '09:00', 'Asia/Shanghai')
    expect(yearRollover.dateKey).toBe('2026-12-31')
    expect(formatDailyCycleRange(yearRollover.startAtMs, yearRollover.nextPushAtMs, 'Asia/Shanghai')).toBe(
      '2026-12-31 09:00 ~ 2027-01-01 09:00',
    )

    // 2. Full push-to-push lifecycle across midnight, pending scheduled push window, reroll, pushTime edit & legacy fallback
    const dataDir = makeTempDir()
    const harness = createMockContext({
      storageDir: dataDir,
      httpRules: [
        {
          match: 'codeforces.com/api/problemset.problems',
          handler: () =>
            createJsonResponse({
              status: 'OK',
              result: {
                problems: [
                  { contestId: 1900, index: 'C', name: "Anji's Binary Tree", rating: 1500, tags: ['dp'] },
                  { contestId: 1901, index: 'D', name: 'Yet Another Monster Fight', rating: 1600, tags: ['dp'] },
                  { contestId: 1902, index: 'E', name: 'Collapsing Strings', rating: 1700, tags: ['dp'] },
                  { contestId: 1903, index: 'F', name: 'Babysitting', rating: 1800, tags: ['dp'] },
                ],
                problemStatistics: [
                  { contestId: 1900, index: 'C', solvedCount: 15000 },
                  { contestId: 1901, index: 'D', solvedCount: 12000 },
                  { contestId: 1902, index: 'E', solvedCount: 9000 },
                  { contestId: 1903, index: 'F', solvedCount: 6000 },
                ],
              },
            }),
        },
      ],
    })

    const service = apply(harness.ctx, {}, { dataDir, rng: () => 0 })
    await service.waitUntilReady()

    await service.updateGroupConfig('group-cycle', {
      dailyProblem: {
        enabled: true,
        pushTime: '20:00',
        mode: 'oj-search',
        source: 'codeforces',
        tags: ['dp'],
        ratingMin: 1400,
        ratingMax: 1900,
        includeBrief: false,
      },
    })

    // Dec 18 20:00 -> Scheduled push #1 pins Problem A for [Dec 18 20:00, Dec 19 20:00)
    const dec18Push = Date.parse('2026-12-18T20:00:00+08:00')
    const t1 = await service.scheduler.tick(dec18Push)
    expect(t1.dailyProblemsSent).toBe(1)
    const probA = service.store.getLatestDailyProblem('group-cycle')!
    expect(probA.problem.problemId).toBe('CF1900C')
    expect(probA.cycleKey).toBe('2026-12-18@20:00')
    expect(probA.cycleStartAtMs).toBe(Date.parse('2026-12-18T20:00:00+08:00'))
    expect(probA.nextPushAtMs).toBe(Date.parse('2026-12-19T20:00:00+08:00'))

    // Dec 19 00:05 (after midnight!) & Dec 19 19:59:59 (1s before push!) must BOTH return Problem A
    const afterMidnight = await service.generateDailyProblemForGroup('group-cycle', {
      nowMs: Date.parse('2026-12-19T00:05:00+08:00'),
    })
    expect(afterMidnight.isCachedToday).toBe(true)
    expect(afterMidnight.record.problem.problemId).toBe('CF1900C')
    expect(afterMidnight.message).toContain('2026-12-18 20:00 ~ 12-19 20:00 · 当前周期固定')

    const justBeforePush = await service.generateDailyProblemForGroup('group-cycle', {
      nowMs: Date.parse('2026-12-19T19:59:59+08:00'),
    })
    expect(justBeforePush.isCachedToday).toBe(true)
    expect(justBeforePush.record.problem.problemId).toBe('CF1900C')

    // Dec 19 20:00:10 (after 20:00:00, BEFORE scheduler's tick runs!) must still defer to pending push
    const pendingPushRead = await service.generateDailyProblemForGroup('group-cycle', {
      nowMs: Date.parse('2026-12-19T20:00:10+08:00'),
    })
    expect(pendingPushRead.isCachedToday).toBe(true)
    expect(pendingPushRead.record.problem.problemId).toBe('CF1900C')
    expect(service.store.getDailyHistory('group-cycle')).toHaveLength(1)

    // Dec 19 20:00:30 -> Scheduled push #2 fires and transitions current daily problem to fresh Problem B!
    const t2 = await service.scheduler.tick(Date.parse('2026-12-19T20:00:30+08:00'))
    expect(t2.dailyProblemsSent).toBe(1)
    const probB = service.store.getLatestDailyProblem('group-cycle')!
    expect(probB.problem.problemId).toBe('CF1901D')
    expect(probB.cycleKey).toBe('2026-12-19@20:00')
    expect(service.store.getDailyHistory('group-cycle')).toHaveLength(2)

    // Dec 19 20:01 -> Interactive query now returns Problem B
    const afterPush2 = await service.generateDailyProblemForGroup('group-cycle', {
      nowMs: Date.parse('2026-12-19T20:01:00+08:00'),
    })
    expect(afterPush2.isCachedToday).toBe(true)
    expect(afterPush2.record.problem.problemId).toBe('CF1901D')

    // Dec 20 14:00 (before Dec 20 20:00 push) -> Admin reroll replaces CURRENT cycle [Dec 19 20:00, Dec 20 20:00)
    // WITHOUT stealing or blocking Dec 20's 20:00 scheduled push!
    const rerolled = await service.generateDailyProblemForGroup('group-cycle', {
      forceRegenerate: true,
      nowMs: Date.parse('2026-12-20T14:00:00+08:00'),
    })
    expect(rerolled.isCachedToday).toBe(false)
    expect(rerolled.record.problem.problemId).toBe('CF1902E')
    expect(rerolled.record.cycleKey).toBe('2026-12-19@20:00')
    expect(rerolled.record.nextPushAtMs).toBe(Date.parse('2026-12-20T20:00:00+08:00'))
    expect(service.store.getDailyHistory('group-cycle')).toHaveLength(2)

    // Dec 20 20:00 -> Scheduled push #3 STILL fires cleanly and advances to a new problem!
    const t3 = await service.scheduler.tick(Date.parse('2026-12-20T20:00:00+08:00'))
    expect(t3.dailyProblemsSent).toBe(1)
    const probC = service.store.getLatestDailyProblem('group-cycle')!
    expect(probC.problem.problemId).not.toBe('CF1902E')
    expect(probC.problem.problemId).not.toBe('CF1900C')
    expect(probC.cycleKey).toBe('2026-12-20@20:00')
    expect(service.store.getDailyHistory('group-cycle')).toHaveLength(3)

    // Missed scheduled push recovery: skip Dec 21 20:00~20:30, then query at Dec 21 21:00 (past grace window)
    const missedRecovery = await service.generateDailyProblemForGroup('group-cycle', {
      nowMs: Date.parse('2026-12-21T21:00:00+08:00'),
    })
    expect(missedRecovery.isCachedToday).toBe(false)
    expect(missedRecovery.record.cycleKey).toBe('2026-12-21@20:00')
    expect(missedRecovery.record.nextPushAtMs).toBe(Date.parse('2026-12-22T20:00:00+08:00'))

    // Persisted cycle metadata (`cycleKey`, `cycleStartAtMs`, `nextPushAtMs`, `lastPushedCycleKey`) survives reload
    await service.dispose()
    const reloadHarness = createMockContext({ storageDir: dataDir })
    const reloaded = apply(reloadHarness.ctx, {}, { dataDir })
    await reloaded.waitUntilReady()
    const reloadedGroup = reloaded.store.getGroup('group-cycle')
    expect(reloadedGroup?.dailyProblem.lastPushedCycleKey).toBe('2026-12-20@20:00')
    const reloadedActive = reloaded.store.getCurrentDailyProblem('group-cycle', {
      nowMs: Date.parse('2026-12-22T10:00:00+08:00'),
    })
    expect(reloadedActive?.cycleKey).toBe('2026-12-21@20:00')
    expect(reloadedActive?.nextPushAtMs).toBe(Date.parse('2026-12-22T20:00:00+08:00'))

    await reloaded.dispose()
    reloadHarness.disposeAll()
    harness.disposeAll()
  })

  it('handles pre-first-push queries, disabled-schedule pushTime rollover, pushTime edits, midnight wrap-around, and legacy records', async () => {
    const dataDir = makeTempDir()
    const harness = createMockContext({
      storageDir: dataDir,
      httpRules: [
        {
          match: 'codeforces.com/api/problemset.problems',
          handler: () =>
            createJsonResponse({
              status: 'OK',
              result: {
                problems: [
                  { contestId: 1900, index: 'C', name: "Anji's Binary Tree", rating: 1500, tags: ['dp'] },
                  { contestId: 1901, index: 'D', name: 'Yet Another Monster Fight', rating: 1600, tags: ['dp'] },
                  { contestId: 1902, index: 'E', name: 'Collapsing Strings', rating: 1700, tags: ['dp'] },
                ],
                problemStatistics: [
                  { contestId: 1900, index: 'C', solvedCount: 15000 },
                  { contestId: 1901, index: 'D', solvedCount: 12000 },
                  { contestId: 1902, index: 'E', solvedCount: 9000 },
                ],
              },
            }),
        },
      ],
    })

    const service = apply(harness.ctx, {}, { dataDir, rng: () => 0 })
    await service.waitUntilReady()

    // 1. Brand-new group querying BEFORE its first scheduled push does NOT spoil the upcoming push
    await service.updateGroupConfig('group-fresh', {
      dailyProblem: {
        enabled: true,
        pushTime: '20:00',
        mode: 'oj-search',
        source: 'codeforces',
        tags: ['dp'],
        ratingMin: 1400,
        ratingMax: 1900,
        includeBrief: false,
      },
    })
    const earlyFirst = await service.generateDailyProblemForGroup('group-fresh', {
      nowMs: Date.parse('2026-12-19T14:00:00+08:00'),
    })
    expect(earlyFirst.isCachedToday).toBe(false)
    expect(earlyFirst.record.cycleKey).toBe('2026-12-18@20:00')
    expect(earlyFirst.record.nextPushAtMs).toBe(Date.parse('2026-12-19T20:00:00+08:00'))
    const earlyRepeat = await service.generateDailyProblemForGroup('group-fresh', {
      nowMs: Date.parse('2026-12-19T18:00:00+08:00'),
    })
    expect(earlyRepeat.isCachedToday).toBe(true)
    expect(earlyRepeat.record.problem.problemId).toBe(earlyFirst.record.problem.problemId)
    // At 20:00, scheduled push rolls over to [Dec 19 20:00, Dec 20 20:00) and pushes a DIFFERENT problem!
    const tFresh = await service.scheduler.tick(Date.parse('2026-12-19T20:00:00+08:00'))
    expect(tFresh.dailyProblemsSent).toBe(1)
    const freshPushed = service.store.getLatestDailyProblem('group-fresh')!
    expect(freshPushed.cycleKey).toBe('2026-12-19@20:00')
    expect(freshPushed.problem.problemId).not.toBe(earlyFirst.record.problem.problemId)
    await service.updateGroupConfig('group-fresh', { dailyProblem: { enabled: false } })

    // 2. Scheduled push disabled (`enabled: false`): still rolls over at `pushTime` instead of midnight
    await service.updateGroupConfig('group-manual', {
      dailyProblem: {
        enabled: false,
        pushTime: '09:00',
        mode: 'oj-search',
        source: 'codeforces',
        tags: ['dp'],
        ratingMin: 1400,
        ratingMax: 1900,
        includeBrief: false,
      },
    })
    const m1 = await service.generateDailyProblemForGroup('group-manual', {
      nowMs: Date.parse('2026-12-18T14:00:00+08:00'),
    })
    const m2 = await service.generateDailyProblemForGroup('group-manual', {
      nowMs: Date.parse('2026-12-19T08:30:00+08:00'),
    })
    expect(m2.isCachedToday).toBe(true)
    expect(m2.record.problem.problemId).toBe(m1.record.problem.problemId)
    const m3 = await service.generateDailyProblemForGroup('group-manual', {
      nowMs: Date.parse('2026-12-19T09:05:00+08:00'),
    })
    expect(m3.isCachedToday).toBe(false)
    expect(m3.record.cycleKey).toBe('2026-12-19@09:00')
    expect(m3.record.problem.problemId).not.toBe(m1.record.problem.problemId)

    // 3. Changing pushTime after a push realigns the active record's nextPushAtMs cleanly
    await service.updateGroupConfig('group-realign', {
      dailyProblem: {
        enabled: true,
        pushTime: '09:00',
        mode: 'oj-search',
        source: 'codeforces',
        tags: ['dp'],
        ratingMin: 1400,
        ratingMax: 1900,
        includeBrief: false,
      },
    })
    const tr1 = await service.scheduler.tick(Date.parse('2026-12-19T09:00:00+08:00'))
    expect(tr1.dailyProblemsSent).toBe(1)
    const morningProb = service.store.getLatestDailyProblem('group-realign')!
    expect(morningProb.problem.problemId).toBe('CF1900C')

    // At Dec 19 14:00, admin moves pushTime from 09:00 -> 20:00
    await service.updateGroupConfig(
      'group-realign',
      { dailyProblem: { pushTime: '20:00' } },
      { nowMs: Date.parse('2026-12-19T14:00:00+08:00') },
    )
    // Dec 19 15:00 & Dec 20 10:00 (before new Dec 20 20:00 push) both keep morningProb
    const realignCheck1 = await service.generateDailyProblemForGroup('group-realign', {
      nowMs: Date.parse('2026-12-19T15:00:00+08:00'),
    })
    expect(realignCheck1.isCachedToday).toBe(true)
    expect(realignCheck1.record.problem.problemId).toBe('CF1900C')

    // Dec 19 20:00 does NOT double-push on the same day
    const trSameDay = await service.scheduler.tick(Date.parse('2026-12-19T20:00:00+08:00'))
    expect(trSameDay.dailyProblemsSent).toBe(0)

    const realignCheck2 = await service.generateDailyProblemForGroup('group-realign', {
      nowMs: Date.parse('2026-12-20T10:00:00+08:00'),
    })
    expect(realignCheck2.isCachedToday).toBe(true)
    expect(realignCheck2.record.problem.problemId).toBe('CF1900C')

    // Dec 20 20:00 pushes the next problem cleanly
    const trNextDay = await service.scheduler.tick(Date.parse('2026-12-20T20:00:00+08:00'))
    expect(trNextDay.dailyProblemsSent).toBe(1)
    expect(service.store.getLatestDailyProblem('group-realign')?.problem.problemId).toBe('CF1901D')
    await service.updateGroupConfig('group-realign', { dailyProblem: { enabled: false } })

    // 4. Late-night 23:50 pushTime grace window wraps safely across midnight
    await service.updateGroupConfig('group-midnight', {
      dailyProblem: {
        enabled: true,
        pushTime: '23:50',
        mode: 'oj-search',
        source: 'codeforces',
        tags: ['dp'],
        ratingMin: 1400,
        ratingMax: 1900,
        includeBrief: false,
      },
    })
    const tmCatchup = await service.scheduler.tick(Date.parse('2026-12-19T00:05:00+08:00'))
    expect(tmCatchup.dailyProblemsSent).toBe(1)
    const lateProb = service.store.getLatestDailyProblem('group-midnight')!
    expect(lateProb.cycleKey).toBe('2026-12-18@23:50')
    expect(lateProb.nextPushAtMs).toBe(Date.parse('2026-12-19T23:50:00+08:00'))

    // Next night at 23:50 pushes a fresh cycle!
    const tmNext = await service.scheduler.tick(Date.parse('2026-12-19T23:50:00+08:00'))
    expect(tmNext.dailyProblemsSent).toBe(1)
    expect(service.store.getLatestDailyProblem('group-midnight')?.cycleKey).toBe('2026-12-19@23:50')

    // 5. Legacy v0.1.1 daily-history record (missing cycleKey/cycleStartAtMs/nextPushAtMs) works seamlessly
    await service.updateGroupConfig('group-legacy', {
      dailyProblem: { enabled: true, pushTime: '20:00', source: 'codeforces', tags: ['dp'], includeBrief: false },
    })
    await service.store.recordDailyProblem('group-legacy', {
      dateKey: '2026-12-18',
      pushedAtMs: Date.parse('2026-12-18T20:00:15+08:00'),
      mode: 'oj-search',
      problem: {
        key: 'codeforces:1900c',
        platform: 'codeforces',
        problemId: 'CF1900C',
        title: "Anji's Binary Tree",
        url: 'https://codeforces.com/problemset/problem/1900/C',
        tags: ['dp'],
      },
    })
    const legacyActive = service.store.getCurrentDailyProblem('group-legacy', {
      nowMs: Date.parse('2026-12-19T10:00:00+08:00'),
    })
    expect(legacyActive?.problem.problemId).toBe('CF1900C')
    const legacyExpired = service.store.getCurrentDailyProblem('group-legacy', {
      nowMs: Date.parse('2026-12-19T20:00:00+08:00'),
      deferToPendingScheduledPush: false,
    })
    expect(legacyExpired).toBeUndefined()

    await service.dispose()
    harness.disposeAll()
  })
})
