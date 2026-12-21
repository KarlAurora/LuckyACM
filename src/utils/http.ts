import { lookup } from 'node:dns/promises'
import net from 'node:net'
import type { Http } from '@luckylillia-dev/plugin-sdk'
import type { HttpSettings } from '../config.js'

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
])

export const DEFAULT_MAX_HTTP_BYTES = 10 * 1024 * 1024 // 10 MiB
export const CUSTOM_OJ_MAX_HTTP_BYTES = 2 * 1024 * 1024 // 2 MiB
export const SCOREBOARD_MAX_HTTP_BYTES = 32 * 1024 * 1024 // 32 MiB
export const AVATAR_MAX_HTTP_BYTES = 2 * 1024 * 1024 // 2 MiB
const DEFAULT_MAX_REDIRECTS = 3

export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family?: number }>>

export interface SafePublicUrlOptions {
  skipDnsCheck?: boolean
  dnsLookup?: DnsLookupFn
}

/** Returns true if an IPv4 address falls into loopback, private, link-local, or reserved space. */
export function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true
  }
  const [a, b, c] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true // IETF protocol / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // TEST-NET-3
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
  if (a >= 224) return true // multicast / reserved
  return false
}

/** Expands IPv6 (including IPv4-mapped `::ffff:a.b.c.d` and reserved prefixes) and returns true if non-public. */
export function isPrivateIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]
  if (ip === '::' || ip === '::1') return true

  // Handle IPv4-mapped or embedded tail like ::ffff:127.0.0.1
  const v4Tail = ip.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/)
  if (v4Tail && isPrivateIpv4(v4Tail[1])) return true

  // Expand compressed groups to check high 16-bit prefix
  const halves = ip.split('::')
  if (halves.length > 2) return true
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : []
  const right = halves[1] ? halves[1].split(':').filter(Boolean) : []
  const normalizedRight = right.flatMap((seg) => {
    if (seg.includes('.')) {
      const octs = seg.split('.').map(Number)
      if (octs.length !== 4) return ['ffff', 'ffff']
      return [
        ((octs[0] << 8) | octs[1]).toString(16),
        ((octs[2] << 8) | octs[3]).toString(16),
      ]
    }
    return [seg]
  })
  const missing = 8 - (left.length + normalizedRight.length)
  if (missing < 0) return true
  const groups = [...left, ...Array<string>(missing).fill('0'), ...normalizedRight].map((g) =>
    parseInt(g, 16),
  )
  if (groups.length !== 8 || groups.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff)) {
    return true
  }

  const g0 = groups[0]
  const g1 = groups[1]

  // IPv4-mapped ::ffff:0:0/96 -> delegate to IPv4 check BEFORE blocking all 0000::/8
  if (g0 === 0 && g1 === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
    const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`
    return isPrivateIpv4(v4)
  }

  // Entire 0000::/8 is IETF reserved (unspecified ::, loopback ::1, deprecated IPv4-compatible ::w.x.y.z)
  if ((g0 & 0xff00) === 0x0000) return true
  // RFC 6666 Discard-Only 100::/64
  if (g0 === 0x0100 && g1 === 0 && groups[2] === 0 && groups[3] === 0) return true
  // Unique local fc00::/7, link-local fe80::/10, deprecated site-local fec0::/10, multicast ff00::/8
  if ((g0 & 0xfe00) === 0xfc00) return true
  if ((g0 & 0xffc0) === 0xfe80) return true
  if ((g0 & 0xffc0) === 0xfec0) return true
  if ((g0 & 0xff00) === 0xff00) return true
  // NAT64 local-use 64:ff9b:1::/48 (RFC 8215)
  if (g0 === 0x0064 && g1 === 0xff9b && groups[2] === 0x0001) return true
  // NAT64 well-known 64:ff9b::/96 -> inspect embedded IPv4
  if (g0 === 0x0064 && g1 === 0xff9b) {
    const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`
    return isPrivateIpv4(v4)
  }
  // 6to4 2002::/16 -> inspect embedded IPv4
  if (g0 === 0x2002) {
    const v4 = `${groups[1] >> 8}.${groups[1] & 0xff}.${groups[2] >> 8}.${groups[2] & 0xff}`
    return isPrivateIpv4(v4)
  }
  // Teredo 2001:0000::/32 & Documentation 2001:db8::/32
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8)) return true
  return false
}

