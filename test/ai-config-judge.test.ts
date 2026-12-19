import { describe, expect, it } from 'vitest'
import { AcmAiClient } from '../src/ai/client.js'
import {
  isLikelyNaturalLanguageConfigIntent,
  parseNaturalLanguageConfig,
} from '../src/ai/config-parser.js'
import {
  formatJudgeResultMessage,
  generateProgressiveHint,
  judgeSolutionApproach,
} from '../src/ai/solution-judge.js'
import { normalizeConfig } from '../src/config.js'
import { OjProblemService } from '../src/problems/fetcher.js'
import { AcmStateStore } from '../src/state/store.js'
import type { OjProblem } from '../src/types.js'
import { AcmHttpClient } from '../src/utils/http.js'
import { createJsonResponse, createMockContext } from './helpers/mock-context.js'

const SAMPLE_PROBLEM: OjProblem = {
  key: 'codeforces:1a',
  platform: 'codeforces',
  problemId: 'CF1A',
  title: 'Theatre Square',
  url: 'https://codeforces.com/problemset/problem/1/A',
  rating: 1000,
  tags: ['math'],
  statement: {
    title: 'Theatre Square',
    timeLimit: '1s',
    memoryLimit: '256 MB',
    description: '用 a x a 的正方形石板铺满 n x m 的矩形广场，求最少石板数。',
    inputFormat: '三个正整数 n, m, a (1 <= n, m, a <= 10^9)。',
    outputFormat: '输出最少石板数。',
    samples: [{ input: '6 6 4', output: '4' }],
    sourceLabel: 'Luogu',
  },
}

