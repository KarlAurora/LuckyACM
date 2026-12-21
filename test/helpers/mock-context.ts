import type { Bot, Context, Session } from '@luckylillia-dev/plugin-sdk'
import type {
  LLBotAiChatMessage,
  LLBotAiChatOptions,
  LLBotAiChatResult,
  LLBotAiProvider,
  LLBotPuppeteerService,
} from '../../src/types.js'

export interface MockHttpRule {
  match: string | RegExp | ((url: string, init?: RequestInit) => boolean)
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>
}

export interface RegisteredMockCommand {
  name: string
  aliases: string[]
  description: string
  authority: string
  action?: (argv: any, ...args: any[]) => any
  disposed: boolean
}

export interface SentGroupMessage {
  channelId: string
  content: string
  botSid: string
}

export function createJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

export function createTextResponse(text: string, status = 200, contentType = 'text/html; charset=utf-8'): Response {
  return new Response(text, {
    status,
    headers: { 'Content-Type': contentType },
  })
}

/** Creates an isolated mock Cordis / LLBot 9.x Context for deterministic unit & integration tests. */
export function createMockContext(options: {
  httpRules?: MockHttpRule[]
  aiChat?: (
    input: string | LLBotAiChatMessage[],
    opts?: LLBotAiChatOptions,
  ) => Promise<LLBotAiChatResult> | LLBotAiChatResult
  storageDir?: string
  botSid?: string
  puppeteer?: LLBotPuppeteerService
} = {}) {
  const httpRules: MockHttpRule[] = [...(options.httpRules ?? [])]
  const sentMessages: SentGroupMessage[] = []
  const commands = new Map<string, RegisteredMockCommand>()
  const eventListeners = new Map<string, Array<(...args: any[]) => any>>()
  const effects: Array<() => void> = []
  const webuiRoutes = new Map<string, { fetch(req: Request): Promise<Response> }>()
  let timerCallbacks: Array<{ cb: () => void; ms: number; cleared: boolean }> = []

  const botSid = options.botSid ?? 'onebot:10001'
  const bot: Bot = {
    platform: 'onebot',
    selfId: '10001',
    sid: botSid,
    status: 1 as any,
    features: [],
    user: { id: '10001', name: 'TestBot' },
    async sendMessage(channelId: string, content: any) {
      const text =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.map((c) => (typeof c === 'string' ? c : c?.attrs?.content ?? String(c))).join('')
            : content?.attrs?.content ?? String(content ?? '')
      sentMessages.push({ channelId, content: text, botSid })
      return [{ id: `msg-${sentMessages.length}` }]
    },
  }

  const botsMap = new Map<string, Bot>([[botSid, bot]])
  const bots = {
    get size() {
      return botsMap.size
    },
    get(sid: string) {
      return botsMap.get(sid)
    },
    [Symbol.iterator]() {
      return botsMap.values()
    },
  }

  const mockAi: LLBotAiProvider | undefined = options.aiChat
    ? {
        defaultName: () => 'agy-cli',
        list: () => [{ name: 'agy-cli', models: ['gemini-2.5-pro'], model: 'gemini-2.5-pro' }],
        get: () => ({ name: 'agy-cli', models: ['gemini-2.5-pro'], model: 'gemini-2.5-pro' }),
        async chat(input, opts) {
          return options.aiChat!(input, opts)
        },
      }
    : undefined

  const registerCommand = (def: string, description = '', config: any = {}) => {
    const cmdName = def.trim().split(/\s+/)[0]
    const entry: RegisteredMockCommand = {
      name: cmdName,
      aliases: [],
      description,
      authority: config.authority ?? 'everyone',
      disposed: false,
    }
    commands.set(cmdName, entry)
    const handle: any = {
      name: cmdName,
      description,
      alias(...names: string[]) {
        entry.aliases.push(...names)
        for (const alias of names) commands.set(alias, entry)
        return handle
      },
      option() {
        return handle
      },
      action(fn: any) {
        entry.action = fn
        return handle
      },
      dispose() {
        entry.disposed = true
        commands.delete(cmdName)
        for (const alias of entry.aliases) commands.delete(alias)
      },
    }
    return handle
  }

  const ctx: any = {
    bots,
    ai: mockAi,
    puppeteer: options.puppeteer,
    commands: {
      command: registerCommand,
      list: () => [...new Set(commands.values())],
    },
    command: registerCommand,
    http: {
      config: {},
      async fetch(url: string | URL, init?: RequestInit) {
        const href = String(url)
        for (const rule of httpRules) {
          const matched =
            typeof rule.match === 'string'
              ? href.includes(rule.match)
              : rule.match instanceof RegExp
                ? rule.match.test(href)
                : rule.match(href, init)
          if (matched) {
            return rule.handler(href, init)
          }
        }
        return new Response(`No mock HTTP rule matched ${href}`, { status: 404 })
      },
    },
    timer: {
      setInterval(cb: () => void, ms: number) {
        const item = { cb, ms, cleared: false }
        timerCallbacks.push(item)
        return () => {
          item.cleared = true
        }
      },
    },
    webuiServer: {
      route(prefix: string, handler: { fetch(req: Request): Promise<Response> }) {
        webuiRoutes.set(prefix, handler)
        return () => {
          webuiRoutes.delete(prefix)
        }
      },
    },
    storage: options.storageDir
      ? {
          async dir() {
            return options.storageDir!
          },
        }
      : undefined,
    logger: () => ({
      debug() {},
      info() {},
      warn() {},
      error() {},
    }),
    inject(deps: readonly string[], callback: (subCtx: any) => void) {
      const hasAll = deps.every((d) => {
        if (d === 'ai') return Boolean(ctx.ai)
        if (d === 'puppeteer') return Boolean(ctx.puppeteer)
        if (d === 'storage') return Boolean(ctx.storage)
        if (d === 'webuiServer') return Boolean(ctx.webuiServer)
        return true
      })
      if (hasAll) {
        callback(ctx)
      }
    },
    effect(fn: () => (() => void) | void) {
      const disposer = fn()
      if (typeof disposer === 'function') effects.push(disposer)
    },
    on(event: string, listener: (...args: any[]) => any) {
      const list = eventListeners.get(event) ?? []
      list.push(listener)
      eventListeners.set(event, list)
      return () => {
        const arr = eventListeners.get(event)
        if (!arr) return
        const idx = arr.indexOf(listener)
        if (idx >= 0) arr.splice(idx, 1)
      }
    },
    reflect: {
      provide(serviceName: string, value: unknown) {
        ctx[serviceName] = value
      },
    },
    provide(serviceName: string, value: unknown) {
      ctx[serviceName] = value
    },
  }

  function createSession(overrides: {
    groupId?: string
    userId?: string
    userName?: string
    isAdmin?: boolean
    isDirect?: boolean
    content?: string
    atSelf?: boolean
    promptReply?: string
  } = {}): { session: Session; replies: string[] } {
    const replies: string[] = []
    const groupId = overrides.groupId ?? '123456'
    const userId = overrides.userId ?? 'u100'
    const userName = overrides.userName ?? 'Tester'
    const content = overrides.content ?? ''

    const extractText = (frag: any): string =>
      typeof frag === 'string'
        ? frag
        : Array.isArray(frag)
          ? frag.map(extractText).join('')
          : frag?.attrs?.content ?? String(frag ?? '')

    const session: any = {
      bot,
      platform: 'onebot',
      selfId: '10001',
      timestamp: Date.now(),
      userId,
      channelId: groupId,
      guildId: overrides.isDirect ? undefined : groupId,
      isDirect: Boolean(overrides.isDirect),
      content,
      elements: [],
      stripped: {
        content,
        atSelf: Boolean(overrides.atSelf),
      },
      event: {
        user: { id: userId, name: userName },
        member: {
          nick: userName,
          roles: overrides.isAdmin ? [{ id: 'admin', name: '管理员' }] : [{ id: 'member', name: '成员' }],
        },
      },
      async send(frag: any) {
        replies.push(extractText(frag))
        return [{ id: `reply-${replies.length}` }]
      },
      async reply(frag: any) {
        replies.push(extractText(frag))
        return [{ id: `reply-${replies.length}` }]
      },
      async prompt() {
        return overrides.promptReply
      },
    }
    return { session, replies }
  }

  async function runCommand(
    nameOrAlias: string,
    args: any[] = [],
    optionsObj: Record<string, any> = {},
    sessionOverrides: Parameters<typeof createSession>[0] = {},
  ): Promise<{ returned: string; rawResult: any; replies: string[] }> {
    const cmd = commands.get(nameOrAlias)
    if (!cmd || !cmd.action) {
      throw new Error(`Command not registered: ${nameOrAlias}`)
    }
    const { session, replies } = createSession(sessionOverrides)
    const rawResult = await cmd.action(
      { session, command: cmd, options: optionsObj, args, next: async () => {} },
      ...args,
    )
    const formatFragment = (frag: any): string =>
      frag === undefined || frag === null
        ? ''
        : typeof frag === 'string'
          ? frag
          : Array.isArray(frag)
            ? frag.map(formatFragment).join('')
            : frag?.attrs?.content ?? String(frag)
    const returned = formatFragment(rawResult)
    return { returned, rawResult, replies }
  }

  async function emitBotMessage(sessionOverrides: Parameters<typeof createSession>[0]) {
    const { session, replies } = createSession(sessionOverrides)
    const listeners = eventListeners.get('bot/message') ?? []
    let passedThrough = false
    const runAt = async (idx: number): Promise<void> => {
      if (idx >= listeners.length) {
        passedThrough = true
        return
      }
      await listeners[idx](session, () => runAt(idx + 1))
    }
    await runAt(0)
    return { replies, passedThrough }
  }

  return {
    ctx: ctx as Context,
    bot,
    httpRules,
    sentMessages,
    commands,
    webuiRoutes,
    timerCallbacks,
    effects,
    runCommand,
    emitBotMessage,
    disposeAll() {
      for (const fn of effects.splice(0)) fn()
    },
  }
}
