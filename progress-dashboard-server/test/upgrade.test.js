import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { buildServerBundle } from '../scripts/build-server-bundle.js';
import { runUpgradeCli } from '../scripts/upgrade-server.js';
import { createApiHandler } from '../src/api.js';
import { loadConfig, PACKAGE_ROOT } from '../src/config.js';
import { bootstrapReleaseSymlink, startLauncher } from '../src/launcher.js';
import {
  createServerBundleTarGz,
  createTarBuffer,
  createTarGzBuffer,
  extractTarGzSafe,
  inspectTarGzBundle,
  readLauncherPid,
  sha256Buffer
} from '../src/upgrade.js';

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function writeMinimalServerTree(rootDir, { version = '0.2.21', serverJsBody = 'console.log("server");\n', publicHtml = '<html>ok</html>' } = {}) {
  fs.mkdirSync(path.join(rootDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'public'), { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, 'package.json'),
    JSON.stringify({ name: 'progress-dashboard-server', version, type: 'module' }, null, 2)
  );
  fs.writeFileSync(path.join(rootDir, 'src', 'server.js'), serverJsBody);
  fs.writeFileSync(path.join(rootDir, 'public', 'index.html'), publicHtml);
  fs.writeFileSync(path.join(rootDir, 'scripts', 'seed-demo.js'), '// seed\n');
}

/**
 * Craft a raw USTAR tar entry bypassing createTarBuffer's path sanitizer so tests can verify
 * extractTarGzSafe / inspectTarGzBundle reject malicious traversal entries.
 */
