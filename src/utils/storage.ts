import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** Safely reads and parses a JSON file, returning `fallback` when missing or corrupt. */
export async function readJsonFileSafely<T>(filePath: string, fallback: T): Promise<T> {
  if (!existsSync(filePath)) return fallback
  try {
    const raw = await readFile(filePath, 'utf8')
    if (!raw.trim()) return fallback
    return JSON.parse(raw) as T
  } catch {
    try {
      const corruptBackup = `${filePath}.corrupt-${Date.now()}.bak`
      await rename(filePath, corruptBackup)
    } catch {
      // Best-effort backup
    }
    return fallback
  }
}

/** Atomically writes a JSON payload via temporary sibling file + rename. */
export async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  const content = `${JSON.stringify(data, null, 2)}\n`
  await writeFile(tmpPath, content, 'utf8')
  await rename(tmpPath, filePath)
}
