import type { Context } from '@luckylillia-dev/plugin-sdk'
import { registerAcmCommands } from './commands.js'
import { Config, normalizeConfig, type PluginConfig } from './config.js'
import { LuckyAcmService, type LuckyAcmServiceOptions } from './service.js'
import type { AcmContext } from './types.js'
import { formatErrorMessage } from './utils/text.js'
import { registerWebUIApi } from './webui-api.js'

export const name = 'acm'
export const inject = ['bots', 'commands', 'http', 'timer'] as const

export { Config, normalizeConfig }
export type { PluginConfig }
export { LuckyAcmService } from './service.js'
export { ContestTrackerService } from './contests/service.js'
export { ScoreboardService } from './scoreboard/service.js'
export { OjProblemService, parseProblemReference } from './problems/fetcher.js'
export { DailyProblemEngine, parseNumericRangeToken, resolveRandomPickIntent } from './problems/daily.js'
export { isKnownAlgorithmTag } from './problems/tags.js'
export { AcmAiClient } from './ai/client.js'
export { parseNaturalLanguageConfig, isLikelyNaturalLanguageConfigIntent } from './ai/config-parser.js'
export { generateDailyProblemWithAi, recommendProblemByNaturalLanguage } from './ai/problem-generator.js'
export { ProblemSummarizer, buildStructuredFallbackSummary } from './ai/problem-summarizer.js'
export { judgeSolutionApproach, generateProgressiveHint } from './ai/solution-judge.js'
export { AcmScheduler } from './scheduler.js'
export { AcmStateStore } from './state/store.js'
export { createWebUIApiHandler, WEBUI_API_PREFIX } from './webui-api.js'
export type * from './types.js'

/**
 * Cordis / LuckyLilliaBot entry point for LuckyACM.
 * Registers `ctx.acm`, group commands, minute-level scheduler, dynamic `ctx.ai` / `ctx.storage` /
 * `ctx.webuiServer` bindings, and live config hot-reload.
 */
export function apply(
  ctx: Context,
  rawConfig: Partial<PluginConfig> = {},
  options: LuckyAcmServiceOptions = {},
): LuckyAcmService {
  const service = new LuckyAcmService(ctx, rawConfig, options)

  // Initialize persistent storage: LLBot 9.x attaches `ctx.storage` directly on `ctx`
  // (not as a Cordis `provide('storage')` service), so check it directly first.
  const initStorage = (storage: Context['storage']) => {
    void storage
      .dir('global')
      .then((dir) => service.attachStorageDir(dir))
      .catch((err) => {
        service.logger.warn(`初始化持久化目录失败：${formatErrorMessage(err)}`)
      })
  }
  if (ctx.storage && typeof ctx.storage.dir === 'function') {
    initStorage(ctx.storage)
  } else {
    ctx.inject(['storage'], (subCtx) => {
      if (subCtx.storage && typeof subCtx.storage.dir === 'function') {
        initStorage(subCtx.storage)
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

  // Mount WebUI API when available
  registerWebUIApi(ctx, service)

  // Register commands & optional @Bot NL config listener
  let commandHandle = registerAcmCommands(ctx, service)

  ctx.effect(() => () => {
    commandHandle.dispose()
    service.stopScheduler()
  })

  ctx.on('internal/update', (nextConfig: Partial<PluginConfig>) => {
    const prevCommandName = service.config.commandName
    const prevAdminReq = service.config.requireAdminForConfig
    const prevMemberSelect = service.config.judge.allowMemberSelect

    void service.updateConfig(nextConfig).then(() => {
      if (
        service.config.commandName !== prevCommandName ||
        service.config.requireAdminForConfig !== prevAdminReq ||
        service.config.judge.allowMemberSelect !== prevMemberSelect
      ) {
        commandHandle.dispose()
        commandHandle = registerAcmCommands(ctx, service)
      }
    })
  })

  void service.initialize()
  service.logger.info(
    `LuckyACM 已启动（指令前缀: ${service.config.commandName}, 时区: ${service.config.timezone}）`,
  )

  return service
}
