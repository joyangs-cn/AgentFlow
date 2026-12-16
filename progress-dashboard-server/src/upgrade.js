import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { tr } from './i18n.js';
import { RELEASE_NOTES, normalizeReleaseVersion } from './release-notes.js';

export const MAX_SERVER_BUNDLE_BYTES = 64 * 1024 * 1024;
export const MAX_UNCOMPRESSED_TAR_BYTES = 256 * 1024 * 1024;
export const RESTART_EXIT_CODE = 75;
export const UPGRADE_STATE_FILENAME = 'upgrade-state.json';
export const LAUNCHER_PID_FILENAME = 'launcher.pid';
export const SERVER_BUNDLE_META_FILENAME = 'server-bundle.json';
export const SERVER_MANIFEST_FILENAME = 'server-manifest.json';

const SAFE_FILENAME_RE = /^[a-zA-Z0-9._-]+$/;
const TAR_BLOCK_SIZE = 512;
const BUNDLE_EXCLUDED_NAMES = new Set(['.DS_Store', 'node_modules', '.git']);

let upgradeInProgress = false;

export function createUpgradeError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function normalizeVersion(version) {
  return normalizeReleaseVersion(version);
}

export function parseSemver(version) {
  const clean = normalizeVersion(version);
  if (!clean) return null;
  const match = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || ''
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return normalizeVersion(a).localeCompare(normalizeVersion(b));
  }
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  return pa.prerelease.localeCompare(pb.prerelease);
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read <= 0) break;
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function isDirWritable(dirPath) {
  const resolved = path.resolve(String(dirPath || ''));
  if (!resolved) return false;
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) return false;
    const probe = path.join(
      resolved,
      `.af-write-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    );
    fs.writeFileSync(probe, '1', 'utf8');
    fs.unlinkSync(probe);
    return true;
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      return false;
    }
  }

  let cur = path.dirname(resolved);
  while (true) {
    try {
      const st = fs.statSync(cur);
      if (!st.isDirectory()) return false;
      fs.accessSync(cur, fs.constants.W_OK);
      const probe = path.join(
        cur,
        `.af-write-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
      );
      fs.writeFileSync(probe, '1', 'utf8');
      fs.unlinkSync(probe);
      return true;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const parent = path.dirname(cur);
        if (parent === cur) return false;
        cur = parent;
        continue;
      }
      return false;
    }
  }
}

export function detectDeploymentMode(config = {}) {
  const explicit = String(config.deploymentMode || process.env.DEPLOYMENT_MODE || '')
    .trim()
    .toLowerCase();
  if (explicit === 'docker' || explicit === 'bare-metal') {
    return explicit;
  }
  try {
    if (fs.existsSync('/.dockerenv')) {
      return 'docker';
    }
    if (fs.existsSync('/proc/1/cgroup')) {
      const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8');
      if (/docker|containerd|kubepods|podman/i.test(cgroup)) {
        return 'docker';
      }
    }
  } catch {
    // Ignore container detection error
  }
  return 'bare-metal';
}

export function atomicWriteFile(filePath, content, mode = 0o644) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, content, { mode });
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

