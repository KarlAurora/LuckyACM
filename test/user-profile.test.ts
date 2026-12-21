import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeConfig } from '../src/config.js'
import {
  apply,
  detectRasterImageMime,
  fetchAtCoderUserProfile,
  fetchCodeforcesUserProfile,
  fetchTrustedAvatarImage,
  findSystemBrowserExecutable,
  formatRelativeTimeZh,
  parseAtCoderRatingHistory,
  parseAtCoderUserPageHtml,
  parseUserQueryTarget,
  PROFILE_ROOT_ID,
  renderUserProfileHtml,
  resolveAtCoderRankStyle,
  resolveCodeforcesRankStyle,
  ScoreboardImageRenderer,
  UserProfileService,
  validateUserHandle,
  WEBUI_API_PREFIX,
} from '../src/index.js'
import type { LLBotPuppeteerService } from '../src/types.js'
import { AcmHttpClient } from '../src/utils/http.js'
import { createJsonResponse, createMockContext, createTextResponse } from './helpers/mock-context.js'

const VALID_TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)
const VALID_TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])

const NOW_SEC = Math.floor(Date.parse('2026-12-21T12:00:00+08:00') / 1000)
const NOW_MS = NOW_SEC * 1000

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lucky-acm-user-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

const SAMPLE_CF_INFO = {
  status: 'OK',
  result: [
    {
      handle: 'tourist',
      firstName: 'Gennady',
      lastName: 'Korotkevich',
      country: 'Belarus',
      city: 'Gomel',
      organization: 'ITMO University',
      rating: 3408,
      maxRating: 4009,
      rank: 'legendary grandmaster',
      maxRank: 'tourist',
      contribution: 110,
      friendOfCount: 92313,
      lastOnlineTimeSeconds: NOW_SEC - 120, // 2 min ago -> online
      registrationTimeSeconds: 1265987288,
      avatar: 'https://userpic.codeforces.org/422/avatar/2b5dbe87f0d859a2.jpg',
      titlePhoto: 'https://userpic.codeforces.org/422/title/50a270ed4a722867.jpg',
    },
  ],
}

const SAMPLE_CF_RATING = {
  status: 'OK',
  result: [
    {
      contestId: 2200,
      contestName: 'Codeforces Round 1100 (Div. 1)',
      handle: 'tourist',
      rank: 3,
      ratingUpdateTimeSeconds: NOW_SEC - 30 * 86400,
      oldRating: 3320,
      newRating: 3346,
    },
    {
      contestId: 2261,
      contestName: 'WorldQuant Round 1 (Codeforces Round 1128)',
      handle: 'tourist',
      rank: 4,
      ratingUpdateTimeSeconds: NOW_SEC - 14 * 86400,
      oldRating: 3346,
      newRating: 3382,
    },
    {
      contestId: 2279,
      contestName: 'Codeforces Round 1133 (Div. 1)',
      handle: 'tourist',
      rank: 2,
      ratingUpdateTimeSeconds: NOW_SEC - 3 * 86400,
      oldRating: 3382,
      newRating: 3408,
    },
  ],
}

const SAMPLE_AT_HTML = `<!doctype html>
<html>
<body>
  <h3>
    <b>9 Dan</b><br>
    <img src="//img.atcoder.jp/assets/flag32/CN.png">
    <a href="/users/jiangly" class="username"><span style="color:#F8AAE5;">jiangly</span></a>
  </h3>
  <img class='avatar' src='https://img.atcoder.jp/icons/077d856b5f500c2194ddc93c6eb796f3.jpg' width='128' height='128'>
  <table class="dl-table">
    <tr><th class="no-break">Country/Region</th><td><img src="//img.atcoder.jp/assets/flag/CN.png"> China</td></tr>
    <tr><th class="no-break">Affiliation</th><td class="break-all">University &lt;Test&gt;</td></tr>
  </table>
  <table class="dl-table mt-2">
    <tr><th class="no-break">Rank</th><td>3rd <span class="gray">(Top &lt;0.01%)</span></td></tr>
    <tr><th class="no-break">Rating</th><td><span class='user-red'>3628</span></td></tr>
    <tr><th class="no-break">Highest Rating</th><td><span class='user-red'>3645</span> <span class="gray">―</span> <span class="bold">9 Dan</span></td></tr>
    <tr><th class="no-break">Rated Matches</th><td>37</td></tr>
    <tr><th class="no-break">Last Competed</th><td>2026/12/13</td></tr>
  </table>
</body>
</html>`

