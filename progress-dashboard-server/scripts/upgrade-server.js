import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import {
  applyBundleBuffer,
  applyRemoteUpgrade,
  checkRemoteUpgrade,
  getUpgradeStatus,
  rollbackUpgrade
} from '../src/upgrade.js';

function printHelp() {
  console.log(`AgentFlow Server Upgrade CLI

Usage:
  node scripts/upgrade-server.js <command> [options]

Commands:
  status                                  Show current release, backup, and upgrade status
  check [--source <url>]                  Check remote server release manifest
  apply [--source <url>] [--no-sync-downloads] [--force]
                                          Download & apply upgrade from upstream
  upload --file <path> [--sha256 <hex>] [--sync-downloads] [--source <url>] [--force]
                                          Apply a local .tar.gz server bundle
  rollback                                Roll back current symlink to previous release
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
    force: false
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

export async function runUpgradeCli(argv = process.argv.slice(2), configOverrides = {}) {
  const { command, flags } = parseCliArgs(argv);
  if (flags.help || !command) {
    printHelp();
    return null;
  }

  const config = loadConfig(configOverrides);

  if (command === 'status') {
    return getUpgradeStatus(config);
  }

  if (command === 'check') {
    return checkRemoteUpgrade(config, { sourceUrl: flags.source });
  }

  if (command === 'apply') {
    const repo = await openBackupRepoIfAvailable(config);
    try {
      return await applyRemoteUpgrade({
        config,
        repo,
        sourceUrl: flags.source,
        syncDownloads: flags.syncDownloads === undefined ? true : flags.syncDownloads,
        force: flags.force
      });
    } finally {
      repo?.close?.();
    }
  }

  if (command === 'upload') {
    if (!flags.file) {
      throw new Error('--file <bundle.tar.gz> is required for upload command');
    }
    const bundlePath = path.resolve(flags.file);
    const bundleBuffer = fs.readFileSync(bundlePath);
    const repo = await openBackupRepoIfAvailable(config);
    try {
      return await applyBundleBuffer({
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
  }

  if (command === 'rollback') {
    return rollbackUpgrade({ config });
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
