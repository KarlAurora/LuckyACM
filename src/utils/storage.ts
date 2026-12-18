import crypto from 'node:crypto'
import { access, copyFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

let tmpSeq = 0
const TRANSIENT_FS_ERROR_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const lastBackupAtByPath = new Map<string, number>()

function isTransientFsError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' && TRANSIENT_FS_ERROR_CODES.has(code)
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT')
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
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

async function tryParseJsonFile<T>(
  filePath: string,
): Promise<{ status: 'ok'; value: T } | { status: 'missing' } | { status: 'corrupt' }> {
  let raw: string
  try {
    raw = await readFile(filePath, 'utf8')
  } catch (err) {
    if (isEnoent(err)) return { status: 'missing' }
    return { status: 'corrupt' }
  }
  if (!raw.trim()) return { status: 'corrupt' }
  try {
    return { status: 'ok', value: JSON.parse(raw) as T }
  } catch {
    return { status: 'corrupt' }
  }
}

/**
 * Safely reads and parses a JSON file asynchronously, automatically falling back to the
 * rolling `.bak` copy when the primary file is missing or corrupted, and preserving corrupt
 * files for diagnostics.
 */
export async function readJsonFileSafely<T>(filePath: string, fallback: T): Promise<T> {
  const backupPath = `${filePath}.bak`

  const primary = await tryParseJsonFile<T>(filePath)
  if (primary.status === 'ok') return primary.value

  if (primary.status === 'corrupt') {
    // Preserve corrupt primary file before attempting backup recovery
    try {
      const corruptBackup = `${filePath}.corrupt-${Date.now()}.bak`
      await renameWithRetry(filePath, corruptBackup, 3)
    } catch {
      // Best-effort backup
    }
  }

  const fromBackup = await tryParseJsonFile<T>(backupPath)
  if (fromBackup.status === 'ok') return fromBackup.value

  return fallback
}

export interface AtomicWriteOptions {
  /** Whether to keep a rolling `.bak` sibling of the previous file before replacing (default: true). */
  keepBackup?: boolean
  /**
   * Optional minimum interval (ms) between `.bak` refreshes when `.bak` already exists.
   * When omitted, `.bak` is refreshed on every overwrite.
   */
  minBackupIntervalMs?: number
  /** Whether to format JSON compactly instead of 2-space pretty-printed (default: false). */
  compact?: boolean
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
  const content = options.compact ? `${JSON.stringify(data)}\n` : `${JSON.stringify(data, null, 2)}\n`

  try {
    await writeFile(tmpPath, content, 'utf8')
    if (options.keepBackup !== false && (await fileExists(filePath))) {
      const backupPath = `${filePath}.bak`
      const nowMs = Date.now()
      const minInterval = options.minBackupIntervalMs ?? 0
      const lastBakAt = lastBackupAtByPath.get(filePath) ?? 0
      const shouldCopy =
        minInterval <= 0 ||
        nowMs - lastBakAt >= minInterval ||
        !(await fileExists(backupPath))

      if (shouldCopy) {
        await copyFile(filePath, backupPath)
          .then(() => {
            lastBackupAtByPath.set(filePath, nowMs)
          })
          .catch(() => {})
      }
    }
    await renameWithRetry(tmpPath, filePath)
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}
