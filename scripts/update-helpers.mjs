/**
 * Non-destructive LuckyLilliaBot plugin update helpers.
 * Zero external dependencies — runs directly on Node.js >= 22.15.
 *
 * Guarantees:
 * 1. Never touches or deletes `<LLBot>/data/instances/<inst>/plugin-data/<pkg>/` or `plugins.json`.
 * 2. Captures a pre-update backup snapshot (group state + `plugins.json` config entry) before swapping code.
 * 3. Stages and validates the full new plugin tree outside `data/plugins/` (in `data/temp/`) before swapping,
 *    preventing partial-write windows or duplicate-package detection by LLBot's watcher/scanner.
 * 4. Moves the previous version to `data/temp/` for instant rollback and automatically restores it if swap fails.
 */
import crypto from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'

const MAX_STATE_BACKUPS = 20
const MAX_ROLLBACK_DIRS = 5
const MAX_TAR_DECOMPRESSED_BYTES = 64 * 1024 * 1024 // 64 MiB
const MAX_TAR_FILES = 2000
const SENSITIVE_KEY_RE = /(?:api[_-]?key|secret|token|password|passwd|credential|authorization)/i
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const STATE_FILES = [
  'groups.json',
  'daily-history.json',
  'random-history.json',
  'judge-sessions.json',
  'summary-cache.json',
  'state-meta.json',
]

