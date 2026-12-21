import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  LLBotPuppeteerService,
  PluginLogger,
  ScoreboardRenderResult,
} from '../types.js'
import { LruCache } from '../utils/concurrency.js'
import { formatErrorMessage } from '../utils/text.js'

const MAX_RENDER_WIDTH = 2000
const MAX_RENDER_HEIGHT = 12_000
const MIN_RENDER_WIDTH = 320
const MIN_RENDER_HEIGHT = 120
const DEFAULT_RENDER_TIMEOUT_MS = 18_000
const BROWSER_IDLE_CLOSE_MS = 5 * 60 * 1000
const MAX_CONCURRENT_RENDERS = 2
const PNG_CACHE_LIMIT = 12
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export interface RenderHtmlToPngOptions {
  width: number
  scale?: number
  estimatedHeight?: number
  timeoutMs?: number
  cacheKey?: string
  cacheTtlMs?: number
  /** DOM element id to measure and capture (defaults to `board-root`). */
  rootId?: string
}

export interface ScoreboardRendererStatus {
  available: boolean
  backend: 'puppeteer' | 'cdp' | 'none'
  browserPath: string | null
  hasPuppeteer: boolean
  isWarm: boolean
}

function isExecutableFile(filePath: string): boolean {
  try {
    return Boolean(filePath) && existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

function findInPath(names: string[]): string | null {
  const pathEnv = process.env.PATH || ''
  const sep = process.platform === 'win32' ? ';' : ':'
  const dirs = pathEnv.split(sep).filter(Boolean)
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (isExecutableFile(candidate)) return candidate
    }
  }
  return null
}

/** Discovers an installed Chromium / Chrome / Microsoft Edge executable across Windows, macOS, and Linux. */
export function findSystemBrowserExecutable(configuredPath?: string): string | null {
  const explicitCandidates = [
    configuredPath?.trim(),
    process.env.LUCKY_ACM_BROWSER_PATH?.trim(),
    process.env.PUPPETEER_EXECUTABLE_PATH?.trim(),
    process.env.CHROME_PATH?.trim(),
    process.env.EDGE_PATH?.trim(),
  ].filter((v): v is string => Boolean(v))

  for (const candidate of explicitCandidates) {
    if (isExecutableFile(candidate)) return candidate
  }

  const platformCandidates: string[] = []
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const localApp = process.env.LocalAppData || ''
    platformCandidates.push(
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localApp ? [path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ...(localApp ? [path.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : []),
      path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    )
  } else if (process.platform === 'darwin') {
    platformCandidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    )
  } else {
    platformCandidates.push(
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/snap/bin/chromium',
    )
  }

  for (const candidate of platformCandidates) {
    if (isExecutableFile(candidate)) return candidate
  }

  const pathNames =
    process.platform === 'win32'
      ? ['chrome.exe', 'msedge.exe', 'chromium.exe']
      : ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'microsoft-edge']
  return findInPath(pathNames)
}

function isValidPng(buf: Buffer): boolean {
  return buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

async function removeDirWithRetry(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true })
      if (!existsSync(dir)) return
    } catch {
      // Retry briefly while Windows releases browser profile locks
    }
    await sleep(120)
  }
}

