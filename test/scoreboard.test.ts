import { describe, expect, it } from 'vitest'
import { normalizeConfig } from '../src/config.js'
import { ScoreboardService } from '../src/scoreboard/service.js'
import {
  computeXcpcioBoardSnapshot,
  flattenContestListTree,
  matchTeamStanding,
  parseXcpcioTargetInput,
} from '../src/scoreboard/xcpcio.js'
import { AcmHttpClient } from '../src/utils/http.js'
import { createJsonResponse, createMockContext } from './helpers/mock-context.js'

const LIVE_START_SEC = Math.floor(Date.parse('2026-12-18T09:00:00+08:00') / 1000)
const LIVE_END_SEC = LIVE_START_SEC + 5 * 3600
const LIVE_NOW_MS = (LIVE_START_SEC + 2 * 3600) * 1000

const SAMPLE_TREE = {
  icpc: {
    '51st': {
      shanghai: {
        config: {
          contest_name: {
            fallback_lang: 'zh-CN',
            texts: {
              'zh-CN': '第 51 届 ICPC 亚洲区域赛上海站 - 正式赛',
              en: '51st ICPC Asia Shanghai Regional',
            },
          },
          start_time: LIVE_START_SEC * 1000, // milliseconds
          end_time: LIVE_END_SEC * 1000,
          frozen_time: 3600,
        },
        board_link: '/icpc/51st/shanghai',
      },
    },
  },
  ccpc: {
    '12th': {
      xiamen: {
        config: {
          contest_name: '第 12 届 CCPC 厦门站 - 正式赛',
          start_time: LIVE_START_SEC - 86400 * 7, // seconds (finished)
          end_time: LIVE_START_SEC - 86400 * 7 + 18000,
          frozen_time: 3600,
        },
        board_link: '/ccpc/12th/xiamen',
      },
    },
  },
}

const SAMPLE_CONFIG = {
  contest_name: SAMPLE_TREE.icpc['51st'].shanghai.config.contest_name,
  start_time: LIVE_START_SEC * 1000,
  end_time: LIVE_END_SEC * 1000,
  frozen_time: 3600,
  penalty: 1200,
  problems: [
    { id: '0', label: 'A' },
    { id: '1', label: 'B' },
    { id: '2', label: 'C' },
  ],
  medal: { official: { gold: 1, silver: 1, bronze: 1 } },
  options: {
    enable_organization: true,
    submission_timestamp_unit: 'millisecond',
  },
  organizations: { url: 'organizations.json' },
}

const SAMPLE_ORGS = [
  { id: '1663', name: '上海交通大学' },
  { id: '1672', name: '北京大学' },
  { id: '9999', name: '清华大学' },
]

const SAMPLE_TEAMS = [
  {
    id: 'T1',
    name: '星辰大海',
    organization_id: '1663',
    group: ['official'],
    members: [
      { name: { texts: { 'zh-CN': '张伟' } } },
      { name: { texts: { 'zh-CN': '李明' } } },
      { name: { texts: { 'zh-CN': '王芳' } } },
    ],
  },
  {
    id: 'T2',
    name: '打星体验队',
    organization_id: '9999',
    group: ['unofficial'],
    members: ['赵六', '钱七'],
  },
  {
    id: 'T3',
    name: '未名湖之光',
    organization_id: '1672',
    group: ['official', 'girl'],
    members: ['陈思', '林悦'],
  },
  {
    id: 'T4',
    name: '交大二队',
    organization_id: '1663',
    group: ['official'],
    members: ['周杰'],
  },
]