export function atomicSymlink(targetPath, linkPath) {
  const resolvedLink = path.resolve(linkPath);
  const resolvedTarget = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(resolvedLink), { recursive: true });
  const tmpLink = path.join(
    path.dirname(resolvedLink),
    `.${path.basename(resolvedLink)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  );
  fs.symlinkSync(resolvedTarget, tmpLink);
  try {
    fs.renameSync(tmpLink, resolvedLink);
  } catch (err) {
    try {
      fs.rmSync(resolvedLink, { recursive: true, force: true });
      fs.renameSync(tmpLink, resolvedLink);
    } catch {
      try {
        if (fs.existsSync(tmpLink)) fs.unlinkSync(tmpLink);
      } catch {
        // Ignore cleanup error
      }
      throw err;
    }
  }
}

export function readSymlinkTarget(linkPath) {
  try {
    const st = fs.lstatSync(linkPath);
    if (!st.isSymbolicLink()) return null;
    const raw = fs.readlinkSync(linkPath);
    return path.resolve(path.dirname(linkPath), raw);
  } catch {
    return null;
  }
}

export function readPackageVersion(dirPath) {
  if (!dirPath) return '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dirPath, 'package.json'), 'utf8'));
    return normalizeVersion(pkg?.version || '');
  } catch {
    return '';
  }
}

export function readUpgradeState(releasesDir) {
  const statePath = path.join(releasesDir, UPGRADE_STATE_FILENAME);
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function writeUpgradeState(releasesDir, state) {
  fs.mkdirSync(releasesDir, { recursive: true });
  const statePath = path.join(releasesDir, UPGRADE_STATE_FILENAME);
  atomicWriteFile(statePath, JSON.stringify(state, null, 2) + '\n', 0o644);
}

// ============================================================================
// Pure-JS POSIX USTAR .tar.gz Creator & Safe Extractor
// ============================================================================

function normalizeTarPath(rawPath, { allowDot = false } = {}) {
  const raw = String(rawPath ?? '');
  if (raw.includes('\0')) {
    throw createUpgradeError('Invalid tar entry path containing NUL byte', 400);
  }
  if (raw.includes('\\')) {
    throw createUpgradeError(`Invalid tar entry path containing backslash: ${raw}`, 400);
  }
  if (/^[A-Za-z]:/.test(raw)) {
    throw createUpgradeError(`Invalid tar entry path with drive letter: ${raw}`, 400);
  }
  if (raw.startsWith('/')) {
    throw createUpgradeError(`Absolute tar entry path rejected: ${raw}`, 400);
  }

  let clean = raw.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!clean || clean === '.') {
    if (allowDot) return '.';
    throw createUpgradeError('Empty tar entry path rejected', 400);
  }

  const parts = clean.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      throw createUpgradeError(`Unsafe tar entry path rejected: ${raw}`, 400);
    }
  }
  return parts.join('/');
}

function writeOctalField(buf, offset, length, value) {
  const maxVal = 8 ** (length - 1) - 1;
  const safeVal = Math.max(0, Math.min(maxVal, Math.floor(Number(value) || 0)));
  const str = safeVal.toString(8).padStart(length - 1, '0') + '\0';
  buf.write(str, offset, length, 'ascii');
}

function buildPaxDataBuffer(attrs) {
  const chunks = [];
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === null || val === '') continue;
    const body = ` ${key}=${val}\n`;
    const bodyBytes = Buffer.byteLength(body, 'utf8');
    let totalLen = bodyBytes + String(bodyBytes).length;
    while (totalLen !== bodyBytes + String(totalLen).length) {
      totalLen = bodyBytes + String(totalLen).length;
    }
    chunks.push(Buffer.from(`${totalLen}${body}`, 'utf8'));
  }
  return Buffer.concat(chunks);
}

function splitUstarName(entryPath) {
  const fullLen = Buffer.byteLength(entryPath, 'utf8');
  if (fullLen <= 100 && /^[\x00-\x7f]*$/.test(entryPath)) {
    return { name: entryPath, prefix: '', needsPax: false };
  }
  if (fullLen <= 256 && /^[\x00-\x7f]*$/.test(entryPath)) {
    let idx = entryPath.indexOf('/');
    while (idx !== -1) {
      const prefix = entryPath.slice(0, idx);
      const name = entryPath.slice(idx + 1);
      if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
        return { name, prefix, needsPax: false };
      }
      idx = entryPath.indexOf('/', idx + 1);
    }
  }
  const truncatedName = Buffer.from(entryPath, 'utf8').subarray(-100).toString('utf8');
  return { name: truncatedName, prefix: '', needsPax: true };
}

function encodeUstarHeader({ name, prefix = '', size = 0, mode = 0o644, mtimeSec = 0, typeflag = '0', linkname = '' }) {
  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name, 'utf8')), 'utf8');
  writeOctalField(header, 100, 8, mode & 0o7777);
  writeOctalField(header, 108, 8, 0);
  writeOctalField(header, 116, 8, 0);
  writeOctalField(header, 124, 12, size);
  writeOctalField(header, 136, 12, mtimeSec);
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, 'ascii');
  if (linkname) {
    header.write(linkname, 157, Math.min(100, Buffer.byteLength(linkname, 'utf8')), 'utf8');
  }
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) {
    header.write(prefix, 345, Math.min(155, Buffer.byteLength(prefix, 'utf8')), 'utf8');
  }

  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    checksum += header[i];
  }
  const chkStr = checksum.toString(8).padStart(6, '0') + '\0 ';
  header.write(chkStr, 148, 8, 'ascii');
  return header;
}

function padTarBlock(dataBuf) {
  const rem = dataBuf.length % TAR_BLOCK_SIZE;
  if (rem === 0) return dataBuf;
  return Buffer.concat([dataBuf, Buffer.alloc(TAR_BLOCK_SIZE - rem, 0)]);
}

/**
 * Create an uncompressed POSIX USTAR tar buffer from in-memory entries.
 */
export function createTarBuffer(entries = []) {
  const normalized = entries.map((entry) => {
    const type = entry.type || (entry.linkname ? 'symlink' : entry.data === undefined ? 'dir' : 'file');
    const cleanPath = normalizeTarPath(entry.name);
    const data = type === 'file' ? Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '') : Buffer.alloc(0);
    const mode = entry.mode ?? (type === 'dir' ? 0o755 : 0o644);
    const mtimeSec =
      entry.mtime instanceof Date
        ? Math.floor(entry.mtime.getTime() / 1000)
        : Number.isFinite(Number(entry.mtime))
          ? Math.floor(Number(entry.mtime))
          : Math.floor(Date.now() / 1000);
    return {
      path: cleanPath,
      type,
      data,
      mode,
      mtimeSec,
      linkname: String(entry.linkname || '')
    };
  });

  normalized.sort((a, b) => a.path.localeCompare(b.path));
  const blocks = [];

  for (const item of normalized) {
    const typeflag = item.type === 'dir' ? '5' : item.type === 'symlink' ? '2' : '0';
    const headerPath = item.type === 'dir' ? `${item.path}/` : item.path;
    const { name, prefix, needsPax } = splitUstarName(headerPath);
    const linkNeedsPax =
      Boolean(item.linkname) &&
      (Buffer.byteLength(item.linkname, 'utf8') > 100 || !/^[\x00-\x7f]*$/.test(item.linkname));

    if (needsPax || linkNeedsPax) {
      const paxPayload = buildPaxDataBuffer({
        path: needsPax ? headerPath : undefined,
        linkpath: linkNeedsPax ? item.linkname : undefined
      });
      const paxName = `PaxHeader/${path.posix.basename(item.path)}`.slice(0, 100);
      blocks.push(
        encodeUstarHeader({
          name: paxName,
          size: paxPayload.length,
          mode: 0o644,
          mtimeSec: item.mtimeSec,
          typeflag: 'x'
        })
      );
      blocks.push(padTarBlock(paxPayload));
    }

    blocks.push(
      encodeUstarHeader({
        name,
        prefix,
        size: item.type === 'file' ? item.data.length : 0,
        mode: item.mode,
        mtimeSec: item.mtimeSec,
        typeflag,
        linkname: linkNeedsPax ? Buffer.from(item.linkname, 'utf8').subarray(0, 100).toString('utf8') : item.linkname
      })
    );
    if (item.type === 'file' && item.data.length > 0) {
      blocks.push(padTarBlock(item.data));
    }
  }

  blocks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2, 0));
  return Buffer.concat(blocks);
}

/**
 * Create a gzipped tar buffer (.tar.gz) from in-memory entries.
 */
export function createTarGzBuffer(entries = []) {
  return zlib.gzipSync(createTarBuffer(entries), { level: 6 });
}

function shouldExcludeBundleEntry(name) {
  if (BUNDLE_EXCLUDED_NAMES.has(name)) return true;
  if (name.endsWith('.db') || name.endsWith('.db-wal') || name.endsWith('.db-shm')) return true;
  return false;
}

function collectDirEntries(rootDir, relDir, outEntries) {
  const absDir = path.join(rootDir, relDir);
  const items = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  outEntries.push({
    name: relDir.split(path.sep).join('/'),
    type: 'dir',
    mode: 0o755,
    mtime: fs.statSync(absDir).mtime
  });
  for (const entry of items) {
    if (shouldExcludeBundleEntry(entry.name)) continue;
    const childRel = path.join(relDir, entry.name);
    const childAbs = path.join(rootDir, childRel);
    const lstat = fs.lstatSync(childAbs);
    if (lstat.isSymbolicLink()) continue;
    if (lstat.isDirectory()) {
      collectDirEntries(rootDir, childRel, outEntries);
    } else if (lstat.isFile()) {
      outEntries.push({
        name: childRel.split(path.sep).join('/'),
        type: 'file',
        data: fs.readFileSync(childAbs),
        mode: lstat.mode & 0o777,
        mtime: lstat.mtime
      });
    }
  }
}

/**
 * Package a server release directory into a .tar.gz buffer with server-bundle.json metadata.
 */
export function createServerBundleTarGz({
  rootDir,
  include = ['package.json', 'src', 'public', 'scripts'],
  version,
  releaseNotes = '',
  minNodeVersion = '22.0.0',
  requiresContainerRebuild = false,
  createdAt = new Date().toISOString()
} = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const entries = [];
  const seenNames = new Set();

  for (const rel of include) {
    const abs = path.join(resolvedRoot, rel);
    if (!fs.existsSync(abs)) continue;
    const st = fs.lstatSync(abs);
    if (st.isDirectory()) {
      const collected = [];
      collectDirEntries(resolvedRoot, rel, collected);
      for (const item of collected) {
        if (!seenNames.has(item.name)) {
          seenNames.add(item.name);
          entries.push(item);
        }
      }
    } else if (st.isFile()) {
      const cleanName = rel.split(path.sep).join('/');
      if (!seenNames.has(cleanName)) {
        seenNames.add(cleanName);
        entries.push({
          name: cleanName,
          type: 'file',
          data: fs.readFileSync(abs),
          mode: st.mode & 0o777,
          mtime: st.mtime
        });
      }
    }
  }

  const pkgVersion = version ? normalizeVersion(version) : readPackageVersion(resolvedRoot) || '0.2.30';
  const bundleMeta = {
    version: pkgVersion,
    release_notes: releaseNotes,
    min_node_version: String(minNodeVersion || '22.0.0'),
    requires_container_rebuild: Boolean(requiresContainerRebuild),
    created_at: createdAt
  };
  if (!seenNames.has(SERVER_BUNDLE_META_FILENAME)) {
    entries.push({
      name: SERVER_BUNDLE_META_FILENAME,
      type: 'file',
      data: Buffer.from(JSON.stringify(bundleMeta, null, 2) + '\n', 'utf8'),
      mode: 0o644,
      mtime: new Date(createdAt)
    });
  }

  return {
    bundleMeta,
    tarGzBuffer: createTarGzBuffer(entries)
  };
}

function isZeroBlock(block) {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function parseTarOctal(buf, offset, length) {
  if (buf[offset] & 0x80) {
    let val = 0;
    for (let i = 1; i < length; i += 1) {
      val = val * 256 + buf[offset + i];
    }
    return val;
  }
  const raw = buf.subarray(offset, offset + length).toString('ascii').replace(/\0.*$/, '').trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw createUpgradeError(`Invalid octal value in tar header: ${raw}`, 400);
  }
  return parseInt(raw, 8);
}

function verifyTarHeaderChecksum(block) {
  const expected = parseTarOctal(block, 148, 8);
  let actual = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    actual += i >= 148 && i < 156 ? 0x20 : block[i];
  }
  if (actual !== expected) {
    throw createUpgradeError('Corrupted tar header checksum', 400);
  }
}

function readCString(buf, offset, length) {
  const slice = buf.subarray(offset, offset + length);
  const zeroIdx = slice.indexOf(0);
  return slice.subarray(0, zeroIdx === -1 ? slice.length : zeroIdx).toString('utf8');
}

function parsePaxAttributes(buf) {
  const attrs = {};
  let offset = 0;
  while (offset < buf.length) {
    const spaceIdx = buf.indexOf(0x20, offset);
    if (spaceIdx === -1) break;
    const lenStr = buf.subarray(offset, spaceIdx).toString('ascii');
    const recordLen = Number(lenStr);
    if (!Number.isFinite(recordLen) || recordLen <= 0 || offset + recordLen > buf.length) {
      break;
    }
    const record = buf.subarray(spaceIdx + 1, offset + recordLen).toString('utf8').replace(/\n$/, '');
    const eqIdx = record.indexOf('=');
    if (eqIdx > 0) {
      attrs[record.slice(0, eqIdx)] = record.slice(eqIdx + 1);
    }
    offset += recordLen;
  }
  return attrs;
}

/**
 * Parse and validate all entries in an uncompressed USTAR tar buffer.
 */
export function parseTarBuffer(tarBuf) {
  const entries = [];
  let offset = 0;
  let nextPax = null;
  let nextGnuLongName = null;
  let nextGnuLongLink = null;

  while (offset + TAR_BLOCK_SIZE <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + TAR_BLOCK_SIZE);
    offset += TAR_BLOCK_SIZE;
    if (isZeroBlock(header)) {
      break;
    }
    verifyTarHeaderChecksum(header);

    const rawType = String.fromCharCode(header[156]);
    const typeflag = rawType === '\0' ? '0' : rawType;
    const mode = parseTarOctal(header, 100, 8);
    let size = parseTarOctal(header, 124, 12);
    const mtimeSec = parseTarOctal(header, 136, 12);

    const rawName = readCString(header, 0, 100);
    const rawPrefix = readCString(header, 345, 155);
    const rawLink = readCString(header, 157, 100);

    if (nextPax?.size !== undefined) {
      const paxSize = Number(nextPax.size);
      if (Number.isFinite(paxSize) && paxSize >= 0) size = paxSize;
    }
    if (offset + size > tarBuf.length) {
      throw createUpgradeError('Truncated tar entry payload', 400);
    }
    const payload = tarBuf.subarray(offset, offset + size);
    const paddedBytes = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    if (offset + paddedBytes > tarBuf.length) {
      throw createUpgradeError('Truncated tar entry padding', 400);
    }
    offset += paddedBytes;

    if (typeflag === 'x') {
      nextPax = parsePaxAttributes(payload);
      continue;
    }
    if (typeflag === 'g') {
      continue;
    }
    if (typeflag === 'L') {
      nextGnuLongName = payload.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeflag === 'K') {
      nextGnuLongLink = payload.toString('utf8').replace(/\0+$/, '');
      continue;
    }

    const joinedName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const effectiveName = nextPax?.path ?? nextGnuLongName ?? joinedName;
    const effectiveLink = nextPax?.linkpath ?? nextGnuLongLink ?? rawLink;
    nextPax = null;
    nextGnuLongName = null;
    nextGnuLongLink = null;

    if (!['0', '1', '2', '5'].includes(typeflag)) {
      throw createUpgradeError(`Unsupported tar entry type '${typeflag}' for ${effectiveName}`, 400);
    }

    const normalizedPath = normalizeTarPath(effectiveName, { allowDot: typeflag === '5' });
    entries.push({
      path: normalizedPath,
      typeflag,
      mode,
      size,
      mtimeSec,
      linkname: effectiveLink,
      data: typeflag === '0' ? Buffer.from(payload) : Buffer.alloc(0)
    });
  }

  return entries;
}

function decompressBundleTarGz(tarGzBuffer) {
  if (!Buffer.isBuffer(tarGzBuffer) || tarGzBuffer.length === 0) {
    throw createUpgradeError('Server bundle buffer is empty', 400);
  }
  if (tarGzBuffer.length > MAX_SERVER_BUNDLE_BYTES) {
    throw createUpgradeError('Server bundle exceeds maximum 64 MB size limit', 413);
  }
  try {
    return zlib.gunzipSync(tarGzBuffer, { maxOutputLength: MAX_UNCOMPRESSED_TAR_BYTES });
  } catch (err) {
    throw createUpgradeError(`Invalid gzip bundle: ${err?.message || 'decompression failed'}`, 400);
  }
}

/**
 * Inspect and validate a .tar.gz server bundle buffer without writing to disk.
 */
export function inspectTarGzBundle(tarGzBuffer) {
  const tarBuf = decompressBundleTarGz(tarGzBuffer);
  const entries = parseTarBuffer(tarBuf);
  let bundleMeta = null;
  let packageJson = null;
  let hasServerJs = false;

  for (const entry of entries) {
    if (entry.typeflag === '0' && entry.path === SERVER_BUNDLE_META_FILENAME) {
      try {
        bundleMeta = JSON.parse(entry.data.toString('utf8'));
      } catch {
        throw createUpgradeError('Invalid server-bundle.json inside bundle', 400);
      }
    } else if (entry.typeflag === '0' && entry.path === 'package.json') {
      try {
        packageJson = JSON.parse(entry.data.toString('utf8'));
      } catch {
        throw createUpgradeError('Invalid package.json inside bundle', 400);
      }
    } else if (entry.typeflag === '0' && entry.path === 'src/server.js') {
      hasServerJs = true;
    }
  }

  return {
    entriesCount: entries.length,
    bundleMeta,
    packageJson,
    hasPackageJson: Boolean(packageJson),
    hasServerJs,
    version: normalizeVersion(bundleMeta?.version || packageJson?.version || ''),
    minNodeVersion: String(bundleMeta?.min_node_version || ''),
    requiresContainerRebuild: Boolean(bundleMeta?.requires_container_rebuild),
    releaseNotes: bundleMeta?.release_notes ?? ''
  };
}

function assertRealPathInsideRoot(candidateDir, realRoot) {
  const realDir = fs.realpathSync(candidateDir);
  if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) {
    throw createUpgradeError('Symlink parent escape detected during tar extraction', 400);
  }
}

function validateLinkTarget(linkname, targetPath, resolvedDest) {
  const raw = String(linkname ?? '');
  if (!raw || raw.includes('\0') || raw.includes('\\') || /^[A-Za-z]:/.test(raw) || raw.startsWith('/')) {
    throw createUpgradeError(`Unsafe link target rejected: ${raw}`, 400);
  }
  const resolvedTarget = path.resolve(path.dirname(targetPath), raw);
  if (resolvedTarget !== resolvedDest && !resolvedTarget.startsWith(resolvedDest + path.sep)) {
    throw createUpgradeError(`Link target escapes extraction root: ${raw}`, 400);
  }
  return resolvedTarget;
}

/**
 * Safely extract a .tar.gz buffer into destDir with strict traversal and symlink checks.
 */
export function extractTarGzSafe(tarGzBuffer, destDir) {
  const tarBuf = decompressBundleTarGz(tarGzBuffer);
  const entries = parseTarBuffer(tarBuf);
  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });
  const realDest = fs.realpathSync(resolvedDest);

  let fileCount = 0;
  let totalBytes = 0;

  for (const entry of entries) {
    if (entry.path === '.') continue;
    const targetPath = path.resolve(resolvedDest, entry.path);
    if (targetPath !== resolvedDest && !targetPath.startsWith(resolvedDest + path.sep)) {
      throw createUpgradeError(`Path traversal detected in tar entry: ${entry.path}`, 400);
    }

    if (entry.typeflag === '5') {
      fs.mkdirSync(targetPath, { recursive: true });
      assertRealPathInsideRoot(targetPath, realDest);
      continue;
    }

    const parentDir = path.dirname(targetPath);
    fs.mkdirSync(parentDir, { recursive: true });
    assertRealPathInsideRoot(parentDir, realDest);

    if (entry.typeflag === '2') {
      validateLinkTarget(entry.linkname, targetPath, resolvedDest);
      if (fs.existsSync(targetPath)) fs.rmSync(targetPath, { recursive: true, force: true });
      fs.symlinkSync(entry.linkname, targetPath);
      continue;
    }

    if (entry.typeflag === '1') {
      const hardTargetRel = normalizeTarPath(entry.linkname);
      const hardTargetAbs = path.resolve(resolvedDest, hardTargetRel);
      if (hardTargetAbs !== resolvedDest && !hardTargetAbs.startsWith(resolvedDest + path.sep)) {
        throw createUpgradeError(`Hardlink escapes extraction root: ${entry.linkname}`, 400);
      }
      if (!fs.existsSync(hardTargetAbs)) {
        throw createUpgradeError(`Hardlink target missing: ${entry.linkname}`, 400);
      }
      assertRealPathInsideRoot(path.dirname(hardTargetAbs), realDest);
      fs.linkSync(hardTargetAbs, targetPath);
      continue;
    }

    const safeMode = entry.mode ? entry.mode & 0o777 : 0o644;
    fs.writeFileSync(targetPath, entry.data, { mode: safeMode });
    fileCount += 1;
    totalBytes += entry.data.length;
  }

  return { fileCount, totalBytes, entriesCount: entries.length };
}

// ============================================================================
// Server Release Publishing, Check, Apply, Upload, Rollback, & Downloads Sync
// ============================================================================

export function formatReleaseNotesText(version) {
  const norm = normalizeVersion(version);
  const found = RELEASE_NOTES.find((item) => normalizeVersion(item.version) === norm) || RELEASE_NOTES[0];
  if (!found) return '';
  const lines = [found.summary];
  if (Array.isArray(found.highlights)) {
    for (const h of found.highlights) {
      if (h?.text) lines.push(`- ${h.text}`);
    }
  }
  return lines.join('\n');
}

export function listBackups(backupsDir) {
  try {
    const entries = fs.readdirSync(backupsDir, { withFileTypes: true });
    const items = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith('.db') && !entry.name.endsWith('.sqlite')) continue;
      const st = fs.statSync(path.join(backupsDir, entry.name));
      items.push({
        filename: entry.name,
        size: st.size,
        mtime: st.mtime.toISOString()
      });
    }
    items.sort((a, b) => b.mtime.localeCompare(a.mtime));
    return items;
  } catch {
    return [];
  }
}

export function getActiveReleaseDir(config) {
  const currentLink = path.join(config.serverReleasesDir, 'current');
  const target = readSymlinkTarget(currentLink);
  if (target && fs.existsSync(path.join(target, 'src', 'server.js'))) {
    return target;
  }
  return config.packageRoot;
}

export function getPreviousReleaseDir(config) {
  const prevLink = path.join(config.serverReleasesDir, 'previous');
  const target = readSymlinkTarget(prevLink);
  if (target && fs.existsSync(path.join(target, 'src', 'server.js'))) {
    return target;
  }
  return null;
}

export function getUpgradeStatus(config) {
  const activeDir = getActiveReleaseDir(config);
  const previousDir = getPreviousReleaseDir(config);
  const state = readUpgradeState(config.serverReleasesDir);
  const releasesWritable = isDirWritable(config.serverReleasesDir);
  const downloadsWritable = isDirWritable(config.downloadsDir);
  const managedByLauncher = Boolean(config.launcherManaged || process.env.AGENTFLOW_LAUNCHER === '1');
  const currentVersion = normalizeVersion(config.version) || readPackageVersion(activeDir) || '0.2.30';

  return {
    current_version: currentVersion,
    node_version: config.nodeVersion ? `v${normalizeVersion(config.nodeVersion)}` : process.version,
    deployment_mode: detectDeploymentMode(config),
    can_self_upgrade: Boolean(config.selfUpgradeEnabled && releasesWritable),
    can_rollback: Boolean(previousDir && path.resolve(previousDir) !== path.resolve(activeDir)),
    managed_by_launcher: managedByLauncher,
    downloads_writable: downloadsWritable,
    releases_dir: config.serverReleasesDir,
    active_release_dir: activeDir,
    previous_release_dir: previousDir,
    upgrade_source_url: config.upgradeSourceUrl,
    backups: listBackups(config.serverBackupsDir),
    last_upgrade: state.last_upgrade || null
  };
}

export function getServerReleaseManifest(config) {
  const serverDir = path.resolve(config.downloadsDir, 'server');
  const manifestPath = path.join(serverDir, SERVER_MANIFEST_FILENAME);
  let fileManifest = null;
  try {
    fileManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    fileManifest = null;
  }

  if (fileManifest && typeof fileManifest === 'object') {
    const filename = String(fileManifest.bundle_filename || '').trim();
    const version = normalizeVersion(fileManifest.version || config.version);
    let validBundle = null;
    if (filename && SAFE_FILENAME_RE.test(filename)) {
      const candidate = path.resolve(serverDir, filename);
      if (candidate.startsWith(serverDir + path.sep)) {
        try {
          const st = fs.statSync(candidate);
          if (st.isFile()) {
            validBundle = {
              filename,
              size: Number(fileManifest.bundle_size) || st.size,
              sha256: String(fileManifest.bundle_sha256 || '').toLowerCase() || sha256File(candidate),
              mtimeIso: st.mtime.toISOString()
            };
          }
        } catch {
          validBundle = null;
        }
      }
    }

    return {
      version: version || normalizeVersion(config.version),
      bundle_filename: validBundle ? validBundle.filename : '',
      bundle_url: validBundle ? `/api/server-release/bundle/${validBundle.filename}` : '',
      bundle_size: validBundle ? validBundle.size : 0,
      bundle_sha256: validBundle ? validBundle.sha256 : '',
      min_node_version: String(fileManifest.min_node_version || config.serverReleaseMinNodeVersion || '22.0.0'),
      requires_container_rebuild: Boolean(fileManifest.requires_container_rebuild),
      created_at: String(fileManifest.created_at || validBundle?.mtimeIso || new Date().toISOString()),
      release_notes: fileManifest.release_notes ?? formatReleaseNotesText(version || config.version)
    };
  }

  const fallbackVersion = normalizeVersion(config.version);
  return {
    version: fallbackVersion,
    bundle_filename: '',
    bundle_url: '',
    bundle_size: 0,
    bundle_sha256: '',
    min_node_version: String(config.serverReleaseMinNodeVersion || '22.0.0'),
    requires_container_rebuild: false,
    created_at: new Date().toISOString(),
    release_notes: formatReleaseNotesText(fallbackVersion)
  };
}

export function resolveServerReleaseBundle(filename, config) {
  if (!filename || filename === '.' || filename === '..' || !SAFE_FILENAME_RE.test(filename)) {
    throw createUpgradeError('Forbidden', 403);
  }
  const serverDir = path.resolve(config.downloadsDir, 'server');
  const candidate = path.resolve(serverDir, filename);
  if (candidate !== serverDir && !candidate.startsWith(serverDir + path.sep)) {
    throw createUpgradeError('Forbidden', 403);
  }
  let stat;
  try {
    stat = fs.statSync(candidate);
  } catch {
    throw createUpgradeError('Server release bundle not found', 404);
  }
  if (!stat.isFile()) {
    throw createUpgradeError('Server release bundle not found', 404);
  }
  const realServerDir = fs.realpathSync(serverDir);
  const realCandidate = fs.realpathSync(candidate);
  if (!realCandidate.startsWith(realServerDir + path.sep)) {
    throw createUpgradeError('Forbidden', 403);
  }
  return { filePath: candidate, stat };
}

export function normalizeSourceUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw createUpgradeError('Upgrade source URL is required', 400);
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createUpgradeError(`Invalid upgrade source URL: ${trimmed}`, 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw createUpgradeError('Upgrade source URL must use http:// or https://', 400);
  }
  return parsed.toString().replace(/\/+$/, '');
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    const msg = err?.name === 'AbortError' ? `Request timed out (${timeoutMs}ms)` : err?.message || 'Network error';
    throw createUpgradeError(`Failed to reach upstream (${url}): ${msg}`, 502);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBufferWithLimit(url, maxBytes = MAX_SERVER_BUNDLE_BYTES, timeoutMs = 60000) {
  const res = await fetchWithTimeout(url, { method: 'GET' }, timeoutMs);
  if (!res.ok) {
    throw createUpgradeError(`Upstream returned HTTP ${res.status} for ${url}`, 502);
  }
  const declaredLen = Number(res.headers.get('content-length'));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw createUpgradeError(`Downloaded file exceeds max size limit (${maxBytes} bytes)`, 413);
  }
  const arr = await res.arrayBuffer();
  const buf = Buffer.from(arr);
  if (buf.length > maxBytes) {
    throw createUpgradeError(`Downloaded file exceeds max size limit (${maxBytes} bytes)`, 413);
  }
  return buf;
}

export async function checkRemoteUpgrade(config, { sourceUrl } = {}) {
  const resolvedSource = normalizeSourceUrl(sourceUrl || config.upgradeSourceUrl);
  const manifestUrl = `${resolvedSource}/api/server-release/manifest.json`;
  const res = await fetchWithTimeout(
    manifestUrl,
    { headers: { Accept: 'application/json' } },
    15000
  );
  if (!res.ok) {
    throw createUpgradeError(`Upstream manifest returned HTTP ${res.status}`, 502);
  }
  let remote;
  try {
    remote = await res.json();
  } catch {
    throw createUpgradeError('Upstream manifest is not valid JSON', 502);
  }

  const currentVersion = normalizeVersion(config.version);
  const remoteVersion = normalizeVersion(remote?.version || '');
  const rawBundleUrl = String(remote?.bundle_url || '').trim();
  const bundleUrl = rawBundleUrl ? new URL(rawBundleUrl, `${resolvedSource}/`).toString() : '';

  return {
    has_update: Boolean(remoteVersion && compareSemver(remoteVersion, currentVersion) > 0),
    current_version: currentVersion,
    remote_version: remoteVersion,
    bundle_url: bundleUrl,
    bundle_size: Number(remote?.bundle_size || 0),
    bundle_sha256: String(remote?.bundle_sha256 || '').toLowerCase(),
    min_node_version: String(remote?.min_node_version || '22.0.0'),
    requires_container_rebuild: Boolean(remote?.requires_container_rebuild),
    release_notes: remote?.release_notes ?? '',
    source_url: resolvedSource
  };
}

async function downloadSyncItem({ url, destPath, expectedSha256, executable }) {
  const expected = String(expectedSha256 || '').trim().toLowerCase();
  if (expected && fs.existsSync(destPath)) {
    try {
      if (sha256File(destPath) === expected) {
        return 'skipped';
      }
    } catch {
      // Re-download on read error
    }
  }
  const buf = await fetchBufferWithLimit(url, 128 * 1024 * 1024, 120000);
  const actual = sha256Buffer(buf);
  if (expected && actual !== expected) {
    throw createUpgradeError(
      `SHA-256 mismatch syncing ${path.basename(destPath)}: expected ${expected}, got ${actual}`,
      502
    );
  }
  atomicWriteFile(destPath, buf, executable ? 0o755 : 0o644);
  return 'updated';
}

export async function syncDownloadsFromUpstream(sourceUrl, downloadsDir) {
  const resolvedSource = normalizeSourceUrl(sourceUrl);
  const resolvedDownloads = path.resolve(downloadsDir);
  if (!isDirWritable(resolvedDownloads)) {
    return { synced: false, reason: 'downloads_not_writable', updated: 0, skipped: 0 };
  }

  const res = await fetchWithTimeout(
    `${resolvedSource}/downloads/manifest.json`,
    { headers: { Accept: 'application/json' } },
    15000
  );
  if (!res.ok) {
    throw createUpgradeError(`Upstream downloads manifest returned HTTP ${res.status}`, 502);
  }
  const manifest = await res.json();
  fs.mkdirSync(resolvedDownloads, { recursive: true });

  let updated = 0;
  let skipped = 0;

  const syncMapEntries = async (mapObj) => {
    if (!mapObj || typeof mapObj !== 'object') return;
    for (const entry of Object.values(mapObj)) {
      if (!entry || typeof entry !== 'object') continue;
      const filename = String(entry.filename || '').trim();
      const rawUrl = String(entry.url || '').trim();
      if (!filename || !SAFE_FILENAME_RE.test(filename) || !rawUrl) continue;
      const targetPath = path.resolve(resolvedDownloads, filename);
      if (!targetPath.startsWith(resolvedDownloads + path.sep)) continue;
      const itemUrl = new URL(rawUrl, `${resolvedSource}/`).toString();
      const isExe = !filename.toLowerCase().endsWith('.dmg');
      const status = await downloadSyncItem({
        url: itemUrl,
        destPath: targetPath,
        expectedSha256: entry.sha256,
        executable: isExe
      });
      if (status === 'updated') updated += 1;
      else skipped += 1;
    }
  };

  await syncMapEntries(manifest?.binaries);
  await syncMapEntries(manifest?.helpers);

  if (manifest?.patches && typeof manifest.patches === 'object') {
    const patchesDir = path.join(resolvedDownloads, 'patches');
    fs.mkdirSync(patchesDir, { recursive: true });
    for (const list of Object.values(manifest.patches)) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const filename = String(entry.filename || '').trim();
        const rawUrl = String(entry.url || '').trim();
        if (!filename || !SAFE_FILENAME_RE.test(filename) || !rawUrl) continue;
        const targetPath = path.resolve(patchesDir, filename);
        if (!targetPath.startsWith(patchesDir + path.sep)) continue;
        const itemUrl = new URL(rawUrl, `${resolvedSource}/`).toString();
        const status = await downloadSyncItem({
          url: itemUrl,
          destPath: targetPath,
          expectedSha256: entry.sha256,
          executable: false
        });
        if (status === 'updated') updated += 1;
        else skipped += 1;
      }
    }
    const chainPayload = {
      schema_version: 1,
      patches: manifest.patches
    };
    atomicWriteFile(
      path.join(patchesDir, 'chain.json'),
      JSON.stringify(chainPayload, null, 2) + '\n',
      0o644
    );
  }

  return { synced: true, updated, skipped };
}

function formatTsSlug(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

function isFileBackedDbPath(dbPath) {
  const raw = String(dbPath || '').trim();
  return Boolean(raw && raw !== ':memory:' && !raw.startsWith('file:'));
}

function assertNodeCompatibility(minNodeVersion, config) {
  const required = normalizeVersion(minNodeVersion);
  if (!required) return;
  const current = normalizeVersion(config.nodeVersion || process.versions.node);
  if (compareSemver(current, required) < 0) {
    throw createUpgradeError(
      tr(
        `当前 Node.js 版本 (v${current}) 低于目标升级包最低要求 (v${required})`,
        `Current Node.js version (v${current}) is below the bundle minimum requirement (v${required})`
      ),
      400
    );
  }
}

export async function applyBundleBuffer({
  config,
  repo,
  bundleBuffer,
  expectedSha256 = '',
  source = 'upload',
  sourceUrl = '',
  syncDownloads = false,
  force = false,
  manifestMeta = null
}) {
  if (upgradeInProgress) {
    throw createUpgradeError(
      tr('已有升级或回滚任务正在进行，请稍后重试', 'An upgrade or rollback task is already in progress, please try again later'),
      409
    );
  }
  upgradeInProgress = true;

  try {
    if (!config.selfUpgradeEnabled || !isDirWritable(config.serverReleasesDir)) {
      throw createUpgradeError(
        tr(
          '当前部署环境不支持自升级（releases 目录不可写或功能已禁用）',
          'Self-upgrade is not supported in the current deployment (releases directory is not writable or feature is disabled)'
        ),
        400
      );
    }

    if (!Buffer.isBuffer(bundleBuffer) || bundleBuffer.length === 0) {
      throw createUpgradeError(tr('升级包内容不能为空', 'Upgrade bundle payload cannot be empty'), 400);
    }
    if (bundleBuffer.length > MAX_SERVER_BUNDLE_BYTES) {
      throw createUpgradeError(tr('升级包超过最大 64 MB 限制', 'Upgrade bundle exceeds the 64 MB size limit'), 413);
    }

    const cleanExpected = String(expectedSha256 || '').trim().toLowerCase();
    if (cleanExpected) {
      if (!/^[a-f0-9]{64}$/.test(cleanExpected)) {
        throw createUpgradeError(
          tr('X-Expected-SHA256 格式无效（需 64 位十六进制摘要）', 'Invalid X-Expected-SHA256 format (64-char hex digest required)'),
          400
        );
      }
      const actualSha = sha256Buffer(bundleBuffer);
      if (actualSha !== cleanExpected) {
        throw createUpgradeError(
          tr(
            `SHA-256 校验失败: expected ${cleanExpected}, got ${actualSha}`,
            `SHA-256 verification failed: expected ${cleanExpected}, got ${actualSha}`
          ),
          400
        );
      }
    }

    const inspection = inspectTarGzBundle(bundleBuffer);
    if (!inspection.hasPackageJson || !inspection.hasServerJs) {
      throw createUpgradeError(
        tr('升级包结构不完整：缺少 package.json 或 src/server.js', 'Incomplete upgrade bundle: missing package.json or src/server.js'),
        400
      );
    }

    const fromVersion = normalizeVersion(config.version) || readPackageVersion(getActiveReleaseDir(config));
    const toVersion = normalizeVersion(
      inspection.version || manifestMeta?.version || ''
    );
    if (!toVersion) {
      throw createUpgradeError(tr('无法识别升级包版本号', 'Unable to determine version from upgrade bundle'), 400);
    }

    const minNode = inspection.minNodeVersion || manifestMeta?.min_node_version || '';
    assertNodeCompatibility(minNode, config);

    const requiresRebuild = Boolean(
      inspection.requiresContainerRebuild || manifestMeta?.requires_container_rebuild
    );
    if (requiresRebuild && detectDeploymentMode(config) === 'docker' && !force) {
      throw createUpgradeError(
        tr(
          `版本 v${toVersion} 标记需要重建 Docker 容器镜像，请在宿主机执行 docker compose up -d --build`,
          `Version v${toVersion} requires rebuilding the Docker image; please run docker compose up -d --build on the host`
        ),
        409
      );
    }

    fs.mkdirSync(config.serverReleasesDir, { recursive: true });
    const stagingDir = path.join(
      config.serverReleasesDir,
      `.staging-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
    );
    const tsSlug = formatTsSlug();
    let finalReleaseDir = path.join(config.serverReleasesDir, `v${toVersion}-${tsSlug}`);
    if (fs.existsSync(finalReleaseDir)) {
      finalReleaseDir = path.join(
        config.serverReleasesDir,
        `v${toVersion}-${tsSlug}-${crypto.randomBytes(3).toString('hex')}`
      );
    }

    try {
      extractTarGzSafe(bundleBuffer, stagingDir);
      if (!fs.existsSync(path.join(stagingDir, 'package.json')) || !fs.existsSync(path.join(stagingDir, 'src', 'server.js'))) {
        throw createUpgradeError(tr('解压后缺少必需的启动文件', 'Required startup files missing after extraction'), 400);
      }
      fs.renameSync(stagingDir, finalReleaseDir);
    } catch (err) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Ignore staging cleanup error
      }
      throw err;
    }

    // Create SQLite hot backup BEFORE switching symlinks
    let backupPath = null;
    if (isFileBackedDbPath(config.dbPath) && typeof repo?.backupTo === 'function') {
      fs.mkdirSync(config.serverBackupsDir, { recursive: true });
      const targetBackup = path.join(
        config.serverBackupsDir,
        `model-reporter-pre-v${toVersion}-${tsSlug}.db`
      );
      try {
        const resBackup = repo.backupTo(targetBackup);
        backupPath = resBackup?.path || targetBackup;
      } catch (err) {
        try {
          fs.rmSync(finalReleaseDir, { recursive: true, force: true });
        } catch {
          // Ignore rollback of extracted release dir
        }
        throw createUpgradeError(
          tr(
            `数据库热备份失败，已中止升级: ${err?.message || 'unknown error'}`,
            `Database hot backup failed, upgrade aborted: ${err?.message || 'unknown error'}`
          ),
          500
        );
      }
    }

    const currentLink = path.join(config.serverReleasesDir, 'current');
    const previousLink = path.join(config.serverReleasesDir, 'previous');
    const oldTarget = readSymlinkTarget(currentLink) || config.packageRoot;

    if (oldTarget && path.resolve(oldTarget) !== path.resolve(finalReleaseDir) && fs.existsSync(oldTarget)) {
      atomicSymlink(oldTarget, previousLink);
    }
    atomicSymlink(finalReleaseDir, currentLink);

    const prevState = readUpgradeState(config.serverReleasesDir);
    const imageVersion = prevState.image_version || readPackageVersion(config.packageRoot) || fromVersion;
    writeUpgradeState(config.serverReleasesDir, {
      ...prevState,
      image_version: imageVersion,
      current_version: toVersion,
      previous_version: fromVersion,
      active_release_dir: finalReleaseDir,
      previous_release_dir: oldTarget,
      auto_rollback: false,
      last_upgrade: {
        from_version: fromVersion,
        to_version: toVersion,
        upgraded_at: new Date().toISOString(),
        source,
        source_url: sourceUrl || '',
        backup_path: backupPath,
        release_dir: finalReleaseDir
      }
    });

    let downloadsSynced = false;
    if (syncDownloads && isDirWritable(config.downloadsDir)) {
      const syncSource = String(sourceUrl || config.upgradeSourceUrl || '').trim();
      if (syncSource) {
        try {
          const syncRes = await syncDownloadsFromUpstream(syncSource, config.downloadsDir);
          downloadsSynced = Boolean(syncRes?.synced);
        } catch {
          downloadsSynced = false;
        }
      }
    }

    const managedByLauncher = Boolean(
      config.launcherManaged || process.env.AGENTFLOW_LAUNCHER === '1' || config.onUpgradeRestart
    );

    return {
      upgraded: true,
      from_version: fromVersion,
      to_version: toVersion,
      backup_path: backupPath,
      release_dir: finalReleaseDir,
      downloads_synced: downloadsSynced,
      restarting: managedByLauncher,
      message: managedByLauncher
        ? tr(
            `已切换到 v${toVersion}，服务正在重启并验证健康检查`,
            `Switched to v${toVersion}; server is restarting and verifying health`
          )
        : tr(
            `已提取并切换软链至 v${toVersion}（非 launcher 托管模式，请重启服务进程以生效）`,
            `Extracted and switched symlink to v${toVersion} (not launcher-managed; please restart the server process)`
          )
    };
  } finally {
    upgradeInProgress = false;
  }
}

