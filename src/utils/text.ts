import crypto from 'node:crypto'
import { h } from '@luckylillia-dev/plugin-sdk'

const MAX_HTML_PROCESS_CHARS = 512_000

/** Formats any thrown error cleanly as a single readable string. */
export function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** Safely wraps plain text in a Satori text element to prevent accidental XML tag injection. */
export function asPlainMessage(text: string): h {
  return h.text(text)
}

/** Converts a numeric Unicode code point safely without throwing `RangeError` on invalid/out-of-range values. */
export function safeFromCodePoint(code: number): string {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return '\uFFFD'
  // Reject UTF-16 surrogate halves
  if (code >= 0xd800 && code <= 0xdfff) return '\uFFFD'
  // Drop unsafe C0 control characters except tab, LF, CR
  if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return ''
  return String.fromCodePoint(code)
}

/** Decodes common HTML entities to plain text safely (immune to invalid code-point RangeError). */
export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d{1,10});/g, (_m, dec) => safeFromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-f]{1,8});/gi, (_m, hex) => safeFromCodePoint(parseInt(hex, 16)))
}

/** Converts an HTML fragment into readable plain text in linear O(N) time while preserving paragraphs & code blocks. */
export function stripHtmlToText(html: string): string {
  const bounded = html.length > MAX_HTML_PROCESS_CHARS ? html.slice(0, MAX_HTML_PROCESS_CHARS) : html
  const withoutScripts = bounded
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')

  const withBreaks = withoutScripts
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|pre|section|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<td[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, '')

  // Collapse runs of horizontal whitespace FIRST so stripping spaces before `\n` is strictly O(N) (no ReDoS)
  return decodeHtmlEntities(withBreaks)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ \n/g, '\n')
    .replace(/\n /g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Truncates text cleanly with an ellipsis indicator when exceeding `maxChars`. */
export function truncateText(text: string, maxChars: number): string {
  const cleaned = text.trim()
  if (cleaned.length <= maxChars) return cleaned
  if (maxChars <= 3) return cleaned.slice(0, maxChars)
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`
}

/** Extracts markdown fenced code blocks linearly without quadratic regex backtracking. */
function extractCodeFences(text: string): string[] {
  const blocks: string[] = []
  let pos = 0
  while (pos < text.length) {
    const start = text.indexOf('```', pos)
    if (start < 0) break
    let bodyStart = start + 3
    // Optional language tag such as `json`
    const lineEnd = text.indexOf('\n', bodyStart)
    if (lineEnd >= 0) {
      const lang = text.slice(bodyStart, lineEnd).trim()
      if (/^[a-z0-9_-]{0,16}$/i.test(lang)) {
        bodyStart = lineEnd + 1
      }
    }
    const end = text.indexOf('```', bodyStart)
    if (end < 0) break
    const body = text.slice(bodyStart, end).trim()
    if (body) blocks.push(body)
    pos = end + 3
  }
  return blocks
}

/**
 * Extracts and parses a JSON object from raw LLM output (handling markdown code fences,
 * `<think>...</think>` blocks, or surrounding prose).
 */
export function extractJsonObject<T = Record<string, unknown>>(rawText: string): T | null {
  const stripped = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()

  const candidates: string[] = extractCodeFences(stripped)
  candidates.push(stripped)

  // Also try outermost `{ ... }` substring
  const firstBrace = stripped.indexOf('{')
  const lastBrace = stripped.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(stripped.slice(firstBrace, lastBrace + 1))
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as T
      }
    } catch {
      // Try next candidate
    }
  }
  return null
}

/** Strips Satori XML elements (like `<at .../>`, `<quote .../>`) into clean plain text safely. */
export function stripSatoriMarkup(input: string): string {
  return decodeHtmlEntities(
    input
      .replace(/<quote[^>]*\/>/gi, '')
      .replace(/<at[^>]*\/>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
}

/** Normalizes loose search text for case-insensitive matching. */
export function normalizeMatchText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * Wraps untrusted external content (scraped problem text, user approach, NL query) inside a
 * per-call random-nonce XML delimiter so prompt injection payloads cannot close the data fence.
 */
export function wrapUntrustedPromptBlock(label: string, content: string): {
  tag: string
  wrapped: string
} {
  const safeLabel = label.replace(/[^a-z0-9_]/gi, '_').toLowerCase() || 'data'
  const nonce = crypto.randomBytes(4).toString('hex')
  const tag = `untrusted_${safeLabel}_${nonce}`
  const safeContent = content.replace(new RegExp(`</?${tag}>`, 'gi'), '')
  return {
    tag,
    wrapped: `<${tag}>\n${safeContent}\n</${tag}>`,
  }
}
