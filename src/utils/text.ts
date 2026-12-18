import { h } from '@luckylillia-dev/plugin-sdk'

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

/** Decodes common HTML entities to plain text. */
export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
}

/** Converts an HTML fragment into readable plain text while preserving paragraphs & code blocks. */
export function stripHtmlToText(html: string): string {
  const withoutScripts = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')

  const withBreaks = withoutScripts
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|pre|section|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<td[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, '')

  return decodeHtmlEntities(withBreaks)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

/** Truncates text cleanly with an ellipsis indicator when exceeding `maxChars`. */
export function truncateText(text: string, maxChars: number): string {
  const cleaned = text.trim()
  if (cleaned.length <= maxChars) return cleaned
  if (maxChars <= 3) return cleaned.slice(0, maxChars)
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`
}

/**
 * Extracts and parses a JSON object from raw LLM output (handling markdown code fences,
 * `<think>...</think>` blocks, or surrounding prose).
 */
export function extractJsonObject<T = Record<string, unknown>>(rawText: string): T | null {
  const stripped = rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim()

  const candidates: string[] = []

  // Prefer fenced ```json ... ``` blocks first
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi
  let match: RegExpExecArray | null
  while ((match = fenceRegex.exec(stripped)) !== null) {
    if (match[1]?.trim()) candidates.push(match[1].trim())
  }

  candidates.push(stripped)

  // Also try balanced outermost `{ ... }` substring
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

/** Strips Satori XML elements (like `<at .../>`, `<quote .../>`) into clean plain text. */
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