export async function applyRemoteUpgrade({
  config,
  repo,
  sourceUrl,
  syncDownloads = true,
  force = false
}) {
  if (!config.selfUpgradeEnabled || !isDirWritable(config.serverReleasesDir)) {
    throw createUpgradeError(
      tr(
        '当前部署环境不支持自升级（releases 目录不可写或功能已禁用）',
        'Self-upgrade is not supported in the current deployment (releases directory is not writable or feature is disabled)'
      ),
      400
    );
  }

  const check = await checkRemoteUpgrade(config, { sourceUrl });
  if (check.requires_container_rebuild && detectDeploymentMode(config) === 'docker' && !force) {
    throw createUpgradeError(
      tr(
        `版本 v${check.remote_version} 需要重建 Docker 容器镜像，请在宿主机执行 docker compose up -d --build`,
        `Version v${check.remote_version} requires rebuilding the Docker image; please run docker compose up -d --build on the host`
      ),
      409
    );
  }

  assertNodeCompatibility(check.min_node_version, config);

  if (!check.has_update && !force) {
    let downloadsSynced = false;
    if (syncDownloads && isDirWritable(config.downloadsDir)) {
      try {
        const syncRes = await syncDownloadsFromUpstream(check.source_url, config.downloadsDir);
        downloadsSynced = Boolean(syncRes?.synced);
      } catch {
        downloadsSynced = false;
      }
    }
    return {
      upgraded: false,
      from_version: check.current_version,
      to_version: check.remote_version || check.current_version,
      backup_path: null,
      release_dir: getActiveReleaseDir(config),
      downloads_synced: downloadsSynced,
      restarting: false,
      message: tr('当前已是最新版本，无需升级', 'Already on the latest version; no upgrade needed')
    };
  }

  if (!check.bundle_url) {
    throw createUpgradeError(
      tr('远端发布清单未提供有效的服务端升级包地址 (bundle_url)', 'Remote release manifest did not provide a valid bundle_url'),
      400
    );
  }

  const bundleBuffer = await fetchBufferWithLimit(check.bundle_url, MAX_SERVER_BUNDLE_BYTES, 120000);
  return applyBundleBuffer({
    config,
    repo,
    bundleBuffer,
    expectedSha256: check.bundle_sha256,
    source: 'online',
    sourceUrl: check.source_url,
    syncDownloads,
    force,
    manifestMeta: check
  });
}

