import { describe, expect, it } from 'vitest'
import { normalizeConfig } from '../src/config.js'
import { parseAtCoderContestsHtml, parseNowCoderContestsHtml } from '../src/contests/providers.js'
import { ContestTrackerService } from '../src/contests/service.js'
import { AcmHttpClient } from '../src/utils/http.js'
import { createJsonResponse, createMockContext, createTextResponse } from './helpers/mock-context.js'

const FIXED_NOW_MS = Date.parse('2026-12-18T08:30:00+08:00')
const TODAY_EVENING_SEC = Math.floor(Date.parse('2026-12-18T22:35:00+08:00') / 1000)
const TOMORROW_EVENING_SEC = Math.floor(Date.parse('2026-12-19T20:00:00+08:00') / 1000)

const SAMPLE_ATCODER_HTML = `
<div id="contest-table-action">
  <table><tbody>
    <tr>
      <td><time>2026-12-18 09:00:00+0900</time></td>
      <td><a href="/contests/ahc050">AtCoder Heuristic Contest 050</a></td>
      <td>10:00</td>
      <td>All</td>
    </tr>
  </tbody></table>
</div>
<div id="contest-table-upcoming">
  <table><tbody>
    <tr>
      <td><time>2026-12-18 21:00:00+0900</time></td>
      <td><a href="/contests/abc489">AtCoder Beginner Contest 489</a></td>
      <td>01:40</td>
      <td> - 1999</td>
    </tr>
    <tr>
      <td><time>2026-12-20 21:00:00+0900</time></td>
      <td><a href="/contests/arc210">AtCoder Regular Contest 210</a></td>
      <td>02:00</td>
      <td>1200 - 2799</td>
    </tr>
  </tbody></table>
</div>
`

const SAMPLE_NOWCODER_HTML = `
<div class="platform-item-cont">
  <h4>
    <a href="/acm/contest/145170" target="_blank">牛客小白月赛142</a>
    <span class="tag-rating"><i>¥</i><span>Rated</span></span>
  </h4>
  <ul class="platform-info">
    <li class="match-time-icon">比赛时间：    2026-12-18 19:00
 至     2026-12-18 21:00
 (时长:2小时)</li>
  </ul>
</div>
`

describe('Contest parsers & ContestTrackerService', () => {
  it('parses AtCoder running and upcoming tables with +0900 timezone accurately', () => {
    const contests = parseAtCoderContestsHtml(SAMPLE_ATCODER_HTML, FIXED_NOW_MS)
    expect(contests).toHaveLength(3)
    expect(contests[0]).toMatchObject({
      id: 'atcoder:ahc050',
      platform: 'atcoder',
      phase: 'running',
      durationSec: 36000,
    })
    expect(contests[1]).toMatchObject({
      id: 'atcoder:abc489',
      platform: 'atcoder',
      name: 'AtCoder Beginner Contest 489',
      phase: 'upcoming',
      durationSec: 6000,
      rated: '- 1999',
    })
    // 2026-12-18 21:00+09:00 === 2026-12-18 20:00+08:00
    expect(contests[1].startTimeSec).toBe(Date.parse('2026-12-18T20:00:00+08:00') / 1000)
  })

  it('parses NowCoder vip-index HTML with multiline timestamps and Rated flag', () => {
    const contests = parseNowCoderContestsHtml(SAMPLE_NOWCODER_HTML, FIXED_NOW_MS)
    expect(contests).toHaveLength(1)
    expect(contests[0]).toMatchObject({
      id: 'nowcoder:145170',
      platform: 'nowcoder',
      name: '牛客小白月赛142',
      url: 'https://ac.nowcoder.com/acm/contest/145170',
      rated: 'Rated',
      durationSec: 7200,
      phase: 'upcoming',
    })
  })

  it('aggregates today contests across platforms and degrades gracefully when one platform fails', async () => {
    const { ctx } = createMockContext({
      httpRules: [
        {
          match: 'codeforces.com/api/contest.list',
          handler: () =>
            createJsonResponse({
              status: 'OK',
              result: [
                {
                  id: 2307,
                  name: 'Codeforces Round 1099 (Div. 2)',
                  type: 'CF',
                  phase: 'BEFORE',
                  durationSeconds: 7200,
                  startTimeSeconds: TODAY_EVENING_SEC,
                },
                {
                  id: 2308,
                  name: 'Codeforces Tomorrow Round',
                  type: 'CF',
                  phase: 'BEFORE',
                  durationSeconds: 7200,
                  startTimeSeconds: TOMORROW_EVENING_SEC,
                },
              ],
            }),
        },
        {
          match: 'atcoder.jp/contests/',
          handler: () => createTextResponse(SAMPLE_ATCODER_HTML),
        },
        {
          match: 'ac.nowcoder.com/acm/contest/vip-index',
          handler: () => createTextResponse(SAMPLE_NOWCODER_HTML),
        },
        {
          match: 'luogu.com.cn/contest/list',
          handler: () => new Response('upstream 503', { status: 503 }),
        },
      ],
    })

    const cfg = normalizeConfig({ timezone: 'Asia/Shanghai' })
    const tracker = new ContestTrackerService(new AcmHttpClient(ctx.http, () => cfg.http), () => cfg)

    const today = await tracker.getTodayContests(['codeforces', 'atcoder', 'nowcoder', 'luogu'], {
      nowMs: FIXED_NOW_MS,
    })

    // Running AHC050 + today's NowCoder 19:00 + ABC489 20:00 + CF 22:35 (tomorrow CF & ARC210 excluded)
    expect(today.contests.map((c) => c.id)).toEqual([
      'atcoder:ahc050',
      'nowcoder:145170',
      'atcoder:abc489',
      'cf:2307',
    ])
    expect(today.warnings).toHaveLength(1)
    expect(today.warnings[0].platform).toBe('luogu')

    const msg = tracker.formatContestMessage(today.contests, {
      warnings: today.warnings,
      nowMs: FIXED_NOW_MS,
    })
    expect(msg).toContain('今日在线比赛日程（2026-12-18')
    expect(msg).toContain('Codeforces Round 1099 (Div. 2)')
    expect(msg).toContain('牛客小白月赛142')
    expect(msg).toContain('luogu')

    const upcoming = await tracker.getUpcomingContests(['codeforces', 'atcoder'], {
      days: 3,
      nowMs: FIXED_NOW_MS,
    })
    expect(upcoming.contests.map((c) => c.id)).toContain('cf:2308')
    expect(upcoming.contests.map((c) => c.id)).toContain('atcoder:arc210')
  })
})
