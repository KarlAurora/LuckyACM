import { fileURLToPath } from 'node:url'
import type { Context } from '@luckylillia-dev/plugin-sdk'
import { registerAcmCommands } from './commands.js'
import { Config, normalizeConfig, type PluginConfig } from './config.js'
import { LuckyAcmService, PLUGIN_VERSION, type LuckyAcmServiceOptions } from './service.js'
import type { AcmContext } from './types.js'
import { formatErrorMessage } from './utils/text.js'
import { registerWebUIApi } from './webui-api.js'

export const name = 'acm'
export const inject = ['bots', 'commands', 'http', 'timer'] as const

export { Config, normalizeConfig, PLUGIN_VERSION }
export type { PluginConfig }
export { LuckyAcmService } from './service.js'
export { ContestTrackerService } from './contests/service.js'
export { ScoreboardService } from './scoreboard/service.js'
export { ScoreboardImageRenderer, findSystemBrowserExecutable } from './scoreboard/renderer.js'
export { renderScoreboardHtml } from './scoreboard/template.js'
export { UserProfileService } from './users/service.js'
export {
  detectRasterImageMime,
  fetchAtCoderUserProfile,
  fetchCodeforcesUserProfile,
  fetchTrustedAvatarImage,
  formatRelativeTimeZh,
  parseAtCoderRatingHistory,
  parseAtCoderUserPageHtml,
  parseUserQueryTarget,
  resolveAtCoderRankStyle,
  resolveCodeforcesRankStyle,
  validateUserHandle,
} from './users/providers.js'
export { renderUserProfileHtml, PROFILE_ROOT_ID } from './users/template.js'
export {
  computeCcpcRevealThreshold,
  computeXcpcioBoardSnapshot,
  orderTeamHiddenProblemsCcpc,
  resolveScoreboardViewMeta,
} from './scoreboard/xcpcio.js'
export { OjProblemService, parseProblemReference } from './problems/fetcher.js'
export { DailyProblemEngine, parseNumericRangeToken, resolveRandomPickIntent } from './problems/daily.js'
export { isKnownAlgorithmTag } from './problems/tags.js'
export { AcmAiClient } from './ai/client.js'
export { parseNaturalLanguageConfig, isLikelyNaturalLanguageConfigIntent } from './ai/config-parser.js'
export { generateDailyProblemWithAi, recommendProblemByNaturalLanguage } from './ai/problem-generator.js'
export { ProblemSummarizer, buildStructuredFallbackSummary } from './ai/problem-summarizer.js'
export { judgeSolutionApproach, generateProgressiveHint } from './ai/solution-judge.js'
export { hasCustomDomainPermission, hasGroupAdminPermission } from './commands.js'
export { CommandRateLimiter, LruCache, SingleflightMap } from './utils/concurrency.js'
export {
  DAILY_PROBLEM_GRACE_MINUTES,
  formatDailyCycleRange,
  getDailyPushCycle,
  type DailyPushCycle,
} from './utils/time.js'
export { AcmScheduler } from './scheduler.js'
export { AcmStateStore, STATE_SCHEMA_VERSION } from './state/store.js'
export { createWebUIApiHandler, WEBUI_API_PREFIX } from './webui-api.js'
export type * from './types.js'

function resolveBaseUrlDir(ctx: Context): string | null {
  const baseUrl = (ctx as AcmContext).baseUrl
  if (typeof baseUrl !== 'string' || !baseUrl.startsWith('file://')) return null
  try {
    return fileURLToPath(baseUrl).replace(/[\\/]+$/, '')
  } catch {
    return null
  }
}

/**
 * Cordis / LuckyLilliaBot entry point for LuckyACM.
 * Registers `ctx.acm`, group commands, minute-level scheduler, dynamic `ctx.ai` / `ctx.storage` /
 * `ctx.webuiServer` bindings, live config hot-reload, and graceful persistence flush on dispose.
 */