export function rollbackUpgrade({ config }) {
  if (upgradeInProgress) {
    throw createUpgradeError(
      tr('已有升级或回滚任务正在进行，请稍后重试', 'An upgrade or rollback task is already in progress, please try again later'),
      409
    );
  }
  upgradeInProgress = true;

  try {
    if (!config.selfUpgradeEnabled || !isDirWritable(config.serverReleasesDir)) {
      throw createUpgradeError(
        tr(
          '当前部署环境不支持回滚（releases 目录不可写或功能已禁用）',
          'Rollback is not supported in the current deployment (releases directory is not writable or feature is disabled)'
        ),
        400
      );
    }

    const currentLink = path.join(config.serverReleasesDir, 'current');
    const previousLink = path.join(config.serverReleasesDir, 'previous');
    const previousTarget = readSymlinkTarget(previousLink);

    if (!previousTarget || !fs.existsSync(path.join(previousTarget, 'src', 'server.js'))) {
      throw createUpgradeError(
        tr('没有可回滚的历史版本 (previous release not found)', 'No previous release found to roll back to'),
        400
      );
    }

    const activeTarget = readSymlinkTarget(currentLink) || config.packageRoot;
    if (path.resolve(previousTarget) === path.resolve(activeTarget)) {
      throw createUpgradeError(tr('当前已经处于该历史版本', 'Already running that previous release'), 400);
    }

    const fromVersion = normalizeVersion(config.version) || readPackageVersion(activeTarget);
    const toVersion = readPackageVersion(previousTarget) || 'unknown';

    atomicSymlink(previousTarget, currentLink);
    if (activeTarget && fs.existsSync(path.join(activeTarget, 'src', 'server.js'))) {
      atomicSymlink(activeTarget, previousLink);
    }

    const prevState = readUpgradeState(config.serverReleasesDir);
    writeUpgradeState(config.serverReleasesDir, {
      ...prevState,
      current_version: toVersion,
      previous_version: fromVersion,
      active_release_dir: previousTarget,
      previous_release_dir: activeTarget,
      last_upgrade: {
        from_version: fromVersion,
        to_version: toVersion,
        upgraded_at: new Date().toISOString(),
        source: 'rollback',
        source_url: '',
        backup_path: null,
        release_dir: previousTarget
      }
    });

    const managedByLauncher = Boolean(
      config.launcherManaged || process.env.AGENTFLOW_LAUNCHER === '1' || config.onUpgradeRestart
    );

    return {
      rolled_back: true,
      from_version: fromVersion,
      to_version: toVersion,
      release_dir: previousTarget,
      restarting: managedByLauncher,
      message: managedByLauncher
        ? tr(`已回滚到 v${toVersion}，服务正在重启`, `Rolled back to v${toVersion}; server is restarting`)
        : tr(
            `已回滚软链至 v${toVersion}（非 launcher 托管模式，请重启服务进程以生效）`,
            `Rolled back symlink to v${toVersion} (not launcher-managed; please restart the server process)`
          )
    };
  } finally {
    upgradeInProgress = false;
  }
}