export function toPluginDataKey(packageName) {
  return String(packageName).replace(/\//g, '+')
}

export function getPluginInstallDest(llbotRoot, packageName) {
  const parts = String(packageName).split('/').filter(Boolean)
  return path.join(llbotRoot, 'data', 'plugins', ...parts)
}

export function normalizePosixRel(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
}

export function resolvePluginMain(pkg) {
  const exp = pkg?.exports
  let candidate
  if (typeof exp === 'string') {
    candidate = exp
  } else if (exp && typeof exp === 'object') {
    const rootExport = '.' in exp ? exp['.'] : exp
    if (typeof rootExport === 'string') {
      candidate = rootExport
    } else if (rootExport && typeof rootExport === 'object') {
      candidate = rootExport.default ?? rootExport.import ?? rootExport.node
    }
  }
  if (!candidate && typeof pkg?.main === 'string') {
    candidate = pkg.main
  }
  return normalizePosixRel(candidate || 'index.js')
}

export function formatStamp(date = new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${pad(date.getMilliseconds(), 3)}`
}

function sha256Json(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex')
}

function readJsonOrNull(filePath) {
  if (!existsSync(filePath)) return null
  try {
    const raw = readFileSync(filePath, 'utf8')
    return raw.trim() ? JSON.parse(raw) : null
  } catch {
    return null
  }
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(arr, 0, 0, ms)
}

function renameSyncWithRetry(fromPath, toPath, maxAttempts = 5) {
  let lastErr
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      renameSync(fromPath, toPath)
      return
    } catch (err) {
      lastErr = err
      if (!TRANSIENT_FS_CODES.has(err?.code) || attempt === maxAttempts - 1) {
        throw err
      }
      sleepSync(60 * (attempt + 1))
    }
  }
  throw lastErr
}

function listRelativeFiles(rootDir, prefix = '') {
  if (!existsSync(rootDir)) return []
  const out = []
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = path.join(rootDir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listRelativeFiles(full, rel))
    } else if (entry.isFile()) {
      out.push(rel)
    }
  }
  return out
}

function pruneEmptyDirs(dir, keepRoot = true) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      pruneEmptyDirs(path.join(dir, entry.name), false)
    }
  }
  if (!keepRoot && readdirSync(dir).length === 0) {
    rmSync(dir, { recursive: true, force: true })
  }
}

function redactSensitiveConfig(value) {
  if (Array.isArray(value)) return value.map(redactSensitiveConfig)
  if (!value || typeof value !== 'object') return value
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_RE.test(k) && typeof v === 'string' && v.trim()) {
      out[k] = '[REDACTED]'
    } else {
      out[k] = redactSensitiveConfig(v)
    }
  }
  return out
}

/**
 * Pure Node `.tgz` extractor (USTAR + GNU long name + PAX path) with path-traversal,
 * symlink, zip-bomb, and malformed-size loop protection.
 * Works identically on Windows and POSIX without relying on external `tar` behavior.
 */
export function extractTarGz(tgzPath, destDir) {
  const tar = gunzipSync(readFileSync(tgzPath), { maxOutputLength: MAX_TAR_DECOMPRESSED_BYTES })
  const absDest = path.resolve(destDir)
  mkdirSync(absDest, { recursive: true })

  let offset = 0
  let pendingLongName = null
  let extractedFiles = 0

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((b) => b === 0)) break

    const nameRaw = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const sizeOctal = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim()
    if (sizeOctal && !/^[0-7]+$/.test(sizeOctal)) {
      throw new Error(`Invalid tar entry size header: ${JSON.stringify(sizeOctal)}`)
    }
    const typeFlag = String.fromCharCode(header[156] || 48)
    const prefixRaw = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const size = sizeOctal ? parseInt(sizeOctal, 8) : 0
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error(`Invalid negative or non-integer tar entry size: ${size}`)
    }

    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > tar.length) {
      throw new Error(`Truncated tar archive entry: ${nameRaw || '(unnamed)'}`)
    }
    const nextOffset = dataStart + Math.ceil(size / 512) * 512
    if (nextOffset <= offset) {
      throw new Error(`Corrupt tar entry offset did not advance at byte ${offset}`)
    }

    if (typeFlag === 'L') {
      pendingLongName = tar.subarray(dataStart, dataEnd).toString('utf8').replace(/\0.*$/, '')
    } else if (typeFlag === 'x' || typeFlag === 'g') {
      const paxText = tar.subarray(dataStart, dataEnd).toString('utf8')
      const match = /\d+ path=([^\n]+)\n/.exec(paxText)
      if (match) pendingLongName = match[1]
    } else if (typeFlag === '1' || typeFlag === '2') {
      throw new Error(`Refusing to extract link entry from plugin archive: ${pendingLongName ?? nameRaw}`)
    } else {
      const fullPath = pendingLongName ?? (prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw)
      pendingLongName = null
      const norm = normalizePosixRel(fullPath)
      if (norm && !norm.startsWith('..') && !path.isAbsolute(norm)) {
        const outPath = path.resolve(absDest, norm)
        if (!outPath.startsWith(absDest + path.sep) && outPath !== absDest) {
          throw new Error(`Unsafe tar entry outside destination: ${fullPath}`)
        }
        if (typeFlag === '5') {
          mkdirSync(outPath, { recursive: true })
        } else if (typeFlag === '0' || typeFlag === '\0') {
          if (extractedFiles >= MAX_TAR_FILES) {
            throw new Error(`Archive exceeds maximum allowed file count (${MAX_TAR_FILES})`)
          }
          mkdirSync(path.dirname(outPath), { recursive: true })
          writeFileSync(outPath, tar.subarray(dataStart, dataEnd))
          extractedFiles++
        }
      }
    }

    offset = nextOffset
  }

  return { extractedFiles }
}

/** Validates that a staged plugin directory contains valid package.json, entry file, and WebUI module. */
export function validateStagedPluginDir(stageDir, expectedPackageName) {
  const pkgPath = path.join(stageDir, 'package.json')
  if (!existsSync(pkgPath)) {
    throw new Error(`Staged plugin is missing package.json: ${pkgPath}`)
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  if (expectedPackageName && pkg.name !== expectedPackageName) {
    throw new Error(`Package name mismatch: expected ${expectedPackageName}, got ${pkg.name}`)
  }
  const mainRel = resolvePluginMain(pkg)
  const mainAbs = path.join(stageDir, mainRel)
  if (!existsSync(mainAbs)) {
    throw new Error(`Staged plugin is missing entry file: ${mainRel}`)
  }
  if (pkg.llbot?.webui) {
    const webuiAbs = path.join(stageDir, normalizePosixRel(pkg.llbot.webui))
    if (!existsSync(webuiAbs)) {
      throw new Error(`Staged plugin is missing llbot.webui file: ${pkg.llbot.webui}`)
    }
  }
  const files = listRelativeFiles(stageDir)
  return { pkg, mainRel, fileCount: files.length }
}

/** Lists all LLBot instance directories under `<llbotRoot>/data/instances/`. */
export function listLlbotInstances(llbotRoot, filterInstance) {
  const instancesRoot = path.join(llbotRoot, 'data', 'instances')
  if (!existsSync(instancesRoot)) return []
  const names = readdirSync(instancesRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
  if (filterInstance) {
    return names.filter((n) => n === filterInstance)
  }
  return names
}

/** Reads an instance's current plugin config entry from `plugins.json` and runtime state summary. */
export function inspectInstancePluginState(llbotRoot, instanceName, packageName) {
  const instDir = path.join(llbotRoot, 'data', 'instances', instanceName)
  const pluginsJsonPath = path.join(instDir, 'plugins.json')
  const sharedDir = path.join(instDir, 'plugin-data', toPluginDataKey(packageName), 'shared')

  const pluginsJson = readJsonOrNull(pluginsJsonPath)
  const entries = Array.isArray(pluginsJson?.entries)
    ? pluginsJson.entries.filter((e) => e && e.name === packageName)
    : []
  const configHash = sha256Json(entries)

  const stateData = {}
  for (const fileName of STATE_FILES) {
    stateData[fileName] = readJsonOrNull(path.join(sharedDir, fileName))
  }

  const groupsObj = stateData['groups.json'] && typeof stateData['groups.json'] === 'object' ? stateData['groups.json'] : {}
  const dailyObj = stateData['daily-history.json'] && typeof stateData['daily-history.json'] === 'object' ? stateData['daily-history.json'] : {}
  const randomObj = stateData['random-history.json'] && typeof stateData['random-history.json'] === 'object' ? stateData['random-history.json'] : {}
  const sessionsObj = stateData['judge-sessions.json'] && typeof stateData['judge-sessions.json'] === 'object' ? stateData['judge-sessions.json'] : {}
  const summaryObj = stateData['summary-cache.json'] && typeof stateData['summary-cache.json'] === 'object' ? stateData['summary-cache.json'] : {}

  return {
    instance: instanceName,
    pluginsJsonExists: existsSync(pluginsJsonPath),
    pluginEntryCount: entries.length,
    pluginEntries: entries,
    configHash,
    sharedDir,
    sharedDirExists: existsSync(sharedDir),
    counts: {
      groups: Object.keys(groupsObj).length,
      dailyHistoryGroups: Object.keys(dailyObj).length,
      randomHistoryGroups: Object.keys(randomObj).length,
      judgeSessions: Object.keys(sessionsObj).length,
      summaryCache: Object.keys(summaryObj).length,
    },
    stateData,
  }
}

/**
 * Captures a pre-update state + config backup snapshot for every instance in `<llbotRoot>/data/instances/*`.
 * Never modifies active state files or `plugins.json`.
 */
export function backupPluginStateAndConfig(llbotRoot, packageName, options = {}) {
  const { reason = 'pre-update', pluginVersion = 'unknown', instance: filterInstance, writeBackup = true } = options
  const instances = listLlbotInstances(llbotRoot, filterInstance)
  const results = []
  const stamp = formatStamp()

  for (const instName of instances) {
    const info = inspectInstancePluginState(llbotRoot, instName, packageName)
    let backupFile = null

    const hasAnything =
      info.pluginEntryCount > 0 ||
      info.counts.groups > 0 ||
      info.counts.dailyHistoryGroups > 0 ||
      info.counts.randomHistoryGroups > 0 ||
      info.counts.judgeSessions > 0

    if (writeBackup && hasAnything) {
      const backupsDir = path.join(info.sharedDir, 'backups')
      mkdirSync(backupsDir, { recursive: true })
      const safeReason = String(reason).toLowerCase().replace(/[^a-z0-9._-]+/g, '-') || 'pre-update'
      const fileName = `${safeReason}-${stamp}.json`
      const outPath = path.join(backupsDir, fileName)

      // Compatible with AcmStateSnapshot so it can also be restored directly from LuckyACM WebUI!
      const snapshot = {
        format: 'lucky-acm-state-backup',
        schemaVersion: 1,
        pluginVersion,
        exportedAtMs: Date.now(),
        reason,
        groups: info.stateData['groups.json'] || {},
        dailyHistory: info.stateData['daily-history.json'] || {},
        randomHistory: info.stateData['random-history.json'] || {},
        judgeSessions: info.stateData['judge-sessions.json'] || {},
        summaryCache: info.stateData['summary-cache.json'] || {},
        llbotPluginEntries: redactSensitiveConfig(info.pluginEntries),
        llbotConfigHash: info.configHash,
      }
      writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      backupFile = outPath

      // Prune excess snapshots in backupsDir
      const backupFiles = readdirSync(backupsDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.json'))
        .map((e) => {
          const full = path.join(backupsDir, e.name)
          return { full, mtimeMs: statSync(full).mtimeMs }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
      for (const old of backupFiles.slice(MAX_STATE_BACKUPS)) {
        try {
          unlinkSync(old.full)
        } catch {
          // Best-effort cleanup
        }
      }
    }

    results.push({
      instance: instName,
      configHash: info.configHash,
      pluginEntryCount: info.pluginEntryCount,
      counts: info.counts,
      backupFile,
    })
  }

  return results
}

/** Verifies that `plugins.json` entries and `plugin-data` counts were preserved intact after code swap. */
export function verifyStateAndConfigPreserved(llbotRoot, packageName, beforeSnapshots) {
  const issues = []
  const afterSnapshots = []

  for (const before of beforeSnapshots) {
    const after = inspectInstancePluginState(llbotRoot, before.instance, packageName)
    afterSnapshots.push({
      instance: after.instance,
      configHash: after.configHash,
      pluginEntryCount: after.pluginEntryCount,
      counts: after.counts,
    })

    if (after.configHash !== before.configHash) {
      issues.push(
        `Instance "${before.instance}": plugins.json entry changed unexpectedly (${before.pluginEntryCount} -> ${after.pluginEntryCount})`,
      )
    }
    for (const key of ['groups', 'dailyHistoryGroups', 'randomHistoryGroups', 'judgeSessions']) {
      if (after.counts[key] < before.counts[key]) {
        issues.push(
          `Instance "${before.instance}": persisted ${key} decreased (${before.counts[key]} -> ${after.counts[key]})`,
        )
      }
    }
  }

  return { ok: issues.length === 0, issues, afterSnapshots }
}

function pruneOldRollbacks(tempRoot, rollbackPrefix) {
  if (!existsSync(tempRoot)) return
  const prefix = `${rollbackPrefix}-`
  const dirs = readdirSync(tempRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith(prefix))
    .map((e) => {
      const full = path.join(tempRoot, e.name)
      return { full, mtimeMs: statSync(full).mtimeMs }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const old of dirs.slice(MAX_ROLLBACK_DIRS)) {
    rmSync(old.full, { recursive: true, force: true })
  }
}

/**
 * Replaces `<llbotRoot>/data/plugins/<packageName>` with a pre-validated `stageDir` atomically:
 * - Never leaves a missing or half-written `package.json` / `lib/`.
 * - Stores previous version in `<llbotRoot>/data/temp/<rollbackPrefix>-<stamp>` (outside `data/plugins/`).
 * - Automatically restores rollback if swap fails.
 * - Falls back to non-destructive copy-then-prune overlay only if OS holds a directory lock (`EPERM`/`EBUSY`).
 */
export function swapStagedPluginDir({
  llbotRoot,
  packageName,
  stageDir,
  rollbackPrefix,
  preserveNodeModules = false,
}) {
  const validated = validateStagedPluginDir(stageDir, packageName)
  const pluginDest = getPluginInstallDest(llbotRoot, packageName)
  const tempRoot = path.join(llbotRoot, 'data', 'temp')
  const safeSlug = rollbackPrefix || `${toPluginDataKey(packageName)}-rollback`
  mkdirSync(path.dirname(pluginDest), { recursive: true })
  mkdirSync(tempRoot, { recursive: true })

  const hadExisting = existsSync(pluginDest)
  const rollbackDir = hadExisting ? path.join(tempRoot, `${safeSlug}-${formatStamp()}`) : null
  let strategy = 'atomic-swap'

  if (!hadExisting) {
    renameSyncWithRetry(stageDir, pluginDest)
    return {
      strategy,
      pluginDest,
      rollbackDir: null,
      version: validated.pkg.version,
      fileCount: validated.fileCount,
    }
  }

  // Carry over existing node_modules into stageDir when caller requests incremental reuse
  if (preserveNodeModules) {
    const existingNm = path.join(pluginDest, 'node_modules')
    const stagedNm = path.join(stageDir, 'node_modules')
    if (existsSync(existingNm) && !existsSync(stagedNm)) {
      cpSync(existingNm, stagedNm, { recursive: true })
    }
  }

  let movedOldOut = false
  try {
    renameSyncWithRetry(pluginDest, rollbackDir)
    movedOldOut = true
    renameSyncWithRetry(stageDir, pluginDest)
  } catch (err) {
    if (movedOldOut) {
      // Restore original package immediately so live plugin stays intact
      if (!existsSync(pluginDest) && existsSync(rollbackDir)) {
        try {
          renameSyncWithRetry(rollbackDir, pluginDest)
        } catch {
          // Best-effort restore
        }
      }
      throw err
    }

    if (!TRANSIENT_FS_CODES.has(err?.code)) {
      throw err
    }

    // Fallback when OS holds a lock on the live folder: snapshot rollback copy, overlay new files first, then prune obsolete files
    strategy = 'overlay-copy'
    cpSync(pluginDest, rollbackDir, { recursive: true })

    const nextFiles = new Set(listRelativeFiles(stageDir))
    const prevFiles = listRelativeFiles(pluginDest)

    cpSync(stageDir, pluginDest, { recursive: true, force: true })

    for (const rel of prevFiles) {
      if (preserveNodeModules && (rel === 'node_modules' || rel.startsWith('node_modules/'))) continue
      if (!nextFiles.has(rel)) {
        rmSync(path.join(pluginDest, rel), { force: true })
      }
    }
    pruneEmptyDirs(pluginDest, true)
    rmSync(stageDir, { recursive: true, force: true })
  }

  pruneOldRollbacks(tempRoot, safeSlug)
  const postCheck = validateStagedPluginDir(pluginDest, packageName)

  return {
    strategy,
    pluginDest,
    rollbackDir,
    version: postCheck.pkg.version,
    fileCount: postCheck.fileCount,
  }
}

/** Lists available rollback directories saved in `<llbotRoot>/data/temp/`. */
export function listPluginRollbacks(llbotRoot, packageName, rollbackPrefix) {
  const tempRoot = path.join(llbotRoot, 'data', 'temp')
  if (!existsSync(tempRoot)) return []
  const prefix = `${rollbackPrefix || `${toPluginDataKey(packageName)}-rollback`}-`
  return readdirSync(tempRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith(prefix))
    .map((e) => {
      const fullPath = path.join(tempRoot, e.name)
      const pkg = readJsonOrNull(path.join(fullPath, 'package.json'))
      return {
        name: e.name,
        fullPath,
        version: typeof pkg?.version === 'string' ? pkg.version : 'unknown',
        mtimeMs: statSync(fullPath).mtimeMs,
      }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/** Restores a saved rollback snapshot from `<llbotRoot>/data/temp/` back into `data/plugins/<packageName>`. */
export function rollbackPluginDir({ llbotRoot, packageName, rollbackName, rollbackPrefix }) {
  const rollbacks = listPluginRollbacks(llbotRoot, packageName, rollbackPrefix)
  if (rollbacks.length === 0) {
    throw new Error(`No rollback snapshots found in ${path.join(llbotRoot, 'data', 'temp')}`)
  }
  const chosen = rollbackName
    ? rollbacks.find((r) => r.name === rollbackName)
    : rollbacks[0]
  if (!chosen) {
    throw new Error(`Rollback snapshot not found: ${rollbackName}`)
  }

  const tempRoot = path.join(llbotRoot, 'data', 'temp')
  const stageCopy = path.join(tempRoot, `${toPluginDataKey(packageName)}-restore-${formatStamp()}`)
  cpSync(chosen.fullPath, stageCopy, { recursive: true })
  try {
    const res = swapStagedPluginDir({
      llbotRoot,
      packageName,
      stageDir: stageCopy,
      rollbackPrefix: `${toPluginDataKey(packageName)}-pre-rollback`,
    })
    return { ...res, restoredFrom: chosen.name }
  } catch (err) {
    rmSync(stageCopy, { recursive: true, force: true })
    throw err
  }
}
