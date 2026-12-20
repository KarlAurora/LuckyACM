import type { AiConfig } from '../config.js'
import type {
  AiBackendStatus,
  LLBotAiChatMessage,
  LLBotAiInfo,
  LLBotAiProvider,
  PluginLogger,
} from '../types.js'
import type { AcmHttpClient } from '../utils/http.js'
import { formatErrorMessage } from '../utils/text.js'
import {
  ClaudeModelBlockedError,
  assertNonClaudeAiTarget,
  filterNonClaudeLlbotAiServices,
  getClaudeBlockReason,
} from './claude-guard.js'

export interface AiCompletionResult {
  text: string
  backendLabel: string
  model?: string
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  } catch {
    return false
  }
}

function resolveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed
  return `${trimmed}/chat/completions`
}

const PROVIDER_TIMEOUT_GRACE_MS = 3000

function isTimeoutFailure(err: unknown, message: string): boolean {
  if (err && typeof err === 'object' && 'kind' in err && (err as { kind?: unknown }).kind === 'timeout') {
    return true
  }
  return /timed?\s*out|超时/i.test(message)
}

async function runWithAbortTimeout<T>(
  timeoutMs: number,
  timeoutMessage: string,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const timeoutError = new Error(timeoutMessage)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(timeoutError)
      reject(timeoutError)
    }, timeoutMs)
    timer.unref?.()
  })
  const taskPromise = Promise.resolve().then(() => fn(controller.signal))
  // Suppress unhandled rejection if the underlying provider rejects after our timeout already won
  taskPromise.catch(() => {})
  try {
    return await Promise.race([taskPromise, timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Unified AI client that dynamically binds to LuckyLilliaBot's `ctx.ai` service
 * (such as LuckyGemini's `AgyAiProviderService` or `@luckylillia/plugin-aiprovider`),
 * with optional fallback to an OpenAI-compatible HTTP endpoint.
 */
export class AcmAiClient {
  private aiProvider: LLBotAiProvider | null = null

  constructor(
    private readonly http: AcmHttpClient,
    private readonly getAiConfig: () => AiConfig,
    private readonly logger?: PluginLogger,
  ) {}

  attachAiProvider(provider: LLBotAiProvider | null): () => void {
    this.aiProvider = provider
    return () => {
      if (this.aiProvider === provider) {
        this.aiProvider = null
      }
    }
  }

  get hasLlbotAi(): boolean {
    return this.aiProvider !== null
  }

  private listRawLlbotAiServices(): LLBotAiInfo[] {
    if (!this.aiProvider) return []
    try {
      const list = this.aiProvider.list()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  listLlbotAiServices(): LLBotAiInfo[] {
    return filterNonClaudeLlbotAiServices(this.listRawLlbotAiServices())
  }

  isOpenAiConfigured(cfg = this.getAiConfig()): boolean {
    if (
      getClaudeBlockReason({
        model: cfg.model,
        endpoint: cfg.apiBaseUrl,
        apiKey: cfg.apiKey,
      })
    ) {
      return false
    }
    const base = cfg.apiBaseUrl.trim()
    if (!base) return false
    if (isLoopbackUrl(base)) return true
    return Boolean(cfg.apiKey.trim() && cfg.model.trim())
  }

  getStatus(): AiBackendStatus {
    const cfg = this.getAiConfig()
    const rawServices = this.listRawLlbotAiServices()
    const services = filterNonClaudeLlbotAiServices(rawServices)
    const openAiBlockReason = getClaudeBlockReason({
      model: cfg.model,
      endpoint: cfg.apiBaseUrl,
      apiKey: cfg.apiKey,
    })
    const isOpenAiConfigured = this.isOpenAiConfigured(cfg)

    let activeBackendLabel = '未检测到可用 AI 服务（请启用 LuckyGemini 或配置 OpenAI API Key）'
    let isReady = false

    if ((cfg.providerSource === 'auto' || cfg.providerSource === 'llbot-ai') && this.hasLlbotAi) {
      const selectedAi =
        cfg.aiModel.ai.trim() || this.aiProvider?.defaultName?.() || rawServices[0]?.name || 'ctx.ai'
      const matchedRaw = rawServices.find((s) => s.name === selectedAi) ?? rawServices[0]
      const selectedModel =
        cfg.aiModel.model.trim() || matchedRaw?.model || matchedRaw?.models?.[0] || ''
      const llbotBlockReason = getClaudeBlockReason({
        provider: selectedAi,
        model: selectedModel,
      })
      if (llbotBlockReason) {
        activeBackendLabel = `已阻断（MITNC-1.0）：${llbotBlockReason}`
        isReady = false
      } else {
        activeBackendLabel = `LLBot AI 服务 (${selectedAi} / ${selectedModel || '默认模型'})`
        isReady = true
      }
    } else if ((cfg.providerSource === 'auto' || cfg.providerSource === 'openai') && openAiBlockReason) {
      activeBackendLabel = `已阻断（MITNC-1.0）：${openAiBlockReason}`
      isReady = false
    } else if ((cfg.providerSource === 'auto' || cfg.providerSource === 'openai') && isOpenAiConfigured) {
      const modelLabel = cfg.model.trim() || '默认模型'
      activeBackendLabel = isLoopbackUrl(cfg.apiBaseUrl)
        ? `本地 OpenAI 桥 (${modelLabel})`
        : `OpenAI 接口 (${modelLabel})`
      isReady = true
    } else if (cfg.providerSource === 'llbot-ai') {
      activeBackendLabel = '未检测到 LuckyGemini / LLBot AI 服务 (ctx.ai)'
    }

    return {
      providerSource: cfg.providerSource,
      isLlbotAiAvailable: this.hasLlbotAi,
      llbotAiServices: services,
      selectedAi: cfg.aiModel.ai,
      selectedModel: cfg.aiModel.model,
      isOpenAiConfigured,
      activeBackendLabel,
      isReady,
    }
  }

  /** Sends a chat completion request through the configured AI backend hierarchy. */
  async complete(
    messages: LLBotAiChatMessage[],
    options: { temperature?: number; maxTokens?: number; timeoutMs?: number } = {},
  ): Promise<AiCompletionResult> {
    const cfg = this.getAiConfig()
    const temperature = options.temperature ?? cfg.temperature
    const maxTokens = options.maxTokens ?? cfg.maxTokens
    const timeoutMs = options.timeoutMs ?? cfg.timeoutMs

    let llbotError: string | null = null

    if (cfg.providerSource === 'auto' || cfg.providerSource === 'llbot-ai') {
      assertNonClaudeAiTarget({
        provider: cfg.aiModel.ai,
        model: cfg.aiModel.model,
      })
      if (this.aiProvider) {
        const provider = this.aiProvider
        const selectedAi = cfg.aiModel.ai.trim() || undefined
        const selectedModel = cfg.aiModel.model.trim() || undefined
        const rawServices = this.listRawLlbotAiServices()
        const resolvedAi = selectedAi || provider.defaultName?.() || rawServices[0]?.name || 'ctx.ai'
        const matchedService = rawServices.find((s) => s.name === resolvedAi) ?? rawServices[0]
        const resolvedModel =
          selectedModel || matchedService?.model || matchedService?.models?.[0] || '默认模型'
        assertNonClaudeAiTarget({
          provider: resolvedAi,
          model: selectedModel || matchedService?.model || matchedService?.models?.[0],
        })
        // Give providers that natively enforce `options.timeout` (such as LuckyGemini's AgyDriver)
        // a brief grace window so they can terminate cleanly and record timeout metrics before aborting.
        const abortTimeoutMs = timeoutMs >= 5000 ? timeoutMs + PROVIDER_TIMEOUT_GRACE_MS : timeoutMs
        const startedAtMs = Date.now()
        try {
          const res = await runWithAbortTimeout(
            abortTimeoutMs,
            `LLBot ctx.ai 请求超时（>${timeoutMs}ms）`,
            (signal) =>
              provider.chat(messages, {
                ...(selectedAi ? { ai: selectedAi } : {}),
                ...(selectedModel ? { model: selectedModel } : {}),
                temperature,
                maxTokens,
                timeout: timeoutMs,
                signal,
              }),
          )
          assertNonClaudeAiTarget({
            provider: res.ai,
            model: res.model,
          })
          const elapsedMs = Date.now() - startedAtMs
          const text = (res.text ?? '').trim()
          if (text) {
            const label = `llbot-ai:${res.ai || selectedAi || 'default'}${res.model ? `/${res.model}` : ''}`
            this.logger?.debug(
              `ctx.ai 调用成功 (service=${res.ai || resolvedAi}, model=${res.model || resolvedModel}, elapsed=${elapsedMs}ms)`,
            )
            return { text, backendLabel: label, model: res.model }
          }
          llbotError = 'LLBot AI 服务返回空响应'
          this.logger?.warn(
            `ctx.ai 返回空响应 (service=${resolvedAi}, model=${resolvedModel}, elapsed=${elapsedMs}ms)`,
          )
        } catch (err) {
          if (err instanceof ClaudeModelBlockedError) {
            throw err
          }
          const elapsedMs = Date.now() - startedAtMs
          const rawErr = formatErrorMessage(err)
          if (isTimeoutFailure(err, rawErr)) {
            const elapsedSec = (elapsedMs / 1000).toFixed(1)
            llbotError = `LLBot ctx.ai 请求超时（>${timeoutMs}ms，模型 ${resolvedModel}，耗时 ${elapsedSec}s；可在插件设置中调大 ai.timeoutMs 或改用更快的模型）`
          } else {
            llbotError = rawErr
          }
          this.logger?.warn(
            `ctx.ai 调用失败 (service=${resolvedAi}, model=${resolvedModel}, elapsed=${elapsedMs}ms, timeout=${timeoutMs}ms)：${rawErr}`,
          )
        }
      } else {
        llbotError = '未检测到 LuckyGemini / LLBot AI 服务 (ctx.ai)'
      }

      if (cfg.providerSource === 'llbot-ai') {
        throw new Error(llbotError ?? 'LLBot AI 服务调用失败')
      }
    }

    assertNonClaudeAiTarget({
      model: cfg.model,
      endpoint: cfg.apiBaseUrl,
      apiKey: cfg.apiKey,
    })

    if (!this.isOpenAiConfigured(cfg)) {
      throw new Error(
        llbotError
          ? `${llbotError}，且未配置备用 OpenAI 接口`
          : '未检测到可用 AI 服务（请启用 LuckyGemini / aiprovider 插件或在设置中配置 OpenAI API Key）',
      )
    }

    const endpoint = resolveChatCompletionsUrl(cfg.apiBaseUrl)
    assertNonClaudeAiTarget({ endpoint })
    const headers: Record<string, string> = {}
    if (cfg.apiKey.trim()) {
      headers.Authorization = `Bearer ${cfg.apiKey.trim()}`
    }

    const body: Record<string, unknown> = {
      messages,
      temperature,
      max_tokens: maxTokens,
    }
    if (cfg.model.trim()) {
      body.model = cfg.model.trim()
    }

    const data = await this.http.postJson<{
      model?: string
      choices?: Array<{ message?: { content?: string } }>
    }>(endpoint, body, { headers, timeoutMs })

    assertNonClaudeAiTarget({ model: data.model })

    const text = (data.choices?.[0]?.message?.content ?? '').trim()
    if (!text) {
      throw new Error('OpenAI 兼容接口返回空内容')
    }
    const modelTag = data.model || cfg.model.trim() || 'default'
    return {
      text,
      backendLabel: `openai:${modelTag}`,
      model: modelTag,
    }
  }
}
