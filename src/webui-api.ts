import type { Context } from '@luckylillia-dev/plugin-sdk'
import type { LuckyAcmService } from './service.js'
import type {
  AtCoderContestType,
  BoardFormatMode,
  CcpcRevealScope,
  ContestPlatform,
  DailyProblemMode,
  DailyProblemSource,
  GroupConfigPatch,
  RandomPickMode,
  ScoreboardTheme,
  TagMatchMode,
  UserProfilePlatform,
} from './types.js'
import { formatErrorMessage } from './utils/text.js'

export const WEBUI_API_PREFIX = '/api/lucky-acm'
const DEFAULT_MAX_BODY_BYTES = 1 * 1024 * 1024 // 1 MiB
const IMPORT_MAX_BODY_BYTES = 25 * 1024 * 1024 // 25 MiB

function ok(data: unknown, status = 200): Response {
  return Response.json({ success: true, data }, { status })
}

function fail(message: string, status = 400): Response {
  return Response.json({ success: false, message }, { status })
}

async function readRequestTextWithLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; response: Response }> {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await request.body?.cancel()
    } catch {
      // Ignore cancel error
    }
    return {
      ok: false,
      response: fail(`请求体大小超过上限 (${Math.round(maxBytes / 1024 / 1024)} MB)`, 413),
    }
  }

  if (!request.body || typeof request.body.getReader !== 'function') {
    const text = await request.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return {
        ok: false,
        response: fail(`请求体大小超过上限 (${Math.round(maxBytes / 1024 / 1024)} MB)`, 413),
      }
    }
    return { ok: true, text }
  }

  const reader = request.body.getReader()
  const decoder = new TextDecoder('utf-8')
  const chunks: string[] = []
  let totalBytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {})
        return {
          ok: false,
          response: fail(`请求体大小超过上限 (${Math.round(maxBytes / 1024 / 1024)} MB)`, 413),
        }
      }
      chunks.push(decoder.decode(value, { stream: true }))
    }
    const tail = decoder.decode()
    if (tail) chunks.push(tail)
    return { ok: true, text: chunks.join('') }
  } finally {
    reader.releaseLock()
  }
}