interface CdpSession {
  exePath: string
  proc: ChildProcess
  userDataDir: string
  ws: WebSocket
  send(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<any>
  isAlive(): boolean
  close(): Promise<void>
}

async function launchCdpBrowser(
  exePath: string,
  extraArgs: string[] = [],
  timeoutMs = 12_000,
): Promise<CdpSession> {
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'lucky-acm-board-'))
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--metrics-recording-only',
    '--mute-audio',
    '--hide-scrollbars',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${userDataDir}`,
    ...extraArgs,
    'about:blank',
  ]

  const proc = spawn(exePath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  proc.unref?.()

  let stderrBuf = ''
  let spawnError: Error | null = null
  let exitedWithError: string | null = null

  proc.on('error', (err) => {
    spawnError = err
  })
  proc.stderr?.on('data', (chunk: Buffer) => {
    if (stderrBuf.length < 16_384) {
      stderrBuf += chunk.toString('utf8')
    }
  })
  proc.on('exit', (code) => {
    // Note: Windows msedge.exe launcher stub exits with code 0 after spawning the real browser daemon.
    if (code !== 0 && code !== null) {
      exitedWithError = `Browser exited with code ${code}: ${stderrBuf.trim().slice(0, 300)}`
    }
  })

  const portFile = path.join(userDataDir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  let wsUrl: string | null = null

  try {
    while (Date.now() < deadline) {
      if (spawnError) throw spawnError
      const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/.exec(stderrBuf)
      if (match) {
        wsUrl = match[1]
        break
      }
      if (existsSync(portFile)) {
        try {
          const lines = readFileSync(portFile, 'utf8')
            .trim()
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
          if (lines.length >= 2 && /^\d+$/.test(lines[0]) && lines[1].startsWith('/')) {
            wsUrl = `ws://127.0.0.1:${lines[0]}${lines[1]}`
            break
          }
        } catch {
          // File may still be flushing
        }
      }
      if (exitedWithError) throw new Error(exitedWithError)
      await sleep(80)
    }

    if (!wsUrl) {
      throw new Error(`启动无头浏览器超时 (${path.basename(exePath)})${stderrBuf ? `: ${stderrBuf.trim().slice(0, 200)}` : ''}`)
    }

    const ws = new WebSocket(wsUrl)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接浏览器 DevTools WebSocket 超时')), 6000)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('无法连接到浏览器 DevTools WebSocket'))
      })
    })

    let nextId = 0
    let alive = true
    const pending = new Map<
      number,
      { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
    >()

    const rejectAll = (reason: string) => {
      alive = false
      for (const [, entry] of pending) {
        clearTimeout(entry.timer)
        entry.reject(new Error(reason))
      }
      pending.clear()
    }

    ws.addEventListener('message', (event) => {
      try {
        const text = typeof event.data === 'string' ? event.data : String(event.data)
        const msg = JSON.parse(text) as { id?: number; result?: unknown; error?: { message?: string } }
        if (typeof msg.id === 'number') {
          const entry = pending.get(msg.id)
          if (entry) {
            pending.delete(msg.id)
            clearTimeout(entry.timer)
            if (msg.error) {
              entry.reject(new Error(msg.error.message || 'CDP command failed'))
            } else {
              entry.resolve(msg.result)
            }
          }
        }
      } catch {
        // Ignore malformed CDP notification frames
      }
    })

    ws.addEventListener('close', () => rejectAll('CDP WebSocket closed'))
    ws.addEventListener('error', () => rejectAll('CDP WebSocket error'))

    const send = (
      method: string,
      params: Record<string, unknown> = {},
      sessionId?: string,
      cmdTimeoutMs = DEFAULT_RENDER_TIMEOUT_MS,
    ): Promise<any> => {
      if (!alive || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('CDP browser connection is closed'))
      }
      return new Promise((resolve, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP ${method} timed out after ${cmdTimeoutMs}ms`))
        }, cmdTimeoutMs)
        timer.unref?.()
        pending.set(id, { resolve, reject, timer })
        try {
          ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
        } catch (err) {
          clearTimeout(timer)
          pending.delete(id)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    }

    let closed = false
    const close = async (): Promise<void> => {
      if (closed) return
      closed = true
      try {
        if (alive && ws.readyState === WebSocket.OPEN) {
          await send('Browser.close', {}, undefined, 2000).catch(() => {})
        }
      } finally {
        alive = false
        try {
          ws.close()
        } catch {
          // Ignore close errors
        }
        try {
          if (!proc.killed) proc.kill()
        } catch {
          // Ignore kill errors
        }
        await removeDirWithRetry(userDataDir)
      }
    }

    return {
      exePath,
      proc,
      userDataDir,
      ws,
      send,
      isAlive: () => alive && ws.readyState === WebSocket.OPEN,
      close,
    }
  } catch (err) {
    try {
      if (!proc.killed) proc.kill()
    } catch {
      // Ignore
    }
    await removeDirWithRetry(userDataDir)
    throw err
  }
}

function sanitizeRootId(raw?: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim().replace(/^#/, '') : ''
  return /^[a-zA-Z][a-zA-Z0-9_-]{0,48}$/.test(trimmed) ? trimmed : 'board-root'
}

function buildMeasureRootExpr(rootId: string): string {
  return `(async () => {
  if (document.fonts && document.fonts.ready) {
    try { await document.fonts.ready; } catch {}
  }
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const el = document.getElementById(${JSON.stringify(rootId)}) || document.body;
  const rect = el.getBoundingClientRect();
  return JSON.stringify({
    width: Math.ceil(Math.max(rect.width, el.scrollWidth)),
    height: Math.ceil(Math.max(rect.height, el.scrollHeight))
  });
})()`
}

function clampDimensions(rawW: number, rawH: number, fallbackW: number): { width: number; height: number } {
  const width = Math.min(
    MAX_RENDER_WIDTH,
    Math.max(MIN_RENDER_WIDTH, Number.isFinite(rawW) && rawW > 0 ? Math.ceil(rawW) : fallbackW),
  )
  const height = Math.min(
    MAX_RENDER_HEIGHT,
    Math.max(MIN_RENDER_HEIGHT, Number.isFinite(rawH) && rawH > 0 ? Math.ceil(rawH) : 720),
  )
  return { width, height }
}

/**
 * Zero-dependency HTML-to-PNG renderer for LuckyACM scoreboards.
 * Priority:
 * 1. Optional Cordis `ctx.puppeteer` service (when installed on LLBot)
 * 2. Built-in warm Chromium / Chrome / Microsoft Edge headless CDP pool over Node 22 WebSocket
 * 3. CLI `--headless=new --screenshot` fallback
 */
export class ScoreboardImageRenderer {
  private puppeteer: LLBotPuppeteerService | null = null
  private cdpSession: CdpSession | null = null
  private launchPromise: Promise<CdpSession> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private activeRenders = 0
  private readonly waitQueue: Array<() => void> = []
  private readonly pngCache = new LruCache<string, ScoreboardRenderResult>(PNG_CACHE_LIMIT)
  private disposed = false

  constructor(
    private readonly getBrowserPath: () => string,
    private readonly logger?: PluginLogger,
  ) {}

  attachPuppeteer(service: LLBotPuppeteerService): () => void {
    this.puppeteer = service
    return () => {
      if (this.puppeteer === service) {
        this.puppeteer = null
      }
    }
  }

  getStatus(): ScoreboardRendererStatus {
    const hasPuppeteer = Boolean(
      this.puppeteer &&
        (this.puppeteer.renderHtml ||
          this.puppeteer.withPage ||
          this.puppeteer.page ||
          this.puppeteer.render),
    )
    const browserPath = findSystemBrowserExecutable(this.getBrowserPath())
    if (hasPuppeteer) {
      return {
        available: true,
        backend: 'puppeteer',
        browserPath,
        hasPuppeteer: true,
        isWarm: true,
      }
    }
    if (browserPath) {
      return {
        available: true,
        backend: 'cdp',
        browserPath,
        hasPuppeteer: false,
        isWarm: Boolean(this.cdpSession?.isAlive()),
      }
    }
    return {
      available: false,
      backend: 'none',
      browserPath: null,
      hasPuppeteer: false,
      isWarm: false,
    }
  }

  clearCache(): void {
    this.pngCache.clear()
  }

  private async acquireSlot(): Promise<() => void> {
    if (this.activeRenders < MAX_CONCURRENT_RENDERS) {
      this.activeRenders += 1
      let released = false
      return () => {
        if (released) return
        released = true
        this.activeRenders = Math.max(0, this.activeRenders - 1)
        const next = this.waitQueue.shift()
        if (next) next()
      }
    }
    await new Promise<void>((resolve) => this.waitQueue.push(resolve))
    this.activeRenders += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.activeRenders = Math.max(0, this.activeRenders - 1)
      const next = this.waitQueue.shift()
      if (next) next()
    }
  }

  private bumpIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      if (this.activeRenders === 0 && this.cdpSession) {
        void this.closeCdpSession()
      }
    }, BROWSER_IDLE_CLOSE_MS)
    this.idleTimer.unref?.()
  }

  private async closeCdpSession(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    const session = this.cdpSession
    this.cdpSession = null
    if (session) {
      await session.close().catch(() => {})
    }
  }

  private async getOrLaunchCdpSession(exePath: string): Promise<CdpSession> {
    if (this.cdpSession?.isAlive() && this.cdpSession.exePath === exePath) {
      this.bumpIdleTimer()
      return this.cdpSession
    }
    if (this.cdpSession) {
      await this.closeCdpSession()
    }
    if (!this.launchPromise) {
      this.launchPromise = (async () => {
        const isLinuxRoot =
          process.platform === 'linux' &&
          typeof process.getuid === 'function' &&
          process.getuid() === 0
        const primaryExtra = isLinuxRoot ? ['--no-sandbox', '--disable-setuid-sandbox'] : []
        try {
          const session = await launchCdpBrowser(exePath, primaryExtra)
          this.cdpSession = session
          this.bumpIdleTimer()
          return session
        } catch (firstErr) {
          if (process.platform === 'linux' && primaryExtra.length === 0) {
            this.logger?.debug(
              `无头浏览器常规启动失败，尝试 --no-sandbox 回退：${formatErrorMessage(firstErr)}`,
            )
            const session = await launchCdpBrowser(exePath, ['--no-sandbox', '--disable-setuid-sandbox'])
            this.cdpSession = session
            this.bumpIdleTimer()
            return session
          }
          throw firstErr
        }
      })().finally(() => {
        this.launchPromise = null
      })
    }
    return this.launchPromise
  }

  private async renderWithPuppeteer(
    html: string,
    width: number,
    scale: number,
    timeoutMs: number,
    rootId: string,
  ): Promise<ScoreboardRenderResult> {
    const svc = this.puppeteer
    if (!svc) throw new Error('Puppeteer service unavailable')
    const t0 = Date.now()

    // 1. Prefer LLBot `@luckylillia-dev/plugin-puppeteer` native `renderHtml()` API with no byte-budget downscaling
    if (typeof svc.renderHtml === 'function') {
      const shot = await svc.renderHtml(html, {
        selector: `#${rootId}`,
        width,
        scale,
        maxHeight: MAX_RENDER_HEIGHT,
        maxBytes: 0,
        timeout: timeoutMs,
        pruneBrokenImages: false,
      })
      if (!shot || !shot.buffer) {
        throw new Error('ctx.puppeteer.renderHtml 未返回截图数据')
      }
      const png = Buffer.isBuffer(shot.buffer) ? shot.buffer : Buffer.from(shot.buffer)
      if (!isValidPng(png)) {
        throw new Error('ctx.puppeteer.renderHtml 返回的截图不是有效 PNG 数据')
      }
      return {
        png,
        html,
        width: shot.width || width,
        height: shot.height || 800,
        backend: 'ctx.puppeteer.renderHtml',
        durationMs: Date.now() - t0,
      }
    }

    const renderOnPage = async (page: NonNullable<Awaited<ReturnType<NonNullable<LLBotPuppeteerService['page']>>>>) => {
      await page.setViewport?.({ width, height: 900, deviceScaleFactor: scale })
      await page.setContent(html, { waitUntil: 'load', timeout: timeoutMs })
      let dims = { width, height: 900 }
      if (typeof page.evaluate === 'function') {
        const raw = await page
          .evaluate<string>((targetId: string) => {
            const el = (globalThis as any).document?.getElementById?.(targetId) || (globalThis as any).document?.body
            const rect = el?.getBoundingClientRect?.()
            if (!rect) return ''
            return JSON.stringify({
              width: Math.ceil(Math.max(rect.width, el.scrollWidth || 0)),
              height: Math.ceil(Math.max(rect.height, el.scrollHeight || 0)),
            })
          }, rootId)
          .catch(() => '')
        if (typeof raw === 'string' && raw.startsWith('{')) {
          const parsed = JSON.parse(raw) as { width?: number; height?: number }
          dims = clampDimensions(Number(parsed.width), Number(parsed.height), width)
        }
      }
      await page.setViewport?.({
        width: dims.width,
        height: dims.height,
        deviceScaleFactor: scale,
      })
      const shot = await page.screenshot({ type: 'png' })
      const png =
        typeof shot === 'string'
          ? Buffer.from(shot, 'base64')
          : Buffer.isBuffer(shot)
            ? shot
            : Buffer.from(shot)
      if (!isValidPng(png)) {
        throw new Error('ctx.puppeteer 返回的截图不是有效 PNG 数据')
      }
      return {
        png,
        html,
        width: dims.width,
        height: dims.height,
        backend: 'ctx.puppeteer',
        durationMs: Date.now() - t0,
      }
    }

    if (typeof svc.withPage === 'function') {
      return svc.withPage(renderOnPage, { width, height: 900, scale })
    }

    if (typeof svc.page === 'function') {
      const page = await svc.page({ width, height: 900, scale })
      try {
        return await renderOnPage(page)
      } finally {
        await page.close().catch(() => {})
      }
    }

    if (typeof svc.render === 'function') {
      const rendered = await svc.render(html)
      const dataMatch = /data:image\/png;base64,([A-Za-z0-9+/=]+)/.exec(String(rendered ?? ''))
      if (!dataMatch) {
        throw new Error('ctx.puppeteer.render 未返回 PNG Data URL')
      }
      const png = Buffer.from(dataMatch[1], 'base64')
      if (!isValidPng(png)) {
        throw new Error('ctx.puppeteer.render 返回的 PNG 数据无效')
      }
      return {
        png,
        html,
        width,
        height: 800,
        backend: 'ctx.puppeteer.render',
        durationMs: Date.now() - t0,
      }
    }

    throw new Error('ctx.puppeteer 不支持 renderHtml() / page() / render() 接口')
  }

  private async renderWithCdp(
    exePath: string,
    html: string,
    width: number,
    scale: number,
    timeoutMs: number,
    rootId: string,
  ): Promise<ScoreboardRenderResult> {
    const t0 = Date.now()
    const session = await this.getOrLaunchCdpSession(exePath)
    let targetId: string | null = null

    try {
      const created = await session.send('Target.createTarget', { url: 'about:blank' }, undefined, timeoutMs)
      targetId = String(created.targetId)
      const attached = await session.send(
        'Target.attachToTarget',
        { targetId, flatten: true },
        undefined,
        timeoutMs,
      )
      const sessionId = String(attached.sessionId)

      await session.send('Page.enable', {}, sessionId, timeoutMs)
      await session.send(
        'Emulation.setDeviceMetricsOverride',
        { width, height: 800, deviceScaleFactor: scale, mobile: false },
        sessionId,
        timeoutMs,
      )

      const { frameTree } = await session.send('Page.getFrameTree', {}, sessionId, timeoutMs)
      await session.send(
        'Page.setDocumentContent',
        { frameId: frameTree.frame.id, html },
        sessionId,
        timeoutMs,
      )

      const evalRes = await session.send(
        'Runtime.evaluate',
        {
          expression: buildMeasureRootExpr(rootId),
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId,
        timeoutMs,
      )

      let dims = { width, height: 800 }
      const measuredVal = evalRes?.result?.value
      if (typeof measuredVal === 'string' && measuredVal.startsWith('{')) {
        const parsed = JSON.parse(measuredVal) as { width?: number; height?: number }
        dims = clampDimensions(Number(parsed.width), Number(parsed.height), width)
      }

      await session.send(
        'Emulation.setDeviceMetricsOverride',
        { width: dims.width, height: dims.height, deviceScaleFactor: scale, mobile: false },
        sessionId,
        timeoutMs,
      )

      const shot = await session.send(
        'Page.captureScreenshot',
        {
          format: 'png',
          fromSurface: true,
          clip: { x: 0, y: 0, width: dims.width, height: dims.height, scale: 1 },
        },
        sessionId,
        timeoutMs,
      )

      const png = Buffer.from(String(shot?.data ?? ''), 'base64')
      if (!isValidPng(png)) {
        throw new Error('CDP 截图返回的 PNG 数据无效')
      }

      this.bumpIdleTimer()
      return {
        png,
        html,
        width: dims.width,
        height: dims.height,
        backend: `cdp:${path.basename(exePath)}`,
        durationMs: Date.now() - t0,
      }
    } finally {
      if (targetId && session.isAlive()) {
        await session.send('Target.closeTarget', { targetId }, undefined, 2000).catch(() => {})
      }
    }
  }

  private async renderWithCliFallback(
    exePath: string,
    html: string,
    width: number,
    estimatedHeight: number,
    scale: number,
    timeoutMs: number,
  ): Promise<ScoreboardRenderResult> {
    const t0 = Date.now()
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'lucky-acm-shot-'))
    const htmlPath = path.join(tempDir, 'board.html')
    const pngPath = path.join(tempDir, 'board.png')
    const profileDir = path.join(tempDir, 'profile')

    try {
      writeFileSync(htmlPath, html, 'utf8')
      const dims = clampDimensions(width, estimatedHeight, width)
      const isLinuxRoot =
        process.platform === 'linux' &&
        typeof process.getuid === 'function' &&
        process.getuid() === 0

      const args = [
        '--headless=new',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--no-default-browser-check',
        '--hide-scrollbars',
        ...(isLinuxRoot ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
        `--user-data-dir=${profileDir}`,
        `--window-size=${dims.width},${dims.height}`,
        `--force-device-scale-factor=${scale}`,
        `--screenshot=${pngPath}`,
        pathToFileURL(htmlPath).href,
      ]

      await new Promise<void>((resolve, reject) => {
        const proc = spawn(exePath, args, {
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        })
        let errBuf = ''
        const timer = setTimeout(() => {
          try {
            proc.kill()
          } catch {
            // Ignore
          }
          reject(new Error(`CLI 截图超时 (${timeoutMs}ms)`))
        }, timeoutMs)
        timer.unref?.()
        proc.stderr?.on('data', (c: Buffer) => {
          if (errBuf.length < 4096) errBuf += c.toString('utf8')
        })
        proc.on('error', (err) => {
          clearTimeout(timer)
          reject(err)
        })
        proc.on('exit', (code) => {
          clearTimeout(timer)
          if (code === 0 || existsSync(pngPath)) resolve()
          else reject(new Error(`CLI 截图失败 (exit ${code}): ${errBuf.trim().slice(0, 200)}`))
        })
      })

      // Edge launcher on Windows may exit 0 slightly before PNG finishes flushing
      for (let i = 0; i < 20 && !existsSync(pngPath); i++) {
        await sleep(100)
      }
      if (!existsSync(pngPath)) {
        throw new Error('无头浏览器未生成截图文件')
      }
      const png = readFileSync(pngPath)
      if (!isValidPng(png)) {
        throw new Error('CLI 截图生成的 PNG 文件无效')
      }
      return {
        png,
        html,
        width: dims.width,
        height: dims.height,
        backend: `cli:${path.basename(exePath)}`,
        durationMs: Date.now() - t0,
      }
    } finally {
      await removeDirWithRetry(tempDir)
    }
  }

  /** Renders an HTML scoreboard document into a crisp PNG Buffer using the best available backend. */
  async renderHtmlToPng(
    html: string,
    options: RenderHtmlToPngOptions,
  ): Promise<ScoreboardRenderResult> {
    if (this.disposed) {
      throw new Error('榜单渲染器已释放')
    }

    const nowMs = Date.now()
    const cacheKey = options.cacheKey
    const cacheTtlMs = options.cacheTtlMs ?? 30_000
    if (cacheKey) {
      const cached = this.pngCache.get(cacheKey)
      if (cached && nowMs - cached.storedAtMs < cacheTtlMs) {
        return cached.value
      }
    }

    const scale = Math.min(3, Math.max(1, Number(options.scale ?? 2) || 2))
    const width = Math.min(MAX_RENDER_WIDTH, Math.max(MIN_RENDER_WIDTH, Math.round(options.width)))
    const timeoutMs = options.timeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS
    const rootId = sanitizeRootId(options.rootId)
    const release = await this.acquireSlot()

    try {
      if (cacheKey) {
        const rechecked = this.pngCache.get(cacheKey)
        if (rechecked && Date.now() - rechecked.storedAtMs < cacheTtlMs) {
          return rechecked.value
        }
      }

      let result: ScoreboardRenderResult | null = null
      let lastErr: unknown = null

      // 1. Prefer LLBot ctx.puppeteer when attached
      if (
        this.puppeteer &&
        (this.puppeteer.renderHtml ||
          this.puppeteer.withPage ||
          this.puppeteer.page ||
          this.puppeteer.render)
      ) {
        try {
          result = await this.renderWithPuppeteer(html, width, scale, timeoutMs, rootId)
        } catch (err) {
          lastErr = err
          this.logger?.warn(`ctx.puppeteer 渲染图片失败，尝试本机浏览器回退：${formatErrorMessage(err)}`)
        }
      }

      // 2. Built-in warm CDP pool + CLI fallback
      if (!result) {
        const exePath = findSystemBrowserExecutable(this.getBrowserPath())
        if (!exePath) {
          throw new Error(
            lastErr
              ? `图片渲染失败（${formatErrorMessage(lastErr)}），且本机未检测到 Chrome/Edge/Chromium`
              : '未检测到可用的 ctx.puppeteer 服务或本机 Chrome / Microsoft Edge / Chromium 浏览器',
          )
        }

        try {
          result = await this.renderWithCdp(exePath, html, width, scale, timeoutMs, rootId)
        } catch (cdpErr) {
          this.logger?.warn(
            `CDP 渲染图片失败，重置连接并尝试 CLI 截图回退：${formatErrorMessage(cdpErr)}`,
          )
          await this.closeCdpSession()
          result = await this.renderWithCliFallback(
            exePath,
            html,
            width,
            options.estimatedHeight ?? 900,
            scale,
            timeoutMs,
          )
        }
      }

      if (cacheKey) {
        this.pngCache.set(cacheKey, result, Date.now())
      }
      return result
    } finally {
      release()
    }
  }

  /** Closes any warm browser instance and cleans up temporary profile directories. */
  async dispose(): Promise<void> {
    this.disposed = true
    this.pngCache.clear()
    await this.closeCdpSession()
  }
}
