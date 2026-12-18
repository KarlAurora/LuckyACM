#!/usr/bin/env node
/**
 * Non-destructive local LuckyLilliaBot deployment & update script.
 * - Uses workspace `scripts/llbot-plugin-kit.mjs` for path resolution & validation when inside `llbot-plugin`.
 * - Stages built files in `<LLBot>/data/temp/`, snapshots `<LLBot>/data/instances/*` plugin state & config,
 *   performs an atomic directory swap (with rollback backup), and verifies zero config/state loss.
 * - Never touches or wipes `plugin-data/` or `plugins.json`.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  backupPluginStateAndConfig,
  formatStamp,
  normalizePosixRel,
  rollbackPluginDir,
  swapStagedPluginDir,
  toPluginDataKey,
  verifyStateAndConfigPreserved,
} from './update-helpers.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

function parseCliArgs(argv) {
  const envFlag = (name) => process.env[`npm_config_${name}`] === 'true'
  const envVal = (name) => {
    const v = process.env[`npm_config_${name}`]
    return v && v !== 'true' && v !== 'false' ? v : undefined
  }
  let llbotRoot = envVal('llbot')
  let skipBuild = envFlag('skip_build')
  let dryRun = envFlag('dry_run')
  let noBackup = envFlag('no_backup')
  let rollback = Boolean(process.env.npm_config_rollback) && process.env.npm_config_rollback !== 'false'
  let rollbackName = envVal('rollback')
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--skip-build') {
      skipBuild = true
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--no-backup') {
      noBackup = true
    } else if (arg === '--rollback') {
      rollback = true
      if (argv[i + 1] && !argv[i + 1].startsWith('-')) {
        rollbackName = argv[++i]
      }
    } else if (arg.startsWith('--rollback=')) {
      rollback = true
      rollbackName = arg.slice('--rollback='.length) || undefined
    } else if (arg === '--llbot' && argv[i + 1]) {
      llbotRoot = argv[++i]
    } else if (arg.startsWith('--llbot=')) {
      llbotRoot = arg.slice('--llbot='.length)
    } else if (!arg.startsWith('-') && !llbotRoot) {
      llbotRoot = arg
    }
  }
  return { llbotRoot, skipBuild, dryRun, noBackup, rollback, rollbackName }
}

function findWorkspaceKit(startDir) {
  let current = startDir
  for (let depth = 0; depth < 4; depth++) {
    const candidate = path.join(current, 'scripts', 'llbot-plugin-kit.mjs')
    if (existsSync(candidate)) {
      return { kitPath: candidate, workspaceRoot: current }
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

function cleanChildNpmEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^npm_config_(?:dry_run|skip_build|no_backup|rollback|llbot)$/i.test(key)) {
      delete env[key]
    }
  }
  return env
}

function runNpm(args, cwd) {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  const npmCli = candidates.find((c) => c && existsSync(c))
  const env = cleanChildNpmEnv()
  const res = npmCli
    ? spawnSync(process.execPath, [npmCli, ...args], { cwd, stdio: 'inherit', env })
    : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd, stdio: 'inherit', env })
  if (res.error) throw res.error
  if (res.status !== 0) throw new Error(`npm ${args.join(' ')} failed with exit code ${res.status}`)
}

function resolveLlbotRootStandalone(explicitRoot) {
  const rawRoot = explicitRoot || process.env.LLBOT_ROOT || 'D:\\LuckyLillia\\bin\\llbot'
  let llbotRoot = path.resolve(rawRoot)
  const nested = path.join(llbotRoot, 'bin', 'llbot')
  if (!existsSync(path.join(llbotRoot, 'data', 'plugins')) && existsSync(path.join(nested, 'data'))) {
    llbotRoot = nested
  }
  return llbotRoot
}

function collectCopyEntries(pkg) {
  const entries = new Set(['package.json'])
  for (const entry of pkg.files || ['lib', 'webui']) {
    const clean = normalizePosixRel(entry)
    if (!clean || clean.startsWith('!') || clean.includes('*')) continue
    if (existsSync(path.join(repoRoot, clean))) entries.add(clean)
  }
  for (const extra of ['README.md', 'LICENSE']) {
    if (existsSync(path.join(repoRoot, extra))) entries.add(extra)
  }
  return [...entries]
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  const label = `[deploy:${pkg.name}]`

  const shared = findWorkspaceKit(repoRoot)
  let kit = null
  if (shared) {
    kit = await import(pathToFileURL(shared.kitPath).href)
  }

  const llbotRoot = kit
    ? kit.resolveLlbotRoot(opts.llbotRoot, shared.workspaceRoot)
    : resolveLlbotRootStandalone(opts.llbotRoot)
  const dataDir = path.join(llbotRoot, 'data')
  if (!existsSync(dataDir)) {
    throw new Error(
      `LuckyLilliaBot data directory not found: ${dataDir}\n` +
        `Specify --llbot <path> or set LLBOT_ROOT environment variable.`,
    )
  }

  if (opts.rollback) {
    console.log(`${label} Rolling back plugin package in ${llbotRoot}...`)
    const before = backupPluginStateAndConfig(llbotRoot, pkg.name, {
      reason: 'pre-rollback',
      pluginVersion: pkg.version,
      writeBackup: !opts.noBackup,
    })
    const res = rollbackPluginDir({
      llbotRoot,
      packageName: pkg.name,
      rollbackName: opts.rollbackName,
    })
    const check = verifyStateAndConfigPreserved(llbotRoot, pkg.name, before)
    if (!check.ok) {
      throw new Error(`${label} Post-rollback state verification failed:\n  - ${check.issues.join('\n  - ')}`)
    }
    console.log(
      `${label} Rolled back to ${res.restoredFrom} (v${res.version}, ${res.fileCount} files, strategy=${res.strategy}). Click 「重载」 in WebUI to activate.`,
    )
    return
  }

  if (!opts.skipBuild) {
    console.log(`${label} Building plugin...`)
    runNpm(['run', 'build'], repoRoot)
  }

  if (kit) {
    const check = kit.validatePlugin(repoRoot, { checkBuilt: true, strictStandard: false })
    if (!check.ok) {
      throw new Error(`${label} Validation failed:\n  - ${check.errors.join('\n  - ')}`)
    }
    for (const warn of check.warnings) {
      console.warn(`${label} Warning: ${warn}`)
    }
  }

  // 1. Pre-update state & config snapshot (non-destructive)
  const beforeSnapshots = backupPluginStateAndConfig(llbotRoot, pkg.name, {
    reason: 'pre-local-deploy',
    pluginVersion: pkg.version,
    writeBackup: !opts.dryRun && !opts.noBackup,
  })
  for (const snap of beforeSnapshots) {
    console.log(
      `${label} Instance "${snap.instance}": groups=${snap.counts.groups}, daily=${snap.counts.dailyHistoryGroups}, sessions=${snap.counts.judgeSessions}, plugins.json entries=${snap.pluginEntryCount}${snap.backupFile ? ` (backed up to ${path.basename(snap.backupFile)})` : ''}`,
    )
  }

  if (opts.dryRun) {
    console.log(`${label} Dry-run complete. No files were modified.`)
    return
  }

  // 2. Stage full plugin tree outside data/plugins/ so LLBot never observes a partial write
  const tempRoot = path.join(dataDir, 'temp')
  const stageDir = path.join(tempRoot, `${toPluginDataKey(pkg.name)}-stage-${formatStamp()}`)
  mkdirSync(stageDir, { recursive: true })

  let swapResult
  try {
    const copyEntries = collectCopyEntries(pkg)
    for (const rel of copyEntries) {
      const dest = path.join(stageDir, rel)
      mkdirSync(path.dirname(dest), { recursive: true })
      cpSync(path.join(repoRoot, rel), dest, { recursive: true })
    }

    const runtimeDeps = pkg.dependencies && Object.keys(pkg.dependencies)
    if (runtimeDeps && runtimeDeps.length > 0) {
      console.log(`${label} Installing runtime dependencies in staging (${runtimeDeps.join(', ')})...`)
      runNpm(['install', '--omit=dev', '--no-audit', '--no-fund'], stageDir)
    } else {
      console.log(`${label} Zero runtime dependencies; skipped npm install.`)
    }

    // 3. Atomic swap into data/plugins/<pkg.name>
    swapResult = swapStagedPluginDir({
      llbotRoot,
      packageName: pkg.name,
      stageDir,
    })
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true })
    throw err
  }

  // 4. Verify plugin-data & plugins.json were completely preserved
  const verify = verifyStateAndConfigPreserved(llbotRoot, pkg.name, beforeSnapshots)
  if (!verify.ok) {
    throw new Error(`${label} Post-update state verification failed:\n  - ${verify.issues.join('\n  - ')}`)
  }

  // 5. Optional post-deploy hook
  const postDeployPath = path.join(repoRoot, 'scripts', 'post-deploy.mjs')
  if (existsSync(postDeployPath)) {
    console.log(`${label} Running post-deploy hook (${path.relative(repoRoot, postDeployPath)})...`)
    const mod = await import(pathToFileURL(postDeployPath).href)
    const hook = mod.postDeploy ?? mod.default
    if (typeof hook === 'function') {
      await hook({
        repoRoot,
        llbotRoot,
        dataDir,
        pluginDest: swapResult.pluginDest,
        pkg,
      })
    }
  }

  const title =
    typeof pkg.llbot?.title === 'string'
      ? pkg.llbot.title
      : pkg.llbot?.title?.zh ?? pkg.llbot?.title?.en ?? pkg.name

  console.log(
    `${label} Non-destructive update complete (${swapResult.strategy}, v${swapResult.version}, ${swapResult.fileCount} files).`,
  )
  console.log(
    `${label} All group states & plugins.json configs preserved. Open LLBot WebUI -> 插件 -> 点击「重载」 "${title}" (${pkg.name})（切勿卸载重装）。`,
  )
}

main().catch((err) => {
  console.error(`[deploy] Error: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