async function readJsonBody<T>(
  request: Request,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<{ isOk: true; value: T } | { isOk: false; response: Response }> {
  try {
    const read = await readRequestTextWithLimit(request, maxBytes)
    if (!read.ok) return { isOk: false, response: read.response }
    if (!read.text.trim()) return { isOk: true, value: {} as T }
    const parsed: unknown = JSON.parse(read.text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { isOk: false, response: fail('请求体必须为 JSON 对象', 400) }
    }
    return { isOk: true, value: parsed as T }
  } catch {
    return { isOk: false, response: fail('无效的 JSON 请求体', 400) }
  }
}

function extractSubPath(pathname: string): string {
  const idx = pathname.indexOf(WEBUI_API_PREFIX)
  if (idx < 0) return pathname
  return pathname.slice(idx + WEBUI_API_PREFIX.length) || '/'
}

/** Builds the authenticated Fetch API handler for LuckyACM's WebUI console routes. */
export function createWebUIApiHandler(service: LuckyAcmService) {
  const routes: Record<string, (request: Request, url: URL) => Response | Promise<Response>> = {
    'GET /status': () => ok(service.getStatusSnapshot()),

    'GET /groups': (_request, url) => {
      const includeDetails = url.searchParams.get('includeDetails') === '1'
      const groups = service.store.listGroups().map((group) => {
        const history = service.store.getDailyHistory(group.groupId)
        const session = service.store.getJudgeSession(group.groupId) ?? null
        if (includeDetails) {
          return {
            ...group,
            dailyHistory: history.slice(0, 15),
            activeJudgeSession: session,
          }
        }
        return {
          ...group,
          dailyHistoryCount: history.length,
          activeJudgeProblemId: session?.problem.problemId ?? null,
        }
      })
      return ok({ groups })
    },

    'POST /groups/update': async (request) => {
      const body = await readJsonBody<{ groupId?: string; patch?: GroupConfigPatch }>(request)
      if (!body.isOk) return body.response
      const groupId = String(body.value.groupId ?? '').trim()
      if (!groupId) return fail('请填写 QQ 群号 / 频道 ID', 400)
      const { group, changes } = await service.updateGroupConfig(groupId, body.value.patch ?? {})
      return ok({ group, changes })
    },

    'POST /groups/delete': async (request) => {
      const body = await readJsonBody<{ groupId?: string }>(request)
      if (!body.isOk) return body.response
      const groupId = String(body.value.groupId ?? '').trim()
      if (!groupId) return fail('请提供 groupId', 400)
      const deleted = await service.store.deleteGroup(groupId)
      return ok({ deleted })
    },

    'POST /groups/ai-config': async (request) => {
      const body = await readJsonBody<{
        groupId?: string
        instruction?: string
        dryRun?: boolean
      }>(request)
      if (!body.isOk) return body.response
      const groupId = String(body.value.groupId ?? '').trim()
      const instruction = String(body.value.instruction ?? '').trim()
      if (!groupId || !instruction) {
        return fail('请填写目标群号与自然语言配置指令', 400)
      }
      const result = await service.configureGroupByNaturalLanguage(groupId, instruction, {
        dryRun: Boolean(body.value.dryRun),
      })
      return ok(result)
    },

    'POST /contests/fetch': async (request) => {
      const body = await readJsonBody<{
        scope?: 'today' | 'upcoming'
        days?: number
        platforms?: ContestPlatform[]
        forceRefresh?: boolean
      }>(request)
      if (!body.isOk) return body.response
      const platforms =
        Array.isArray(body.value.platforms) && body.value.platforms.length > 0
          ? body.value.platforms
          : undefined
      const result =
        body.value.scope === 'upcoming'
          ? await service.contests.getUpcomingContests(platforms, {
              days: body.value.days ?? 3,
              forceRefresh: Boolean(body.value.forceRefresh),
            })
          : await service.contests.getTodayContests(platforms, {
              forceRefresh: Boolean(body.value.forceRefresh),
            })
      return ok({
        ...result,
        formatted: service.contests.formatContestMessage(result.contests, {
          warnings: result.warnings,
          includeDate: body.value.scope === 'upcoming',
        }),
      })
    },

    'POST /contests/push': async (request) => {
      const body = await readJsonBody<{
        groupId?: string
        botSid?: string
        platforms?: ContestPlatform[]
        forceRefresh?: boolean
      }>(request)
      if (!body.isOk) return body.response
      const groupId = String(body.value.groupId ?? '').trim()
      if (!groupId) return fail('请提供目标群号 groupId', 400)
      const res = await service.pushTodayContestsToGroup(groupId, {
        botSid: body.value.botSid,
        platforms: body.value.platforms,
        forceRefresh: Boolean(body.value.forceRefresh),
      })
      return ok(res)
    },

    'GET /scoreboard/contests': async (_request, url) => {
      const statusParam = url.searchParams.get('status')
      const status =
        statusParam === 'running' || statusParam === 'upcoming' || statusParam === 'finished'
          ? statusParam
          : 'all'
      const keyword = url.searchParams.get('keyword') ?? undefined
      const limit = Number(url.searchParams.get('limit') ?? 30)
      const forceRefresh = url.searchParams.get('fresh') === '1'
      const contests = await service.scoreboard.listContests({
        status,
        keyword,
        limit: Number.isFinite(limit) && limit > 0 ? limit : 30,
        forceRefresh,
      })
      return ok({ contests })
    },

    'POST /scoreboard/query': async (request) => {
      const body = await readJsonBody<{
        groupId?: string
        keyword?: string
        contestPath?: string
        contestQuery?: string
        dataBaseUrl?: string
        officialOnly?: boolean
        limit?: number
        forceRefresh?: boolean
        formatMode?: BoardFormatMode
        revealScope?: CcpcRevealScope
        theme?: ScoreboardTheme
        includeImage?: boolean
      }>(request)
      if (!body.isOk) return body.response
      const formatMode =
        body.value.formatMode === 'icpc' ||
        body.value.formatMode === 'ccpc-new' ||
        body.value.formatMode === 'auto'
          ? body.value.formatMode
          : undefined
      const revealScope =
        body.value.revealScope === 'official' || body.value.revealScope === 'all'
          ? body.value.revealScope
          : undefined
      const theme =
        body.value.theme === 'dark' || body.value.theme === 'light'
          ? body.value.theme
          : undefined
      const res = await service.queryScoreboardForGroup(body.value.groupId, {
        keyword: body.value.keyword,
        contestPath: body.value.contestPath,
        contestQuery: body.value.contestQuery,
        dataBaseUrl: body.value.dataBaseUrl,
        officialOnly: Boolean(body.value.officialOnly),
        limit: body.value.limit,
        forceRefresh: Boolean(body.value.forceRefresh),
        formatMode,
        revealScope,
        theme,
        renderImage: body.value.includeImage !== false,
      })
      return ok({
        results: res.results,
        message: res.message,
        html: res.html,
        imageDataUrl: res.image ? `data:image/png;base64,${res.image.png.toString('base64')}` : null,
        imageWidth: res.image?.width ?? null,
        imageHeight: res.image?.height ?? null,
        renderBackend: res.image?.backend ?? null,
        renderDurationMs: res.image?.durationMs ?? null,
        renderError: res.renderError ?? null,
      })
    },

    'POST /users/query': async (request) => {
      const body = await readJsonBody<{
        platform?: string
        handle?: string
        contestType?: string
        recentLimit?: number
        forceRefresh?: boolean
        theme?: ScoreboardTheme
        includeImage?: boolean
      }>(request)
      if (!body.isOk) return body.response
      const rawPlat = String(body.value.platform ?? '').trim().toLowerCase()
      const platform: UserProfilePlatform | null =
        rawPlat === 'cf' || rawPlat === 'codeforces'
          ? 'codeforces'
          : rawPlat === 'at' || rawPlat === 'atcoder'
            ? 'atcoder'
            : null
      if (!platform) {
        return fail('请指定查询平台 platform（codeforces 或 atcoder）', 400)
      }
      const handle = String(body.value.handle ?? '').trim()
      if (!handle) {
        return fail('请填写要查询的用户名 handle', 400)
      }
      const contestType: AtCoderContestType | undefined =
        platform === 'atcoder'
          ? body.value.contestType === 'heuristic'
            ? 'heuristic'
            : 'algo'
          : undefined
      const theme: ScoreboardTheme | undefined =
        body.value.theme === 'dark' || body.value.theme === 'light' ? body.value.theme : undefined
      const recentNum = Number(body.value.recentLimit)
      const res = await service.queryUserProfile({
        platform,
        handle,
        contestType,
        recentLimit: Number.isFinite(recentNum) && recentNum > 0 ? recentNum : undefined,
        forceRefresh: Boolean(body.value.forceRefresh),
        theme,
        renderImage: body.value.includeImage !== false,
      })
      const { buffer: _avatarBuffer, ...serializableAvatar } = res.profile.avatar
      return ok({
        profile: {
          ...res.profile,
          avatar: serializableAvatar,
        },
        message: res.message,
        html: res.html,
        imageDataUrl: res.image ? `data:image/png;base64,${res.image.png.toString('base64')}` : null,
        imageWidth: res.image?.width ?? null,
        imageHeight: res.image?.height ?? null,
        renderBackend: res.image?.backend ?? null,
        renderDurationMs: res.image?.durationMs ?? null,
        renderError: res.renderError ?? null,
      })
    },

    'POST /daily/preview': async (request) => {
      const body = await readJsonBody<{
        groupId?: string
        modeOverride?: DailyProblemMode
        forceRegenerate?: boolean
      }>(request)
      if (!body.isOk) return body.response
      const groupId = String(body.value.groupId ?? 'preview').trim() || 'preview'
      const res = await service.generateDailyProblemForGroup(groupId, {
        modeOverride: body.value.modeOverride,
        forceRegenerate: Boolean(body.value.forceRegenerate),
        push: false,
        recordHistory: groupId !== 'preview',
      })
      return ok(res)
    },

    'POST /daily/push': async (request) => {
      const body = await readJsonBody<{
        groupId?: string
        botSid?: string
        modeOverride?: DailyProblemMode
        forceRegenerate?: boolean
      }>(request)
      if (!body.isOk) return body.response
      const groupId = String(body.value.groupId ?? '').trim()
      if (!groupId) return fail('请提供目标群号 groupId', 400)
      const res = await service.generateDailyProblemForGroup(groupId, {
        modeOverride: body.value.modeOverride,
        forceRegenerate: Boolean(body.value.forceRegenerate),
        push: true,
        recordHistory: true,
        markScheduledPush: true,
        botSid: body.value.botSid,
      })
      return ok(res)
    },

    'POST /problems/random': async (request) => {
      const body = await readJsonBody<{
        groupId?: string
        botSid?: string
        query?: string
        mode?: RandomPickMode
        source?: DailyProblemSource
        tags?: string[]
        tagMatchMode?: TagMatchMode
        ratingMin?: number
        ratingMax?: number
        luoguDifficultyMin?: number
        luoguDifficultyMax?: number
        hideTags?: boolean
        push?: boolean
      }>(request)
      if (!body.isOk) return body.response
      const groupId = String(body.value.groupId ?? 'preview').trim() || 'preview'
      if (body.value.push && !body.value.groupId?.trim()) {
        return fail('推送到群需要填写目标群号 groupId', 400)
      }
      const res = await service.pickRandomProblemForGroup(
        groupId,
        {
          query: body.value.query,
          mode: body.value.mode,
          source: body.value.source,
          tags: Array.isArray(body.value.tags) ? body.value.tags : undefined,
          tagMatchMode: body.value.tagMatchMode,
          ratingMin: body.value.ratingMin,
          ratingMax: body.value.ratingMax,
          luoguDifficultyMin: body.value.luoguDifficultyMin,
          luoguDifficultyMax: body.value.luoguDifficultyMax,
          hideTags: typeof body.value.hideTags === 'boolean' ? body.value.hideTags : undefined,
        },
        {
          push: Boolean(body.value.push),
          botSid: body.value.botSid,
        },
      )
      return ok(res)
    },

    'POST /judge/select': async (request) => {
      const body = await readJsonBody<{
        groupId?: string
        targetRef?: string
      }>(request)
      if (!body.isOk) return body.response
      const groupId = String(body.value.groupId ?? 'webui-lab').trim() || 'webui-lab'
      const targetRef = String(body.value.targetRef ?? '').trim()
      if (!targetRef) return fail('请填写题号或在线 OJ 题目链接', 400)
      const res = await service.selectProblemForGroup(groupId, targetRef, {
        userId: 'webui',
        userName: 'WebUI 管理员',
      })
      return ok(res)
    },

    'POST /judge/evaluate': async (request) => {
      const body = await readJsonBody<{
        groupId?: string
        problemRef?: string
        approach?: string
        userName?: string
      }>(request)
      if (!body.isOk) return body.response
      const groupId = String(body.value.groupId ?? 'webui-lab').trim() || 'webui-lab'
      const approach = String(body.value.approach ?? '').trim()
      if (!approach) return fail('请填写待判定的做法简述', 400)
      const res = await service.judgeSolutionForGroup(
        groupId,
        approach,
        {
          userId: 'webui',
          userName: String(body.value.userName ?? 'WebUI 测试者').trim() || 'WebUI 测试者',
        },
        { inlineProblemRef: body.value.problemRef },
      )
      return ok(res)
    },

    'GET /state/export': () => ok({ snapshot: service.store.exportSnapshot('webui-export') }),

    'POST /state/import': async (request) => {
      const body = await readJsonBody<{ snapshot?: unknown; mode?: 'merge' | 'replace' }>(
        request,
        IMPORT_MAX_BODY_BYTES,
      )
      if (!body.isOk) return body.response
      const snapshot = body.value.snapshot ?? body.value
      const mode = body.value.mode === 'replace' ? 'replace' : 'merge'
      const result = await service.importStateSnapshot(snapshot, { mode })
      return ok(result)
    },

    'GET /state/backups': async () => {
      const backups = await service.store.listBackups()
      return ok({ backups, persistence: service.store.getPersistenceInfo() })
    },

    'POST /state/backups/create': async (request) => {
      const body = await readJsonBody<{ reason?: string }>(request)
      if (!body.isOk) return body.response
      const reason = typeof body.value.reason === 'string' && body.value.reason.trim()
        ? body.value.reason.trim()
        : 'manual'
      const backup = await service.createStateBackup(reason)
      return ok({ backup })
    },

    'POST /state/backups/restore': async (request) => {
      const body = await readJsonBody<{ fileName?: string; mode?: 'merge' | 'replace' }>(request)
      if (!body.isOk) return body.response
      const fileName = String(body.value.fileName ?? '').trim()
      if (!fileName) return fail('请提供要恢复的快照文件名 fileName', 400)
      const mode = body.value.mode === 'replace' ? 'replace' : 'merge'
      const result = await service.restoreStateBackup(fileName, { mode })
      return ok(result)
    },

    'GET /logs': () => ok({ logs: service.store.getLogs() }),

    'POST /logs/clear': () => {
      service.store.clearLogs()
      return ok({ cleared: true })
    },
  }

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url)
      const subPath = extractSubPath(url.pathname)
      const method = request.method.toUpperCase()
      const handler = routes[`${method} ${subPath}`]
      if (!handler) {
        return fail(`未知接口路径：${method} ${subPath}`, 404)
      }
      try {
        await service.waitUntilReady()
        return await handler(request, url)
      } catch (err) {
        service.logger.error(`WebUI API 错误 (${method} ${subPath})`, err)
        return fail(formatErrorMessage(err), 500)
      }
    },
  }
}

/** Mounts LuckyACM's WebUI REST API once `webuiServer` becomes available. */
export function registerWebUIApi(ctx: Context, service: LuckyAcmService): void {
  ctx.inject(['webuiServer'], (subCtx) => {
    const handler = createWebUIApiHandler(service)
    const dispose = subCtx.webuiServer.route(WEBUI_API_PREFIX, handler)
    service.logger.info(`WebUI 控制台 API 已挂载：${WEBUI_API_PREFIX}`)
    subCtx.effect(() => () => {
      dispose()
    })
  })
}
