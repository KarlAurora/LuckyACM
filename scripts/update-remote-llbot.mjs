#!/usr/bin/env node
/**
 * Non-destructive remote LuckyLilliaBot plugin updater over SSH.
 *
 * Workflow:
 * 1. Local pre-flight: typecheck + unit tests + build + verified `.tgz` pack.
 * 2. Remote pre-flight & backup: inspects all remote LLBot instances, saves a timestamped
 *    pre-update snapshot of `plugin-data/<pkg>/shared/*.json` + `plugins.json` entry into
 *    `<shared>/backups/pre-remote-update-<ts>.json` (restorable directly from LuckyACM WebUI).
 * 3. Staged extraction & validation: extracts `.tgz` into `<LLBot>/data/temp/` (outside `data/plugins/`)
 *    using pure Node tar+gzip extraction and validates package.json, entry, and WebUI module.
 * 4. Atomic swap with rollback: moves previous package to `<LLBot>/data/temp/` and swaps staged dir
 *    into `<LLBot>/data/plugins/<pkg>` atomically (auto-restoring on error; overlay fallback on Windows lock).
 * 5. Post-update verification: confirms `plugins.json` config fingerprint & group state counts are 100% intact.
 *
 * Configuration (priority: CLI flags > env vars > untracked `.llbot-remote.json`):
 *   --host <user@host>     / LLBOT_REMOTE_HOST
 *   --llbot <remotePath>   / LLBOT_REMOTE_ROOT
 *   --node <remoteNodeExe> / LLBOT_REMOTE_NODE (optional, auto-detects `<llbot>/node.exe` or `node`)
 *   --port <sshPort>       / LLBOT_REMOTE_PORT (optional)
 *   --instance <name>      (optional, limit backup/verify to one LLBot instance)
 *   --skip-test            (skip local typecheck & vitest)
 *   --skip-build           (skip local tsc build)
 *   --no-backup            (skip writing remote pre-update state snapshot)
 *   --dry-run              (inspect remote state & config without modifying remote files)
 *   --rollback [name]      (restore latest or named package rollback from remote `data/temp/`)
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { formatStamp, toPluginDataKey } from './update-helpers.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const helpersPath = path.join(__dirname, 'update-helpers.mjs')

function parseCliArgs(argv) {
  const envFlag = (name) => process.env[`npm_config_${name}`] === 'true'
  const envVal = (name) => {
    const v = process.env[`npm_config_${name}`]
    return v && v !== 'true' && v !== 'false' ? v : undefined
  }
  const opts = {
    host: envVal('host'),
    llbotRoot: envVal('llbot'),
    nodeExe: envVal('node'),
    port: envVal('port'),
    instance: envVal('instance'),
    skipTest: envFlag('skip_test'),
    skipBuild: envFlag('skip_build'),
    noBackup: envFlag('no_backup'),
    dryRun: envFlag('dry_run'),
    rollback: Boolean(process.env.npm_config_rollback) && process.env.npm_config_rollback !== 'false',
    rollbackName: envVal('rollback'),
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--skip-test') opts.skipTest = true
    else if (arg === '--skip-build') opts.skipBuild = true
    else if (arg === '--no-backup') opts.noBackup = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--rollback') {
      opts.rollback = true
      if (argv[i + 1] && !argv[i + 1].startsWith('-')) opts.rollbackName = argv[++i]
    } else if (arg.startsWith('--rollback=')) {
      opts.rollback = true
      opts.rollbackName = arg.slice('--rollback='.length) || undefined
    } else if (arg === '--host' && argv[i + 1]) opts.host = argv[++i]
    else if (arg.startsWith('--host=')) opts.host = arg.slice('--host='.length)
    else if (arg === '--llbot' && argv[i + 1]) opts.llbotRoot = argv[++i]
    else if (arg.startsWith('--llbot=')) opts.llbotRoot = arg.slice('--llbot='.length)
    else if (arg === '--node' && argv[i + 1]) opts.nodeExe = argv[++i]
    else if (arg.startsWith('--node=')) opts.nodeExe = arg.slice('--node='.length)
    else if (arg === '--port' && argv[i + 1]) opts.port = argv[++i]
    else if (arg.startsWith('--port=')) opts.port = arg.slice('--port='.length)
    else if (arg === '--instance' && argv[i + 1]) opts.instance = argv[++i]
    else if (arg.startsWith('--instance=')) opts.instance = arg.slice('--instance='.length)
  }

  return opts
}

function loadLocalRemoteConfig() {
  const candidates = [
    path.join(repoRoot, '.llbot-remote.json'),
    path.join(repoRoot, '..', '.llbot-remote.json'),
    path.join(repoRoot, '..', '..', '.llbot-remote.json'),
  ]
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
      if (parsed && typeof parsed === 'object') return { config: parsed, filePath }
    } catch (err) {
      throw new Error(`Failed to parse ${filePath}: ${err.message}`)
    }
  }
  return { config: {}, filePath: null }
}

function cleanChildNpmEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      /^npm_config_(?:dry_run|skip_test|skip_build|no_backup|rollback|host|llbot|node|port|instance)$/i.test(
        key,
      )
    ) {
      delete env[key]
    }
  }
  return env
}

function runNpm(args, cwd, capture = false) {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  const npmCli = candidates.find((c) => c && existsSync(c))
  const stdio = capture ? 'pipe' : 'inherit'
  const env = cleanChildNpmEnv()
  const res = npmCli
    ? spawnSync(process.execPath, [npmCli, ...args], { cwd, stdio, encoding: 'utf8', env })
    : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd, stdio, encoding: 'utf8', env })
  if (res.error) throw res.error
  if (res.status !== 0) {
    const detail = capture ? (res.stderr || res.stdout || '').trim() : ''
    throw new Error(`npm ${args.join(' ')} failed with exit code ${res.status}${detail ? `:\n${detail}` : ''}`)
  }
  return res
}

const SHELL_UNSAFE_RE = /[`$;|&<>!\r\n"]/

function assertSafeRemotePath(label, value) {
  if (typeof value !== 'string' || !value.trim() || SHELL_UNSAFE_RE.test(value)) {
    throw new Error(`Unsafe characters in remote ${label}: ${JSON.stringify(value)}`)
  }
}

function assertSafeSshHost(host) {
  if (
    typeof host !== 'string' ||
    !host.trim() ||
    host.startsWith('-') ||
    !/^[A-Za-z0-9._@:\[\]-]+$/.test(host)
  ) {
    throw new Error(`Unsafe or invalid SSH host target: ${JSON.stringify(host)}`)
  }
}

function assertSafeSshPort(port) {
  const num = Number(port)
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Invalid SSH port: ${JSON.stringify(port)}`)
  }
  return String(num)
}

function resolveRemoteNodeCommand(llbotRoot, explicitNode) {
  assertSafeRemotePath('llbotRoot', llbotRoot)
  if (explicitNode) {
    assertSafeRemotePath('nodeExe', explicitNode)
    return `"${explicitNode}" --input-type=module -`
  }
  // Windows LLBot desktop ships bundled `<llbotRoot>\node.exe`; Linux/macOS usually have `node` in PATH
  if (/^[A-Za-z]:[\\/]/.test(llbotRoot) || llbotRoot.includes('\\')) {
    const winNode = llbotRoot.replace(/[\\/]+$/, '') + '\\node.exe'
    return `"${winNode}" --input-type=module -`
  }
  return 'node --input-type=module -'
}

function runRemoteModule({ host, port, llbotRoot, nodeExe, payload }) {
  const helpersSource = readFileSync(helpersPath, 'utf8')
  const remoteScript = `${helpersSource}

// --- Remote runner appended by update-remote-llbot.mjs ---
const PAYLOAD = ${JSON.stringify(payload)};

function emit(obj) {
  process.stdout.write('__LUCKY_UPDATE_JSON__:' + JSON.stringify(obj) + '\\n');
}

(function runRemote() {
  const { action, llbotRoot, packageName, version, instance, noBackup, dryRun, rollbackName, tgzBase64 } = PAYLOAD;
  const dataDir = path.join(llbotRoot, 'data');
  if (!existsSync(dataDir)) {
    throw new Error('Remote LLBot data directory not found: ' + dataDir);
  }

  if (action === 'rollback') {
    const before = backupPluginStateAndConfig(llbotRoot, packageName, {
      reason: 'pre-remote-rollback',
      pluginVersion: version,
      instance,
      writeBackup: !dryRun && !noBackup,
    });
    const available = listPluginRollbacks(llbotRoot, packageName);
    if (dryRun) {
      emit({ ok: true, dryRun: true, action, before, availableRollbacks: available });
      return;
    }
    const swapped = rollbackPluginDir({ llbotRoot, packageName, rollbackName });
    const verify = verifyStateAndConfigPreserved(llbotRoot, packageName, before);
    if (!verify.ok) {
      throw new Error('Post-rollback state verification failed: ' + verify.issues.join('; '));
    }
    emit({ ok: true, action, before, swapped, verify });
    return;
  }

  // 1. Pre-update state & config snapshot
  const before = backupPluginStateAndConfig(llbotRoot, packageName, {
    reason: 'pre-remote-update',
    pluginVersion: version,
    instance,
    writeBackup: !dryRun && !noBackup,
  });

  const existingDest = getPluginInstallDest(llbotRoot, packageName);
  const existingPkg = existsSync(path.join(existingDest, 'package.json'))
    ? JSON.parse(readFileSync(path.join(existingDest, 'package.json'), 'utf8'))
    : null;

  if (dryRun) {
    emit({
      ok: true,
      dryRun: true,
      action,
      existingVersion: existingPkg?.version || null,
      targetVersion: version,
      pluginDest: existingDest,
      before,
      availableRollbacks: listPluginRollbacks(llbotRoot, packageName),
    });
    return;
  }

  // 2. Write uploaded .tgz to data/temp/ & extract in staging directory OUTSIDE data/plugins/
  const tempRoot = path.join(dataDir, 'temp');
  mkdirSync(tempRoot, { recursive: true });
  const stamp = formatStamp();
  const slug = toPluginDataKey(packageName);
  const archivePath = path.join(tempRoot, slug + '-upload-' + stamp + '.tgz');
  const extractRoot = path.join(tempRoot, slug + '-stage-' + stamp);

  let swapped;
  try {
    writeFileSync(archivePath, Buffer.from(tgzBase64, 'base64'));
    extractTarGz(archivePath, extractRoot);
    const stagePkgDir = path.join(extractRoot, 'package');
    if (!existsSync(path.join(stagePkgDir, 'package.json'))) {
      throw new Error('Extracted tarball is missing package/package.json');
    }

    // 3. Validate & atomically swap into data/plugins/<packageName>
    swapped = swapStagedPluginDir({
      llbotRoot,
      packageName,
      stageDir: stagePkgDir,
    });
  } finally {
    rmSync(archivePath, { force: true });
    rmSync(extractRoot, { recursive: true, force: true });
  }

  // 4. Verify plugins.json & plugin-data were preserved intact
  const verify = verifyStateAndConfigPreserved(llbotRoot, packageName, before);
  if (!verify.ok) {
    throw new Error('Post-update state verification failed: ' + verify.issues.join('; '));
  }

  emit({
    ok: true,
    action,
    existingVersion: existingPkg?.version || null,
    before,
    swapped,
    verify,
  });
})();
`

  assertSafeSshHost(host)
  const sshArgs = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15']
  if (port !== undefined && port !== null && String(port).trim() !== '') {
    sshArgs.push('-p', assertSafeSshPort(port))
  }
  sshArgs.push('--', host, resolveRemoteNodeCommand(llbotRoot, nodeExe))

  const res = spawnSync('ssh', sshArgs, {
    input: remoteScript,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })

  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(
      `Remote SSH command failed (exit ${res.status}):\n${(res.stderr || res.stdout || '').trim()}`,
    )
  }

  const marker = '__LUCKY_UPDATE_JSON__:'
  const lines = (res.stdout || '').split(/\r?\n/)
  const jsonLine = lines.find((l) => l.startsWith(marker))
  if (!jsonLine) {
    throw new Error(`Unexpected remote response:\n${res.stdout}\n${res.stderr}`)
  }
  return JSON.parse(jsonLine.slice(marker.length))
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2))
  const { config: fileCfg } = loadLocalRemoteConfig()
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  const label = `[update-remote:${pkg.name}]`

  const host = cli.host || process.env.LLBOT_REMOTE_HOST || fileCfg.host
  const llbotRoot = cli.llbotRoot || process.env.LLBOT_REMOTE_ROOT || fileCfg.llbotRoot
  const nodeExe = cli.nodeExe || process.env.LLBOT_REMOTE_NODE || fileCfg.nodeExe
  const port = cli.port || process.env.LLBOT_REMOTE_PORT || fileCfg.port
  const instance = cli.instance || fileCfg.instance

  if (!host || !llbotRoot) {
    throw new Error(
      `Missing remote SSH target.\n` +
        `Provide --host <user@host> --llbot <remoteLlbotRoot>, set LLBOT_REMOTE_HOST / LLBOT_REMOTE_ROOT,\n` +
        `or create an untracked .llbot-remote.json (see .llbot-remote.example.json).`,
    )
  }

  if (cli.rollback) {
    console.log(`${label} Running remote ${cli.dryRun ? 'dry-run ' : ''}rollback on ${host}...`)
    const result = runRemoteModule({
      host,
      port,
      llbotRoot,
      nodeExe,
      payload: {
        action: 'rollback',
        llbotRoot,
        packageName: pkg.name,
        version: pkg.version,
        instance,
        noBackup: cli.noBackup,
        dryRun: cli.dryRun,
        rollbackName: cli.rollbackName,
      },
    })
    if (result.dryRun) {
      console.log(`${label} [DRY-RUN] Available remote rollbacks:`)
      for (const r of result.availableRollbacks || []) {
        console.log(`  - ${r.name} (v${r.version}, ${new Date(r.mtimeMs).toLocaleString()})`)
      }
      return
    }
    console.log(
      `${label} Rolled back to ${result.swapped.restoredFrom} (v${result.swapped.version}, ${result.swapped.fileCount} files).`,
    )
    console.log(`${label} All group states & plugins.json configs verified intact. Click 「重载」 in WebUI to apply.`)
    return
  }

  // 1. Local pre-flight checks & package build (skipped during dry-run unless explicitly needed)
  let tgzBase64 = ''
  if (!cli.dryRun) {
    if (!cli.skipTest) {
      console.log(`${label} Running local typecheck & tests...`)
      runNpm(['run', 'typecheck'], repoRoot)
      runNpm(['test'], repoRoot)
    }

    const stagePackDir = path.join(repoRoot, 'dist', `.remote-pack-${formatStamp()}`)
    mkdirSync(stagePackDir, { recursive: true })

    try {
      if (!cli.skipBuild) {
        console.log(`${label} Building plugin...`)
        runNpm(['run', 'build'], repoRoot)
      }

      console.log(`${label} Packing verified .tgz archive...`)
      const packRes = runNpm(
        ['pack', '--ignore-scripts', '--pack-destination', stagePackDir],
        repoRoot,
        true,
      )
      const lines = (packRes.stdout || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      const archiveName = lines[lines.length - 1]
      if (!archiveName || !archiveName.endsWith('.tgz')) {
        throw new Error(`Unexpected npm pack output:\n${packRes.stdout}\n${packRes.stderr}`)
      }
      const tgzPath = path.join(stagePackDir, archiveName)
      const tgzBuf = readFileSync(tgzPath)
      tgzBase64 = tgzBuf.toString('base64')
      console.log(`${label} Packed ${archiveName} (${(tgzBuf.length / 1024).toFixed(1)} KB).`)
    } finally {
      rmSync(stagePackDir, { recursive: true, force: true })
    }
  }

  // 2. Remote pre-update backup + staged atomic swap + post-update verification
  console.log(
    `${label} ${cli.dryRun ? 'Inspecting (dry-run)' : 'Performing non-destructive update on'} ${host} (${llbotRoot})...`,
  )
  const result = runRemoteModule({
    host,
    port,
    llbotRoot,
    nodeExe,
    payload: {
      action: 'update',
      llbotRoot,
      packageName: pkg.name,
      version: pkg.version,
      instance,
      noBackup: cli.noBackup,
      dryRun: cli.dryRun,
      tgzBase64: cli.dryRun ? '' : tgzBase64,
    },
  })

  for (const snap of result.before || []) {
    console.log(
      `${label} Instance "${snap.instance}": groups=${snap.counts.groups}, daily=${snap.counts.dailyHistoryGroups}, random=${snap.counts.randomHistoryGroups}, sessions=${snap.counts.judgeSessions}, plugins.json entries=${snap.pluginEntryCount}${snap.backupFile ? ` -> snapshot saved (${path.basename(snap.backupFile)})` : ''}`,
    )
  }

  if (result.dryRun) {
    console.log(
      `${label} [DRY-RUN] Remote installed v${result.existingVersion ?? 'none'} -> local v${result.targetVersion}. No remote files modified.`,
    )
    return
  }

  console.log(
    `${label} Swapped v${result.existingVersion ?? 'new'} -> v${result.swapped.version} (${result.swapped.fileCount} files, strategy=${result.swapped.strategy}).`,
  )
  if (result.swapped.rollbackDir) {
    console.log(`${label} Rollback copy saved at: ${result.swapped.rollbackDir}`)
  }
  console.log(
    `${label} Verified: all instances' plugins.json configs & persisted group states are 100% preserved.`,
  )
  console.log(
    `${label} Next step: open LLBot WebUI -> 插件 -> click 「重载」 on ${pkg.name} (never uninstall/reinstall).`,
  )
}

main().catch((err) => {
  console.error(`[update-remote] Error: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
