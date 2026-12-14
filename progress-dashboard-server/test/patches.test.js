import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApiHandler } from '../src/api.js';
import { loadConfig } from '../src/config.js';

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createMinimalRepo() {
  return {
    getEventCount: () => 0,
    resolveUserScope: () => ({ role: 'super_admin', empty: false })
  };
}

async function startMockApiServer(configOverrides = {}) {
  const dir = createTempDir('af-patches-test-');
  const publicDir = path.join(dir, 'public');
  const downloadsDir = configOverrides.downloadsDir || path.join(dir, 'downloads');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.mkdirSync(downloadsDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><html><body>OK</body></html>');

  const config = loadConfig({
    port: 0,
    host: '127.0.0.1',
    dbPath: ':memory:',
    authEnabled: false,
    publicDir,
    downloadsDir,
    ...configOverrides
  });
  const server = http.createServer(createApiHandler({ config, repo: createMinimalRepo() }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}`;

  return {
    dir,
    downloadsDir,
    url,
    async stop() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('GET /downloads/manifest.json keeps strict 3-key binaries and omits patches when chain.json is absent', async () => {
  const srv = await startMockApiServer();
  try {
    fs.writeFileSync(path.join(srv.downloadsDir, 'AgentFlow-macos.dmg'), Buffer.from('dmg-bytes'));
    fs.writeFileSync(path.join(srv.downloadsDir, 'AgentFlow-windows-amd64.exe'), Buffer.from('win-bytes'));
    fs.writeFileSync(path.join(srv.downloadsDir, 'agent-flow-linux-amd64'), Buffer.from('linux-bytes'));

    const res = await fetch(`${srv.url}/downloads/manifest.json`);
    assert.equal(res.status, 200);
    const manifest = await res.json();
    assert.equal(manifest.version, '0.2.25');
    assert.deepEqual(Object.keys(manifest.binaries).sort(), [
      'linux-amd64',
      'macos-dmg',
      'windows-amd64'
    ]);
    assert.equal(manifest.patches, undefined);
  } finally {
    await srv.stop();
  }
});

test('Contract C: /downloads/manifest.json includes helpers and filtered patches from chain.json', async () => {
  const srv = await startMockApiServer();
  try {
    const winBytes = Buffer.from('win-exe-v0.2.21');
    const linuxBytes = Buffer.from('linux-bin-v0.2.21');
    const patcherBytes = Buffer.from('patcher-exe-payload');
    const winPatchBytes = Buffer.from('AFD1-win-patch-payload');
    const linuxPatchBytes = Buffer.from('AFD1-linux-patch-payload');

    fs.writeFileSync(path.join(srv.downloadsDir, 'AgentFlow-macos.dmg'), Buffer.from('mac-dmg'));
    fs.writeFileSync(path.join(srv.downloadsDir, 'AgentFlow-windows-amd64.exe'), winBytes);
    fs.writeFileSync(path.join(srv.downloadsDir, 'agent-flow-linux-amd64'), linuxBytes);
    fs.writeFileSync(path.join(srv.downloadsDir, 'agent-flow-patch.exe'), patcherBytes);

    const patchesDir = path.join(srv.downloadsDir, 'patches');
    fs.mkdirSync(patchesDir, { recursive: true });
    fs.writeFileSync(path.join(patchesDir, 'windows-amd64-0.2.20-to-0.2.21.afpatch'), winPatchBytes);
    fs.writeFileSync(path.join(patchesDir, 'linux-amd64-0.2.20-to-0.2.21.afpatch'), linuxPatchBytes);

    const chainPayload = {
      schema_version: 1,
      patches: {
        'windows-amd64': [
          {
            from_version: '0.2.20',
            to_version: '0.2.21',
            from_sha256: 'a'.repeat(64),
            to_sha256: sha256Hex(winBytes),
            filename: 'windows-amd64-0.2.20-to-0.2.21.afpatch',
            size: winPatchBytes.length,
            sha256: sha256Hex(winPatchBytes),
            format: 'afd1',
            created_at: '2026-12-14T00:00:00.000Z'
          },
          {
            from_version: '0.2.19',
            to_version: '0.2.20',
            from_sha256: 'b'.repeat(64),
            to_sha256: 'a'.repeat(64),
            filename: 'missing-patch.afpatch',
            size: 99,
            sha256: 'c'.repeat(64),
            format: 'afd1',
            created_at: '2026-12-13T00:00:00.000Z'
          },
          {
            from_version: '0.2.18',
            to_version: '0.2.19',
            filename: '../secret.afpatch'
          }
        ],
        'linux-amd64': [
          {
            from_version: '0.2.20',
            to_version: '0.2.21',
            from_sha256: 'd'.repeat(64),
            to_sha256: sha256Hex(linuxBytes),
            filename: 'linux-amd64-0.2.20-to-0.2.21.afpatch'
          }
        ]
      }
    };
    fs.writeFileSync(path.join(patchesDir, 'chain.json'), JSON.stringify(chainPayload, null, 2));

    const res = await fetch(`${srv.url}/downloads/manifest.json`);
    assert.equal(res.status, 200);
    const manifest = await res.json();

    assert.equal(manifest.version, '0.2.25');
    assert.deepEqual(Object.keys(manifest.binaries).sort(), [
      'linux-amd64',
      'macos-dmg',
      'windows-amd64'
    ]);

    assert.ok(manifest.helpers);
    assert.deepEqual(Object.keys(manifest.helpers), ['windows-amd64-patcher']);
    assert.equal(manifest.helpers['windows-amd64-patcher'].filename, 'agent-flow-patch.exe');
    assert.equal(manifest.helpers['windows-amd64-patcher'].size, patcherBytes.length);
    assert.equal(manifest.helpers['windows-amd64-patcher'].sha256, sha256Hex(patcherBytes));
    assert.equal(manifest.helpers['windows-amd64-patcher'].url, '/downloads/agent-flow-patch.exe');

    assert.ok(manifest.patches);
    assert.equal(manifest.patches['windows-amd64'].length, 1);
    assert.equal(
      manifest.patches['windows-amd64'][0].url,
      '/downloads/patches/windows-amd64-0.2.20-to-0.2.21.afpatch'
    );
    assert.equal(manifest.patches['windows-amd64'][0].format, 'afd1');
    assert.equal(manifest.patches['linux-amd64'].length, 1);
    assert.equal(manifest.patches['linux-amd64'][0].size, linuxPatchBytes.length);
    assert.equal(manifest.patches['linux-amd64'][0].sha256, sha256Hex(linuxPatchBytes));
    assert.equal(
      manifest.patches['linux-amd64'][0].url,
      '/downloads/patches/linux-amd64-0.2.20-to-0.2.21.afpatch'
    );
  } finally {
    await srv.stop();
  }
});

test('Contract C: GET/HEAD /downloads/patches/:filename serves raw bytes and guards traversal', async () => {
  const srv = await startMockApiServer();
  try {
    const patchesDir = path.join(srv.downloadsDir, 'patches');
    fs.mkdirSync(patchesDir, { recursive: true });
    const patchBytes = Buffer.from('AFD1-raw-binary-content-\x00\x01\xff'.repeat(100));
    fs.writeFileSync(path.join(patchesDir, 'windows-amd64-0.2.20-to-0.2.21.afpatch'), patchBytes);

    const outsideFile = path.join(srv.dir, 'outside-secret.txt');
    fs.writeFileSync(outsideFile, 'secret-content');
    fs.symlinkSync(outsideFile, path.join(patchesDir, 'escape-symlink.afpatch'));

    const dlRes = await fetch(
      `${srv.url}/downloads/patches/windows-amd64-0.2.20-to-0.2.21.afpatch`,
      { headers: { 'Accept-Encoding': 'gzip' } }
    );
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('content-encoding'), null);
    assert.equal(Number(dlRes.headers.get('content-length')), patchBytes.length);
    assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), patchBytes);

    const headRes = await fetch(
      `${srv.url}/downloads/patches/windows-amd64-0.2.20-to-0.2.21.afpatch`,
      { method: 'HEAD' }
    );
    assert.equal(headRes.status, 200);
    assert.equal(Number(headRes.headers.get('content-length')), patchBytes.length);

    const missingRes = await fetch(`${srv.url}/downloads/patches/not-found.afpatch`);
    assert.equal(missingRes.status, 404);

    for (const badPath of [
      '/downloads/patches/..%2Fpackage.json',
      '/downloads/patches/%2e%2e',
      '/downloads/patches/sub/file.afpatch',
      '/downloads/patches/',
      '/downloads/patches/escape-symlink.afpatch'
    ]) {
      const badRes = await fetch(`${srv.url}${badPath}`);
      assert.equal(badRes.status, 403, `Expected 403 for ${badPath}, got ${badRes.status}`);
    }

    // Ensure /downloads/:filename still returns raw uncompressed bytes
    const rawBin = Buffer.from('raw-binary-bytes-'.repeat(100));
    fs.writeFileSync(path.join(srv.downloadsDir, 'agent-flow-linux-amd64'), rawBin);
    const rawRes = await fetch(`${srv.url}/downloads/agent-flow-linux-amd64`, {
      headers: { 'Accept-Encoding': 'gzip' }
    });
    assert.equal(rawRes.status, 200);
    assert.equal(rawRes.headers.get('content-encoding'), null);
    assert.deepEqual(Buffer.from(await rawRes.arrayBuffer()), rawBin);
  } finally {
    await srv.stop();
  }
});