function buildRawUnsafeTarGz(rawName, { typeflag = '0', linkname = '', content = 'bad' } = {}) {
  const header = Buffer.alloc(512, 0);
  const data = typeflag === '0' ? Buffer.from(content) : Buffer.alloc(0);
  header.write(rawName, 0, Math.min(100, rawName.length), 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, 'ascii');
  if (linkname) {
    header.write(linkname, 157, Math.min(100, linkname.length), 'utf8');
  }
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let chk = 0;
  for (let i = 0; i < 512; i += 1) chk += header[i];
  header.write(chk.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');

  const blocks = [header];
  if (data.length > 0) {
    const rem = data.length % 512;
    blocks.push(rem === 0 ? data : Buffer.concat([data, Buffer.alloc(512 - rem, 0)]));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function createMockRepo({ onBackup } = {}) {
  const usersByToken = {
    mr_pat_super: {
      id: 1,
      username: 'root',
      display_name: 'Super',
      role: 'super_admin',
      enterprise_id: null,
      department_id: null
    },
    mr_pat_org: {
      id: 2,
      username: 'org_admin',
      display_name: 'Org Admin',
      role: 'org_admin',
      enterprise_id: 'ent-1',
      department_id: null
    },
    mr_pat_emp: {
      id: 3,
      username: 'emp',
      display_name: 'Employee',
      role: 'employee',
      enterprise_id: 'ent-1',
      department_id: 'dept-1'
    }
  };

  return {
    getEventCount: () => 42,
    ensureDefaultAdmin: () => ({ created: false, username: 'admin' }),
    resolveUserScope: () => ({ role: 'super_admin', empty: false }),
    getUserByApiToken: (token) => usersByToken[token] || null,
    getSessionByToken: (token) => (token === 'sess_super' ? usersByToken.mr_pat_super : null),
    backupTo(destPath) {
      if (typeof onBackup === 'function') {
        onBackup(destPath);
      }
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const payload = Buffer.from(`SQLite-hot-backup:${new Date().toISOString()}`);
      fs.writeFileSync(destPath, payload);
      return { path: destPath, size: payload.length };
    }
  };
}

test('Pure-JS tar.gz bundle creation, long paths, internal symlink, and traversal rejection', () => {
  const tmp = createTempDir('af-tar-test-');
  try {
    const srcRoot = path.join(tmp, 'src-tree');
    writeMinimalServerTree(srcRoot, { version: '0.2.22', publicHtml: '<h1>v0.2.22</h1>' });

    const deepRelDir = 'src/' + 'nested_dir_segment_'.repeat(6) + 'leaf';
    fs.mkdirSync(path.join(srcRoot, deepRelDir), { recursive: true });
    fs.writeFileSync(path.join(srcRoot, deepRelDir, 'module.js'), 'export const x = 42;\n');

    const { bundleMeta, tarGzBuffer } = createServerBundleTarGz({
      rootDir: srcRoot,
      version: '0.2.22',
      releaseNotes: 'Test notes',
      minNodeVersion: '18.0.0'
    });
    assert.equal(bundleMeta.version, '0.2.22');

    const inspected = inspectTarGzBundle(tarGzBuffer);
    assert.equal(inspected.version, '0.2.22');
    assert.equal(inspected.hasPackageJson, true);
    assert.equal(inspected.hasServerJs, true);
    assert.equal(inspected.minNodeVersion, '18.0.0');

    const extractDir = path.join(tmp, 'extracted');
    const res = extractTarGzSafe(tarGzBuffer, extractDir);
    assert.ok(res.fileCount >= 5);
    assert.equal(
      fs.readFileSync(path.join(extractDir, deepRelDir, 'module.js'), 'utf8'),
      'export const x = 42;\n'
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(extractDir, 'server-bundle.json'), 'utf8')).version,
      '0.2.22'
    );

    // Safe internal symlink succeeds
    const safeSymTar = createTarGzBuffer([
      { name: 'package.json', data: Buffer.from('{"version":"0.2.22"}') },
      { name: 'src/server.js', data: Buffer.from('console.log(1);') },
      { name: 'src/alias.js', type: 'symlink', linkname: './server.js' }
    ]);
    const safeSymDir = path.join(tmp, 'safe-sym');
    extractTarGzSafe(safeSymTar, safeSymDir);
    assert.equal(fs.lstatSync(path.join(safeSymDir, 'src', 'alias.js')).isSymbolicLink(), true);

    // Traversal, absolute paths, backslash, escaping symlinks, and corrupt checksum must be rejected
    assert.throws(
      () => extractTarGzSafe(buildRawUnsafeTarGz('../evil.txt'), path.join(tmp, 'bad1')),
      /Unsafe tar entry path/
    );
    assert.equal(fs.existsSync(path.join(tmp, 'evil.txt')), false);

    assert.throws(
      () => extractTarGzSafe(buildRawUnsafeTarGz('/etc/passwd'), path.join(tmp, 'bad2')),
      /Absolute tar entry path/
    );
    assert.throws(
      () => extractTarGzSafe(buildRawUnsafeTarGz('src\\evil.js'), path.join(tmp, 'bad3')),
      /backslash/
    );
    assert.throws(
      () =>
        extractTarGzSafe(
          buildRawUnsafeTarGz('src/escape', { typeflag: '2', linkname: '../../outside' }),
          path.join(tmp, 'bad4')
        ),
      /escapes extraction root/
    );
    assert.throws(
      () =>
        extractTarGzSafe(
          buildRawUnsafeTarGz('src/abs-sym', { typeflag: '2', linkname: '/etc/passwd' }),
          path.join(tmp, 'bad5')
        ),
      /Unsafe link target/
    );

    // Corrupt tar checksum
    const goodTar = createTarBuffer([{ name: 'a.txt', data: Buffer.from('hello') }]);
    goodTar[10] ^= 0xff;
    assert.throws(() => extractTarGzSafe(zlib.gzipSync(goodTar), path.join(tmp, 'bad6')), /checksum/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Contract D: RBAC gating, upstream manifest/bundle, online apply + backup + downloads sync + rollback + upload', async () => {
  const tmp = createTempDir('af-upgrade-api-');
  const upstreamRoot = path.join(tmp, 'upstream-src');
  const upstreamDownloads = path.join(tmp, 'upstream-downloads');
  const targetRoot = path.join(tmp, 'target-src');
  const targetData = path.join(tmp, 'target-data');
  const targetDownloads = path.join(tmp, 'target-downloads');
  const targetPublic = path.join(targetRoot, 'public');

  writeMinimalServerTree(upstreamRoot, {
    version: '0.2.22',
    serverJsBody: 'console.log("v0.2.22");\n',
    publicHtml: '<html>v0.2.22</html>'
  });
  writeMinimalServerTree(targetRoot, {
    version: '0.2.21',
    serverJsBody: 'console.log("v0.2.21");\n',
    publicHtml: '<html>v0.2.21</html>'
  });
  fs.mkdirSync(upstreamDownloads, { recursive: true });
  fs.mkdirSync(targetData, { recursive: true });
  fs.mkdirSync(targetDownloads, { recursive: true });

  // Populate upstream client binaries, patcher helper, and patches
  const winBytes = Buffer.from('win-v0.2.22-bin');
  const patcherBytes = Buffer.from('patcher-v0.2.22-bin');
  const patchBytes = Buffer.from('AFD1-win-0.2.21-to-0.2.22');
  fs.writeFileSync(path.join(upstreamDownloads, 'AgentFlow-windows-amd64.exe'), winBytes);
  fs.writeFileSync(path.join(upstreamDownloads, 'agent-flow-patch.exe'), patcherBytes);
  fs.mkdirSync(path.join(upstreamDownloads, 'patches'), { recursive: true });
  fs.writeFileSync(path.join(upstreamDownloads, 'patches', 'windows-amd64-0.2.21-to-0.2.22.afpatch'), patchBytes);
  fs.writeFileSync(
    path.join(upstreamDownloads, 'patches', 'chain.json'),
    JSON.stringify({
      schema_version: 1,
      patches: {
        'windows-amd64': [
          {
            from_version: '0.2.21',
            to_version: '0.2.22',
            from_sha256: 'a'.repeat(64),
            to_sha256: sha256Hex(winBytes),
            filename: 'windows-amd64-0.2.21-to-0.2.22.afpatch',
            size: patchBytes.length,
            sha256: sha256Hex(patchBytes),
            format: 'afd1',
            created_at: '2026-12-14T00:00:00.000Z'
          }
        ]
      }
    })
  );

  // Build upstream server release bundle into upstreamDownloads/server/
  const built = buildServerBundle({
    rootDir: upstreamRoot,
    outDir: path.join(upstreamDownloads, 'server'),
    version: '0.2.22',
    minNodeVersion: '18.0.0',
    releaseNotes: 'v0.2.22 release notes'
  });
  assert.equal(built.manifest.version, '0.2.22');
  assert.ok(fs.existsSync(built.bundlePath));
  assert.ok(fs.existsSync(built.manifestPath));

  const upstreamConfig = loadConfig({
    port: 0,
    host: '127.0.0.1',
    version: '0.2.22',
    dbPath: ':memory:',
    authEnabled: false,
    packageRoot: upstreamRoot,
    publicDir: path.join(upstreamRoot, 'public'),
    downloadsDir: upstreamDownloads
  });
  const upstreamServer = http.createServer(
    createApiHandler({ config: upstreamConfig, repo: createMockRepo() })
  );
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${upstreamServer.address().port}`;

  const backupCalls = [];
  const restartCalls = [];
  const targetDbPath = path.join(targetData, 'model-reporter.db');
  const targetReleasesDir = path.join(targetData, 'releases');
  const targetBackupsDir = path.join(targetData, 'backups');

  const targetConfig = loadConfig({
    port: 0,
    host: '127.0.0.1',
    version: '0.2.21',
    dbPath: targetDbPath,
    serverReleasesDir: targetReleasesDir,
    serverBackupsDir: targetBackupsDir,
    upgradeSourceUrl: upstreamUrl,
    launcherManaged: true,
    nodeVersion: '22.11.0',
    packageRoot: targetRoot,
    publicDir: targetPublic,
    downloadsDir: targetDownloads,
    authEnabled: true,
    adminApiKey: 'super-admin-key',
    onUpgradeRestart: (info) => restartCalls.push(info)
  });

  const targetRepo = createMockRepo({
    onBackup: (dest) => backupCalls.push(dest)
  });
  const targetServer = http.createServer(
    createApiHandler({ config: targetConfig, repo: targetRepo })
  );
  await new Promise((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  const targetUrl = `http://127.0.0.1:${targetServer.address().port}`;

  try {
    // 1. Upstream public publishing endpoints + path traversal protection
    const upManifestRes = await fetch(`${upstreamUrl}/api/server-release/manifest.json`);
    assert.equal(upManifestRes.status, 200);
    const upManifest = await upManifestRes.json();
    assert.equal(upManifest.version, '0.2.22');
    assert.equal(upManifest.bundle_filename, 'agentflow-server-v0.2.22.tar.gz');
    assert.equal(upManifest.bundle_url, '/api/server-release/bundle/agentflow-server-v0.2.22.tar.gz');
    assert.equal(upManifest.bundle_size, built.manifest.bundle_size);
    assert.equal(upManifest.bundle_sha256, built.manifest.bundle_sha256);
    assert.equal(upManifest.requires_container_rebuild, false);

    const upBundleHead = await fetch(`${upstreamUrl}${upManifest.bundle_url}`, { method: 'HEAD' });
    assert.equal(upBundleHead.status, 200);
    assert.equal(Number(upBundleHead.headers.get('content-length')), built.manifest.bundle_size);

    const upBadBundle = await fetch(`${upstreamUrl}/api/server-release/bundle/..%2F..%2Fpackage.json`);
    assert.equal(upBadBundle.status, 403);
    const upMissingBundle = await fetch(`${upstreamUrl}/api/server-release/bundle/missing.tar.gz`);
    assert.equal(upMissingBundle.status, 404);

    // 2. RBAC enforcement on all /api/admin/upgrade/* endpoints
    const endpoints = [
      ['GET', '/api/admin/upgrade/status'],
      ['GET', '/api/admin/upgrade/check'],
      ['POST', '/api/admin/upgrade/apply'],
      ['POST', '/api/admin/upgrade/upload'],
      ['POST', '/api/admin/upgrade/rollback']
    ];
    for (const [method, ep] of endpoints) {
      const unauth = await fetch(`${targetUrl}${ep}`, { method });
      assert.equal(unauth.status, 401, `${method} ${ep} unauth should be 401`);

      const orgRes = await fetch(`${targetUrl}${ep}`, {
        method,
        headers: { Authorization: 'Bearer mr_pat_org' }
      });
      assert.equal(orgRes.status, 403, `${method} ${ep} org_admin should be 403`);

      const empRes = await fetch(`${targetUrl}${ep}`, {
        method,
        headers: { Authorization: 'Bearer mr_pat_emp' }
      });
      assert.equal(empRes.status, 403, `${method} ${ep} employee should be 403`);
    }

    const superHeaders = { Authorization: 'Bearer super-admin-key' };

    // 3. Status before upgrade
    const stRes1 = await fetch(`${targetUrl}/api/admin/upgrade/status`, { headers: superHeaders });
    assert.equal(stRes1.status, 200);
    const stBody1 = await stRes1.json();
    assert.equal(stBody1.ok, true);
    assert.equal(stBody1.status.current_version, '0.2.21');
    assert.equal(stBody1.status.can_self_upgrade, true);
    assert.equal(stBody1.status.downloads_writable, true);
    assert.equal(stBody1.status.releases_dir, targetReleasesDir);
    assert.equal(stBody1.status.upgrade_source_url, upstreamUrl);
    assert.deepEqual(stBody1.status.backups, []);

    // 4. Check remote update (also verify session cookie auth works for super_admin)
    const chkRes = await fetch(`${targetUrl}/api/admin/upgrade/check`, {
      headers: { Cookie: 'mr_session=sess_super' }
    });
    assert.equal(chkRes.status, 200);
    const chkBody = await chkRes.json();
    assert.equal(chkBody.ok, true);
    assert.equal(chkBody.check.has_update, true);
    assert.equal(chkBody.check.current_version, '0.2.21');
    assert.equal(chkBody.check.remote_version, '0.2.22');
    assert.equal(chkBody.check.release_notes, 'v0.2.22 release notes');

    // 5. Online apply + SQLite hot backup + symlink switch + downloads sync
    const applyRes = await fetch(`${targetUrl}/api/admin/upgrade/apply`, {
      method: 'POST',
      headers: { ...superHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sync_downloads: true })
    });
    assert.equal(applyRes.status, 200);
    const applyBody = await applyRes.json();
    assert.equal(applyBody.ok, true);
    assert.equal(applyBody.result.upgraded, true);
    assert.equal(applyBody.result.from_version, '0.2.21');
    assert.equal(applyBody.result.to_version, '0.2.22');
    assert.equal(applyBody.result.downloads_synced, true);
    assert.equal(applyBody.result.restarting, true);
    assert.equal(backupCalls.length, 1);
    assert.equal(applyBody.result.backup_path, backupCalls[0]);
    assert.equal(fs.existsSync(applyBody.result.backup_path), true);

    // Wait briefly for restart callback triggered on res.finish
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(restartCalls.length, 1);
    assert.equal(restartCalls[0].exitCode, 75);

    // Verify symlinks & synced downloads
    const currentLink = path.join(targetReleasesDir, 'current');
    const previousLink = path.join(targetReleasesDir, 'previous');
    assert.equal(
      fs.realpathSync(currentLink),
      fs.realpathSync(applyBody.result.release_dir)
    );
    assert.equal(fs.realpathSync(previousLink), fs.realpathSync(targetRoot));
    assert.deepEqual(
      fs.readFileSync(path.join(targetDownloads, 'AgentFlow-windows-amd64.exe')),
      winBytes
    );
    assert.deepEqual(
      fs.readFileSync(path.join(targetDownloads, 'agent-flow-patch.exe')),
      patcherBytes
    );
    assert.deepEqual(
      fs.readFileSync(path.join(targetDownloads, 'patches', 'windows-amd64-0.2.21-to-0.2.22.afpatch')),
      patchBytes
    );
    assert.equal(fs.existsSync(path.join(targetDownloads, 'patches', 'chain.json')), true);

    // Status now reflects backup and last_upgrade
    const stRes2 = await fetch(`${targetUrl}/api/admin/upgrade/status`, { headers: superHeaders });
    const stBody2 = await stRes2.json();
    assert.equal(stBody2.status.backups.length, 1);
    assert.equal(stBody2.status.can_rollback, true);
    assert.equal(stBody2.status.last_upgrade.to_version, '0.2.22');

    // 6. Rollback
    const rbRes = await fetch(`${targetUrl}/api/admin/upgrade/rollback`, {
      method: 'POST',
      headers: superHeaders
    });
    assert.equal(rbRes.status, 200);
    const rbBody = await rbRes.json();
    assert.equal(rbBody.ok, true);
    assert.equal(rbBody.result.rolled_back, true);
    assert.equal(fs.realpathSync(currentLink), fs.realpathSync(targetRoot));
    assert.equal(rbBody.result.restarting, true);

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(restartCalls.length, 2);

    // 7. Offline upload (SHA mismatch rejected, valid upload applied, min_node_version rejected)
    const v23Root = path.join(tmp, 'v23-src');
    writeMinimalServerTree(v23Root, { version: '0.2.23', publicHtml: '<html>v0.2.23</html>' });
    const { tarGzBuffer: v23Buf } = createServerBundleTarGz({
      rootDir: v23Root,
      version: '0.2.23',
      minNodeVersion: '22.0.0'
    });
    const v23Sha = sha256Hex(v23Buf);

    const badShaRes = await fetch(`${targetUrl}/api/admin/upgrade/upload`, {
      method: 'POST',
      headers: {
        ...superHeaders,
        'Content-Type': 'application/gzip',
        'X-Expected-SHA256': '0'.repeat(64)
      },
      body: v23Buf
    });
    assert.equal(badShaRes.status, 400);
    assert.equal(fs.realpathSync(currentLink), fs.realpathSync(targetRoot));

    const badCtRes = await fetch(`${targetUrl}/api/admin/upgrade/upload`, {
      method: 'POST',
      headers: { ...superHeaders, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(badCtRes.status, 415);

    const uploadOkRes = await fetch(`${targetUrl}/api/admin/upgrade/upload`, {
      method: 'POST',
      headers: {
        ...superHeaders,
        'Content-Type': 'application/gzip',
        'X-Expected-SHA256': v23Sha
      },
      body: v23Buf
    });
    assert.equal(uploadOkRes.status, 200);
    const uploadOkBody = await uploadOkRes.json();
    assert.equal(uploadOkBody.ok, true);
    assert.equal(uploadOkBody.result.upgraded, true);
    assert.equal(uploadOkBody.result.to_version, '0.2.23');
    assert.equal(backupCalls.length, 2);
    assert.equal(
      fs.realpathSync(currentLink),
      fs.realpathSync(uploadOkBody.result.release_dir)
    );

    // Node version compatibility rejection
    const v99Root = path.join(tmp, 'v99-src');
    writeMinimalServerTree(v99Root, { version: '0.99.0' });
    const { tarGzBuffer: v99Buf } = createServerBundleTarGz({
      rootDir: v99Root,
      version: '0.99.0',
      minNodeVersion: '99.0.0'
    });
    const nodeRejectRes = await fetch(`${targetUrl}/api/admin/upgrade/upload`, {
      method: 'POST',
      headers: { ...superHeaders, 'Content-Type': 'application/octet-stream' },
      body: v99Buf
    });
    assert.equal(nodeRejectRes.status, 400);
    const nodeRejectBody = await nodeRejectRes.json();
    assert.match(nodeRejectBody.error, /99\.0\.0/);

    // requires_container_rebuild in docker mode returns 409
    const dockerConfig = loadConfig({
      port: 0,
      host: '127.0.0.1',
      version: '0.2.21',
      dbPath: targetDbPath,
      serverReleasesDir: targetReleasesDir,
      serverBackupsDir: targetBackupsDir,
      deploymentMode: 'docker',
      nodeVersion: '22.11.0',
      packageRoot: targetRoot,
      publicDir: targetPublic,
      downloadsDir: targetDownloads,
      authEnabled: false
    });
    const dockerServer = http.createServer(
      createApiHandler({ config: dockerConfig, repo: createMockRepo() })
    );
    await new Promise((resolve) => dockerServer.listen(0, '127.0.0.1', resolve));
    const dockerUrl = `http://127.0.0.1:${dockerServer.address().port}`;
    try {
      const { tarGzBuffer: rebuildBuf } = createServerBundleTarGz({
        rootDir: v23Root,
        version: '0.2.25',
        minNodeVersion: '22.0.0',
        requiresContainerRebuild: true
      });
      const rebuildRes = await fetch(`${dockerUrl}/api/admin/upgrade/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/gzip' },
        body: rebuildBuf
      });
      assert.equal(rebuildRes.status, 409);
    } finally {
      dockerServer.closeAllConnections?.();
      await new Promise((resolve) => dockerServer.close(resolve));
    }

    // Already at same version returns upgraded: false without restarting
    const sameVerConfig = loadConfig({
      port: 0,
      host: '127.0.0.1',
      version: '0.2.22',
      dbPath: targetDbPath,
      serverReleasesDir: targetReleasesDir,
      upgradeSourceUrl: upstreamUrl,
      nodeVersion: '22.11.0',
      packageRoot: targetRoot,
      publicDir: targetPublic,
      downloadsDir: targetDownloads,
      authEnabled: false
    });
    const sameVerServer = http.createServer(
      createApiHandler({ config: sameVerConfig, repo: createMockRepo() })
    );
    await new Promise((resolve) => sameVerServer.listen(0, '127.0.0.1', resolve));
    const sameVerUrl = `http://127.0.0.1:${sameVerServer.address().port}`;
    try {
      const noOpRes = await fetch(`${sameVerUrl}/api/admin/upgrade/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sync_downloads: false })
      });
      assert.equal(noOpRes.status, 200);
      const noOpBody = await noOpRes.json();
      assert.equal(noOpBody.ok, true);
      assert.equal(noOpBody.result.upgraded, false);
      assert.equal(noOpBody.result.restarting, false);
    } finally {
      sameVerServer.closeAllConnections?.();
      await new Promise((resolve) => sameVerServer.close(resolve));
    }

    // Backup failure must abort before modifying symlinks
    const beforeFailTarget = fs.realpathSync(currentLink);
    const failBackupRepo = createMockRepo({
      onBackup: () => {
        throw new Error('simulated disk full');
      }
    });
    const failConfig = loadConfig({
      port: 0,
      host: '127.0.0.1',
      version: '0.2.21',
      dbPath: targetDbPath,
      serverReleasesDir: targetReleasesDir,
      serverBackupsDir: targetBackupsDir,
      nodeVersion: '22.11.0',
      packageRoot: targetRoot,
      publicDir: targetPublic,
      downloadsDir: targetDownloads,
      authEnabled: false
    });
    const failServer = http.createServer(
      createApiHandler({ config: failConfig, repo: failBackupRepo })
    );
    await new Promise((resolve) => failServer.listen(0, '127.0.0.1', resolve));
    const failUrl = `http://127.0.0.1:${failServer.address().port}`;
    try {
      const failUpload = await fetch(`${failUrl}/api/admin/upgrade/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/gzip' },
        body: v23Buf
      });
      assert.equal(failUpload.status, 500);
      assert.equal(fs.realpathSync(currentLink), beforeFailTarget);
    } finally {
      failServer.closeAllConnections?.();
      await new Promise((resolve) => failServer.close(resolve));
    }

    // CLI tool check, status, apply & rollback
    const cliStatus = await runUpgradeCli(['status'], {
      version: '0.2.23',
      dbPath: targetDbPath,
      serverReleasesDir: targetReleasesDir,
      serverBackupsDir: targetBackupsDir,
      downloadsDir: targetDownloads,
      packageRoot: targetRoot,
      upgradeSourceUrl: upstreamUrl
    });
    assert.equal(cliStatus.backups.length, 2);

    const cliCheck = await runUpgradeCli(['check', '--source', upstreamUrl], {
      version: '0.2.21',
      dbPath: targetDbPath,
      serverReleasesDir: targetReleasesDir,
      downloadsDir: targetDownloads,
      packageRoot: targetRoot
    });
    assert.equal(cliCheck.has_update, true);
    assert.equal(cliCheck.remote_version, '0.2.22');

    const cliApply = await runUpgradeCli(['apply', '--source', upstreamUrl, '--no-sync-downloads'], {
      version: '0.2.21',
      nodeVersion: '22.11.0',
      dbPath: ':memory:',
      serverReleasesDir: targetReleasesDir,
      downloadsDir: targetDownloads,
      packageRoot: targetRoot
    });
    assert.equal(cliApply.upgraded, true);
    assert.equal(cliApply.to_version, '0.2.22');

    const cliRollback = await runUpgradeCli(['rollback'], {
      version: '0.2.22',
      dbPath: ':memory:',
      serverReleasesDir: targetReleasesDir,
      downloadsDir: targetDownloads,
      packageRoot: targetRoot
    });
    assert.equal(cliRollback.rolled_back, true);
    assert.equal(cliRollback.to_version, '0.2.23');
  } finally {
    targetServer.closeAllConnections?.();
    upstreamServer.closeAllConnections?.();
    await new Promise((resolve) => targetServer.close(resolve));
    await new Promise((resolve) => upstreamServer.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('launcher.js bootstraps current symlink, handles exit 75 upgrade, and auto-rolls back when v2 fails /api/health', async () => {
  const tmp = createTempDir('af-launcher-test-');
  const port = await getFreePort();
  const appRoot = path.join(tmp, 'v1');
  const v2BadHealthDir = path.join(tmp, 'v2-bad-health');
  const v3BadCrashDir = path.join(tmp, 'v3-bad-crash');
  const v4GoodDir = path.join(tmp, 'v4-good');
  const releasesDir = path.join(tmp, 'data', 'releases');

  const makeChildServerScript = ({ version, mode }) => `
import http from 'node:http';
const port = Number(process.env.PORT);
const host = process.env.HOST || '127.0.0.1';
if (${JSON.stringify(mode)} === 'crash') {
  process.exit(1);
}
const srv = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    if (${JSON.stringify(mode)} === 'unhealthy') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, version: ${JSON.stringify(version)} }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, status: 'ok', version: ${JSON.stringify(version)} }));
    return;
  }
  if (req.url === '/__restart75' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ restarting: true }));
    res.once('finish', () => setTimeout(() => process.exit(75), 30));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, host);
`;

  writeMinimalServerTree(appRoot, {
    version: '0.2.21',
    serverJsBody: makeChildServerScript({ version: '0.2.21', mode: 'healthy' })
  });
  writeMinimalServerTree(v2BadHealthDir, {
    version: '0.2.22',
    serverJsBody: makeChildServerScript({ version: '0.2.22', mode: 'unhealthy' })
  });
  writeMinimalServerTree(v3BadCrashDir, {
    version: '0.2.23',
    serverJsBody: makeChildServerScript({ version: '0.2.23', mode: 'crash' })
  });
  writeMinimalServerTree(v4GoodDir, {
    version: '0.2.24',
    serverJsBody: makeChildServerScript({ version: '0.2.24', mode: 'healthy' })
  });

  const rollbacks = [];
  const healthyEvents = [];

  const launcher = await startLauncher({
    appRoot,
    releasesDir,
    port,
    host: '127.0.0.1',
    dbPath: path.join(tmp, 'data', 'model-reporter.db'),
    downloadsDir: path.join(tmp, 'downloads'),
    healthTimeoutMs: 1200,
    healthIntervalMs: 100,
    stdio: 'ignore',
    installSignalHandlers: false,
    onRollback: (ev) => rollbacks.push(ev),
    onHealthy: (ev) => healthyEvents.push(ev)
  });

  async function waitForHealthVersion(expectedVersion, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (res.ok) {
          const data = await res.json();
          if (data.version === expectedVersion) return data;
        }
      } catch {
        // Retry until child listens
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Timed out waiting for health version ${expectedVersion}`);
  }

  try {
    // 1. v1 healthy & current symlink bootstrapped
    const h1 = await waitForHealthVersion('0.2.21');
    assert.equal(h1.version, '0.2.21');
    assert.equal(
      fs.realpathSync(path.join(releasesDir, 'current')),
      fs.realpathSync(appRoot)
    );

    // 2. Switch symlinks to unhealthy v2 and trigger exit 75 -> launcher must kill v2 & rollback to v1
    fs.symlinkSync(appRoot, path.join(releasesDir, 'previous'));
    fs.unlinkSync(path.join(releasesDir, 'current'));
    fs.symlinkSync(v2BadHealthDir, path.join(releasesDir, 'current'));

    const trig1 = await fetch(`http://127.0.0.1:${port}/__restart75`, { method: 'POST' });
    assert.equal(trig1.status, 200);

    // Wait for rollback event + v1 recovery
    const rbDeadline = Date.now() + 6000;
    while (rollbacks.length < 1 && Date.now() < rbDeadline) {
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(rollbacks.length, 1);
    assert.equal(rollbacks[0].toVersion, '0.2.21');
    const hAfterRb1 = await waitForHealthVersion('0.2.21');
    assert.equal(hAfterRb1.version, '0.2.21');
    assert.equal(
      fs.realpathSync(path.join(releasesDir, 'current')),
      fs.realpathSync(appRoot)
    );

    // 3. Switch symlinks to crashing v3 and trigger exit 75 -> instant auto-rollback to v1
    fs.rmSync(path.join(releasesDir, 'previous'), { force: true });
    fs.symlinkSync(appRoot, path.join(releasesDir, 'previous'));
    fs.unlinkSync(path.join(releasesDir, 'current'));
    fs.symlinkSync(v3BadCrashDir, path.join(releasesDir, 'current'));

    const trig2 = await fetch(`http://127.0.0.1:${port}/__restart75`, { method: 'POST' });
    assert.equal(trig2.status, 200);

    const rb2Deadline = Date.now() + 5000;
    while (rollbacks.length < 2 && Date.now() < rb2Deadline) {
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(rollbacks.length, 2);
    const hAfterRb2 = await waitForHealthVersion('0.2.21');
    assert.equal(hAfterRb2.version, '0.2.21');

    // 4. Switch symlinks to healthy v4 and trigger exit 75 -> stays on v4
    fs.rmSync(path.join(releasesDir, 'previous'), { force: true });
    fs.symlinkSync(appRoot, path.join(releasesDir, 'previous'));
    fs.unlinkSync(path.join(releasesDir, 'current'));
    fs.symlinkSync(v4GoodDir, path.join(releasesDir, 'current'));

    const trig3 = await fetch(`http://127.0.0.1:${port}/__restart75`, { method: 'POST' });
    assert.equal(trig3.status, 200);

    const h4 = await waitForHealthVersion('0.2.24');
    assert.equal(h4.version, '0.2.24');
    assert.equal(
      fs.realpathSync(path.join(releasesDir, 'current')),
      fs.realpathSync(v4GoodDir)
    );
    const healthyDeadline = Date.now() + 3000;
    while (healthyEvents.length < 1 && Date.now() < healthyDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(healthyEvents.length, 1);
    assert.equal(healthyEvents[0].version, '0.2.24');

    // 5. launcher.reload() (SIGHUP equivalent) switches back to v1 cleanly
    fs.unlinkSync(path.join(releasesDir, 'current'));
    fs.symlinkSync(appRoot, path.join(releasesDir, 'current'));
    launcher.reload();
    const hReload = await waitForHealthVersion('0.2.21');
    assert.equal(hReload.version, '0.2.21');
  } finally {
    await launcher.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('build-server-bundle.js packages real progress-dashboard-server tree and bootstrapReleaseSymlink handles container image upgrade', () => {
  const tmp = createTempDir('af-real-bundle-');
  try {
    const outDir = path.join(tmp, 'out');
    const res = buildServerBundle({
      rootDir: PACKAGE_ROOT,
      outDir
    });
    assert.equal(res.manifest.version, '0.2.32');
    assert.equal(res.manifest.min_node_version, '22.0.0');
    assert.ok(fs.existsSync(res.bundlePath));
    assert.ok(fs.existsSync(res.manifestPath));

    const extractDir = path.join(tmp, 'extracted');
    extractTarGzSafe(fs.readFileSync(res.bundlePath), extractDir);
    assert.ok(fs.existsSync(path.join(extractDir, 'package.json')));
    assert.ok(fs.existsSync(path.join(extractDir, 'src', 'launcher.js')));
    assert.ok(fs.existsSync(path.join(extractDir, 'src', 'upgrade.js')));
    assert.ok(fs.existsSync(path.join(extractDir, 'src', 'api.js')));
    assert.ok(fs.existsSync(path.join(extractDir, 'scripts', 'upgrade-server.js')));
    assert.ok(fs.existsSync(path.join(extractDir, 'server-bundle.json')));
    assert.equal(fs.existsSync(path.join(extractDir, 'downloads')), false);

    // bootstrapReleaseSymlink supersedes older hot-upgraded release when appRoot image is newer
    const appRoot = path.join(tmp, 'image-v25');
    const oldHotDir = path.join(tmp, 'hot-v22');
    const relDir = path.join(tmp, 'releases');
    writeMinimalServerTree(appRoot, { version: '0.2.25' });
    writeMinimalServerTree(oldHotDir, { version: '0.2.22' });
    fs.mkdirSync(relDir, { recursive: true });
    fs.symlinkSync(oldHotDir, path.join(relDir, 'current'));

    const boot = bootstrapReleaseSymlink({ appRoot, releasesDir: relDir });
    assert.equal(boot.bootstrapped, true);
    assert.equal(fs.realpathSync(path.join(relDir, 'current')), fs.realpathSync(appRoot));
    assert.equal(fs.realpathSync(path.join(relDir, 'previous')), fs.realpathSync(oldHotDir));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runUpgradeCli (npm run update) upgrades, signals running launcher via SIGHUP, verifies health, and supports rollback', async (t) => {
  if (process.platform === 'win32') {
    t.skip('SIGHUP reload is POSIX-only');
    return;
  }

  const tmp = createTempDir('af-cli-update-e2e-');
  const appRoot = path.join(tmp, 'app-v21');
  const v22Src = path.join(tmp, 'src-v22');
  const releasesDir = path.join(tmp, 'data', 'releases');
  const backupsDir = path.join(tmp, 'data', 'backups');
  const downloadsDir = path.join(tmp, 'downloads');
  const dbPath = path.join(tmp, 'data', 'model-reporter.db');
  const port = await getFreePort();

  const makeMockServer = (ver) => `
import http from 'node:http';
const port = Number(process.env.PORT);
const host = process.env.HOST || '127.0.0.1';
const srv = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, status: 'ok', version: ${JSON.stringify(ver)} }));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, host);
const shutdown = () => {
  srv.closeIdleConnections?.();
  srv.close(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`;

  writeMinimalServerTree(appRoot, { version: '0.2.21', serverJsBody: makeMockServer('0.2.21') });
  writeMinimalServerTree(v22Src, { version: '0.2.22', serverJsBody: makeMockServer('0.2.22') });
  fs.mkdirSync(downloadsDir, { recursive: true });

  const bundle22 = createServerBundleTarGz({
    rootDir: v22Src,
    version: '0.2.22',
    releaseNotes: 'test CLI update'
  });
  const linuxClientBytes = Buffer.from('mock-linux-client-0.2.22');

  const upstream = http.createServer((req, res) => {
    if (req.url === '/api/server-release/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          version: '0.2.22',
          bundle_filename: 'agentflow-server-v0.2.22.tar.gz',
          bundle_url: '/api/server-release/bundle/agentflow-server-v0.2.22.tar.gz',
          bundle_size: bundle22.tarGzBuffer.length,
          bundle_sha256: sha256Buffer(bundle22.tarGzBuffer),
          min_node_version: '22.0.0',
          requires_container_rebuild: false
        })
      );
      return;
    }
    if (req.url === '/api/server-release/bundle/agentflow-server-v0.2.22.tar.gz') {
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
      res.end(bundle22.tarGzBuffer);
      return;
    }
    if (req.url === '/downloads/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          version: '0.2.22',
          binaries: {
            'linux-amd64': {
              filename: 'agent-flow-linux-amd64',
              size: linuxClientBytes.length,
              sha256: sha256Buffer(linuxClientBytes),
              url: '/downloads/agent-flow-linux-amd64'
            }
          }
        })
      );
      return;
    }
    if (req.url === '/downloads/agent-flow-linux-amd64') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(linuxClientBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;

  const launcherChild = spawn(process.execPath, ['--no-warnings', path.join(PACKAGE_ROOT, 'src', 'launcher.js')], {
    cwd: appRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DB_PATH: dbPath,
      ARTIFACTS_DIR: path.join(tmp, 'data', 'artifacts'),
      DOWNLOADS_DIR: downloadsDir,
      SERVER_RELEASES_DIR: releasesDir,
      SERVER_BACKUPS_DIR: backupsDir,
      AGENTFLOW_APP_ROOT: appRoot,
      UPGRADE_HEALTH_TIMEOUT_MS: '5000'
    },
    stdio: 'ignore'
  });

  try {
    const deadline = Date.now() + 8000;
    let initialHealth = null;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (res.ok) {
          initialHealth = await res.json();
          break;
        }
      } catch {
        // Wait for launcher child startup
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(initialHealth && initialHealth.version === '0.2.21');

    const pidInfo = readLauncherPid(releasesDir);
    assert.ok(pidInfo);
    assert.equal(pidInfo.pid, launcherChild.pid);
    assert.equal(pidInfo.health_url, `http://127.0.0.1:${port}/api/health`);

    const cliCfg = {
      dbPath,
      downloadsDir,
      serverReleasesDir: releasesDir,
      serverBackupsDir: backupsDir,
      upgradeHealthTimeoutMs: 5000,
      packageRoot: appRoot
    };

    const upRes = await runUpgradeCli(['apply', '--source', upstreamUrl], cliCfg);
    assert.equal(upRes.upgraded, true);
    assert.equal(upRes.from_version, '0.2.21');
    assert.equal(upRes.to_version, '0.2.22');
    assert.equal(upRes.downloads_synced, true);
    assert.equal(upRes.launcher_reload?.signaled, true);
    assert.equal(upRes.launcher_reload?.pid, launcherChild.pid);
    assert.equal(upRes.reload_verified, true);
    assert.equal(upRes.running_version, '0.2.22');
    assert.equal(
      fs.readFileSync(path.join(downloadsDir, 'agent-flow-linux-amd64'), 'utf8'),
      'mock-linux-client-0.2.22'
    );

    const secondRes = await runUpgradeCli(['apply', '--source', upstreamUrl], cliCfg);
    assert.equal(secondRes.upgraded, false);
    assert.equal(secondRes.from_version, '0.2.22');

    const rbRes = await runUpgradeCli(['rollback'], cliCfg);
    assert.equal(rbRes.rolled_back, true);
    assert.equal(rbRes.from_version, '0.2.22');
    assert.equal(rbRes.to_version, '0.2.21');
    assert.equal(rbRes.launcher_reload?.signaled, true);
    assert.equal(rbRes.reload_verified, true);
    assert.equal(rbRes.running_version, '0.2.21');
  } finally {
    const exitPromise = new Promise((resolve) => {
      if (launcherChild.exitCode !== null || launcherChild.signalCode !== null) {
        resolve();
        return;
      }
      launcherChild.once('exit', resolve);
      try {
        launcherChild.kill('SIGTERM');
      } catch {
        resolve();
      }
      setTimeout(() => {
        if (launcherChild.exitCode === null && launcherChild.signalCode === null) {
          try {
            launcherChild.kill('SIGKILL');
          } catch {}
        }
        resolve();
      }, 3000);
    });
    await exitPromise;
    assert.equal(readLauncherPid(releasesDir), null);
    await new Promise((resolve) => upstream.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
