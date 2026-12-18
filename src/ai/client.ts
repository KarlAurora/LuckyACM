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

async function runWithAbortTimeout<T>(
  timeoutMs: number,
  timeoutMessage: string,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(timeoutMessage)), timeoutMs)
  try {
    return await fn(controller.signal)
  } finally {
    clearTimeout(timer)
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

  listLlbotAiServices(): LLBotAiInfo[] {
    if (!this.aiProvider) return []
    try {
      const list = this.aiProvider.list()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  isOpenAiConfigured(cfg = this.getAiConfig()): boolean {
    const base = cfg.apiBaseUrl.trim()
    if (!base) return false
    if (isLoopbackUrl(base)) return true
    return Boolean(cfg.apiKey.trim() && cfg.model.trim())
  }

  getStatus(): AiBackendStatus {
    const cfg = this.getAiConfig()
    const services = this.listLlbotAiServices()
    const isOpenAiConfigured = this.isOpenAiConfigured(cfg)

    let activeBackendLabel = '未检测到可用 AI 服务（请启用 LuckyGemini 或配置 OpenAI API Key）'
    let isReady = false

    if ((cfg.providerSource === 'auto' || cfg.providerSource === 'llbot-ai') && this.hasLlbotAi) {
      const selectedAi =
        cfg.aiModel.ai.trim() || this.aiProvider?.defaultName?.() || services[0]?.name || 'ctx.ai'
      const matched = services.find((s) => s.name === selectedAi) ?? services[0]
      const selectedModel =
        cfg.aiModel.model.trim() || matched?.model || matched?.models?.[0] || '默认模型'
      activeBackendLabel = `LLBot AI 服务 (${selectedAi} / ${selectedModel})`
      isReady = true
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
      if (this.aiProvider) {
        const provider = this.aiProvider
        const selectedAi = cfg.aiModel.ai.trim() || undefined
        const selectedModel = cfg.aiModel.model.trim() || undefined
        try {
          const res = await runWithAbortTimeout(
            timeoutMs,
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
          const text = (res.text ?? '').trim()
          if (text) {
            const label = `llbot-ai:${res.ai || selectedAi || 'default'}${res.model ? `/${res.model}` : ''}`
            return { text, backendLabel: label, model: res.model }
          }
          llbotError = 'LLBot AI 服务返回空响应'
        } catch (err) {
          llbotError = formatErrorMessage(err)
          this.logger?.warn(`ctx.ai 调用失败：${llbotError}`)
        }
      } else {
        llbotError = '未检测到 LuckyGemini / LLBot AI 服务 (ctx.ai)'
      }

      if (cfg.providerSource === 'llbot-ai') {
        throw new Error(llbotError ?? 'LLBot AI 服务调用失败')
      }
    }

    if (!this.isOpenAiConfigured(cfg)) {
      throw new Error(
        llbotError
          ? `${llbotError}，且未配置备用 OpenAI 接口`
          : '未检测到可用 AI 服务（请启用 LuckyGemini / aiprovider 插件或在设置中配置 OpenAI API Key）',
      )
    }

    const endpoint = resolveChatCompletionsUrl(cfg.apiBaseUrl)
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
