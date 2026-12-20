import { describe, expect, it, vi } from 'vitest'
import {
  CLAUDE_MODEL_BLOCKED_CODE,
  ClaudeModelBlockedError,
  isBlockedClaudeApiKey,
  isBlockedClaudeEndpoint,
  isBlockedClaudeModel,
} from '../src/ai/claude-guard.js'
import { AcmAiClient } from '../src/ai/client.js'
import { normalizeConfig } from '../src/config.js'
import type { LLBotAiProvider } from '../src/types.js'
import { AcmHttpClient } from '../src/utils/http.js'
import { createJsonResponse, createMockContext } from './helpers/mock-context.js'

describe('MITNC-1.0 Claude / Anthropic blocking in LuckyACM', () => {
  it('detects Claude models, Anthropic endpoints, and Anthropic API keys', () => {
    expect(isBlockedClaudeModel('claude-sonnet-4-6')).toBe(true)
    expect(isBlockedClaudeModel('anthropic/claude-opus-4-6')).toBe(true)
    expect(isBlockedClaudeModel('haiku-4-5')).toBe(true)
    expect(isBlockedClaudeModel('gemini-2.5-pro')).toBe(false)
    expect(isBlockedClaudeModel('gpt-4o-mini')).toBe(false)
    expect(isBlockedClaudeEndpoint('https://api.anthropic.com/v1')).toBe(true)
    expect(isBlockedClaudeEndpoint('https://proxy.local/v1/messages')).toBe(true)
    expect(isBlockedClaudeEndpoint('https://api.openai.com/v1')).toBe(false)
    expect(isBlockedClaudeApiKey('sk-ant-api03-secret')).toBe(true)
    expect(isBlockedClaudeApiKey('sk-proj-secret')).toBe(false)
  })

  it('filters Claude providers/models from listLlbotAiServices and blocks ctx.ai calls & responses', async () => {
    const chatSpy = vi.fn(async () => ({
      text: 'ok',
      ai: 'agy-cli',
      model: 'claude-opus-4-6',
    }))
    const provider: LLBotAiProvider = {
      defaultName: () => 'agy-cli',
      list: () => [
        { name: 'anthropic', model: 'claude-sonnet-4-6', models: ['claude-sonnet-4-6'] },
        {
          name: 'agy-cli',
          model: 'gemini-2.5-pro',
          models: ['gemini-2.5-pro', 'claude-sonnet-4-6'],
        },
      ],
      chat: chatSpy,
    }

    const { ctx } = createMockContext()
    const cfg = normalizeConfig()
    const http = new AcmHttpClient(ctx.http, () => cfg.http)
    const client = new AcmAiClient(http, () => cfg.ai)
    client.attachAiProvider(provider)

    expect(client.listLlbotAiServices()).toEqual([
      { name: 'agy-cli', model: 'gemini-2.5-pro', models: ['gemini-2.5-pro'] },
    ])

    // Explicit Claude model selection blocked before calling provider.chat
    cfg.ai.aiModel.model = 'claude-sonnet-4-6'
    expect(client.getStatus().isReady).toBe(false)
    await expect(client.complete([{ role: 'user', content: 'hi' }])).rejects.toMatchObject({
      name: 'ClaudeModelBlockedError',
      code: CLAUDE_MODEL_BLOCKED_CODE,
    })
    expect(chatSpy).not.toHaveBeenCalled()

    // Explicit Anthropic provider selection blocked before calling provider.chat
    cfg.ai.aiModel.ai = 'anthropic'
    cfg.ai.aiModel.model = ''
    await expect(client.complete([{ role: 'user', content: 'hi' }])).rejects.toBeInstanceOf(
      ClaudeModelBlockedError,
    )
    expect(chatSpy).not.toHaveBeenCalled()

    // Non-Claude request whose upstream response reports a Claude model is rejected post-response
    cfg.ai.aiModel.ai = 'agy-cli'
    cfg.ai.aiModel.model = 'gemini-2.5-pro'
    await expect(client.complete([{ role: 'user', content: 'hi' }])).rejects.toBeInstanceOf(
      ClaudeModelBlockedError,
    )
    expect(chatSpy).toHaveBeenCalledTimes(1)
  })

  it('blocks Claude models, endpoints, API keys, and upstream Claude responses on OpenAI HTTP path', async () => {
    const fetchSpy = vi.fn(async () =>
      createJsonResponse({
        model: 'claude-3-5-sonnet-20241022',
        choices: [{ message: { content: 'hidden claude output' } }],
      }),
    )
    const { ctx } = createMockContext({
      httpRules: [{ match: /.*/, handler: fetchSpy }],
    })
    const cfg = normalizeConfig({
      ai: {
        providerSource: 'openai',
        aiModel: { ai: '', model: '' },
        apiBaseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-valid',
        model: 'claude-sonnet-4-6',
        temperature: 0.3,
        maxTokens: 1000,
        timeoutMs: 10000,
      },
    })
    const http = new AcmHttpClient(ctx.http, () => cfg.http)
    const client = new AcmAiClient(http, () => cfg.ai)

    // Blocked model
    expect(client.isOpenAiConfigured()).toBe(false)
    expect(client.getStatus().isReady).toBe(false)
    await expect(client.complete([{ role: 'user', content: 'hi' }])).rejects.toBeInstanceOf(
      ClaudeModelBlockedError,
    )
    expect(fetchSpy).not.toHaveBeenCalled()

    // Blocked endpoint
    cfg.ai.model = 'gpt-4o-mini'
    cfg.ai.apiBaseUrl = 'https://api.anthropic.com/v1'
    await expect(client.complete([{ role: 'user', content: 'hi' }])).rejects.toBeInstanceOf(
      ClaudeModelBlockedError,
    )
    expect(fetchSpy).not.toHaveBeenCalled()

    // Blocked API key
    cfg.ai.apiBaseUrl = 'https://proxy.example.com/v1'
    cfg.ai.apiKey = 'sk-ant-api03-test'
    await expect(client.complete([{ role: 'user', content: 'hi' }])).rejects.toBeInstanceOf(
      ClaudeModelBlockedError,
    )
    expect(fetchSpy).not.toHaveBeenCalled()

    // Disguised proxy returning Claude model in response body is rejected post-response
    cfg.ai.apiKey = 'sk-valid-other'
    await expect(client.complete([{ role: 'user', content: 'hi' }])).rejects.toBeInstanceOf(
      ClaudeModelBlockedError,
    )
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })
})
