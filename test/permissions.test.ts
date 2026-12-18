import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createTestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { evaluateMemberRole, hasGroupAdminPermission } from '../src/commands.js'
import * as acmPlugin from '../src/index.js'
import { apply } from '../src/index.js'
import { createJsonResponse, createMockContext } from './helpers/mock-context.js'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'lucky-acm-perm-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('evaluateMemberRole & hasGroupAdminPermission', () => {
  it('accurately classifies Satori roles, string roles, OneBot/NTQQ roles, and QQ Guild role IDs', () => {
    expect(evaluateMemberRole({ roles: [{ id: 'owner', name: 'owner' }] })).toBe('admin')
    expect(evaluateMemberRole({ roles: [{ id: 'admin', name: 'admin' }] })).toBe('admin')
    expect(evaluateMemberRole({ roles: [{ id: 'owner' }] })).toBe('admin')
    expect(evaluateMemberRole({ roles: [{ id: '1', name: '群主' }] })).toBe('admin')
    expect(evaluateMemberRole({ roles: [{ id: '2', name: '管理员' }] })).toBe('admin')
    expect(evaluateMemberRole({ roles: [{ id: 'member', name: '成员' }, { id: 'admin' }] })).toBe('admin')
    expect(evaluateMemberRole({ roles: ['owner'] })).toBe('admin')
    expect(evaluateMemberRole({ roles: ['member'] })).toBe('member')
    expect(evaluateMemberRole({ role: 'owner' })).toBe('admin')
    expect(evaluateMemberRole({ role: 'admin' })).toBe('admin')
    expect(evaluateMemberRole({ role: 'member' })).toBe('member')
    expect(evaluateMemberRole({ data: { role: 'owner' } })).toBe('admin')
    expect(evaluateMemberRole({ is_owner: true })).toBe('admin')

    // NTQQ GroupMemberRole numeric enum: 4=owner, 3=admin, 2=member
    expect(evaluateMemberRole({ role: 4 }, { platform: 'ntqq' })).toBe('admin')
    expect(evaluateMemberRole({ role: 3 }, { platform: 'ntqq' })).toBe('admin')
    expect(evaluateMemberRole({ role: 2 }, { platform: 'ntqq' })).toBe('member')
    expect(evaluateMemberRole({ role: 4 }, { platform: 'discord' })).toBe('unknown')

    // QQ Guild numeric role IDs should only match on qqguild
    expect(evaluateMemberRole({ roles: [{ id: '4' }] }, { platform: 'qqguild' })).toBe('admin')
    expect(evaluateMemberRole({ roles: [{ id: '2' }] }, { platform: 'qq', guildId: 'qqguild:100' })).toBe('admin')
    expect(evaluateMemberRole({ roles: [{ id: '1' }] }, { platform: 'qqguild' })).toBe('member')
    expect(evaluateMemberRole({ roles: [{ id: '4' }] }, { platform: 'ntqq' })).toBe('unknown')

    // Empty or custom badge roles remain unknown so authoritative lookups still run
    expect(evaluateMemberRole({ roles: [] })).toBe('unknown')
    expect(evaluateMemberRole({ roles: [{ id: 'lv38', name: 'LV38 活跃成员' }] })).toBe('unknown')
    expect(evaluateMemberRole({})).toBe('unknown')
  })

  it('falls back to getGuildMember, getGuildMemberRoleList, and internal.getGroupMemberInfo', async () => {
    const harness = createMockContext()

    // 1. Missing event.member.roles -> getGuildMember returns owner
    const getGuildMember = vi.fn(async () => ({
      user: { id: 'u-owner' },
      roles: [{ id: 'owner', name: 'owner' }],
    }))
    const baseSession: any = {
      bot: { ...harness.bot, platform: 'ntqq', getGuildMember },
      platform: 'ntqq',
      guildId: 'g-100',
      channelId: 'g-100',
      userId: 'u-owner',
      isDirect: false,
      event: { user: { id: 'u-owner' }, member: { nick: '群主' } },
    }
    expect(await hasGroupAdminPermission(harness.ctx, baseSession)).toBe(true)
    expect(getGuildMember).toHaveBeenCalledWith('g-100', 'u-owner')

    // 2. getGuildMember returns empty roles -> fallback to getGuildMemberRoleList
    const getGuildMemberEmpty = vi.fn(async () => ({ user: { id: 'u-adm' }, roles: [] }))
    const getGuildMemberRoleList = vi.fn(async () => ({ data: [{ id: 'admin', name: 'admin' }] }))
    expect(
      await hasGroupAdminPermission(harness.ctx, {
        ...baseSession,
        userId: 'u-adm',
        bot: { ...harness.bot, platform: 'ntqq', getGuildMember: getGuildMemberEmpty, getGuildMemberRoleList },
      }),
    ).toBe(true)
    expect(getGuildMemberRoleList).toHaveBeenCalledWith('g-100', 'u-adm')

    // 3. getGuildMember throws -> fallback to internal.getGroupMemberInfo (string or numeric retry)
    const getGuildMemberFail = vi.fn(async () => {
      throw new Error('not implemented')
    })
    const getGroupMemberInfo = vi.fn(async (params: Record<string, unknown>) => {
      if (typeof params.group_id === 'string') {
        throw new Error('expects number')
      }
      return { role: 'owner' }
    })
    expect(
      await hasGroupAdminPermission(harness.ctx, {
        ...baseSession,
        guildId: '123456',
        channelId: '123456',
        userId: '987654',
        bot: {
          ...harness.bot,
          platform: 'ntqq',
          getGuildMember: getGuildMemberFail,
          internal: { getGroupMemberInfo },
        },
      }),
    ).toBe(true)
    expect(getGroupMemberInfo).toHaveBeenCalledTimes(2)
    expect(getGroupMemberInfo).toHaveBeenNthCalledWith(1, { group_id: '123456', user_id: '987654' })
    expect(getGroupMemberInfo).toHaveBeenNthCalledWith(2, { group_id: 123456, user_id: 987654 })

    // 4. Normal member via internal.getGroupMemberInfo (NTQQ numeric role=2) -> denied
    const getGroupMemberInfoNormal = vi.fn(async () => ({ role: 2 }))
    expect(
      await hasGroupAdminPermission(harness.ctx, {
        ...baseSession,
        userId: 'u-member',
        bot: {
          ...harness.bot,
          platform: 'ntqq',
          internal: { getGroupMemberInfo: getGroupMemberInfoNormal },
        },
      }),
    ).toBe(false)
  })
})