const SAMPLE_RUNS = [
  // T2 (unofficial) solves A at 10m (FB) and B at 30m -> 2 solved, 40 penalty
  { team_id: 'T2', problem_id: '0', timestamp: 600_000, status: 'ACCEPTED' },
  { team_id: 'T2', problem_id: '1', timestamp: 1_800_000, status: 'ACCEPTED' },

  // T1 (official, SJTU): CE on A (no penalty), WA on A (+20), AC on A at 15m (35m); AC on B at 40m (FB? No, T2 solved B at 30m!)
  { team_id: 'T1', problem_id: '0', timestamp: 300_000, status: 'COMPILATION_ERROR' },
  { team_id: 'T1', problem_id: '0', timestamp: 480_000, status: 'WRONG_ANSWER' },
  { team_id: 'T1', problem_id: '0', timestamp: 900_000, status: 'ACCEPTED' },
  { team_id: 'T1', problem_id: '1', timestamp: 2_400_000, status: 'ACCEPTED' },
  // Post-AC submission on A must be ignored
  { team_id: 'T1', problem_id: '0', timestamp: 2_500_000, status: 'WRONG_ANSWER' },
  // Pending submission on C
  { team_id: 'T1', problem_id: '2', timestamp: 5_000_000, status: 'PENDING' },

  // T3 (official, PKU): AC on A at 20m -> 1 solved, 20 penalty
  { team_id: 'T3', problem_id: '0', timestamp: 1_200_000, status: 'ACCEPTED' },

  // T4 (official, SJTU second team): AC on A at 50m -> 1 solved, 50 penalty (school rank null since SJTU already ranked)
  { team_id: 'T4', problem_id: '0', timestamp: 3_000_000, status: 'ACCEPTED' },
]

