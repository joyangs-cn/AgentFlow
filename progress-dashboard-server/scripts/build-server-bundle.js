import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_ROOT, VERSION } from '../src/config.js';
import {
  SERVER_MANIFEST_FILENAME,
  atomicWriteFile,
  createServerBundleTarGz,
  formatReleaseNotesText,
  normalizeVersion,
  readPackageVersion,
  sha256Buffer
} from '../src/upgrade.js';

/**
 * Package server release files into a .tar.gz bundle and server-manifest.json.
 */
export function buildServerBundle(options = {}) {
  const rootDir = path.resolve(options.rootDir || PACKAGE_ROOT);
  const outDir = path.resolve(options.outDir || path.join(rootDir, 'downloads', 'server'));
  const version = normalizeVersion(options.version || readPackageVersion(rootDir) || VERSION);
  const minNodeVersion = String(options.minNodeVersion || '22.0.0').trim() || '22.0.0';
  const requiresContainerRebuild = Boolean(options.requiresContainerRebuild);
  const releaseNotes =
    options.releaseNotes !== undefined ? String(options.releaseNotes) : formatReleaseNotesText(version);
  const createdAt = options.createdAt || new Date().toISOString();
  const bundleFilename = options.bundleFilename || `agentflow-server-v${version}.tar.gz`;

  const { bundleMeta, tarGzBuffer } = createServerBundleTarGz({
    rootDir,
    version,
    releaseNotes,
    minNodeVersion,
    requiresContainerRebuild,
    createdAt
  });

  fs.mkdirSync(outDir, { recursive: true });
  const bundlePath = path.join(outDir, bundleFilename);
  atomicWriteFile(bundlePath, tarGzBuffer, 0o644);

  const manifest = {
    version: bundleMeta.version,
    bundle_filename: bundleFilename,
    bundle_url: `/api/server-release/bundle/${bundleFilename}`,
    bundle_size: tarGzBuffer.length,
    bundle_sha256: sha256Buffer(tarGzBuffer),
    min_node_version: bundleMeta.min_node_version,
    requires_container_rebuild: bundleMeta.requires_container_rebuild,
    created_at: bundleMeta.created_at,
    release_notes: bundleMeta.release_notes
  };

  const manifestPath = path.join(outDir, SERVER_MANIFEST_FILENAME);
  atomicWriteFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 0o644);

  return {
    manifest,
    bundlePath,
    manifestPath
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--version' && argv[i + 1]) {
      opts.version = argv[++i];
    } else if (arg === '--out-dir' && argv[i + 1]) {
      opts.outDir = argv[++i];
    } else if (arg === '--root' && argv[i + 1]) {
      opts.rootDir = argv[++i];
    } else if (arg === '--min-node' && argv[i + 1]) {
      opts.minNodeVersion = argv[++i];
    } else if (arg === '--notes' && argv[i + 1]) {
      opts.releaseNotes = argv[++i];
    } else if (arg === '--rebuild-required') {
      opts.requiresContainerRebuild = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        'Usage: node scripts/build-server-bundle.js [--version <ver>] [--out-dir <dir>] [--min-node <ver>] [--notes <text>] [--rebuild-required]'
      );
      process.exit(0);
    }
    const result = buildServerBundle(opts);
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error('[build-server-bundle] failed:', err?.message || err);
    process.exit(1);
  }
}