describe('Real LLBot CommandService integration for group permissions', () => {
  it('recognizes group owner/admin via bot.getGuildMember and bot owners via CommandService when event.member.roles is omitted', async () => {
    const app = await createTestApp()
    try {
      const bot = app.bot({ platform: 'ntqq', selfId: '20001' })

      // Simulate real NTQQ group member roles (incoming messages omit event.member.roles!)
      const memberRoles: Record<string, Array<{ id: string; name?: string }>> = {
        '10001': [{ id: 'owner', name: 'owner' }],
        '10002': [{ id: 'admin', name: 'admin' }],
        '10003': [{ id: 'member', name: 'member' }],
        '10004': [{ id: 'member', name: 'member' }], // Configured as LLBot Bot Owner below
      }
      bot.getGuildMember = vi.fn(async (_guildId: string, userId: string) => ({
        user: { id: userId },
        roles: memberRoles[userId] ?? [],
      }))

      // Configure 10004 as a Bot Owner in LLBot Command Management (using legacy luckylillia: prefix too)
      app.commands.owners.push('luckylillia:10004')

      // Load real LuckyACM plugin onto the real LLBot test app
      app.ctx.plugin(acmPlugin as any, acmPlugin.Config({}))
      await new Promise((r) => setTimeout(r, 30))

      // 1. Group Owner runs `/acm.contest on` WITHOUT event.member.roles -> MUST SUCCEED
      const ownerContestOn = await bot.receive('/acm.contest on', {
        guildId: '888888',
        userId: '10001',
        name: '群主大大',
      })
      expect(ownerContestOn.join('\n')).toContain('本群比赛提醒设置已更新')
      expect(ownerContestOn.join('\n')).toContain('开启')

      // 2. Group Admin runs `/acm.daily on 09:30` WITHOUT event.member.roles -> MUST SUCCEED
      const adminDailyOn = await bot.receive('/acm.daily on 09:30', {
        guildId: '888888',
        userId: '10002',
        name: '管理员',
      })
      expect(adminDailyOn.join('\n')).toContain('本群每日一题设置已更新')
      expect(adminDailyOn.join('\n')).toContain('09:30')

      // 3. Normal Member runs `/acm.contest off` -> MUST BE DENIED
      const memberContestOff = await bot.receive('/acm.contest off', {
        guildId: '888888',
        userId: '10003',
        name: '普通群员',
      })
      expect(memberContestOff.join('\n')).toContain('需要群管理员权限')

      // 4. Normal Member runs `/acm.daily off` -> MUST BE DENIED
      const memberDailyOff = await bot.receive('/acm.daily off', {
        guildId: '888888',
        userId: '10003',
        name: '普通群员',
      })
      expect(memberDailyOff.join('\n')).toContain('需要群管理员权限')

      // 5. Bot Owner (even as a normal member in the group) runs `/acm.contest off` & `/acm.daily off` -> MUST SUCCEED
      const botOwnerContestOff = await bot.receive('/acm.contest off', {
        guildId: '888888',
        userId: '10004',
        name: '机器人主人',
      })
      expect(botOwnerContestOff.join('\n')).toContain('本群比赛提醒设置已更新')
      expect(botOwnerContestOff.join('\n')).toContain('关闭')

      const botOwnerDailyOff = await bot.receive('/acm.daily off', {
        guildId: '888888',
        userId: '10004',
        name: '机器人主人',
      })
      expect(botOwnerDailyOff.join('\n')).toContain('本群每日一题设置已更新')

      // 6. Group Owner with stale/custom badge in event.member.roles still succeeds via getGuildMember
      const ownerWithBadge = await bot.receive('/acm.contest on 08:15', {
        guildId: '888888',
        userId: '10001',
        event: {
          member: {
            nick: '永久拉黑{team.name}出题组',
            roles: [{ id: 'lv38', name: 'LV38' }],
          },
        },
      })
      expect(ownerWithBadge.join('\n')).toContain('本群比赛提醒设置已更新')
      expect(ownerWithBadge.join('\n')).toContain('08:15')

      // 7. Native authority='admin' commands (acm.bind) align with group owner/admin/bot owner vs member
      const ownerBindView = await bot.receive('/acm.bind', {
        guildId: '888888',
        userId: '10001',
      })
      expect(ownerBindView.join('\n')).toContain('本群当前未固定绑定外榜')

      const memberBindView = await bot.receive('/acm.bind', {
        guildId: '888888',
        userId: '10003',
      })
      expect(memberBindView.join('\n')).toContain('没有权限')

      const botOwnerBindView = await bot.receive('/acm.bind', {
        guildId: '888888',
        userId: '10004',
      })
      expect(botOwnerBindView.join('\n')).toContain('本群当前未固定绑定外榜')

      // 8. Direct / private chat user can toggle their own reminders
      const directToggle = await bot.receive('/acm.contest on 08:00', {
        userId: '10003',
      })
      expect(directToggle.join('\n')).toContain('本群比赛提醒设置已更新')
    } finally {
      await app.dispose()
    }
  })

  it('allows group owner resolved via getGuildMember for daily reroll and @Bot NL config', async () => {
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
                  { contestId: 1901, index: 'D', name: 'Yet Another Monster Fight', rating: 1700, tags: ['dp'] },
                ],
                problemStatistics: [
                  { contestId: 1900, index: 'C', solvedCount: 15000 },
                  { contestId: 1901, index: 'D', solvedCount: 12000 },
                ],
              },
            }),
        },
      ],
      aiChat: async () => ({
        text: JSON.stringify({
          needsClarification: false,
          summary: '开启每日比赛提醒，推送时间 08:45',
          patch: {
            contestReminder: { enabled: true, pushTime: '08:45' },
          },
        }),
        ai: 'agy-cli',
        model: 'gemini-2.5-pro',
      }),
    })

    // Bot resolves userId 'owner-1' as group owner via getGuildMember, even when event.member.roles is empty
    harness.bot.getGuildMember = vi.fn(async (_guildId: string, userId: string) => ({
      user: { id: userId },
      roles: userId === 'owner-1' ? [{ id: 'owner', name: 'owner' }] : [{ id: 'member', name: 'member' }],
    }))

    let toggle = 0
    const service = apply(harness.ctx, {}, { dataDir, rng: () => (toggle++ % 2) / 2 })
    await service.initialize()
    await service.updateGroupConfig('group-900', {
      dailyProblem: { enabled: true, source: 'codeforces', tags: ['dp'], includeBrief: false },
    })

    // Pin initial daily problem
    await harness.runCommand('每日一题', [''], {}, { groupId: 'group-900', userId: 'member-1' })
    const firstId = service.store.getLatestDailyProblem('group-900')?.problem.problemId
    expect(firstId).toBeDefined()

    // Group owner (with empty event.member.roles!) rerolls daily problem
    const ownerReroll = await harness.runCommand(
      '每日一题',
      ['换题'],
      {},
      { groupId: 'group-900', userId: 'owner-1', isAdmin: false },
    )
    expect(ownerReroll.returned).not.toContain('需要群管理员权限')
    expect(service.store.getLatestDailyProblem('group-900')?.problem.problemId).not.toBe(firstId)

    // Group owner (with empty event.member.roles!) uses @Bot NL config
    const nlRes = await harness.emitBotMessage({
      groupId: 'group-900',
      userId: 'owner-1',
      isAdmin: false,
      atSelf: true,
      content: '帮我把每日比赛提醒改成每天早上8点45开启',
    })
    expect(nlRes.passedThrough).toBe(false)
    expect(nlRes.replies[0]).toContain('08:45')

    harness.disposeAll()
  })
})
