import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizeConfig } from '../src/config.js'
import { AcmStateStore, apply, WEBUI_API_PREFIX } from '../src/index.js'
import { atomicWriteJson, readJsonFileSafely } from '../src/utils/storage.js'
import { createJsonResponse, createMockContext } from './helpers/mock-context.js'
// @ts-expect-error ESM script module without .d.ts
import {
  backupPluginStateAndConfig,
  rollbackPluginDir,
  swapStagedPluginDir,
  verifyStateAndConfigPreserved,
} from '../scripts/update-helpers.mjs'

const tempDirs: string[] = []
function makeTempDir(prefix = 'lucky-acm-persist-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Non-destructive persistence, reload safety, backups, and staged updates', () => {
  it('recovers automatically from rolling .bak when primary JSON file is corrupted', async () => {
    const dir = makeTempDir()
    const filePath = path.join(dir, 'groups.json')

    await atomicWriteJson(filePath, { g1: { v: 1 } })
    await atomicWriteJson(filePath, { g1: { v: 2 } })
    expect(existsSync(`${filePath}.bak`)).toBe(true)

    // Corrupt primary file as if interrupted mid-write
    writeFileSync(filePath, '{ "g1": { "v": ', 'utf8')

    const recovered = await readJsonFileSafely<Record<string, { v: number }>>(filePath, {})
    expect(recovered).toEqual({ g1: { v: 1 } })

    // Corrupt primary file should be archived for forensics, not silently deleted
    const files = readdirSync(dir)
    expect(files.some((f) => f.startsWith('groups.json.corrupt-'))).toBe(true)
  })

  it('preserves early in-memory writes made before dataDir attaches and merges with disk state', async () => {
    const dir = makeTempDir()
    const cfg = normalizeConfig({})

    // Seed existing group on disk from a previous run
    await atomicWriteJson(path.join(dir, 'groups.json'), {
      '10001': {
        groupId: '10001',
        contestReminder: {
          enabled: true,
          pushTime: '08:00',
          platforms: ['codeforces'],
          preAlertMinutes: 15,
          notifyWhenEmpty: false,
          alertedContestKeys: [],
        },
        updatedAtMs: 1000,
      },
    })

    // Start new store with dataDir not yet attached and mutate a different group
    const store = new AcmStateStore(() => cfg, undefined, '0.1.1')
    await store.patchGroup('20002', {
      dailyProblem: { enabled: true, pushTime: '20:30' },
    })

    // Attach storage dir later and load: must keep BOTH disk group 10001 and early write 20002
    store.setDataDir(dir)
    await store.load()
    await store.flush()

    expect(store.getGroup('10001')?.contestReminder.enabled).toBe(true)
    expect(store.getGroup('10001')?.contestReminder.pushTime).toBe('08:00')
    expect(store.getGroup('20002')?.dailyProblem.enabled).toBe(true)
    expect(store.getGroup('20002')?.dailyProblem.pushTime).toBe('20:30')

    // Verify flushed to disk
    const persisted = JSON.parse(readFileSync(path.join(dir, 'groups.json'), 'utf8'))
    expect(Object.keys(persisted).sort()).toEqual(['10001', '20002'])
  })

  it('persists ALL group state across reload (groups, daily, random, judge session, AI summary cache) & creates pre-upgrade backup', async () => {
    const dataDir = makeTempDir()
    let aiSummaryCalls = 0

    const httpRules = [
      {
        match: 'codeforces.com/api/problemset.problems',
        handler: () =>
          createJsonResponse({
            status: 'OK',
            result: {
              problems: [
                { contestId: 1375, index: 'D', name: 'Replace by MEX', rating: 1900, tags: ['constructive algorithms'] },
                { contestId: 1900, index: 'C', name: "Anji's Binary Tree", rating: 1500, tags: ['dp', 'trees'] },
              ],
              problemStatistics: [
                { contestId: 1375, index: 'D', solvedCount: 14000 },
                { contestId: 1900, index: 'C', solvedCount: 15000 },
              ],
            },
          }),
      },
      {
        match: 'luogu.com.cn/problem/CF1375D',
        handler: () =>
          createJsonResponse({
            data: {
              problem: {
                pid: 'CF1375D',
                name: 'Replace by MEX',
                contenu: {
                  description: '给定长度为 n 的数组 a，每次可将任意元素替换为当前数组的 MEX，在 2n 次操作内使其非降。',
                  formatI: '1 <= T <= 200, 1 <= n <= 1000',
                  formatO: '输出操作序列',
                  locale: 'zh-CN',
                },
                samples: [['3\n2 2 3', '0']],
                limits: { time: [1000], memory: [256000] },
              },
            },
          }),
      },
      {
        match: 'luogu.com.cn/problem/CF1900C',
        handler: () =>
          createJsonResponse({
            data: {
              problem: {
                pid: 'CF1900C',
                name: "Anji's Binary Tree",
                contenu: {
                  description: '给定有根二叉树与每点字符 L/R/U，求改写最少字符使从根可到任意叶子。',
                  formatI: '1 <= n <= 3e5',
                  formatO: '最少修改次数',
                  locale: 'zh-CN',
                },
                samples: [['3\nLRU', '1']],
                limits: { time: [2500], memory: [256000] },
              },
            },
          }),
      },
    ]

    const aiChat = async (messages: unknown) => {
      const sys = Array.isArray(messages) ? String((messages[0] as { content?: string })?.content ?? '') : ''
      if (sys.includes('题目翻译与题面精简助手')) {
        aiSummaryCalls++
        return {
          text: '给定长度为 n (1 ≤ n ≤ 1000) 的非负整数数组，每次操作可将任意位置改为整个数组的 MEX，求不超过 2n 次操作使其单调不降。',
          ai: 'mock-ai',
          model: 'mock-model',
        }
      }
      return {
        text: JSON.stringify({
          verdict: 'AC',
          score: 95,
          timeComplexity: 'O(n^2)',
          spaceComplexity: 'O(n)',
          summary: 'MEX 构造正确，操作次数不超过 2n。',
          strengths: ['处理了 mex = n 时的破环步骤'],
          issues: [],
        }),
        ai: 'mock-ai',
        model: 'mock-model',
      }
    }

    // Boot v0.1.1 using LLBot's direct ctx.baseUrl fallback (even without ctx.storage)
    const harness1 = createMockContext({ httpRules, aiChat })
    ;(harness1.ctx as unknown as { baseUrl?: string }).baseUrl = pathToFileURL(dataDir + path.sep).href

    const svc1 = apply(harness1.ctx, {}, { pluginVersion: '0.1.1', rng: () => 0 })
    await svc1.waitUntilReady()
    expect(svc1.store.getDataDir()).toBe(dataDir)

    await svc1.updateGroupConfig('443268491', {
      contestReminder: { enabled: true, pushTime: '08:00' },
      dailyProblem: { enabled: true, pushTime: '20:00', source: 'codeforces', tags: ['dp'], ratingMin: 1200, ratingMax: 2400 },
    })
    await svc1.generateDailyProblemForGroup('443268491', { push: false })
    await svc1.pickRandomProblemForGroup('443268491', { source: 'codeforces', tags: ['constructive algorithms'], ratingMin: 1800, ratingMax: 2000 })
    await svc1.selectProblemForGroup('443268491', '随机题', { userId: 'u1', userName: 'Rose' })
    await svc1.judgeSolutionForGroup('443268491', '若 mex=n 换一个错位位置，否则放到 a[mex]。', { userId: 'u1', userName: 'Rose' })

    const summaryCallsBeforeReload = aiSummaryCalls
    expect(summaryCallsBeforeReload).toBeGreaterThan(0)

    // Graceful dispose (simulating LLBot reloadPackage -> stop(rt))
    await svc1.dispose()
    harness1.disposeAll()

    // Verify all state files exist on disk
    for (const f of ['groups.json', 'daily-history.json', 'random-history.json', 'judge-sessions.json', 'summary-cache.json', 'state-meta.json']) {
      expect(existsSync(path.join(dataDir, f))).toBe(true)
    }

    // Boot upgraded v0.2.0 against the same dataDir via direct ctx.storage
    const harness2 = createMockContext({ storageDir: dataDir, httpRules, aiChat })
    const svc2 = apply(harness2.ctx, {}, { pluginVersion: '0.2.0', rng: () => 0 })
    await svc2.waitUntilReady()

    // 1. Group settings preserved
    const g2 = svc2.store.getGroup('443268491')
    expect(g2?.contestReminder.enabled).toBe(true)
    expect(g2?.contestReminder.pushTime).toBe('08:00')
    expect(g2?.dailyProblem.pushTime).toBe('20:00')
    expect(g2?.dailyProblem.ratingMax).toBe(2400)

    // 2. Daily history, random pick history, and active judge session + attempts preserved
    expect(svc2.store.getDailyHistory('443268491')).toHaveLength(1)
    expect(svc2.store.getLatestRandomPick('443268491')?.problem.problemId).toBe('CF1375D')
    const restoredSession = svc2.store.getJudgeSession('443268491')
    expect(restoredSession?.problem.problemId).toBe('CF1375D')
    expect(restoredSession?.attempts).toHaveLength(1)
    expect(restoredSession?.attempts[0].result.verdict).toBe('AC')

    // 3. Cached AI summary hydrated — re-summarizing CF1375D does NOT burn another AI call
    const cachedSummary = await svc2.summarizer.summarize({
      key: 'codeforces:1375d',
      platform: 'codeforces',
      problemId: 'CF1375D',
      title: 'Replace by MEX',
      url: 'https://codeforces.com/contest/1375/problem/D',
      tags: [],
      statement: restoredSession?.problem.statement,
    })
    expect(cachedSummary?.source).toBe('ai')
    expect(aiSummaryCalls).toBe(summaryCallsBeforeReload)

    // 4. Automatic pre-upgrade backup snapshot created for 0.1.1 -> 0.2.0
    const backups = await svc2.store.listBackups()
    expect(backups.some((b) => b.fileName.startsWith('pre-upgrade-0.1.1-to-0.2.0-'))).toBe(true)

    await svc2.dispose()
    harness2.disposeAll()
  })

  it('supports WebUI state snapshot export, backup creation, merge import, replace restore, and path-traversal rejection', async () => {
    const dataDir = makeTempDir()
    const harness = createMockContext({ storageDir: dataDir })
    const service = apply(harness.ctx, {}, { dataDir })
    await service.waitUntilReady()

    await service.updateGroupConfig('group-A', {
      contestReminder: { enabled: true, pushTime: '08:15' },
    })

    const webuiHandler = harness.webuiRoutes.get(WEBUI_API_PREFIX)!
    const callWebui = (subPath: string, init?: RequestInit) =>
      webuiHandler.fetch(new Request(`http://127.0.0.1${WEBUI_API_PREFIX}${subPath}`, init))

    // Create manual backup via WebUI API
    const createRes = await callWebui('/state/backups/create', {
      method: 'POST',
      body: JSON.stringify({ reason: 'before-edit' }),
    })
    const createJson = (await createRes.json()) as { success: boolean; data: { backup: { fileName: string } } }
    expect(createJson.success).toBe(true)
    const backupFile = createJson.data.backup.fileName

    // Export snapshot JSON
    const exportRes = await callWebui('/state/export')
    const exportJson = (await exportRes.json()) as { success: boolean; data: { snapshot: Record<string, unknown> } }
    expect(exportJson.success).toBe(true)

    // Modify group-A and add group-B
    await service.updateGroupConfig('group-A', { contestReminder: { enabled: false, pushTime: '10:00' } })
    await service.updateGroupConfig('group-B', { dailyProblem: { enabled: true, pushTime: '21:00' } })

    // Merge import restores group-A while preserving group-B
    const mergeRes = await callWebui('/state/import', {
      method: 'POST',
      body: JSON.stringify({ snapshot: exportJson.data.snapshot, mode: 'merge' }),
    })
    const mergeJson = (await mergeRes.json()) as {
      success: boolean
      data: { groupsImported: number; preImportBackupFile?: string }
    }
    expect(mergeJson.success).toBe(true)
    expect(mergeJson.data.preImportBackupFile).toBeTruthy()
    expect(service.store.getGroup('group-A')?.contestReminder.enabled).toBe(true)
    expect(service.store.getGroup('group-A')?.contestReminder.pushTime).toBe('08:15')
    expect(service.store.getGroup('group-B')?.dailyProblem.enabled).toBe(true)

    // Replace restore from backupFile removes group-B and restores exact snapshot
    const restoreRes = await callWebui('/state/backups/restore', {
      method: 'POST',
      body: JSON.stringify({ fileName: backupFile, mode: 'replace' }),
    })
    const restoreJson = (await restoreRes.json()) as { success: boolean }
    expect(restoreJson.success).toBe(true)
    expect(service.store.getGroup('group-A')?.contestReminder.enabled).toBe(true)
    expect(service.store.getGroup('group-B')).toBeUndefined()

    // Reject path traversal filename
    const badRes = await callWebui('/state/backups/restore', {
      method: 'POST',
      body: JSON.stringify({ fileName: '../groups.json', mode: 'merge' }),
    })
    expect(badRes.status).toBe(500)

    await service.dispose()
    harness.disposeAll()
  })

  it('performs non-destructive staged swap & rollback without touching plugins.json or plugin-data', () => {
    const llbotRoot = makeTempDir('lucky-acm-llbot-')
    const pkgName = 'luckylillia-plugin-acm'
    const pluginDest = path.join(llbotRoot, 'data', 'plugins', pkgName)
    const instDir = path.join(llbotRoot, 'data', 'instances', 'default')
    const sharedDir = path.join(instDir, 'plugin-data', pkgName, 'shared')

    // Populate simulated live LLBot installation (v0.1.0 + user plugins.json + group state)
    mkdirSync(path.join(pluginDest, 'lib'), { recursive: true })
    mkdirSync(path.join(pluginDest, 'webui'), { recursive: true })
    mkdirSync(sharedDir, { recursive: true })

    writeFileSync(
      path.join(pluginDest, 'package.json'),
      JSON.stringify({ name: pkgName, version: '0.1.0', main: './lib/index.js', llbot: { webui: 'webui/index.js' } }),
    )
    writeFileSync(path.join(pluginDest, 'lib', 'index.js'), 'export const version = "0.1.0";\n')
    writeFileSync(path.join(pluginDest, 'webui', 'index.js'), 'export default function() {}\n')

    const originalPluginsJson = {
      version: 1,
      entries: [
        {
          id: '4b626162',
          name: pkgName,
          config: { contests: { defaultPushTime: '08:00' }, dailyProblem: { defaultMode: 'ai-generate' } },
        },
      ],
    }
    writeFileSync(path.join(instDir, 'plugins.json'), JSON.stringify(originalPluginsJson, null, 2))
    writeFileSync(path.join(sharedDir, 'groups.json'), JSON.stringify({ '443268491': { groupId: '443268491' } }))
    writeFileSync(path.join(sharedDir, 'judge-sessions.json'), JSON.stringify({ '443268491': { problem: { key: 'codeforces:1375D' } } }))

    // 1. Pre-update backup
    const before = backupPluginStateAndConfig(llbotRoot, pkgName, {
      reason: 'pre-test-update',
      pluginVersion: '0.1.1',
    })
    expect(before).toHaveLength(1)
    expect(before[0].counts.groups).toBe(1)
    expect(before[0].counts.judgeSessions).toBe(1)
    expect(before[0].backupFile && existsSync(before[0].backupFile)).toBe(true)

    // 2. Broken staging dir (missing lib/index.js) must fail BEFORE touching live plugin
    const badStage = path.join(llbotRoot, 'data', 'temp', 'bad-stage')
    mkdirSync(badStage, { recursive: true })
    writeFileSync(path.join(badStage, 'package.json'), JSON.stringify({ name: pkgName, version: '0.1.1', main: './lib/index.js' }))
    expect(() => swapStagedPluginDir({ llbotRoot, packageName: pkgName, stageDir: badStage })).toThrow(/missing entry file/)
    expect(JSON.parse(readFileSync(path.join(pluginDest, 'package.json'), 'utf8')).version).toBe('0.1.0')

    // 3. Valid staging dir (v0.1.1) swaps atomically & preserves plugins.json and plugin-data
    const goodStage = path.join(llbotRoot, 'data', 'temp', 'good-stage')
    mkdirSync(path.join(goodStage, 'lib'), { recursive: true })
    mkdirSync(path.join(goodStage, 'webui'), { recursive: true })
    writeFileSync(
      path.join(goodStage, 'package.json'),
      JSON.stringify({ name: pkgName, version: '0.1.1', main: './lib/index.js', llbot: { webui: 'webui/index.js' } }),
    )
    writeFileSync(path.join(goodStage, 'lib', 'index.js'), 'export const version = "0.1.1";\n')
    writeFileSync(path.join(goodStage, 'webui', 'index.js'), 'export default function() {}\n')

    const swap = swapStagedPluginDir({ llbotRoot, packageName: pkgName, stageDir: goodStage })
    expect(swap.version).toBe('0.1.1')
    expect(swap.rollbackDir && existsSync(swap.rollbackDir)).toBe(true)

    const verify = verifyStateAndConfigPreserved(llbotRoot, pkgName, before)
    expect(verify.ok).toBe(true)
    expect(JSON.parse(readFileSync(path.join(instDir, 'plugins.json'), 'utf8'))).toEqual(originalPluginsJson)

    // 4. Rollback restores v0.1.0 cleanly while still preserving plugins.json & plugin-data
    const rolled = rollbackPluginDir({ llbotRoot, packageName: pkgName })
    expect(rolled.version).toBe('0.1.0')
    expect(JSON.parse(readFileSync(path.join(pluginDest, 'package.json'), 'utf8')).version).toBe('0.1.0')
    expect(verifyStateAndConfigPreserved(llbotRoot, pkgName, before).ok).toBe(true)
  })
})