export function apply(
  ctx: Context,
  rawConfig: Partial<PluginConfig> = {},
  options: LuckyAcmServiceOptions = {},
): LuckyAcmService {
  const service = new LuckyAcmService(ctx, rawConfig, options)

  // Resolve persistent storage deterministically BEFORE starting the scheduler:
  // 1) explicit options.dataDir (tests / overrides)
  // 2) LLBot 9.x direct `ctx.storage.dir('global')`
  // 3) LLBot `ctx.baseUrl` (file://.../plugin-data/<pkg>/shared/ set before apply() runs)
  // 4) fallback Cordis `ctx.inject(['storage'])`
  let storageDirPromise: Promise<string | null> | undefined
  if (options.dataDir) {
    storageDirPromise = Promise.resolve(options.dataDir)
  } else if (ctx.storage && typeof ctx.storage.dir === 'function') {
    storageDirPromise = ctx.storage.dir('global').catch((err) => {
      service.logger.warn(`获取 ctx.storage 目录失败：${formatErrorMessage(err)}`)
      return resolveBaseUrlDir(ctx)
    })
  } else {
    const baseDir = resolveBaseUrlDir(ctx)
    if (baseDir) {
      storageDirPromise = Promise.resolve(baseDir)
    }
    ctx.inject(['storage'], (subCtx) => {
      if (subCtx.storage && typeof subCtx.storage.dir === 'function') {
        void subCtx.storage
          .dir('global')
          .then((dir) => service.attachStorageDir(dir))
          .catch((err) => {
            service.logger.warn(`初始化持久化目录失败：${formatErrorMessage(err)}`)
          })
      }
    })
  }

  // Dynamically bind LuckyGemini (`AgyAiProviderService`) or `@luckylillia/plugin-aiprovider`
  ctx.inject(['ai'], (subCtx) => {
    const aiCtx = subCtx as AcmContext
    if (!aiCtx.ai) return
    const detach = service.ai.attachAiProvider(aiCtx.ai)
    service.logger.info(`已自动接入 LLBot AI 服务 (ctx.ai)：${service.ai.getStatus().activeBackendLabel}`)
    subCtx.effect(() => detach)
  })

  // Dynamically bind optional LLBot Puppeteer service for scoreboard HTML -> PNG export
  ctx.inject(['puppeteer'], (subCtx) => {
    const pupCtx = subCtx as AcmContext
    if (!pupCtx.puppeteer) return
    const detach = service.scoreboard.attachPuppeteer(pupCtx.puppeteer)
    service.logger.info('已自动接入 LLBot Puppeteer 服务 (ctx.puppeteer) 用于渲染榜单图片')
    subCtx.effect(() => detach)
  })

  // Mount WebUI API when available
  registerWebUIApi(ctx, service)

  // Register commands & optional @Bot NL config listener
  let commandHandle = registerAcmCommands(ctx, service)
  let isEffectDisposed = false
  let updateChain: Promise<void> = Promise.resolve()

  ctx.effect(() => async () => {
    isEffectDisposed = true
    await updateChain.catch(() => {})
    commandHandle.dispose()
    await service.dispose()
  })

  ctx.on('internal/update', (nextConfig: Partial<PluginConfig>) => {
    updateChain = updateChain
      .then(async () => {
        if (isEffectDisposed) return
        const prevCommandName = service.config.commandName
        const prevAdminReq = service.config.requireAdminForConfig
        const prevMemberSelect = service.config.judge.allowMemberSelect

        await service.updateConfig(nextConfig)
        if (isEffectDisposed) return

        if (
          service.config.commandName !== prevCommandName ||
          service.config.requireAdminForConfig !== prevAdminReq ||
          service.config.judge.allowMemberSelect !== prevMemberSelect
        ) {
          commandHandle.dispose()
          commandHandle = registerAcmCommands(ctx, service)
        }
      })
      .catch((err) => {
        service.logger.warn(`热更新配置失败：${formatErrorMessage(err)}`)
      })
  })

  void service.initialize(storageDirPromise)
  service.logger.info(
    `LuckyACM v${service.pluginVersion} 已启动（指令前缀: ${service.config.commandName}, 时区: ${service.config.timezone}）`,
  )

  return service
}
