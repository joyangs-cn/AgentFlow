import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import {
  applyBundleBuffer,
  applyRemoteUpgrade,
  checkRemoteUpgrade,
  getActiveReleaseDir,
  getUpgradeStatus,
  readPackageVersion,
  rollbackUpgrade,
  signalLauncherReload,
  waitForReloadedVersion
} from '../src/upgrade.js';

function printHelp() {
  console.log(`AgentFlow Server Upgrade CLI

Usage:
  node scripts/upgrade-server.js <command> [options]
  npm run update [-- [options]]           (alias for apply)

Commands:
  status                                  Show current release, backup, and upgrade status
  check [--source <url>]                  Check remote server release manifest
  apply [--source <url>] [--no-sync-downloads] [--force] [--no-restart] [--no-wait]
                                          Download, apply upgrade, and reload launcher if running
  upload --file <path> [--sha256 <hex>] [--sync-downloads] [--source <url>] [--force] [--no-restart] [--no-wait]
                                          Apply a local .tar.gz server bundle and reload launcher if running
  rollback [--no-restart] [--no-wait]     Roll back current symlink to previous release and reload launcher
`);
}

function parseCliArgs(argv) {
  const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : '';
  const args = command ? argv.slice(1) : argv;
  const flags = {
    help: false,
    source: '',
    file: '',
    sha256: '',
    syncDownloads: undefined,
    force: false,
    noRestart: false,
    noWait: false
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
    } else if (arg === '--source' && args[i + 1]) {
      flags.source = args[++i];
    } else if (arg === '--file' && args[i + 1]) {
      flags.file = args[++i];
    } else if (arg === '--sha256' && args[i + 1]) {
      flags.sha256 = args[++i];
    } else if (arg === '--sync-downloads') {
      flags.syncDownloads = true;
    } else if (arg === '--no-sync-downloads') {
      flags.syncDownloads = false;
    } else if (arg === '--force') {
      flags.force = true;
    } else if (arg === '--no-restart') {
      flags.noRestart = true;
    } else if (arg === '--no-wait') {
      flags.noWait = true;
    } else {
      throw new Error(`Unknown or incomplete option: ${arg}`);
    }
  }

  return { command, flags };
}

async function openBackupRepoIfAvailable(config) {
  if (!config.dbPath || config.dbPath === ':memory:' || String(config.dbPath).startsWith('file:')) {
    return null;
  }
  if (!fs.existsSync(config.dbPath)) {
    return null;
  }
  try {
    const { openDatabase } = await import('../src/db.js');
    return openDatabase(config.dbPath, { artifactsDir: config.artifactsDir });
  } catch (err) {
    console.warn(`[upgrade-server] skipping SQLite hot backup (node:sqlite unavailable): ${err?.message || err}`);
    return null;
  }
}

async function maybeReloadLauncher(result, config, flags, actionLabel) {
  if (!result || flags.noRestart || (!result.upgraded && !result.rolled_back)) {
    return result;
  }

  const reload = signalLauncherReload(config.serverReleasesDir);
  result.launcher_reload = reload;
  if (!reload.signaled) {
    result.restarting = false;
    result.message = `已切换软链至 v${result.to_version}，但未检测到运行中的 launcher 进程（${reload.reason}）；请使用 npm run launcher 启动或手动重启服务进程`;
    return result;
  }

  result.restarting = true;
  if (!flags.noWait && reload.health_url) {
    const health = await waitForReloadedVersion(
      reload.health_url,
      result.to_version,
      config.upgradeHealthTimeoutMs
    );
    result.reload_verified = health.verified;
    result.running_version = health.version;
    result.message = health.verified
      ? `已${actionLabel}并自动重载 launcher 生效，当前运行版本 v${health.version || result.to_version}`
      : `已${actionLabel}并向 launcher (PID ${reload.pid}) 发送 SIGHUP 重载信号，但等待健康检查超时，请检查 launcher 日志`;
    return result;
  }

  result.message = `已${actionLabel}并向 launcher (PID ${reload.pid}) 发送 SIGHUP 重载信号`;
  return result;
}

export async function runUpgradeCli(argv = process.argv.slice(2), configOverrides = {}) {
  const { command, flags } = parseCliArgs(argv);
  if (flags.help || !command) {
    printHelp();
    return null;
  }

  let config = loadConfig(configOverrides);
  if (configOverrides.version === undefined) {
    const activeVer = readPackageVersion(getActiveReleaseDir(config));
    if (activeVer) {
      config = { ...config, version: activeVer };
    }
  }

  if (command === 'status') {
    return getUpgradeStatus(config);
  }

  if (command === 'check') {
    return checkRemoteUpgrade(config, { sourceUrl: flags.source });
  }

  if (command === 'apply') {
    const repo = await openBackupRepoIfAvailable(config);
    let result;
    try {
      result = await applyRemoteUpgrade({
        config,
        repo,
        sourceUrl: flags.source,
        syncDownloads: flags.syncDownloads === undefined ? true : flags.syncDownloads,
        force: flags.force
      });
    } finally {
      repo?.close?.();
    }
    return maybeReloadLauncher(result, config, flags, '升级');
  }

  if (command === 'upload') {
    if (!flags.file) {
      throw new Error('--file <bundle.tar.gz> is required for upload command');
    }
    const bundlePath = path.resolve(flags.file);
    const bundleBuffer = fs.readFileSync(bundlePath);
    const repo = await openBackupRepoIfAvailable(config);
    let result;
    try {
      result = await applyBundleBuffer({
        config,
        repo,
        bundleBuffer,
        expectedSha256: flags.sha256,
        source: 'cli-upload',
        sourceUrl: flags.source,
        syncDownloads: Boolean(flags.syncDownloads),
        force: flags.force
      });
    } finally {
      repo?.close?.();
    }
    return maybeReloadLauncher(result, config, flags, '升级');
  }

  if (command === 'rollback') {
    const result = rollbackUpgrade({ config });
    return maybeReloadLauncher(result, config, flags, '回滚');
  }

  throw new Error(`Unknown command: ${command}`);
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  runUpgradeCli()
    .then((result) => {
      if (result !== null) {
        console.log(JSON.stringify(result, null, 2));
      }
    })
    .catch((err) => {
      console.error('[upgrade-server] error:', err?.message || err);
      process.exit(1);
    });
}