describe('AI client, NL config parser, and AI solution judge', () => {
  it('detects natural-language ACM config intents without hijacking regular chat', () => {
    expect(isLikelyNaturalLanguageConfigIntent('帮我把每日一题改成每天早上9点推CF 1600分的DP题')).toBe(true)
    expect(isLikelyNaturalLanguageConfigIntent('每日一题隐藏题目标签')).toBe(true)
    expect(isLikelyNaturalLanguageConfigIntent('把每日一题的标签隐藏掉')).toBe(true)
    expect(isLikelyNaturalLanguageConfigIntent('把随机推题的标签隐藏')).toBe(true)
    expect(isLikelyNaturalLanguageConfigIntent('把比赛提醒时间调整到8点半')).toBe(true)
    expect(isLikelyNaturalLanguageConfigIntent('今天晚饭吃什么好呢')).toBe(false)
    expect(isLikelyNaturalLanguageConfigIntent('这道DP题好难啊')).toBe(false)
  })

  it('parses natural-language config requests via ctx.ai and sanitizes values safely', async () => {
    const { ctx } = createMockContext({
      aiChat: async () => ({
        text: '```json\n' +
          JSON.stringify({
            needsClarification: false,
            summary: '切换为 AI 自主出题，每天 20:00 推送区域赛思维题',
            patch: {
              dailyProblem: {
                enabled: true,
                pushTime: '20:00',
                mode: 'ai-generate',
                aiRequirement: '适合区域赛铜牌到银牌的思维构造题，不要太模板',
                ratingMin: 1600,
                ratingMax: 2000,
              },
              contestReminder: {
                enabled: true,
                platforms: ['codeforces', 'atcoder', 'invalid_platform'],
                preAlertMinutes: 25,
              },
            },
            warnings: [],
          }) +
          '\n```',
        ai: 'agy-cli',
        model: 'gemini-2.5-pro',
      }),
    })

    const cfg = normalizeConfig()
    const http = new AcmHttpClient(ctx.http, () => cfg.http)
    const aiClient = new AcmAiClient(http, () => cfg.ai)
    aiClient.attachAiProvider((ctx as any).ai)
    const store = new AcmStateStore(() => cfg)
    const group = store.getOrCreateGroup('888888')

    const parsed = await parseNaturalLanguageConfig(
      aiClient,
      '改成让AI每天晚上8点挑一道区域赛铜牌思维构造题，比赛提醒只要CF和AtCoder提前25分钟提醒',
      group,
    )

    expect(parsed.needsClarification).toBe(false)
    expect(parsed.patch.dailyProblem?.mode).toBe('ai-generate')
    expect(parsed.patch.dailyProblem?.pushTime).toBe('20:00')
    // Unknown platform stripped
    expect(parsed.patch.contestReminder?.platforms).toEqual(['codeforces', 'atcoder'])

    const { group: updated, changes } = await store.patchGroup('888888', parsed.patch)
    expect(updated.dailyProblem.enabled).toBe(true)
    expect(updated.dailyProblem.mode).toBe('ai-generate')
    expect(updated.contestReminder.preAlertMinutes).toBe(25)
    expect(changes.length).toBeGreaterThan(3)

    // Supports setting and clearing per-group dailyProblem.hideTags override
    const hidePatch = await store.patchGroup('888888', { dailyProblem: { hideTags: true } })
    expect(hidePatch.group.dailyProblem.hideTags).toBe(true)
    expect(hidePatch.changes.some((c) => c.includes('隐藏'))).toBe(true)

    const showPatch = await store.patchGroup('888888', { dailyProblem: { hideTags: false } })
    expect(showPatch.group.dailyProblem.hideTags).toBe(false)
    expect(showPatch.changes.some((c) => c.includes('显示'))).toBe(true)

    const inheritPatch = await store.patchGroup('888888', { dailyProblem: { hideTags: null } })
    expect(inheritPatch.group.dailyProblem.hideTags).toBeUndefined()
    expect(inheritPatch.changes.some((c) => c.includes('跟随全局'))).toBe(true)

    const noopInherit = await store.patchGroup('888888', { dailyProblem: { hideTags: null } })
    expect(noopInherit.changes).toHaveLength(0)
  })

  it('falls back to loopback OpenAI bridge without requiring an API key', async () => {
    const { ctx } = createMockContext({
      httpRules: [
        {
          match: '127.0.0.1:8789/v1/chat/completions',
          handler: () =>
            createJsonResponse({
              model: 'local-gemini',
              choices: [{ message: { content: 'OK from local bridge' } }],
            }),
        },
      ],
    })
    const cfg = normalizeConfig({
      ai: {
        providerSource: 'openai',
        aiModel: { ai: '', model: '' },
        apiBaseUrl: 'http://127.0.0.1:8789/v1',
        apiKey: '',
        model: '',
        temperature: 0.2,
        maxTokens: 512,
        timeoutMs: 10000,
      },
    })
    const aiClient = new AcmAiClient(new AcmHttpClient(ctx.http, () => cfg.http), () => cfg.ai)
    expect(aiClient.getStatus().isReady).toBe(true)
    const res = await aiClient.complete([{ role: 'user', content: 'ping' }])
    expect(res.text).toBe('OK from local bridge')
    expect(res.backendLabel).toBe('openai:local-gemini')
  })

  it('judges member solution approaches with structured AC / WA / PARTIAL verdicts and generates hints', async () => {
    let callCount = 0
    const { ctx } = createMockContext({
      aiChat: async (messages) => {
        callCount++
        const userMsg = Array.isArray(messages) ? messages[messages.length - 1]?.content ?? '' : String(messages)
        if (userMsg.includes('Level 1')) {
          return {
            text: '可以把长和宽两个方向分开独立考虑，各自至少需要铺多少块？',
            ai: 'agy-cli',
            model: 'gemini-2.5-pro',
          }
        }
        if (userMsg.includes('int 溢出') || userMsg.includes('long long')) {
          return {
            text: JSON.stringify({
              verdict: 'AC',
              score: 98,
              timeComplexity: 'O(1)',
              spaceComplexity: 'O(1)',
              summary: '思路完全正确，使用向上取整并注意 64 位整数防溢出。',
              strengths: ['将二维独立拆分为两维向上取整', '注意到 10^18 级别结果需使用 64 位整型'],
              issues: [],
              counterexample: '',
              hint: '',
            }),
            ai: 'agy-cli',
            model: 'gemini-2.5-pro',
          }
        }
        return {
          text: JSON.stringify({
            verdict: 'WA',
            score: 30,
            timeComplexity: 'O(1)',
            spaceComplexity: 'O(1)',
            summary: '直接用总面积除以单块面积会低估所需石板数量。',
            strengths: ['想到 O(1) 数学计算'],
            issues: ['石板不能打碎，必须按长宽分别向上取整'],
            counterexample: 'n=6, m=6, a=4 时面积除法得到 ceil(36/16)=3，但实际需要 2*2=4 块',
            hint: '分别计算沿长度方向和宽度方向最少需要几块石板，再相乘。',
          }),
          ai: 'agy-cli',
          model: 'gemini-2.5-pro',
        }
      },
    })

    const cfg = normalizeConfig()
    const http = new AcmHttpClient(ctx.http, () => cfg.http)
    const problemSvc = new OjProblemService(http, () => cfg)
    const aiClient = new AcmAiClient(http, () => cfg.ai)
    aiClient.attachAiProvider((ctx as any).ai)

    const wa = await judgeSolutionApproach(aiClient, problemSvc, SAMPLE_PROBLEM, '用 ceil(n*m / (a*a)) 算出来就行')
    expect(wa.verdict).toBe('WA')
    expect(wa.counterexample).toContain('n=6, m=6, a=4')
    const waText = formatJudgeResultMessage(SAMPLE_PROBLEM, '小明', wa)
    expect(waText).toContain('❌ WA')
    expect(waText).toContain('参考反例')

    const ac = await judgeSolutionApproach(
      aiClient,
      problemSvc,
      SAMPLE_PROBLEM,
      '长和宽分别向上取整 ((n+a-1)/a) * ((m+a-1)/a)，使用 long long 防止溢出',
    )
    expect(ac.verdict).toBe('AC')
    expect(ac.score).toBe(98)
    expect(ac.statementVerified).toBe(true)

    const hint = await generateProgressiveHint(aiClient, problemSvc, SAMPLE_PROBLEM, 1)
    expect(hint.text).toContain('分开独立考虑')
    expect(callCount).toBe(3)
  })

  it('defaults ai.timeoutMs to 120000ms and handles both native provider timeout and hung signal-ignoring providers', async () => {
    const defaultCfg = normalizeConfig()
    expect(defaultCfg.ai.timeoutMs).toBe(120_000)

    const maxedCfg = normalizeConfig({ ai: { ...defaultCfg.ai, timeoutMs: 999_999 } })
    expect(maxedCfg.ai.timeoutMs).toBe(300_000)

    // Case 1: provider natively rejects with timeout error (e.g., LuckyGemini AgyDriver)
    let seenTimeoutArg: number | undefined
    const nativeTimeoutCtx = createMockContext({
      aiChat: async (_messages, opts) => {
        seenTimeoutArg = opts?.timeout
        const err = Object.assign(new Error('agy-cli timed out before finishing the turn'), {
          kind: 'timeout',
        })
        throw err
      },
    })
    const http1 = new AcmHttpClient(nativeTimeoutCtx.ctx.http, () => defaultCfg.http)
    const warnings: string[] = []
    const client1 = new AcmAiClient(http1, () => defaultCfg.ai, {
      debug() {},
      info() {},
      warn(m) {
        warnings.push(m)
      },
      error() {},
    })
    client1.attachAiProvider((nativeTimeoutCtx.ctx as any).ai)

    await expect(client1.complete([{ role: 'user', content: 'test' }])).rejects.toThrow(
      /LLBot ctx\.ai 请求超时（>120000ms，模型 gemini-2\.5-pro/,
    )
    expect(seenTimeoutArg).toBe(120_000)
    expect(warnings.some((w) => w.includes('model=gemini-2.5-pro') && w.includes('timeout=120000ms'))).toBe(
      true,
    )

    // Case 2: provider hangs and ignores both options.timeout and signal — Promise.race still settles cleanly
    let aborted = false
    const hungCtx = createMockContext({
      aiChat: async (_messages, opts) => {
        opts?.signal?.addEventListener('abort', () => {
          aborted = true
        })
        return new Promise(() => {})
      },
    })
    const http2 = new AcmHttpClient(hungCtx.ctx.http, () => defaultCfg.http)
    const client2 = new AcmAiClient(http2, () => defaultCfg.ai)
    client2.attachAiProvider((hungCtx.ctx as any).ai)

    await expect(
      client2.complete([{ role: 'user', content: 'test' }], { timeoutMs: 30 }),
    ).rejects.toThrow(/LLBot ctx\.ai 请求超时（>30ms/)
    expect(aborted).toBe(true)
  })
})