export function getLauncherPidPath(releasesDir) {
  return path.join(path.resolve(releasesDir), LAUNCHER_PID_FILENAME);
}

export function writeLauncherPid(releasesDir, { pid = process.pid, healthUrl = '' } = {}) {
  const resolvedDir = path.resolve(releasesDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const payload = {
    pid: Number(pid),
    health_url: String(healthUrl || ''),
    started_at: new Date().toISOString()
  };
  atomicWriteFile(getLauncherPidPath(resolvedDir), JSON.stringify(payload, null, 2) + '\n', 0o644);
}

export function readLauncherPid(releasesDir) {
  const pidPath = getLauncherPidPath(releasesDir);
  let raw;
  try {
    raw = fs.readFileSync(pidPath, 'utf8').trim();
  } catch {
    return null;
  }
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw);
    const pid = Number(parsed?.pid);
    if (Number.isInteger(pid) && pid > 0) {
      return {
        pid,
        health_url: String(parsed?.health_url || ''),
        started_at: String(parsed?.started_at || '')
      };
    }
  } catch {
    const pid = Number(raw);
    if (Number.isInteger(pid) && pid > 0) {
      return { pid, health_url: '', started_at: '' };
    }
  }
  return null;
}

export function removeLauncherPid(releasesDir, expectedPid = process.pid) {
  const pidPath = getLauncherPidPath(releasesDir);
  if (expectedPid !== null && expectedPid !== undefined) {
    const existing = readLauncherPid(releasesDir);
    if (!existing || existing.pid !== expectedPid) {
      return;
    }
  }
  try {
    fs.rmSync(pidPath, { force: true });
  } catch {
    // Ignore PID cleanup errors
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function signalLauncherReload(releasesDir) {
  const info = readLauncherPid(releasesDir);
  if (!info) {
    return { signaled: false, reason: 'pid_not_found', pid: null, health_url: '' };
  }
  if (!isProcessAlive(info.pid)) {
    removeLauncherPid(releasesDir, info.pid);
    return { signaled: false, reason: 'launcher_not_running', pid: info.pid, health_url: info.health_url };
  }
  if (process.platform === 'win32') {
    return {
      signaled: false,
      reason: 'signal_unsupported_on_platform',
      pid: info.pid,
      health_url: info.health_url
    };
  }
  process.kill(info.pid, 'SIGHUP');
  return { signaled: true, reason: 'sighup_sent', pid: info.pid, health_url: info.health_url };
}

export async function waitForReloadedVersion(healthUrl, expectedVersion, timeoutMs = 15000) {
  const target = normalizeVersion(expectedVersion);
  if (!healthUrl || !target) {
    return { verified: false, version: '' };
  }
  const deadline = Date.now() + Math.max(500, Number(timeoutMs) || 15000);
  let lastVersion = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetchWithTimeout(
        healthUrl,
        { headers: { Accept: 'application/json' } },
        2000
      );
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data && (data.ok === true || data.status === 'ok')) {
          lastVersion = normalizeVersion(data.version || '');
          if (lastVersion === target) {
            return { verified: true, version: lastVersion };
          }
        }
      }
    } catch {
      // Child process is still restarting; keep polling until deadline.
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(250, remaining)));
  }
  return { verified: false, version: lastVersion };
}
