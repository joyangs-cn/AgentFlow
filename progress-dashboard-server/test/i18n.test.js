import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  normalizeLangTag,
  parseAcceptLanguage,
  resolveRequestLang
} from '../src/i18n.js';
import { startServer } from '../src/server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(SERVER_ROOT, 'public');

const HAS_CJK = /[\u4e00-\u9fff]/;

test('i18n helpers: normalizeLangTag, parseAcceptLanguage, resolveRequestLang precedence', () => {
  assert.equal(normalizeLangTag('zh'), 'zh-CN');
  assert.equal(normalizeLangTag('zh_Hans_CN'), 'zh-CN');
  assert.equal(normalizeLangTag('zh-TW'), 'zh-CN');
  assert.equal(normalizeLangTag('en'), 'en');
  assert.equal(normalizeLangTag('en_US'), 'en');
  assert.equal(normalizeLangTag('en-GB'), 'en');
  assert.equal(normalizeLangTag('fr-FR'), '');
  assert.equal(normalizeLangTag(''), '');

  assert.equal(parseAcceptLanguage(''), 'zh-CN');
  assert.equal(parseAcceptLanguage('*'), 'zh-CN');
  assert.equal(parseAcceptLanguage('fr-FR, en-US;q=0.8, zh-CN;q=0.5'), 'en');
  assert.equal(parseAcceptLanguage('zh-CN,en-US;q=0.9'), 'zh-CN');
  assert.equal(parseAcceptLanguage('en;q=0.7, zh;q=0.9'), 'zh-CN');
  assert.equal(parseAcceptLanguage('ja-JP;q=0.9'), 'en');

  assert.equal(
    resolveRequestLang(
      { headers: { 'x-agentflow-lang': 'zh-CN', 'accept-language': 'zh-CN' } },
      new URL('https://example.com/api/test?lang=en')
    ),
    'en'
  );
  assert.equal(
    resolveRequestLang(
      { headers: { 'x-agentflow-lang': 'en', 'accept-language': 'zh-CN' } },
      new URL('https://example.com/api/test')
    ),
    'en'
  );
  assert.equal(
    resolveRequestLang(
      { headers: { 'accept-language': 'fr-FR, en-US;q=0.8, zh-CN;q=0.5' } },
      new URL('https://example.com/api/test')
    ),
    'en'
  );
  assert.equal(
    resolveRequestLang({ headers: {} }, new URL('https://example.com/api/test')),
    'zh-CN'
  );
});

