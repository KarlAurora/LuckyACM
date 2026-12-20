import type { LLBotAiInfo } from '../types.js'

/** Error code attached when a Claude / Anthropic model, provider, endpoint, or API key is blocked. */
export const CLAUDE_MODEL_BLOCKED_CODE = 'CLAUDE_MODEL_BLOCKED'

const ZERO_WIDTH_REGEX = /[\u200B-\u200D\uFEFF]/g
const CLAUDE_DIRECT_REGEX = /claude|anthropic/i
const CLAUDE_FAMILY_REGEX = /(?:^|[^a-z])(?:sonnet|opus|haiku)(?:[^a-z]|$)/i
const ANTHROPIC_API_KEY_REGEX = /^sk-ant-/i
const ANTHROPIC_ENDPOINT_PATH_REGEX = /\/(?:v\d+\/messages|anthropic)(?:\/|$)/i

function normalizeToken(value: string | undefined | null): string {
  if (typeof value !== 'string') return ''
  return value.normalize('NFKC').replace(ZERO_WIDTH_REGEX, '').trim()
}

export class ClaudeModelBlockedError extends Error {
  readonly code = CLAUDE_MODEL_BLOCKED_CODE
  readonly kind = 'config' as const

  constructor(detail?: string) {
    super(
      detail
        ? `已阻断 Claude / Anthropic 模型接入（MITNC-1.0 策略）：${detail}`
        : '已阻断 Claude / Anthropic 模型接入（MITNC-1.0 策略）',
    )
    this.name = 'ClaudeModelBlockedError'
  }
}

/** Returns true if a model ID or label refers to Claude / Anthropic. */
export function isBlockedClaudeModel(value: string | undefined | null): boolean {
  const normalized = normalizeToken(value)
  if (!normalized) return false
  return CLAUDE_DIRECT_REGEX.test(normalized) || CLAUDE_FAMILY_REGEX.test(normalized)
}

/** Returns true if an AI provider / service name refers to Claude / Anthropic. */
export function isBlockedClaudeProvider(value: string | undefined | null): boolean {
  return isBlockedClaudeModel(value)
}

/** Returns true if an API key uses Anthropic's `sk-ant-` prefix. */
export function isBlockedClaudeApiKey(value: string | undefined | null): boolean {
  const normalized = normalizeToken(value)
  return normalized.length > 0 && ANTHROPIC_API_KEY_REGEX.test(normalized)
}

/** Returns true if an HTTP API URL targets Anthropic / Claude hosts or `/v1/messages`. */
export function isBlockedClaudeEndpoint(rawUrl: string | undefined | null): boolean {
  const normalized = normalizeToken(rawUrl)
  if (!normalized) return false
  if (CLAUDE_DIRECT_REGEX.test(normalized)) return true
  try {
    const parsed = new URL(normalized)
    if (CLAUDE_DIRECT_REGEX.test(parsed.hostname) || CLAUDE_DIRECT_REGEX.test(parsed.pathname)) {
      return true
    }
    if (ANTHROPIC_ENDPOINT_PATH_REGEX.test(parsed.pathname)) return true
  } catch {
    if (ANTHROPIC_ENDPOINT_PATH_REGEX.test(normalized)) return true
  }
  return false
}

/** Returns a diagnostic reason string if any part of `target` points to Claude / Anthropic, otherwise null. */
export function getClaudeBlockReason(target: {
  model?: string | null
  provider?: string | null
  endpoint?: string | null
  apiKey?: string | null
}): string | null {
  if (isBlockedClaudeProvider(target.provider)) {
    return `不允许接入服务源 "${target.provider}"`
  }
  if (isBlockedClaudeModel(target.model)) {
    return `不允许使用模型 "${target.model}"`
  }
  if (isBlockedClaudeEndpoint(target.endpoint)) {
    return `不允许请求 Anthropic / Claude 接口地址 "${target.endpoint}"`
  }
  if (isBlockedClaudeApiKey(target.apiKey)) {
    return '不允许使用 Anthropic API Key (sk-ant-*)'
  }
  return null
}

/** Throws `ClaudeModelBlockedError` if any part of `target` points to Claude / Anthropic. */
export function assertNonClaudeAiTarget(target: {
  model?: string | null
  provider?: string | null
  endpoint?: string | null
  apiKey?: string | null
}): void {
  const reason = getClaudeBlockReason(target)
  if (reason) {
    throw new ClaudeModelBlockedError(reason)
  }
}

/** Filters out Claude / Anthropic services and Claude models from LLBot `ctx.ai.list()` output. */
export function filterNonClaudeLlbotAiServices(services: readonly LLBotAiInfo[]): LLBotAiInfo[] {
  const result: LLBotAiInfo[] = []
  for (const service of services) {
    if (!service || isBlockedClaudeProvider(service.name)) continue
    const safeModels = Array.isArray(service.models)
      ? service.models.filter((modelId) => !isBlockedClaudeModel(modelId))
      : undefined
    const safeModel =
      typeof service.model === 'string' && !isBlockedClaudeModel(service.model)
        ? service.model
        : safeModels?.[0]
    result.push({
      ...service,
      ...(safeModel !== undefined ? { model: safeModel } : { model: undefined }),
      ...(safeModels !== undefined ? { models: safeModels } : {}),
    })
  }
  return result
}
