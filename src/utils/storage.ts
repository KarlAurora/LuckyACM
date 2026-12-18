import crypto from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

let tmpSeq = 0
const TRANSIENT_FS_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

function isTransientFsError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' && TRANSIENT_FS_ERROR_CODES.has(code)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function renameWithRetry(fromPath: string, toPath: string, maxAttempts = 5): Promise<void> {
  let lastErr: unknown
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await rename(fromPath, toPath)
      return
    } catch (err) {
      lastErr = err
      if (!isTransientFsError(err) || attempt === maxAttempts - 1) {
        throw err
      }
      await delay(25 * 2 ** attempt)
    }
  }
  throw lastErr
}

async function tryParseJsonFile<T>(filePath: string): Promise<{ ok: true; value: T } | { ok: false }> {
  if (!existsSync(filePath)) return { ok: false }
  try {
    const raw = await readFile(filePath, 'utf8')
    if (!raw.trim()) return { ok: false }
    return { ok: true, value: JSON.parse(raw) as T }
  } catch {
    return { ok: false }
  }
}

/**
 * Safely reads and parses a JSON file, automatically falling back to the rolling `.bak` copy
 * when the primary file is missing or corrupted, and preserving corrupt files for diagnostics.
 */
export async function readJsonFileSafely<T>(filePath: string, fallback: T): Promise<T> {
  const backupPath = `${filePath}.bak`

  if (existsSync(filePath)) {
    const parsed = await tryParseJsonFile<T>(filePath)
    if (parsed.ok) return parsed.value

    // Preserve corrupt primary file before attempting backup recovery
    try {
      const corruptBackup = `${filePath}.corrupt-${Date.now()}.bak`
      await renameWithRetry(filePath, corruptBackup, 3)
    } catch {
      // Best-effort backup
    }
  }

  const fromBackup = await tryParseJsonFile<T>(backupPath)
  if (fromBackup.ok) return fromBackup.value

  return fallback
}

export interface AtomicWriteOptions {
  /** Whether to keep a rolling `.bak` sibling of the previous file before replacing (default: true). */
  keepBackup?: boolean
}

/**
 * Atomically writes a JSON payload via a unique sibling temp file + Windows-safe rename retry,
 * optionally refreshing a rolling `.bak` copy before replacing the target file.
 */
export async function atomicWriteJson(
  filePath: string,
  data: unknown,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true })
  const suffix = `${process.pid}.${Date.now()}.${++tmpSeq}.${crypto.randomBytes(3).toString('hex')}`
  const tmpPath = `${filePath}.${suffix}.tmp`
  const content = `${JSON.stringify(data, null, 2)}\n`

  try {
    await writeFile(tmpPath, content, 'utf8')
    if (options.keepBackup !== false && existsSync(filePath)) {
      await copyFile(filePath, `${filePath}.bak`).catch(() => {})
    }
    await renameWithRetry(tmpPath, filePath)
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}
