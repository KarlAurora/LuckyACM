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
])

/** Returns true if an IPv4 address falls into loopback, private, link-local, or reserved space. */
export function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true
  }
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
  if (a >= 224) return true // multicast / reserved
  return false
}

/** Expands IPv6 (including IPv4-mapped `::ffff:a.b.c.d`) and returns true if non-public. */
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
  if (groups.length !== 8 || groups.some((n) => !Number.isFinite(n))) return true

  const g0 = groups[0]
  const g1 = groups[1]
  // Unique local fc00::/7, link-local fe80::/10, multicast ff00::/8
  if ((g0 & 0xfe00) === 0xfc00) return true
  if ((g0 & 0xffc0) === 0xfe80) return true
  if ((g0 & 0xff00) === 0xff00) return true
  // IPv4-mapped ::ffff:0:0/96 or NAT64 64:ff9b::/96 or 6to4 2002::/16 or Teredo 2001:0000::/32
  if (g0 === 0 && g1 === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
    const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`
    return isPrivateIpv4(v4)
  }
  if (g0 === 0x0064 && g1 === 0xff9b) {
    const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`
    return isPrivateIpv4(v4)
  }
  if (g0 === 0x2002) {
    const v4 = `${groups[1] >> 8}.${groups[1] & 0xff}.${groups[2] >> 8}.${groups[2] & 0xff}`
    return isPrivateIpv4(v4)
  }
  if (g0 === 0x2001 && g1 === 0x0000) return true
  return false
}

export function isPrivateIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '')
  const kind = net.isIP(clean)
  if (kind === 4) return isPrivateIpv4(clean)
  if (kind === 6) return isPrivateIpv6(clean)
  return false
}

/** Validates that a user-supplied URL uses http(s) and does not point to localhost or private networks. */
export async function assertSafePublicUrl(rawUrl: string, skipDnsCheck = false): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error(`无效的 URL：${rawUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅支持 http/https 链接，拒绝协议：${parsed.protocol}`)
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host || BLOCKED_HOSTNAMES.has(host) || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`出于安全限制，禁止访问本地或内网地址：${host}`)
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error(`出于安全限制，禁止访问内网 IP 地址：${host}`)
    }
    return parsed
  }

  if (!skipDnsCheck) {
    try {
      const records = await lookup(host, { all: true })
      for (const rec of records) {
        if (isPrivateIp(rec.address)) {
          throw new Error(`出于安全限制，目标域名解析到内网地址：${host}`)
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('出于安全限制')) {
        throw err
      }
      // If DNS lookup fails locally (e.g., behind proxy), let ctx.http handle connection.
    }
  }

  return parsed
}

/** Lightweight HTTP client abstraction backed by LLBot `ctx.http` with consistent headers & timeout. */
export class AcmHttpClient {
  constructor(
    private readonly http: Pick<Http, 'fetch'>,
    private readonly getSettings: () => HttpSettings,
  ) {}

  async fetchResponse(
    url: string,
    init: RequestInit & { timeoutMs?: number; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const settings = this.getSettings()
    const timeoutMs = init.timeoutMs ?? settings.timeoutMs
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`HTTP timeout after ${timeoutMs}ms`)), timeoutMs)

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

  async getText(
    url: string,
    options: { headers?: Record<string, string>; timeoutMs?: number } = {},
  ): Promise<string> {
    const res = await this.fetchResponse(url, {
      method: 'GET',
      headers: options.headers,
      timeoutMs: options.timeoutMs,
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText} (${url})`)
    }
    return res.text()
  }

  async getJson<T = unknown>(
    url: string,
    options: { headers?: Record<string, string>; timeoutMs?: number } = {},
  ): Promise<T> {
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
    options: { headers?: Record<string, string>; timeoutMs?: number } = {},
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
      const errText = await res.text().catch(() => '')
      throw new Error(`HTTP ${res.status} ${res.statusText} (${url})${errText ? `: ${errText.slice(0, 200)}` : ''}`)
    }
    return (await res.json()) as T
  }
}