const SAMPLE_AT_HISTORY = [
  {
    IsRated: true,
    Place: 5,
    OldRating: 3580,
    NewRating: 3645,
    Performance: 3820,
    ContestScreenName: 'agc079.contest.atcoder.jp',
    ContestName: 'AtCoder Grand Contest 079',
    ContestNameEn: '',
    StartTime: '2026-11-08T21:00:00+09:00',
    EndTime: '2026-11-09T00:30:00+09:00',
  },
  {
    IsRated: false,
    Place: 1,
    OldRating: 3645,
    NewRating: 3645,
    Performance: 4000,
    ContestScreenName: 'abc420.contest.atcoder.jp',
    ContestName: 'AtCoder Beginner Contest 420 (Unrated)',
    ContestNameEn: 'AtCoder Beginner Contest 420',
    StartTime: '2026-12-01T21:00:00+09:00',
    EndTime: '2026-12-01T22:40:00+09:00',
  },
  {
    IsRated: true,
    Place: 12,
    OldRating: 3645,
    NewRating: 3628,
    Performance: 3210,
    ContestScreenName: 'agc080.contest.atcoder.jp',
    ContestName: 'AtCoder Grand Contest 080',
    ContestNameEn: '',
    StartTime: '2026-12-13T21:00:00+09:00',
    EndTime: '2026-12-14T00:00:00+09:00',
  },
]

