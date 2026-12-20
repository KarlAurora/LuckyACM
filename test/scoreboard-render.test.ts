import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeConfig } from '../src/config.js'
import { apply, WEBUI_API_PREFIX } from '../src/index.js'
import {
  findSystemBrowserExecutable,
  ScoreboardImageRenderer,
} from '../src/scoreboard/renderer.js'
import { ScoreboardService } from '../src/scoreboard/service.js'
import { renderScoreboardHtml } from '../src/scoreboard/template.js'
import {
  computeCcpcRevealThreshold,
  computeXcpcioBoardSnapshot,
  orderTeamHiddenProblemsCcpc,
  pickContrastingTextColor,
  resolveScoreboardViewMeta,
  sanitizeCssColor,
} from '../src/scoreboard/xcpcio.js'
import type { LLBotPuppeteerService, XcpcioContestSummary } from '../src/types.js'
import { AcmHttpClient } from '../src/utils/http.js'
import { createJsonResponse, createMockContext } from './helpers/mock-context.js'

const VALID_TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

const START_SEC = Math.floor(Date.parse('2026-10-18T09:00:00+08:00') / 1000)
const END_SEC = START_SEC + 5 * 3600
const MID_LIVE_MS = (START_SEC + 2 * 3600) * 1000
const FROZEN_LIVE_MS = (END_SEC - 30 * 60) * 1000
const FINISHED_MS = (END_SEC + 3600) * 1000

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lucky-acm-board-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeCcpcSummary(status: 'running' | 'finished' = 'running'): XcpcioContestSummary {
  return {
    key: 'ccpc/12th/changchun',
    path: 'ccpc/12th/changchun',
    boardLink: '/ccpc/12th/changchun',
    boardUrl: 'https://board.xcpcio.com/ccpc/12th/changchun',
    dataBaseUrl: 'https://board-data.xcpcio.com/data/ccpc/12th/changchun/',
    name: '第 12 届 CCPC 长春站 - 正式赛',
    category: 'ccpc',
    startTimeSec: START_SEC,
    endTimeSec: END_SEC,
    frozenTimeSec: 3600,
    status,
  }
}