test('Server i18n integration: release notes, auth, public share, scope, MCP, and static web assets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-i18n-'));
  const dbPath = path.join(dir, 'test.db');
  const instance = await startServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    publicDir: PUBLIC_DIR,
    authEnabled: true,
    adminUsername: 'super',
    adminPassword: 'SuperPassword1!',
    adminApiKey: 'test-super-api-key'
  });

  try {
    // 1. /api/release-notes in English vs Chinese
    const rnEnRes = await fetch(`${instance.url}/api/release-notes`, {
      headers: { 'Accept-Language': 'en-US,en;q=0.9' }
    });
    assert.equal(rnEnRes.status, 200);
    const rnEn = await rnEnRes.json();
    assert.ok(Array.isArray(rnEn.releases) && rnEn.releases.length > 0);
    for (const rel of rnEn.releases) {
      assert.equal(HAS_CJK.test(rel.summary || ''), false, `EN summary should not contain CJK: ${rel.summary}`);
      for (const h of rel.highlights || []) {
        assert.equal(HAS_CJK.test(h.text || ''), false, `EN highlight should not contain CJK: ${h.text}`);
      }
    }

    const rnZhRes = await fetch(`${instance.url}/api/release-notes`);
    assert.equal(rnZhRes.status, 200);
    const rnZh = await rnZhRes.json();
    assert.ok(HAS_CJK.test(rnZh.releases[0].summary || ''), 'Default release notes summary should remain Chinese');

    // 2. /api/auth/login invalid credentials with X-AgentFlow-Lang
    const badLoginEnRes = await fetch(`${instance.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AgentFlow-Lang': 'en' },
      body: JSON.stringify({ username: 'super', password: 'wrong-password' })
    });
    assert.equal(badLoginEnRes.status, 401);
    const badLoginEn = await badLoginEnRes.json();
    assert.equal(HAS_CJK.test(badLoginEn.error || ''), false);
    assert.ok((badLoginEn.error || '').length > 0);

    const badLoginZhRes = await fetch(`${instance.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AgentFlow-Lang': 'zh-CN' },
      body: JSON.stringify({ username: 'super', password: 'wrong-password' })
    });
    assert.equal(badLoginZhRes.status, 401);
    const badLoginZh = await badLoginZhRes.json();
    assert.ok(HAS_CJK.test(badLoginZh.error || ''));

    // 3. /api/public/shares missing token with ?lang=en
    const missingShareRes = await fetch(`${instance.url}/api/public/shares/non-existent-token?lang=en`);
    assert.equal(missingShareRes.status, 404);
    const missingShare = await missingShareRes.json();
    assert.equal(HAS_CJK.test(missingShare.error || ''), false);
    assert.ok((missingShare.error || '').length > 0);

    // 4. Sign in and test /api/auth/me scope_label
    const loginRes = await fetch(`${instance.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'super', password: 'SuperPassword1!' })
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    const meEnRes = await fetch(`${instance.url}/api/auth/me`, {
      headers: { Cookie: cookie, 'Accept-Language': 'en-US' }
    });
    assert.equal(meEnRes.status, 200);
    const meEn = await meEnRes.json();
    assert.equal(meEn.authenticated, true);
    assert.equal(HAS_CJK.test(meEn.user?.scope_label || ''), false, `EN scope_label had CJK: ${meEn.user?.scope_label}`);
    assert.ok((meEn.user?.scope_label || '').length > 0);

    // 5. /api/v1/mcp/config in English with hydrated URL and no placeholder
    const mcpCfgRes = await fetch(`${instance.url}/api/v1/mcp/config`, {
      headers: { Cookie: cookie, 'Accept-Language': 'en-US' }
    });
    assert.equal(mcpCfgRes.status, 200);
    const mcpCfg = await mcpCfgRes.json();
    assert.ok(Array.isArray(mcpCfg.sample_prompts) && mcpCfg.sample_prompts.length > 0);
    const mcpCfgText = JSON.stringify(mcpCfg);
    assert.equal(mcpCfgText.includes('<AgentFlow Server URL>'), false);
    assert.equal(mcpCfgText.includes('<AgentFlow 服务地址>'), false);
    for (const p of mcpCfg.sample_prompts) {
      assert.equal(HAS_CJK.test(typeof p === 'string' ? p : JSON.stringify(p)), false);
    }

    // 6. POST /mcp tools/list in English
    const mcpRpcRes = await fetch(`${instance.url}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer test-super-api-key',
        'Accept-Language': 'en-US'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    });
    assert.equal(mcpRpcRes.status, 200);
    const mcpRpc = await mcpRpcRes.json();
    const tools = mcpRpc?.result?.tools || [];
    assert.ok(tools.length > 0);
    for (const tool of tools) {
      assert.equal(HAS_CJK.test(tool.description || ''), false, `Tool ${tool.name} description has CJK: ${tool.description}`);
    }

    // 7. Static web assets: /i18n.js & /
    const i18nJsRes = await fetch(`${instance.url}/i18n.js`);
    assert.equal(i18nJsRes.status, 200);
    assert.match(i18nJsRes.headers.get('content-type') || '', /javascript/i);

    const htmlRes = await fetch(`${instance.url}/`);
    assert.equal(htmlRes.status, 200);
    const htmlBody = await htmlRes.text();
    assert.ok(htmlBody.includes('data-lang-toggle'));
  } finally {
    await instance.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
