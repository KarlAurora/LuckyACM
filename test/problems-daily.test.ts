import { describe, expect, it } from 'vitest'
import { AcmAiClient } from '../src/ai/client.js'
import {
  ProblemSummarizer,
  buildStructuredFallbackSummary,
} from '../src/ai/problem-summarizer.js'
import { normalizeConfig } from '../src/config.js'
import { DailyProblemEngine, resolveRandomPickIntent } from '../src/problems/daily.js'
import {
  OjProblemService,
  normalizeAtCoderDifficulty,
  parseAtCoderStatementHtml,
  parseProblemReference,
} from '../src/problems/fetcher.js'
import { expandToLuoguTagKeywords, isKnownAlgorithmTag, normalizeToCfTag } from '../src/problems/tags.js'
import { AcmHttpClient } from '../src/utils/http.js'
import { createJsonResponse, createMockContext, createTextResponse } from './helpers/mock-context.js'

const SAMPLE_CF_PROBLEMSET = {
  status: 'OK',
  result: {
    problems: [
      { contestId: 1900, index: 'C', name: "Anji's Binary Tree", rating: 1300, tags: ['dfs and similar', 'dp', 'trees'] },
      { contestId: 1915, index: 'F', name: 'Greetings', rating: 1500, tags: ['data structures', 'sortings'] },
      { contestId: 1842, index: 'D', name: 'Tenzing and His Animal Friends', rating: 1900, tags: ['constructive algorithms', 'graphs', 'shortest paths'] },
    ],
    problemStatistics: [
      { contestId: 1900, index: 'C', solvedCount: 18000 },
      { contestId: 1915, index: 'F', solvedCount: 15000 },
      { contestId: 1842, index: 'D', solvedCount: 6200 },
    ],
  },
}

const SAMPLE_LUOGU_CF1842D = {
  status: 200,
  data: {
    problem: {
      pid: 'CF1842D',
      type: 'CF',
      name: 'Tenzing and His Animal Friends',
      difficulty: 5,
      tags: [6],
      totalAccepted: 1200,
      contenu: {
        name: 'Tenzing and His Animal Friends',
        description: '给定一张 n 个点的无向带权图，构造若干集合使总时长最大。',
        formatI: '第一行输入 n 和 m。',
        formatO: '输出最大时长和方案。',
        locale: 'zh-CN',
      },
      samples: [['3 2\n1 2 5\n2 3 3\n', '8 2\n100 5\n110 3\n']],
      limits: { time: [1000], memory: [256000] },
    },
  },
}