describe('XCPCIO live scoreboard engine & ScoreboardService', () => {
  it('flattens nested XCPCIO tree with mixed seconds/ms timestamps and i18n contest names', () => {
    const list = flattenContestListTree(
      SAMPLE_TREE,
      'https://board-data.xcpcio.com/data/',
      'https://board.xcpcio.com',
      LIVE_NOW_MS,
    )
    expect(list).toHaveLength(2)
    expect(list[0]).toMatchObject({
      path: 'icpc/51st/shanghai',
      name: '第 51 届 ICPC 亚洲区域赛上海站 - 正式赛',
      status: 'running',
      boardUrl: 'https://board.xcpcio.com/icpc/51st/shanghai',
    })
    expect(list[1]).toMatchObject({
      path: 'ccpc/12th/xiamen',
      status: 'finished',
    })
  })

  it('parses official web URLs, data URLs, relative paths, and custom host URLs', () => {
    const defData = 'https://board-data.xcpcio.com/data/'
    const defWeb = 'https://board.xcpcio.com'

    expect(parseXcpcioTargetInput('https://board.xcpcio.com/icpc/51st/shanghai', defData, defWeb)).toEqual({
      path: 'icpc/51st/shanghai',
      dataBaseUrl: 'https://board-data.xcpcio.com/data/icpc/51st/shanghai/',
      boardUrl: 'https://board.xcpcio.com/icpc/51st/shanghai',
      isCustomHost: false,
    })

    expect(parseXcpcioTargetInput('ccpc/12th/xiamen', defData, defWeb)).toEqual({
      path: 'ccpc/12th/xiamen',
      dataBaseUrl: 'https://board-data.xcpcio.com/data/ccpc/12th/xiamen/',
      boardUrl: 'https://board.xcpcio.com/ccpc/12th/xiamen',
      isCustomHost: false,
    })

    expect(parseXcpcioTargetInput('https://rank.myuni.edu.cn/icpc2026/config.json', defData, defWeb)).toMatchObject({
      dataBaseUrl: 'https://rank.myuni.edu.cn/icpc2026/',
      isCustomHost: true,
    })
  })

  it('computes accurate ICPC ranks, penalties, CE exemption, First Blood, school ranks, and medals', () => {
    const [summary] = flattenContestListTree(
      SAMPLE_TREE,
      'https://board-data.xcpcio.com/data/',
      'https://board.xcpcio.com',
      LIVE_NOW_MS,
    )
    const snapshot = computeXcpcioBoardSnapshot(
      summary,
      SAMPLE_CONFIG,
      SAMPLE_TEAMS,
      SAMPLE_RUNS,
      SAMPLE_ORGS,
      LIVE_NOW_MS,
    )

    expect(snapshot.isFrozen).toBe(true) // because T1 has PENDING run
    expect(snapshot.totalTeams).toBe(4)
    expect(snapshot.officialTeams).toBe(3)

    // Order: T2 (2, 40m, unofficial) -> T1 (2, 75m, official #1 Gold, school #1) -> T3 (1, 20m, official #2 Silver, school #2) -> T4 (1, 50m, official #3 Bronze, school null)
    const [r0, r1, r2, r3] = snapshot.standings
    expect(r0).toMatchObject({
      teamId: 'T2',
      rank: 1,
      officialRank: null,
      medal: null,
      solved: 2,
      penaltyMin: 40,
      organization: '清华大学',
    })
    expect(r0.problems[0].isFirstBlood).toBe(true)
    expect(r0.problems[1].isFirstBlood).toBe(true)

    expect(r1).toMatchObject({
      teamId: 'T1',
      rank: 2,
      officialRank: 1,
      schoolRank: 1,
      medal: 'gold',
      solved: 2,
      penaltyMin: 75, // (15 + 20) + 40; CE and post-AC WA ignored
      pendingCount: 1,
      organization: '上海交通大学',
      members: ['张伟', '李明', '王芳'],
    })

    expect(r2).toMatchObject({
      teamId: 'T3',
      rank: 3,
      officialRank: 2,
      schoolRank: 2,
      medal: 'silver',
      isGirl: true,
    })

    expect(r3).toMatchObject({
      teamId: 'T4',
      rank: 4,
      officialRank: 3,
      schoolRank: null, // SJTU already represented by T1
      medal: 'bronze',
    })

    // Search matching by team name, school, and member name
    expect(matchTeamStanding(r1, '星辰大海')).toBe(true)
    expect(matchTeamStanding(r1, '上海交通大学')).toBe(true)
    expect(matchTeamStanding(r1, '李明')).toBe(true)
    expect(matchTeamStanding(r1, '上海交通大学 王芳')).toBe(true)
    expect(matchTeamStanding(r1, '北京大学')).toBe(false)
  })

  it('auto-detects live ICPC contests and queries standings by contestant name via ScoreboardService', async () => {
    const { ctx } = createMockContext({
      httpRules: [
        { match: 'index/contest_list.json', handler: () => createJsonResponse(SAMPLE_TREE) },
        { match: 'icpc/51st/shanghai/config.json', handler: () => createJsonResponse(SAMPLE_CONFIG) },
        { match: 'icpc/51st/shanghai/team.json', handler: () => createJsonResponse(SAMPLE_TEAMS) },
        { match: 'icpc/51st/shanghai/run.json', handler: () => createJsonResponse(SAMPLE_RUNS) },
        { match: 'icpc/51st/shanghai/organizations.json', handler: () => createJsonResponse(SAMPLE_ORGS) },
      ],
    })

    const cfg = normalizeConfig()
    const service = new ScoreboardService(new AcmHttpClient(ctx.http, () => cfg.http), () => cfg)

    const results = await service.queryStandings({
      keyword: '李明',
      nowMs: LIVE_NOW_MS,
    })

    expect(results).toHaveLength(1)
    expect(results[0].matchedTeams).toHaveLength(1)
    expect(results[0].matchedTeams[0].name).toBe('星辰大海')

    const text = service.formatQueryResultsMessage(results)
    expect(text).toContain('第 51 届 ICPC 亚洲区域赛上海站')
    expect(text).toContain('正式#1')
    expect(text).toContain('🥇金')
    expect(text).toContain('上海交通大学')
    expect(text).toContain('李明')
    expect(text).toContain('A+1 B+ C?1')
  })
})
