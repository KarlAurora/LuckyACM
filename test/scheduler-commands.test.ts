import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@luckylillia-dev/plugin-sdk'
import { afterEach, describe, expect, it } from 'vitest'
import * as acmPlugin from '../src/index.js'
import { apply, WEBUI_API_PREFIX } from '../src/index.js'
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

    const fork = root.plugin(acmPlugin as any, validatedConfig)
    await new Promise((r) => setTimeout(r, 10))

    expect((root as any).acm).toBeDefined()
    expect((root as any).acm.ai.hasLlbotAi).toBe(true)
    expect(harness.commands.has('今日比赛')).toBe(true)
    expect(harness.commands.has('查榜')).toBe(true)
    expect(harness.commands.has('每日一题')).toBe(true)
    expect(harness.commands.has('配置每日一题')).toBe(true)
    expect(harness.commands.has('选题')).toBe(true)
    expect(harness.commands.has('交做法')).toBe(true)
    expect(harness.webuiRoutes.has(WEBUI_API_PREFIX)).toBe(true)

    await fork.dispose()
    expect(harness.commands.has('今日比赛')).toBe(false)
    expect(harness.webuiRoutes.has(WEBUI_API_PREFIX)).toBe(false)
  })
})