describe('Problem references, tags, OJ bank search, and DailyProblemEngine', () => {
  it('parses Codeforces, AtCoder, Luogu, and custom OJ references accurately', () => {
    expect(parseProblemReference('CF1900C')).toEqual({
      platform: 'codeforces',
      contestId: 1900,
      index: 'C',
    })
    expect(parseProblemReference('https://codeforces.com/contest/1842/problem/D')).toEqual({
      platform: 'codeforces',
      contestId: 1842,
      index: 'D',
      isGym: false,
    })
    expect(parseProblemReference('abc300d')).toEqual({
      platform: 'atcoder',
      contestId: 'abc300',
      problemId: 'abc300_d',
    })
    expect(parseProblemReference('https://www.luogu.com.cn/problem/CF1A')).toEqual({
      platform: 'codeforces',
      contestId: 1,
      index: 'A',
    })
    expect(parseProblemReference('P1048')).toEqual({
      platform: 'luogu',
      pid: 'P1048',
    })
    expect(parseProblemReference('https://oj.example.com/problem/42')).toEqual({
      platform: 'custom',
      url: 'https://oj.example.com/problem/42',
    })
  })

  it('normalizes bilingual algorithm tags and AtCoder IRT difficulty', () => {
    expect(normalizeToCfTag('动态规划')).toBe('dp')
    expect(normalizeToCfTag('图论')).toBe('graphs')
    expect(normalizeToCfTag('数据结构')).toBe('data structures')
    expect(expandToLuoguTagKeywords('dp')).toContain('动态规划 dp')
    expect(normalizeAtCoderDifficulty(1600)).toBe(1600)
    expect(normalizeAtCoderDifficulty(0)).toBeGreaterThan(100)
    expect(normalizeAtCoderDifficulty(0)).toBeLessThan(400)
  })

  it('blocks SSRF targets when fetching custom OJ URLs', async () => {
    const { ctx } = createMockContext()
    const cfg = normalizeConfig()
    const svc = new OjProblemService(new AcmHttpClient(ctx.http, () => cfg.http), () => cfg)

    await expect(svc.fetchProblemByRef('http://127.0.0.1:8080/secret')).rejects.toThrow('安全限制')
    await expect(svc.fetchProblemByRef('http://169.254.169.254/latest/meta-data/')).rejects.toThrow('安全限制')
    await expect(svc.fetchProblemByRef('http://[::1]/admin')).rejects.toThrow('安全限制')
  })

  it('parses AtCoder task HTML statements cleanly', () => {
    const html = `
      <html><head><title>A - Sample</title></head><body>
      <p>Time Limit: 2 sec / Memory Limit: 1024 MB</p>
      <div id="task-statement"><span class="lang-en">
        <section><h3>Problem Statement</h3><p>Given N, output N+1.</p></section>
        <section><h3>Input</h3><pre>N</pre></section>
        <section><h3>Output</h3><pre>N+1</pre></section>
        <section><h3>Sample Input 1</h3><pre>5</pre></section>
        <section><h3>Sample Output 1</h3><pre>6</pre></section>
      </span>\n</span></div></body></html>
    `
    const st = parseAtCoderStatementHtml(html)
    expect(st).not.toBeNull()
    expect(st?.timeLimit).toContain('2 sec')
    expect(st?.description).toContain('Given N, output N+1.')
    expect(st?.samples).toEqual([{ input: '5', output: '6' }])
  })

  it('supports both oj-search and ai-generate with AI complete statement summarization', async () => {
    const { ctx } = createMockContext({
      httpRules: [
        { match: 'codeforces.com/api/problemset.problems', handler: () => createJsonResponse(SAMPLE_CF_PROBLEMSET) },
        { match: 'luogu.com.cn/problem/CF1842D', handler: () => createJsonResponse(SAMPLE_LUOGU_CF1842D) },
      ],
      aiChat: async (messages) => {
        const sys = Array.isArray(messages) ? messages[0]?.content ?? '' : ''
        if (sys.includes('题面精简助手')) {
          return {
            text: '给定 n 个点、m 条带权边的无向图，每次选择包含点 1 且不包含点 n 的点集玩耍，要求跨边限制不超过边权，最大化总时长并构造方案。\n数据范围：1 ≤ n ≤ 100，0 ≤ m ≤ n(n-1)/2，边权 ≤ 10^9；时间 1s，空间 256MB。',
            ai: 'agy-cli',
            model: 'gemini-2.5-pro',
          }
        }
        return {
          text: JSON.stringify({
            platform: 'codeforces',
            problemId: 'CF1842D',
            title: 'Tenzing and His Animal Friends',
            url: 'https://codeforces.com/problemset/problem/1842/D',
            rating: 1900,
            tags: ['graphs', 'shortest paths'],
            reason: '非常经典的图论最短路与构造结合题，适合训练区域赛银牌思维。',
            summary: '给定带权限制图，安排动物朋友们玩耍的总时长最大化。',
          }),
          ai: 'agy-cli',
          model: 'gemini-2.5-pro',
        }
      },
    })

    const cfg = normalizeConfig()
    const http = new AcmHttpClient(ctx.http, () => cfg.http)
    const problemSvc = new OjProblemService(http, () => cfg, undefined, () => 0.1)
    const aiClient = new AcmAiClient(http, () => cfg.ai)
    aiClient.attachAiProvider((ctx as any).ai)
    const summarizer = new ProblemSummarizer(aiClient, problemSvc)
    const daily = new DailyProblemEngine(problemSvc, aiClient, summarizer)

    // 1. OJ search mode: Chinese tag "图论" + rating 1500..2000 -> matches CF1842D and summarizes via AI
    const ojRecord = await daily.generateForGroup(
      {
        enabled: true,
        pushTime: '09:00',
        mode: 'oj-search',
        source: 'codeforces',
        tags: ['图论'],
        tagMatchMode: 'any',
        ratingMin: 1500,
        ratingMax: 2000,
        luoguDifficultyMin: 3,
        luoguDifficultyMax: 5,
        aiRequirement: '',
        includeBrief: true,
      },
      [],
      { nowMs: Date.parse('2026-12-18T09:00:00+08:00') },
    )
    expect(ojRecord.mode).toBe('oj-search')
    expect(ojRecord.problem.problemId).toBe('CF1842D')
    expect(ojRecord.summarySource).toBe('ai')
    expect(ojRecord.aiSummary).toContain('数据范围：1 ≤ n ≤ 100')
    expect(daily.formatDailyProblemMessage(ojRecord)).toContain('题意简述（AI 总结）')

    // 2. AI generation mode: calls ctx.ai, verifies CF1842D against live OJ, and reuses cached AI summary
    const aiRecord = await daily.generateForGroup(
      {
        enabled: true,
        pushTime: '09:00',
        mode: 'ai-generate',
        source: 'codeforces',
        tags: ['graphs'],
        tagMatchMode: 'any',
        ratingMin: 1700,
        ratingMax: 2100,
        luoguDifficultyMin: 4,
        luoguDifficultyMax: 6,
        aiRequirement: '一道适合区域赛银牌的图论构造题',
        includeBrief: true,
      },
      [],
      { nowMs: Date.parse('2026-12-18T09:00:00+08:00') },
    )
    expect(aiRecord.mode).toBe('ai-generate')
    expect(aiRecord.verified).toBe(true)
    expect(aiRecord.problem.problemId).toBe('CF1842D')
    expect(aiRecord.aiSummary).toContain('数据范围：1 ≤ n ≤ 100')
    expect(daily.formatDailyProblemMessage(aiRecord)).toContain('AI 定制出题（已核验原题）')
  })

  it('hides both problem tags and filter tags in daily messages when hideTags is enabled, and instructs AI not to spoil tags', async () => {
    let capturedAiUserPrompt = ''
    const { ctx } = createMockContext({
      httpRules: [
        { match: 'codeforces.com/api/problemset.problems', handler: () => createJsonResponse(SAMPLE_CF_PROBLEMSET) },
      ],
      aiChat: async (messages) => {
        capturedAiUserPrompt = Array.isArray(messages) ? messages[messages.length - 1]?.content ?? '' : ''
        return {
          text: JSON.stringify({
            platform: 'codeforces',
            problemId: 'CF1842D',
            title: 'Tenzing and His Animal Friends',
            url: 'https://codeforces.com/problemset/problem/1842/D',
            rating: 1900,
            tags: ['graphs', 'shortest paths'],
            reason: '一道思维与构造结合的经典好题，很适合区域赛训练。',
            summary: '给定带权限制图，最大化总玩耍时长。',
          }),
          ai: 'agy-cli',
          model: 'gemini-2.5-pro',
        }
      },
    })

    const cfg = normalizeConfig()
    const http = new AcmHttpClient(ctx.http, () => cfg.http)
    const problemSvc = new OjProblemService(http, () => cfg, undefined, () => 0.1)
    const aiClient = new AcmAiClient(http, () => cfg.ai)
    aiClient.attachAiProvider((ctx as any).ai)
    const summarizer = new ProblemSummarizer(aiClient, problemSvc)
    const daily = new DailyProblemEngine(problemSvc, aiClient, summarizer)

    const baseGroupDaily = {
      enabled: true,
      pushTime: '09:00',
      mode: 'oj-search' as const,
      source: 'codeforces' as const,
      tags: ['图论'],
      tagMatchMode: 'any' as const,
      ratingMin: 1500,
      ratingMax: 2000,
      luoguDifficultyMin: 3,
      luoguDifficultyMax: 5,
      aiRequirement: '一道经典好题',
      includeBrief: false,
    }

    const ojRecord = await daily.generateForGroup(baseGroupDaily, [], {
      nowMs: Date.parse('2026-12-18T09:00:00+08:00'),
    })

    // Default shows problem tags
    const visibleMsg = daily.formatDailyProblemMessage(ojRecord, baseGroupDaily)
    expect(visibleMsg).toContain('标签：')
    expect(visibleMsg).toContain('graphs')

    // Hiding via options.hideTags omits problem tags
    const hiddenByOption = daily.formatDailyProblemMessage(ojRecord, baseGroupDaily, { hideTags: true })
    expect(hiddenByOption).not.toContain('标签：')
    expect(hiddenByOption).not.toContain('筛选标签：')
    expect(hiddenByOption).not.toContain('shortest paths')
    expect(hiddenByOption).toContain('CF1842D')

    // Hiding via dailyConfig.hideTags also omits fallback filter tags when problem.tags is empty
    const emptyTagRecord = {
      ...ojRecord,
      problem: { ...ojRecord.problem, tags: [] },
    }
    expect(daily.formatDailyProblemMessage(emptyTagRecord, baseGroupDaily)).toContain('筛选标签：图论')
    const hiddenFallback = daily.formatDailyProblemMessage(emptyTagRecord, {
      ...baseGroupDaily,
      hideTags: true,
    })
    expect(hiddenFallback).not.toContain('筛选标签：')
    expect(hiddenFallback).not.toContain('标签：')

    // AI generation receives anti-tag-spoiler guidance when hideTags is true
    await daily.generateForGroup(
      { ...baseGroupDaily, mode: 'ai-generate' },
      [],
      { hideTags: true, nowMs: Date.parse('2026-12-18T09:00:00+08:00') },
    )
    expect(capturedAiUserPrompt).toContain('隐藏题目标签')

    // Random pick (OJ tag search) hides both problem tags and filter tag segment in 条件 when hideTags is enabled
    const ojRandomRecord = await daily.pickRandomProblem({}, baseGroupDaily, { hideTags: true })
    const ojRandomVisible = daily.formatRandomPickMessage(ojRandomRecord, baseGroupDaily)
    expect(ojRandomVisible).toContain('标签 图论')
    expect(ojRandomVisible).toContain('标签：')
    expect(ojRandomVisible).toContain('graphs')

    const ojRandomHidden = daily.formatRandomPickMessage(ojRandomRecord, baseGroupDaily, { hideTags: true })
    expect(ojRandomHidden).toContain('CF1842D')
    expect(ojRandomHidden).toContain('条件：题库 codeforces | 难度 1500~2000')
    expect(ojRandomHidden).not.toContain('标签 图论')
    expect(ojRandomHidden).not.toContain('标签：')
    expect(ojRandomHidden).not.toContain('shortest paths')

    const ojRandomHiddenViaConfig = daily.formatRandomPickMessage(ojRandomRecord, {
      ...baseGroupDaily,
      hideTags: true,
    })
    expect(ojRandomHiddenViaConfig).not.toContain('标签：')
    expect(ojRandomHiddenViaConfig).not.toContain('标签 图论')

    // Random pick (AI natural language) passes anti-tag-spoiler guidance and hides problem tags while keeping NL query
    capturedAiUserPrompt = ''
    const nlRandomRecord = await daily.pickRandomProblem(
      { query: '一道适合区域赛银牌的思维构造题' },
      baseGroupDaily,
      { hideTags: true },
    )
    expect(capturedAiUserPrompt).toContain('隐藏题目标签')
    const nlRandomHidden = daily.formatRandomPickMessage(nlRandomRecord, baseGroupDaily, { hideTags: true })
    expect(nlRandomHidden).toContain('条件：一道适合区域赛银牌的思维构造题')
    expect(nlRandomHidden).not.toContain('标签：')
    expect(nlRandomHidden).not.toContain('shortest paths')
  })

  it('auto-routes random pick between OJ tag search and AI natural-language search and preserves constraints in fallback', async () => {
    expect(isKnownAlgorithmTag('动态规划')).toBe(true)
    expect(isKnownAlgorithmTag('反悔贪心')).toBe(false)

    const defaultDaily = {
      enabled: true,
      pushTime: '09:00',
      mode: 'oj-search' as const,
      source: 'codeforces' as const,
      tags: ['dp'],
      tagMatchMode: 'any' as const,
      ratingMin: 1400,
      ratingMax: 1900,
      luoguDifficultyMin: 3,
      luoguDifficultyMax: 5,
      aiRequirement: 'DP',
      includeBrief: true,
    }

    const tagIntent = resolveRandomPickIntent({ query: 'cf 图论 1600-2000' }, defaultDaily)
    expect(tagIntent.resolvedMode).toBe('oj-tag')
    expect(tagIntent.source).toBe('codeforces')
    expect(tagIntent.tags).toEqual(['图论'])
    expect(tagIntent.ratingMin).toBe(1600)
    expect(tagIntent.ratingMax).toBe(2000)

    const lgIntent = resolveRandomPickIntent({ query: '洛谷 线段树 提高+' }, defaultDaily)
    expect(lgIntent.resolvedMode).toBe('oj-tag')
    expect(lgIntent.source).toBe('luogu')
    expect(lgIntent.luoguDifficultyMin).toBe(5)
    expect(lgIntent.luoguDifficultyMax).toBe(5)

    const nlIntent = resolveRandomPickIntent(
      { query: '一道适合区域赛银牌的反悔贪心结合思维题' },
      defaultDaily,
    )
    expect(nlIntent.resolvedMode).toBe('ai-nl')

    // Fallback summary preserves data constraints and limits instead of chopping at 220 chars
    const fallback = buildStructuredFallbackSummary({
      key: 'codeforces:999z',
      platform: 'codeforces',
      problemId: 'CF999Z',
      title: 'Long Problem',
      url: 'https://codeforces.com/problemset/problem/999/Z',
      tags: [],
      statement: {
        title: 'Long Problem',
        timeLimit: '2s',
        memoryLimit: '512 MB',
        description: '给定一个长度为 n 的数组，支持单点修改与区间查询，输出答案对 998244353 取模的结果。',
        inputFormat: '第一行输入两个整数 n, q (1 <= n, q <= 2*10^5)。',
        samples: [],
        hint: '保证所有测试点的 ∑n <= 5*10^5。',
        sourceLabel: 'Luogu',
      },
    })
    expect(fallback).toContain('1 <= n, q <= 2*10^5')
    expect(fallback).toContain('∑n <= 5*10^5')
    expect(fallback).toContain('时间 2s | 空间 512 MB')
  })

  it('searches Luogu problems using dynamically resolved Chinese tag IDs', async () => {
    const { ctx } = createMockContext({
      httpRules: [
        {
          match: 'luogu.com.cn/_lfe/tags',
          handler: () => createJsonResponse({ tags: [{ id: 3, name: '动态规划 DP' }, { id: 6, name: '图论' }] }),
        },
        {
          match: 'luogu.com.cn/problem/list',
          handler: (url) => {
            expect(url).toContain('tag=3')
            return createJsonResponse({
              data: {
                problems: {
                  count: 2,
                  perPage: 50,
                  result: [
                    { pid: 'P1048', name: '采药', difficulty: 2, tags: [3], totalAccepted: 300000 },
                    { pid: 'P1049', name: '装箱问题', difficulty: 2, tags: [3], totalAccepted: 120000 },
                  ],
                },
              },
            })
          },
        },
      ],
    })
    const cfg = normalizeConfig()
    const svc = new OjProblemService(new AcmHttpClient(ctx.http, () => cfg.http), () => cfg, undefined, () => 0.9)
    const picked = await svc.searchRandomProblem({
      source: 'luogu',
      tags: ['动态规划'],
      tagMatchMode: 'any',
      ratingMin: 1200,
      ratingMax: 1800,
      luoguDifficultyMin: 2,
      luoguDifficultyMax: 2,
      excludeKeys: ['luogu:p1049'],
    })
    expect(picked?.problemId).toBe('P1048')
    expect(picked?.tags).toContain('动态规划 DP')
  })

  it('parses AtCoder fallback statement cleanly when HTML returns 404', async () => {
    const { ctx } = createMockContext({
      httpRules: [
        { match: 'kenkoooo.com/atcoder/resources/problems.json', handler: () => createJsonResponse([{ id: 'abc300_a', contest_id: 'abc300', title: 'A - N-choice question' }]) },
        { match: 'kenkoooo.com/atcoder/resources/problem-models.json', handler: () => createJsonResponse({ abc300_a: { difficulty: 100 } }) },
        { match: 'atcoder.jp/contests/abc300/tasks/abc300_a', handler: () => createTextResponse('not found', 404) },
        {
          match: 'luogu.com.cn/problem/AT_abc300_a',
          handler: () =>
            createJsonResponse({
              data: {
                problem: {
                  pid: 'AT_abc300_a',
                  name: '[ABC300A] N-choice question',
                  contenu: { description: '找出等于 A+B 的选项编号。', locale: 'zh-CN' },
                  samples: [['3 125 175\n200 300 400\n', '2\n']],
                  limits: { time: [2000], memory: [1024000] },
                },
              },
            }),
        },
      ],
    })
    const cfg = normalizeConfig()
    const svc = new OjProblemService(new AcmHttpClient(ctx.http, () => cfg.http), () => cfg)
    const prob = await svc.fetchProblemByRef('abc300_a')
    expect(prob.platform).toBe('atcoder')
    expect(prob.statement?.description).toContain('A+B')
  })
})