export function isPrivateIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '')
  const kind = net.isIP(clean)
  if (kind === 4) return isPrivateIpv4(clean)
  if (kind === 6) return isPrivateIpv6(clean)
  return false
}

/**
 * Validates that a user-supplied URL uses http(s), carries no embedded credentials,
 * and resolves exclusively to public routable IP addresses (fail-closed on DNS failure).
 */
export async function assertSafePublicUrl(
  rawUrl: string,
  skipDnsCheckOrOptions: boolean | SafePublicUrlOptions = false,
): Promise<URL> {
  const opts: SafePublicUrlOptions =
    typeof skipDnsCheckOrOptions === 'boolean'
      ? { skipDnsCheck: skipDnsCheckOrOptions }
      : skipDnsCheckOrOptions

  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`无效的 URL：${rawUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅支持 http/https 链接，拒绝协议：${parsed.protocol}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('出于安全限制，URL 不可包含内嵌账号凭据')
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (
    !host ||
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    host.endsWith('.home.arpa')
  ) {
    throw new Error(`出于安全限制，禁止访问本地或内网地址：${host || rawUrl}`)
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error(`出于安全限制，禁止访问内网 IP 地址：${host}`)
    }
    return parsed
  }

  if (!opts.skipDnsCheck) {
    const dnsLookup: DnsLookupFn =
      opts.dnsLookup ?? (async (h, o) => {
        const res = await lookup(h, o)
        return Array.isArray(res) ? res : [res]
      })
    let records: Array<{ address: string }>
    try {
      records = await dnsLookup(host, { all: true })
    } catch {
      throw new Error(`出于安全限制，目标域名无法解析为合法公网地址：${host}`)
    }
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error(`出于安全限制，目标域名未返回公网解析记录：${host}`)
    }
    for (const rec of records) {
      if (!rec?.address || isPrivateIp(rec.address)) {
        throw new Error(`出于安全限制，目标域名解析到内网地址：${host}`)
      }
    }
  }

  return parsed
}

/** Reads an HTTP response body as UTF-8 text while enforcing a strict byte limit to prevent OOM. */
export async function readResponseTextWithLimit(
  res: Response,
  maxBytes: number,
  sourceLabel: string,
): Promise<string> {
  const declaredLen = Number(res.headers.get('content-length'))
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    try {
      await res.body?.cancel()
    } catch {
      // Ignore cancel errors
    }
    throw new Error(
      `响应体大小 (${declaredLen} bytes) 超过安全上限 (${maxBytes} bytes) (${sourceLabel})`,
    )
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text()
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > maxBytes) {
      throw new Error(
        `响应体大小 (${bytes} bytes) 超过安全上限 (${maxBytes} bytes) (${sourceLabel})`,
      )
    }
    return text
  }

  const reader = res.body.getReader()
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
        throw new Error(
          `响应体大小超过安全上限 (${maxBytes} bytes) (${sourceLabel})`,
        )
      }
      chunks.push(decoder.decode(value, { stream: true }))
    }
    const tail = decoder.decode()
    if (tail) chunks.push(tail)
    return chunks.join('')
  } finally {
    reader.releaseLock()
  }
}

/** Reads an HTTP response body as raw bytes while enforcing a strict byte limit to prevent OOM. */
export async function readResponseBytesWithLimit(
  res: Response,
  maxBytes: number,
  sourceLabel: string,
): Promise<Buffer> {
  const declaredLen = Number(res.headers.get('content-length'))
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    try {
      await res.body?.cancel()
    } catch {
      // Ignore cancel errors
    }
    throw new Error(
      `响应体大小 (${declaredLen} bytes) 超过安全上限 (${maxBytes} bytes) (${sourceLabel})`,
    )
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const ab = await res.arrayBuffer()
    if (ab.byteLength > maxBytes) {
      throw new Error(
        `响应体大小 (${ab.byteLength} bytes) 超过安全上限 (${maxBytes} bytes) (${sourceLabel})`,
      )
    }
    return Buffer.from(ab)
  }

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(
          `响应体大小超过安全上限 (${maxBytes} bytes) (${sourceLabel})`,
        )
      }
      chunks.push(value)
    }
    return Buffer.concat(chunks, totalBytes)
  } finally {
    reader.releaseLock()
  }
}

export interface HttpTextOptions {
  headers?: Record<string, string>
  timeoutMs?: number
  maxBytes?: number
}

export interface HttpPublicOptions extends HttpTextOptions {
  maxRedirects?: number
  dnsLookup?: DnsLookupFn
  skipDnsCheck?: boolean
}

/** Lightweight HTTP client abstraction backed by LLBot `ctx.http` with consistent headers, SSRF guards, byte caps, and timeout. */
export class AcmHttpClient {
  constructor(
    private readonly http: Pick<Http, 'fetch'>,
    private readonly getSettings: () => HttpSettings,
    private readonly defaultDnsLookup?: DnsLookupFn,
  ) {}

  async fetchResponse(
    url: string,
    init: RequestInit & { timeoutMs?: number; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const settings = this.getSettings()
    const timeoutMs = init.timeoutMs ?? settings.timeoutMs
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`HTTP timeout after ${timeoutMs}ms`)), timeoutMs)
    timer.unref?.()

    const mergedHeaders = new Headers(init.headers)
    if (!mergedHeaders.has('User-Agent')) {
      mergedHeaders.set('User-Agent', settings.userAgent)
    }

    // Chain external signal if provided
    const externalSignal = init.signal
    const onAbort = () => controller.abort(externalSignal?.reason)
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason)
      } else {
        externalSignal.addEventListener('abort', onAbort, { once: true })
      }
    }

    try {
      return await this.http.fetch(
        url,
        {
          ...init,
          headers: mergedHeaders,
          signal: controller.signal,
        },
        { timeout: timeoutMs },
      )
    } finally {
      clearTimeout(timer)
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onAbort)
      }
    }
  }

  /**
   * Performs an SSRF-hardened GET/request to an untrusted public URL:
   * validates the initial URL and every 30x redirect target hop-by-hop with `redirect: 'manual'`.
   */
  async fetchPublicResponse(
    rawUrl: string,
    init: RequestInit & HttpPublicOptions = {},
  ): Promise<{ response: Response; finalUrl: URL }> {
    const maxRedirects = init.maxRedirects ?? DEFAULT_MAX_REDIRECTS
    const urlOpts: SafePublicUrlOptions = {
      skipDnsCheck: init.skipDnsCheck,
      dnsLookup: init.dnsLookup ?? this.defaultDnsLookup,
    }

    let current = await assertSafePublicUrl(rawUrl, urlOpts)
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const res = await this.fetchResponse(current.href, {
        ...init,
        redirect: 'manual',
      })

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        try {
          await res.body?.cancel()
        } catch {
          // Ignore cancel error
        }
        if (!location) {
          throw new Error(`HTTP ${res.status} 重定向缺少 Location 头 (${current.href})`)
        }
        if (hop === maxRedirects) {
          throw new Error(`出于安全限制，重定向次数超过上限 (${maxRedirects})：${rawUrl}`)
        }
        let nextHref: string
        try {
          nextHref = new URL(location, current.href).href
        } catch {
          throw new Error(`无效的重定向目标地址：${location}`)
        }
        current = await assertSafePublicUrl(nextHref, urlOpts)
        continue
      }

      return { response: res, finalUrl: current }
    }

    throw new Error(`出于安全限制，重定向次数超过上限：${rawUrl}`)
  }

  async getPublicText(
    rawUrl: string,
    options: HttpPublicOptions = {},
  ): Promise<{ text: string; finalUrl: URL }> {
    const { response, finalUrl } = await this.fetchPublicResponse(rawUrl, {
      method: 'GET',
      headers: options.headers,
      timeoutMs: options.timeoutMs,
      maxRedirects: options.maxRedirects,
      dnsLookup: options.dnsLookup,
      skipDnsCheck: options.skipDnsCheck,
    })
    if (!response.ok) {
      try {
        await response.body?.cancel()
      } catch {
        // Ignore
      }
      throw new Error(`HTTP ${response.status} ${response.statusText} (${finalUrl.href})`)
    }
    const text = await readResponseTextWithLimit(
      response,
      options.maxBytes ?? CUSTOM_OJ_MAX_HTTP_BYTES,
      finalUrl.href,
    )
    return { text, finalUrl }
  }

  async getPublicJson<T = unknown>(
    rawUrl: string,
    options: HttpPublicOptions = {},
  ): Promise<T> {
    const { text, finalUrl } = await this.getPublicText(rawUrl, {
      ...options,
      maxBytes: options.maxBytes ?? DEFAULT_MAX_HTTP_BYTES,
    })
    try {
      return JSON.parse(text) as T
    } catch (err) {
      throw new Error(
        `JSON 解析失败 (${finalUrl.href}): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  async getPublicBuffer(
    rawUrl: string,
    options: HttpPublicOptions = {},
  ): Promise<{ buffer: Buffer; contentType: string; finalUrl: URL }> {
    const { response, finalUrl } = await this.fetchPublicResponse(rawUrl, {
      method: 'GET',
      headers: options.headers,
      timeoutMs: options.timeoutMs,
      maxRedirects: options.maxRedirects,
      dnsLookup: options.dnsLookup,
      skipDnsCheck: options.skipDnsCheck,
    })
    if (!response.ok) {
      try {
        await response.body?.cancel()
      } catch {
        // Ignore
      }
      throw new Error(`HTTP ${response.status} ${response.statusText} (${finalUrl.href})`)
    }
    const contentType = response.headers.get('content-type') ?? ''
    const buffer = await readResponseBytesWithLimit(
      response,
      options.maxBytes ?? AVATAR_MAX_HTTP_BYTES,
      finalUrl.href,
    )
    return { buffer, contentType, finalUrl }
  }

  async getText(url: string, options: HttpTextOptions = {}): Promise<string> {
    const res = await this.fetchResponse(url, {
      method: 'GET',
      headers: options.headers,
      timeoutMs: options.timeoutMs,
    })
    if (!res.ok) {
      try {
        await res.body?.cancel()
      } catch {
        // Ignore
      }
      throw new Error(`HTTP ${res.status} ${res.statusText} (${url})`)
    }
    return readResponseTextWithLimit(res, options.maxBytes ?? DEFAULT_MAX_HTTP_BYTES, url)
  }

  async getJson<T = unknown>(url: string, options: HttpTextOptions = {}): Promise<T> {
    const text = await this.getText(url, options)
    try {
      return JSON.parse(text) as T
    } catch (err) {
      throw new Error(`JSON 解析失败 (${url}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async postJson<T = unknown>(
    url: string,
    body: unknown,
    options: HttpTextOptions = {},
  ): Promise<T> {
    const res = await this.fetchResponse(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers ?? {}),
      },
      body: JSON.stringify(body),
      timeoutMs: options.timeoutMs,
    })
    if (!res.ok) {
      const errText = await readResponseTextWithLimit(res, 64 * 1024, url).catch(() => '')
      throw new Error(
        `HTTP ${res.status} ${res.statusText} (${url})${errText ? `: ${errText.slice(0, 200)}` : ''}`,
      )
    }
    const text = await readResponseTextWithLimit(res, options.maxBytes ?? DEFAULT_MAX_HTTP_BYTES, url)
    try {
      return JSON.parse(text) as T
    } catch (err) {
      throw new Error(`JSON 解析失败 (${url}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}