describe('ICPC & CCPC new-format engine, HTML template, and PNG renderer', () => {
  it('calculates exact CCPC 12th accumulate_in_seconds_and_finally_to_the_minute penalty vs ICPC in_minutes', () => {
    // Two problems solved at 1m40s (100s) and 2m40s (160s):
    // - ICPC in_minutes: floor(100/60) + floor(160/60) = 1 + 2 = 3 min
    // - CCPC accumulate_in_seconds_and_finally_to_the_minute: floor((100 + 160) / 60) = floor(260 / 60) = 4 min!
    // - in_seconds: 260s (4 min 20s)
    const teams = [{ id: 'T1', name: '精准罚时队', organization: '吉林大学', group: ['official'] }]
    const runs = [
      { team_id: 'T1', problem_id: '0', timestamp: 100_000, status: 'ACCEPTED' },
      { team_id: 'T1', problem_id: '1', timestamp: 160_000, status: 'ACCEPTED' },
    ]
    const baseCfg = {
      contest_name: 'Penalty Mode Test',
      start_time: START_SEC * 1000,
      end_time: END_SEC * 1000,
      frozen_time: 3600,
      penalty: 1200,
      problems: [
        { id: '0', label: 'A', balloon_color: { background_color: '#000000', color: '#000000' } },
        { id: '1', label: 'B', balloon_color: { background_color: 'yellow;background:url(evil)', color: '#000' } },
      ],
      medal: 'ccpc',
    }

    const icpcSnap = computeXcpcioBoardSnapshot(
      makeCcpcSummary('finished'),
      { ...baseCfg, options: { calculation_of_penalty: 'in_minutes', submission_timestamp_unit: 'millisecond' } },
      teams,
      runs,
      undefined,
      FINISHED_MS,
    )
    expect(icpcSnap.standings[0].penaltyMin).toBe(3)
    expect(icpcSnap.problems[0].balloonBg).toBe('#000000')
    expect(icpcSnap.problems[0].balloonFg).toBe('#ffffff') // Auto-contrasted from black!
    expect(icpcSnap.problems[1].balloonBg).toBeUndefined() // Malicious CSS color rejected!

    const ccpcSnap = computeXcpcioBoardSnapshot(
      makeCcpcSummary('finished'),
      {
        ...baseCfg,
        options: {
          calculation_of_penalty: 'accumulate_in_seconds_and_finally_to_the_minute',
          submission_timestamp_unit: 'millisecond',
        },
      },
      teams,
      runs,
      undefined,
      FINISHED_MS,
    )
    expect(ccpcSnap.penaltyMode).toBe('accumulate_in_seconds_and_finally_to_the_minute')
    expect(ccpcSnap.standings[0].penaltyMin).toBe(4)
    expect(ccpcSnap.standings[0].penaltySec).toBe(240)
    expect(ccpcSnap.medalThresholds).toEqual({ gold: 1, silver: 0, bronze: 0 })
    expect(ccpcSnap.standings[0].medal).toBe('gold')

    const secSnap = computeXcpcioBoardSnapshot(
      makeCcpcSummary('finished'),
      { ...baseCfg, options: { calculation_of_penalty: 'in_seconds', submission_timestamp_unit: 'millisecond' } },
      teams,
      runs,
      undefined,
      FINISHED_MS,
    )
    expect(secSnap.standings[0].penaltySec).toBe(260)
    expect(secSnap.standings[0].penaltyMin).toBe(4)

    expect(sanitizeCssColor('#ff00aa')).toBe('#ff00aa')
    expect(sanitizeCssColor('lime')).toBe('lime')
    expect(sanitizeCssColor('red; position:fixed')).toBeUndefined()
    expect(pickContrastingTextColor('#000000')).toBe('#ffffff')
    expect(pickContrastingTextColor('#ffff00')).toBe('#0f172a')
  })

  it('implements CCPC new-format reveal threshold, top bar sorting, Rule 3 per-team hidden ordering, and Rule 8 freeze fallback', () => {
    // Threshold formula: max(1, min(floor(N * 0.2), 50))
    expect(computeCcpcRevealThreshold(0)).toBe(1)
    expect(computeCcpcRevealThreshold(3)).toBe(1)
    expect(computeCcpcRevealThreshold(20)).toBe(4)
    expect(computeCcpcRevealThreshold(150)).toBe(30)
    expect(computeCcpcRevealThreshold(250)).toBe(50)
    expect(computeCcpcRevealThreshold(2000)).toBe(50)

    // 15 teams -> reveal threshold = floor(15 * 0.2) = 3 teams
    // Problem C (idx 2): 4 teams AC -> REVEALED
    // Problem A (idx 0): 3 teams AC -> REVEALED
    // Problem B (idx 1): 1 team AC (T1 at 40m) -> HIDDEN
    // Problem D (idx 3): 1 team AC (T1 at 25m) -> HIDDEN
    // Problem E (idx 4): 0 AC, T1 WA at 50m -> HIDDEN
    // Problem F (idx 5): 0 AC, T1 WA at 30m -> HIDDEN
    const teams = Array.from({ length: 15 }, (_, idx) => ({
      id: `T${idx + 1}`,
      name: `Team ${idx + 1}`,
      organization: `School ${idx + 1}`,
      group: idx === 14 ? ['unofficial'] : ['official'],
    }))
    const config = {
      contest_name: '第 12 届 CCPC 长春站 - 正式赛',
      start_time: START_SEC * 1000,
      end_time: END_SEC * 1000,
      frozen_time: 3600,
      penalty: 1200,
      logo: { preset: 'CCPC' },
      problems: [
        { id: '0', label: 'A', balloon_color: { background_color: 'lime' } },
        { id: '1', label: 'B', balloon_color: { background_color: 'purple' } },
        { id: '2', label: 'C', balloon_color: { background_color: 'orange' } },
        { id: '3', label: 'D', balloon_color: { background_color: 'cyan' } },
        { id: '4', label: 'E', balloon_color: { background_color: 'red' } },
        { id: '5', label: 'F', balloon_color: { background_color: 'pink' } },
      ],
      options: {
        calculation_of_penalty: 'accumulate_in_seconds_and_finally_to_the_minute',
        submission_timestamp_unit: 'millisecond',
      },
    }
    const runs = [
      // C: 4 AC (T1..T4)
      { team_id: 'T1', problem_id: '2', timestamp: 5 * 60_000, status: 'ACCEPTED' },
      { team_id: 'T2', problem_id: '2', timestamp: 6 * 60_000, status: 'ACCEPTED' },
      { team_id: 'T3', problem_id: '2', timestamp: 7 * 60_000, status: 'ACCEPTED' },
      { team_id: 'T4', problem_id: '2', timestamp: 8 * 60_000, status: 'ACCEPTED' },
      // A: 3 AC (T1..T3)
      { team_id: 'T1', problem_id: '0', timestamp: 10 * 60_000, status: 'ACCEPTED' },
      { team_id: 'T2', problem_id: '0', timestamp: 11 * 60_000, status: 'ACCEPTED' },
      { team_id: 'T3', problem_id: '0', timestamp: 12 * 60_000, status: 'ACCEPTED' },
      // Hidden problems for T1:
      // D solved EARLIER (25m) than B (40m), and F last-submitted EARLIER (30m) than E (50m)
      { team_id: 'T1', problem_id: '3', timestamp: 25 * 60_000, status: 'ACCEPTED' },
      { team_id: 'T1', problem_id: '5', timestamp: 30 * 60_000, status: 'WRONG_ANSWER' },
      { team_id: 'T1', problem_id: '1', timestamp: 40 * 60_000, status: 'ACCEPTED' },
      { team_id: 'T1', problem_id: '4', timestamp: 50 * 60_000, status: 'WRONG_ANSWER' },
      // Post-AC submission on D must be completely ignored (Rule 4)
      { team_id: 'T1', problem_id: '3', timestamp: 90 * 60_000, status: 'WRONG_ANSWER' },
    ]

    // 1. Mid-contest live (un-frozen): auto mode activates CCPC 新赛制!
    const liveSnap = computeXcpcioBoardSnapshot(makeCcpcSummary('running'), config, teams, runs, undefined, MID_LIVE_MS)
    expect(liveSnap.contestSeries).toBe('ccpc')
    expect(liveSnap.ccpcDefaultNewFormat).toBe(true)
    expect(liveSnap.isFrozen).toBe(false)

    const liveView = resolveScoreboardViewMeta(liveSnap, { formatMode: 'auto', revealScope: 'all' })
    expect(liveView.ccpcNewActive).toBe(true)
    expect(liveView.revealThreshold).toBe(3)
    expect(liveView.revealedIndices).toEqual([0, 2]) // A and C in ascending order
    expect(liveView.unrevealedIndices).toEqual([1, 3, 4, 5]) // B, D, E, F hidden
    // Top bar sorted by AC DESC: C(4), A(3), B(1), D(1), E(0), F(0)
    expect(liveView.topBarOrder).toEqual([2, 0, 1, 3, 4, 5])

    // Rule 3 per-team hidden order for T1: D(AC@25m) -> B(AC@40m) -> F(WA@30m) -> E(WA@50m)
    const t1 = liveSnap.standings[0]
    const hiddenOrder = orderTeamHiddenProblemsCcpc(t1, liveView.unrevealedIndices)
    expect(hiddenOrder.map((x) => x.status.label)).toEqual(['D', 'B', 'F', 'E'])
    expect(t1.problems[3].attempts).toBe(1) // Post-AC submission ignored

    // Verify ZERO leakage of unrevealed labels/balloon colors in BOTH HTML and text!
    const queryResult = {
      snapshot: liveSnap,
      matchedTeams: [t1],
      totalMatched: 15,
      keyword: '',
      view: liveView,
    }
    const { html } = renderScoreboardHtml([queryResult])
    expect(html).toContain('CCPC 新赛制 · 动态揭榜')
    expect(html).toContain('顶部题号动态栏')
    expect(html).toContain('未揭示题')
    // Revealed balloon colors appear; hidden balloon colors (purple/cyan/red/pink) MUST NOT appear!
    expect(html).toContain('background:lime')
    expect(html).toContain('background:orange')
    expect(html).not.toContain('background:purple')
    expect(html).not.toContain('background:cyan')
    expect(html).not.toContain('background:red')
    expect(html).not.toContain('background:pink')

    const cfg = normalizeConfig()
    const svc = new ScoreboardService(new AcmHttpClient(createMockContext().ctx.http, () => cfg.http), () => cfg)
    const summaryText = svc.formatTeamProblemSummary(t1, liveView)
    expect(summaryText).toBe('A+★ C+★ ?+★ ?+★ ?-1 ?-1')
    expect(summaryText).not.toMatch(/[BDEF]/)

    // 2. Final-hour freeze (Rule 8): automatically restores full-label classic view!
    const frozenSnap = computeXcpcioBoardSnapshot(makeCcpcSummary('running'), config, teams, runs, undefined, FROZEN_LIVE_MS)
    expect(frozenSnap.isFrozen).toBe(true)
    const frozenView = resolveScoreboardViewMeta(frozenSnap, { formatMode: 'auto' })
    expect(frozenView.ccpcNewActive).toBe(false)
    expect(frozenView.isFrozenClassicFallback).toBe(true)
    expect(frozenView.revealedIndices).toEqual([0, 1, 2, 3, 4, 5])

    // 3. Explicit mode overrides: force ICPC on live CCPC, or force CCPC new on finished contest
    const forcedIcpc = resolveScoreboardViewMeta(liveSnap, { formatMode: 'icpc' })
    expect(forcedIcpc.ccpcNewActive).toBe(false)
    expect(forcedIcpc.effectiveRuleset).toBe('icpc')

    const finishedSnap = computeXcpcioBoardSnapshot(makeCcpcSummary('finished'), config, teams, runs, undefined, FINISHED_MS)
    expect(resolveScoreboardViewMeta(finishedSnap, { formatMode: 'auto' }).ccpcNewActive).toBe(false)
    expect(resolveScoreboardViewMeta(finishedSnap, { formatMode: 'ccpc-new' }).ccpcNewActive).toBe(true)
  })

  it('escapes untrusted HTML content and enforces strict air-gapped CSP', () => {
    const snap = computeXcpcioBoardSnapshot(
      makeCcpcSummary('finished'),
      {
        contest_name: '<script>alert("xss")</script>赛场',
        start_time: START_SEC * 1000,
        end_time: END_SEC * 1000,
        problems: [{ id: '0', label: 'A', balloon_color: { background_color: 'red;background:url(http://evil)' } }],
      },
      [{ id: '1', name: '<img src=x onerror=alert(1)>', organization: '<b>Uni</b>', members: ['"Alice"'] }],
      [{ team_id: '1', problem_id: '0', timestamp: 60, status: 'ACCEPTED' }],
      undefined,
      FINISHED_MS,
    )
    const view = resolveScoreboardViewMeta(snap, { formatMode: 'icpc' })
    const { html } = renderScoreboardHtml([
      { snapshot: snap, matchedTeams: snap.standings, totalMatched: 1, keyword: '<svg/onload=1>', view },
    ])
    expect(html).toContain("Content-Security-Policy")
    expect(html).toContain("default-src 'none'; style-src 'unsafe-inline'; img-src data:;")
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<svg/onload')
    expect(html).not.toContain('url(http://evil)')
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;')
  })

  it('returns h.image from 外榜/查榜 via ctx.puppeteer, supports -T plain-text & -m ccpc, falls back cleanly, and serves WebUI PNG preview', async () => {
    const dataDir = makeTempDir()
    const capturedHtmls: string[] = []
    const mockPuppeteer: LLBotPuppeteerService = {
      async page() {
        let content = ''
        return {
          async setViewport() {},
          async setContent(html: string) {
            content = html
            capturedHtmls.push(html)
          },
          async evaluate<T>() {
            return JSON.stringify({ width: 1080, height: 520 }) as unknown as T
          },
          async screenshot() {
            return content ? VALID_TINY_PNG : Buffer.alloc(0)
          },
          async close() {},
        }
      },
    }

    const sampleTree = {
      ccpc: {
        '12th': {
          changchun: {
            config: {
              contest_name: '第 12 届 CCPC 长春站 - 正式赛',
              start_time: START_SEC * 1000,
              end_time: END_SEC * 1000,
              frozen_time: 3600,
            },
            board_link: '/ccpc/12th/changchun',
          },
        },
      },
    }
    const sampleCfg = {
      contest_name: '第 12 届 CCPC 长春站 - 正式赛',
      start_time: START_SEC * 1000,
      end_time: END_SEC * 1000,
      frozen_time: 3600,
      penalty: 1200,
      logo: { preset: 'CCPC' },
      problems: [
        { id: '0', label: 'A', balloon_color: { background_color: 'lime' } },
        { id: '1', label: 'B', balloon_color: { background_color: 'purple' } },
      ],
      options: {
        calculation_of_penalty: 'accumulate_in_seconds_and_finally_to_the_minute',
        submission_timestamp_unit: 'millisecond',
      },
    }
    const sampleTeams = [
      { id: 'T1', name: '长白山战队', organization: '吉林大学', group: ['official'], members: ['张三'] },
      { id: 'T2', name: '松花江战队', organization: '哈尔滨工业大学', group: ['official'], members: ['李四'] },
      { id: 'T3', name: '黄浦江战队', organization: '上海交通大学', group: ['official'], members: ['王五'] },
      { id: 'T4', name: '未名湖战队', organization: '北京大学', group: ['official'], members: ['赵六'] },
      { id: 'T5', name: '紫荆花战队', organization: '清华大学', group: ['official'], members: ['孙七'] },
    ]
    const sampleRuns = [
      { team_id: 'T1', problem_id: '0', timestamp: 600_000, status: 'ACCEPTED' },
      { team_id: 'T1', problem_id: '1', timestamp: 1_200_000, status: 'ACCEPTED' },
      { team_id: 'T2', problem_id: '0', timestamp: 700_000, status: 'ACCEPTED' },
    ]

    const harness = createMockContext({
      storageDir: dataDir,
      puppeteer: mockPuppeteer,
      httpRules: [
        { match: 'index/contest_list.json', handler: () => createJsonResponse(sampleTree) },
        { match: 'ccpc/12th/changchun/config.json', handler: () => createJsonResponse(sampleCfg) },
        { match: 'ccpc/12th/changchun/team.json', handler: () => createJsonResponse(sampleTeams) },
        { match: 'ccpc/12th/changchun/run.json', handler: () => createJsonResponse(sampleRuns) },
      ],
    })

    const service = apply(harness.ctx, {}, { dataDir })
    await service.waitUntilReady()

    // 1. Default image mode via 查榜 -> returns Satori <img src="data:image/png;base64,..."/>
    const imgReply = await harness.runCommand(
      '查榜',
      ['吉林大学'],
      { contest: 'ccpc/12th/changchun', mode: 'ccpc' },
      { groupId: 'g-img' },
    )
    expect(imgReply.returned).toContain('<img src="data:image/png;base64,')
    expect(capturedHtmls.at(-1)).toContain('CCPC 新赛制 · 动态揭榜')
    expect(capturedHtmls.at(-1)).toContain('长白山战队')

    // 2. Explicit -T / --text returns clean text without invoking image return
    const textReply = await harness.runCommand(
      '查榜',
      ['吉林大学'],
      { contest: 'ccpc/12th/changchun', mode: 'icpc', text: true },
      { groupId: 'g-img' },
    )
    expect(textReply.returned).toContain('第 12 届 CCPC 长春站')
    expect(textReply.returned).toContain('长白山战队')
    expect(textReply.returned).not.toContain('<img ')

    // 3. WebUI API returns both HTML & PNG imageDataUrl
    const webHandler = harness.webuiRoutes.get(WEBUI_API_PREFIX)!
    const resp = await webHandler.fetch(
      new Request(`http://localhost${WEBUI_API_PREFIX}/scoreboard/query`, {
        method: 'POST',
        body: JSON.stringify({
          contestPath: 'ccpc/12th/changchun',
          formatMode: 'ccpc-new',
          theme: 'dark',
        }),
      }),
    )
    const json = (await resp.json()) as any
    expect(json.success).toBe(true)
    expect(json.data.imageDataUrl).toMatch(/^data:image\/png;base64,/)
    expect(json.data.renderBackend).toBe('ctx.puppeteer')
    expect(json.data.html).toContain('CCPC 新赛制 · 动态揭榜')
    expect(json.data.results[0].view.ccpcNewActive).toBe(true)

    // Verify ctx.puppeteer.renderHtml (LLBot @luckylillia-dev/plugin-puppeteer native API) is used with maxBytes: 0
    const renderHtmlCalls: Array<Record<string, unknown>> = []
    const nativeRenderer = new ScoreboardImageRenderer(() => '')
    nativeRenderer.attachPuppeteer({
      async renderHtml(_html, opts) {
        renderHtmlCalls.push(opts ?? {})
        return { buffer: VALID_TINY_PNG, width: opts?.width ?? 840, height: 960 }
      },
    })
    const nativeRes = await nativeRenderer.renderHtmlToPng('<html><body><main id="board-root"></main></body></html>', {
      width: 840,
      scale: 2.5,
    })
    expect(nativeRes.backend).toBe('ctx.puppeteer.renderHtml')
    expect(renderHtmlCalls[0]).toMatchObject({
      selector: '#board-root',
      width: 840,
      scale: 2.5,
      maxBytes: 0,
    })

    await service.dispose()
    harness.disposeAll()
  })

  it('gracefully falls back to plain text when no puppeteer or browser is available', async () => {
    const dataDir = makeTempDir()
    const harness = createMockContext({
      storageDir: dataDir,
      httpRules: [
        {
          match: 'icpc/51st/shanghai/config.json',
          handler: () =>
            createJsonResponse({
              contest_name: 'ICPC Shanghai',
              start_time: START_SEC * 1000,
              end_time: END_SEC * 1000,
              problems: [{ id: '0', label: 'A' }],
            }),
        },
        {
          match: 'icpc/51st/shanghai/team.json',
          handler: () => createJsonResponse([{ id: 'T1', name: '交大一队', organization: '上海交通大学', group: ['official'] }]),
        },
        {
          match: 'icpc/51st/shanghai/run.json',
          handler: () => createJsonResponse([{ team_id: 'T1', problem_id: '0', timestamp: 300_000, status: 'ACCEPTED' }]),
        },
      ],
    })

    const service = apply(harness.ctx, { scoreboard: { renderMode: 'image' } as any }, { dataDir })
    await service.waitUntilReady()

    // Force renderer failure to test clean fallback without crashing
    service.scoreboard.renderer.renderHtmlToPng = async () => {
      throw new Error('no browser available in container')
    }

    const reply = await harness.runCommand(
      '查榜',
      ['上海交通大学'],
      { contest: 'icpc/51st/shanghai' },
      { groupId: 'g-fallback' },
    )
    expect(reply.returned).toContain('ICPC Shanghai')
    expect(reply.returned).toContain('交大一队')

    await service.dispose()
    harness.disposeAll()
  })

  it('renders real PNG screenshots end-to-end when a local Chromium/Edge browser is installed', async () => {
    const browserPath = findSystemBrowserExecutable()
    if (!browserPath) return

    const renderer = new ScoreboardImageRenderer(() => browserPath)
    try {
      const snap = computeXcpcioBoardSnapshot(
        makeCcpcSummary('running'),
        {
          contest_name: '第 12 届 CCPC 长春站 - 正式赛',
          start_time: START_SEC * 1000,
          end_time: END_SEC * 1000,
          frozen_time: 3600,
          logo: { preset: 'CCPC' },
          medal: 'ccpc',
          problems: [
            { id: '0', label: 'A', balloon_color: { background_color: 'lime' } },
            { id: '1', label: 'B', balloon_color: { background_color: '#000000' } },
          ],
          options: {
            calculation_of_penalty: 'accumulate_in_seconds_and_finally_to_the_minute',
            submission_timestamp_unit: 'millisecond',
          },
        },
        [
          { id: 'T1', name: '测试一队', organization: '吉林大学', group: ['official'], members: ['张三', '李四'] },
          { id: 'T2', name: '测试二队', organization: '清华大学', group: ['official'] },
        ],
        [
          { team_id: 'T1', problem_id: '0', timestamp: 600_000, status: 'ACCEPTED' },
          { team_id: 'T1', problem_id: '1', timestamp: 900_000, status: 'WRONG_ANSWER' },
        ],
        undefined,
        MID_LIVE_MS,
      )
      const view = resolveScoreboardViewMeta(snap, { formatMode: 'ccpc-new' })
      const { html, suggestedWidth } = renderScoreboardHtml([
        { snapshot: snap, matchedTeams: snap.standings, totalMatched: snap.standings.length, keyword: '', view },
      ])
      const rendered = await renderer.renderHtmlToPng(html, { width: suggestedWidth, scale: 2.5 })
      expect(rendered.png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
      expect(rendered.png.length).toBeGreaterThan(5000)
      expect(rendered.width).toBeGreaterThanOrEqual(800)
      expect(rendered.height).toBeGreaterThan(200)
      // Verify high-DPI physical pixel dimensions (~840 * 2.5 = 2100px wide)
      expect(rendered.png.readUInt32BE(16)).toBeGreaterThanOrEqual(2000)
    } finally {
      await renderer.dispose()
    }
  }, 20_000)
})