describe('CF & AtCoder user profile parsing, providers, HTML rendering, commands, and WebUI API', () => {
  it('parses flexible query inputs, validates handles, resolves rank colors, and verifies raster magic bytes', () => {
    expect(parseUserQueryTarget('cf tourist')).toEqual({ platform: 'codeforces', handle: 'tourist' })
    expect(parseUserQueryTarget('at jiangly')).toEqual({ platform: 'atcoder', handle: 'jiangly' })
    expect(parseUserQueryTarget('at chokudai heuristic')).toEqual({
      platform: 'atcoder',
      handle: 'chokudai',
      contestType: 'heuristic',
    })
    expect(parseUserQueryTarget('cf:Benq')).toEqual({ platform: 'codeforces', handle: 'Benq' })
    expect(parseUserQueryTarget('https://codeforces.com/profile/tourist')).toEqual({
      platform: 'codeforces',
      handle: 'tourist',
    })
    expect(parseUserQueryTarget('https://atcoder.jp/users/chokudai?contestType=heuristic')).toEqual({
      platform: 'atcoder',
      handle: 'chokudai',
      contestType: 'heuristic',
    })
    expect(parseUserQueryTarget('tourist', 'codeforces')).toEqual({
      platform: 'codeforces',
      handle: 'tourist',
    })
    expect(parseUserQueryTarget('tourist')).toBeNull()

    expect(validateUserHandle('codeforces', 'tourist')).toBe('tourist')
    expect(validateUserHandle('codeforces', 'user_name-1.2')).toBe('user_name-1.2')
    expect(() => validateUserHandle('codeforces', '../etc/passwd')).toThrow(/无效的 Codeforces 用户名/)
    expect(() => validateUserHandle('atcoder', 'bad-dash')).toThrow(/无效的 AtCoder 用户名/)

    expect(resolveCodeforcesRankStyle(3408, 'legendary grandmaster')).toMatchObject({
      isLegendary: true,
      color: '#ef0000',
    })
    expect(resolveCodeforcesRankStyle(1750, 'expert')).toMatchObject({
      isLegendary: false,
      color: '#0000ff',
    })
    expect(resolveCodeforcesRankStyle(null)).toMatchObject({ title: 'Unrated', color: '#64748b' })

    expect(resolveAtCoderRankStyle(3628, '9 Dan')).toEqual({
      title: 'Red · 9 Dan',
      color: '#e60000',
      tierName: 'Red',
    })
    expect(resolveAtCoderRankStyle(1350)).toEqual({
      title: 'Cyan',
      color: '#00a8a8',
      tierName: 'Cyan',
    })
    expect(resolveAtCoderRankStyle(null)).toEqual({
      title: 'Unrated',
      color: '#64748b',
      tierName: 'Unrated',
    })

    expect(formatRelativeTimeZh(45)).toBe('45 秒')
    expect(formatRelativeTimeZh(600)).toBe('10 分钟')
    expect(formatRelativeTimeZh(7500)).toBe('2 小时')
    expect(formatRelativeTimeZh(3 * 86400)).toBe('3 天')

    expect(detectRasterImageMime(VALID_TINY_PNG)).toBe('image/png')
    expect(detectRasterImageMime(VALID_TINY_JPEG)).toBe('image/jpeg')
    expect(detectRasterImageMime(Buffer.from('<svg><script>alert(1)</script></svg>'))).toBeNull()
  })

  it('fetches Codeforces profile with online/offline detection, historic handle retry, and 400 not-found error', async () => {
    const mock = createMockContext({
      httpRules: [
        {
          match: 'codeforces.com/api/user.info?handles=tourist',
          handler: () => createJsonResponse(SAMPLE_CF_INFO),
        },
        {
          match: 'codeforces.com/api/user.rating?handle=tourist',
          handler: () => createJsonResponse(SAMPLE_CF_RATING),
        },
        {
          match: 'codeforces.com/api/user.info?handles=old_handle',
          handler: () =>
            createJsonResponse({
              status: 'OK',
              result: [
                {
                  handle: 'new_handle',
                  rating: 1650,
                  maxRating: 1700,
                  rank: 'expert',
                  maxRank: 'expert',
                  lastOnlineTimeSeconds: NOW_SEC - 7200, // 2h ago -> offline
                  avatar: '//userpic.codeforces.org/no-avatar.jpg',
                  titlePhoto: '//userpic.codeforces.org/no-title.jpg',
                },
              ],
            }),
        },
        {
          match: 'codeforces.com/api/user.rating?handle=old_handle',
          handler: () => createJsonResponse({ status: 'FAILED', comment: 'handle: User not found' }, 400),
        },
        {
          match: 'codeforces.com/api/user.rating?handle=new_handle',
          handler: () =>
            createJsonResponse({
              status: 'OK',
              result: [
                {
                  contestId: 2100,
                  contestName: 'Codeforces Round 999 (Div. 2)',
                  handle: 'new_handle',
                  rank: 150,
                  ratingUpdateTimeSeconds: NOW_SEC - 86400,
                  oldRating: 1600,
                  newRating: 1650,
                },
              ],
            }),
        },
        {
          match: 'codeforces.com/api/user.info?handles=ghost_user',
          handler: () =>
            createJsonResponse(
              { status: 'FAILED', comment: 'handles: User with handle ghost_user not found' },
              400,
            ),
        },
      ],
    })
    const cfg = normalizeConfig()
    const http = new AcmHttpClient(mock.ctx.http, () => cfg.http)

    const tourist = await fetchCodeforcesUserProfile(http, 'tourist', { recentLimit: 2, nowMs: NOW_MS })
    expect(tourist.handle).toBe('tourist')
    expect(tourist.rating).toBe(3408)
    expect(tourist.maxRating).toBe(4009)
    expect(tourist.isLegendary).toBe(true)
    expect(tourist.avatar.url).toBe('https://userpic.codeforces.org/422/title/50a270ed4a722867.jpg')
    expect(tourist.avatar.isDefault).toBe(false)
    expect(tourist.onlineStatus.kind).toBe('online')
    expect(tourist.onlineStatus.isOfficialPresence).toBe(true)
    expect(tourist.ratingHistory).toHaveLength(3)
    expect(tourist.recentChanges).toHaveLength(2)
    expect(tourist.recentChanges[0].contestId).toBe('2279')
    expect(tourist.recentChanges[0].delta).toBe(26)
    expect(tourist.latestDelta).toBe(26)

    // Historic handle rename fallback & offline presence
    const renamed = await fetchCodeforcesUserProfile(http, 'old_handle', { nowMs: NOW_MS })
    expect(renamed.handle).toBe('new_handle')
    expect(renamed.onlineStatus.kind).toBe('offline')
    expect(renamed.onlineStatus.label).toContain('2 小时前')
    expect(renamed.avatar.isDefault).toBe(true)
    expect(renamed.recentChanges).toHaveLength(1)
    expect(renamed.recentChanges[0].delta).toBe(50)

    await expect(fetchCodeforcesUserProfile(http, 'ghost_user', { nowMs: NOW_MS })).rejects.toThrow(
      /未找到 Codeforces 用户/,
    )
  })

  it('fetches and parses AtCoder profile, filters unrated contests, and reports Kenkoooo activity honestly', async () => {
    const parsedPage = parseAtCoderUserPageHtml(SAMPLE_AT_HTML)
    expect(parsedPage.handle).toBe('jiangly')
    expect(parsedPage.avatarUrl).toBe('https://img.atcoder.jp/icons/077d856b5f500c2194ddc93c6eb796f3.jpg')
    expect(parsedPage.avatarIsDefault).toBe(false)
    expect(parsedPage.rating).toBe(3628)
    expect(parsedPage.maxRating).toBe(3645)
    expect(parsedPage.danTitle).toBe('9 Dan')
    expect(parsedPage.ratedMatches).toBe(37)
    expect(parsedPage.organization).toBe('University <Test>')

    const hist = parseAtCoderRatingHistory(SAMPLE_AT_HISTORY)
    expect(hist.ratingHistory).toHaveLength(2) // Unrated ABC420 excluded from rating history
    expect(hist.ratingHistory[1].delta).toBe(-17)
    expect(hist.ratingHistory[1].performance).toBe(3210)

    const mock = createMockContext({
      httpRules: [
        {
          match: 'https://atcoder.jp/users/jiangly?lang=en',
          handler: () => createTextResponse(SAMPLE_AT_HTML),
        },
        {
          match: 'https://atcoder.jp/users/jiangly/history/json',
          handler: () => createJsonResponse(SAMPLE_AT_HISTORY),
        },
        {
          match: 'kenkoooo.com/atcoder/atcoder-api/v3/user/submissions?user=jiangly',
          handler: () =>
            createJsonResponse([
              {
                id: 81038640,
                epoch_second: NOW_SEC - 300, // 5 min ago -> active_recent!
                problem_id: 'arc234_d',
                contest_id: 'arc234',
                user_id: 'jiangly',
                result: 'AC',
              },
            ]),
        },
        {
          match: 'https://atcoder.jp/users/missing_at_user',
          handler: () => createTextResponse('Not Found', 404),
        },
      ],
    })
    const cfg = normalizeConfig()
    const http = new AcmHttpClient(mock.ctx.http, () => cfg.http)

    const profile = await fetchAtCoderUserProfile(http, 'jiangly', { nowMs: NOW_MS })
    expect(profile.platform).toBe('atcoder')
    expect(profile.handle).toBe('jiangly')
    expect(profile.rating).toBe(3628)
    expect(profile.rankTitle).toBe('Red · 9 Dan')
    expect(profile.onlineStatus.isOfficialPresence).toBe(false)
    expect(profile.onlineStatus.kind).toBe('active_recent')
    expect(profile.onlineStatus.label).toContain('官方不公开实时登录态')
    expect(profile.onlineStatus.lastActivityDetail).toBe('arc234_d (AC)')
    expect(profile.recentChanges).toHaveLength(2)
    expect(profile.recentChanges[0].contestId).toBe('agc080')
    expect(profile.recentChanges[0].delta).toBe(-17)
    expect(profile.latestDelta).toBe(-17)

    await expect(fetchAtCoderUserProfile(http, 'missing_at_user', { nowMs: NOW_MS })).rejects.toThrow(
      /未找到 AtCoder 用户/,
    )
  })

  it('enforces avatar host allowlist, SSRF guard, and raster magic-byte validation', async () => {
    const mock = createMockContext({
      httpRules: [
        {
          match: 'https://userpic.codeforces.org/422/title/good.png',
          handler: () =>
            new Response(VALID_TINY_PNG, { status: 200, headers: { 'Content-Type': 'image/png' } }),
        },
        {
          match: 'https://img.atcoder.jp/icons/evil-svg.png',
          handler: () =>
            new Response('<svg onload=alert(1)></svg>', {
              status: 200,
              headers: { 'Content-Type': 'image/png' },
            }),
        },
      ],
    })
    const cfg = normalizeConfig()
    const http = new AcmHttpClient(mock.ctx.http, () => cfg.http)

    // Untrusted external host & private IP blocked before network
    expect(
      await fetchTrustedAvatarImage(http, 'https://evil.example.com/avatar.png', { skipDnsCheck: true }),
    ).toBeNull()
    expect(
      await fetchTrustedAvatarImage(http, 'http://127.0.0.1/avatar.png', { skipDnsCheck: true }),
    ).toBeNull()

    // Spoofed SVG rejected by magic-byte check
    expect(
      await fetchTrustedAvatarImage(http, 'https://img.atcoder.jp/icons/evil-svg.png', { skipDnsCheck: true }),
    ).toBeNull()

    // Valid raster PNG accepted
    const good = await fetchTrustedAvatarImage(http, 'https://userpic.codeforces.org/422/title/good.png', {
      skipDnsCheck: true,
    })
    expect(good).not.toBeNull()
    expect(good!.mimeType).toBe('image/png')
    expect(good!.dataUri.startsWith('data:image/png;base64,')).toBe(true)
  })

  it('renders CSP-hardened HTML with SVG rating chart, embedded avatar, XSS escaping, and integrates commands + WebUI API', async () => {
    let cfInfoHits = 0
    const mockPuppeteer: LLBotPuppeteerService = {
      async renderHtml(html, opts) {
        expect(opts?.selector).toBe(`#${PROFILE_ROOT_ID}`)
        expect(html).toContain('profile-root')
        return { buffer: VALID_TINY_PNG, width: opts?.width ?? 840, height: 760 }
      },
    }

    const mock = createMockContext({
      storageDir: makeTempDir(),
      puppeteer: mockPuppeteer,
      httpRules: [
        {
          match: 'codeforces.com/api/user.info?handles=tourist',
          handler: () => {
            cfInfoHits += 1
            return createJsonResponse(SAMPLE_CF_INFO)
          },
        },
        {
          match: 'codeforces.com/api/user.rating?handle=tourist',
          handler: () => createJsonResponse(SAMPLE_CF_RATING),
        },
        {
          match: 'userpic.codeforces.org/422/title/50a270ed4a722867.jpg',
          handler: () =>
            new Response(VALID_TINY_PNG, { status: 200, headers: { 'Content-Type': 'image/png' } }),
        },
        {
          match: 'https://atcoder.jp/users/jiangly?lang=en',
          handler: () => createTextResponse(SAMPLE_AT_HTML),
        },
        {
          match: 'https://atcoder.jp/users/jiangly/history/json',
          handler: () => createJsonResponse(SAMPLE_AT_HISTORY),
        },
        {
          match: 'kenkoooo.com/atcoder/atcoder-api/v3/user/submissions?user=jiangly',
          handler: () => createJsonResponse([]),
        },
        {
          match: 'img.atcoder.jp/icons/077d856b5f500c2194ddc93c6eb796f3.jpg',
          handler: () =>
            new Response(VALID_TINY_PNG, { status: 200, headers: { 'Content-Type': 'image/png' } }),
        },
      ],
    })

    const service = apply(mock.ctx, {}, { skipAvatarDnsCheck: true })
    await service.waitUntilReady()

    // 1. Command `cf tourist` returns PNG card image by default
    const cfCard = await mock.runCommand('cf', ['tourist'], {})
    expect(cfCard.rawResult?.type).toBe('img')
    expect(String(cfCard.rawResult?.attrs?.src)).toMatch(/^data:image\/png;base64,/)
    expect(cfInfoHits).toBe(1)

    // 2. Command `cf tourist -T` returns cached profile (no extra API call) with avatar image + text summary!
    const cfText = await mock.runCommand('cf', ['tourist'], { text: true })
    expect(cfInfoHits).toBe(1)
    expect(Array.isArray(cfText.rawResult)).toBe(true)
    expect(cfText.rawResult[0]?.type).toBe('img')
    expect(cfText.returned).toContain('tourist')
    expect(cfText.returned).toContain('3408')
    expect(cfText.returned).toContain('当前在线')
    expect(cfText.returned).toContain('+26')

    // 3. Unified command `查用户 at jiangly -T` escapes HTML safely & includes avatar + rating changes
    const atText = await mock.runCommand('查用户', ['at jiangly'], { text: true })
    expect(Array.isArray(atText.rawResult)).toBe(true)
    expect(atText.rawResult[0]?.type).toBe('img')
    expect(atText.returned).toContain('jiangly')
    expect(atText.returned).toContain('3628')
    expect(atText.returned).toContain('-17')
    expect(atText.returned).toContain('官方不公开在线状态')

    // 4. HTML template CSP + XSS escaping + SVG rating chart
    const atResult = await service.queryUserProfile({
      platform: 'atcoder',
      handle: 'jiangly',
      theme: 'dark',
      renderImage: false,
    })
    const { html } = renderUserProfileHtml(atResult.profile, { theme: 'dark' })
    expect(html).toContain("default-src 'none'; style-src 'unsafe-inline'; img-src data:;")
    expect(html).toContain('<svg viewBox=')
    expect(html).toContain('University &lt;Test&gt;')
    expect(html).not.toContain('University <Test>')
    expect(html).toContain('data:image/png;base64,')

    // 5. Empty argument usage message
    const emptyCf = await mock.runCommand('cf', [''], {})
    expect(emptyCf.returned).toContain('用法：cf')

    // 6. WebUI API `POST /api/lucky-acm/users/query`
    const handler = mock.webuiRoutes.get(WEBUI_API_PREFIX)!
    const apiRes = await handler.fetch(
      new Request(`http://localhost${WEBUI_API_PREFIX}/users/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'codeforces', handle: 'tourist', theme: 'light' }),
      }),
    )
    expect(apiRes.status).toBe(200)
    const apiJson = (await apiRes.json()) as any
    expect(apiJson.success).toBe(true)
    expect(apiJson.data.profile.handle).toBe('tourist')
    expect(apiJson.data.profile.avatar.buffer).toBeUndefined()
    expect(apiJson.data.profile.avatar.dataUri).toMatch(/^data:image\/png;base64,/)
    expect(apiJson.data.imageDataUrl).toMatch(/^data:image\/png;base64,/)
    expect(apiJson.data.renderBackend).toBe('ctx.puppeteer.renderHtml')

    await service.dispose()
  })

  it('renders a real user profile PNG screenshot end-to-end when local Chromium/Edge is installed', async () => {
    const exePath = findSystemBrowserExecutable()
    if (!exePath) return

    const cfg = normalizeConfig()
    const mock = createMockContext({
      httpRules: [
        {
          match: 'codeforces.com/api/user.info?handles=tourist',
          handler: () => createJsonResponse(SAMPLE_CF_INFO),
        },
        {
          match: 'codeforces.com/api/user.rating?handle=tourist',
          handler: () => createJsonResponse(SAMPLE_CF_RATING),
        },
        {
          match: 'userpic.codeforces.org/422/title/50a270ed4a722867.jpg',
          handler: () =>
            new Response(VALID_TINY_PNG, { status: 200, headers: { 'Content-Type': 'image/png' } }),
        },
      ],
    })
    const renderer = new ScoreboardImageRenderer(() => '')
    const svc = new UserProfileService(
      new AcmHttpClient(mock.ctx.http, () => cfg.http),
      () => cfg,
      renderer,
      undefined,
      { skipAvatarDnsCheck: true },
    )
    try {
      const res = await svc.queryUser({
        platform: 'codeforces',
        handle: 'tourist',
        renderImage: true,
        nowMs: NOW_MS,
      })
      expect(res.image).toBeDefined()
      expect(res.image!.png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
        true,
      )
      expect(res.image!.width).toBe(840)
      expect(res.image!.height).toBeGreaterThan(400)
    } finally {
      await renderer.dispose()
    }
  }, 25_000)
})
