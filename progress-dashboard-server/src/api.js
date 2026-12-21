import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  SESSION_COOKIE_NAME,
  buildClearCookie,
  buildSessionCookie,
  createLoginRateLimiter,
  parseCookies
} from './auth.js';
import { createMcpHandler } from './mcp.js';
import { getCurrentLang, resolveRequestLang, runWithLang, tr } from './i18n.js';
import { enrichUserRecord, normalizeRole } from './rbac.js';
import { getReleaseNotesPayload } from './release-notes.js';
import {
  MAX_SERVER_BUNDLE_BYTES,
  RESTART_EXIT_CODE,
  applyBundleBuffer,
  applyRemoteUpgrade,
  checkRemoteUpgrade,
  getServerReleaseManifest,
  getUpgradeStatus,
  resolveServerReleaseBundle,
  rollbackUpgrade
} from './upgrade.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-API-Key, Mcp-Session-Id, X-Expected-SHA256, X-Artifact-Filename, X-Artifact-Mime-Type, X-Artifact-Stage, X-Artifact-Note, X-Artifact-Round-Number, X-AgentFlow-Lang, Accept-Language',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id'
};

const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;
const INLINE_ARTIFACT_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'text/plain',
  'application/pdf'
]);

function safeDecodeHeader(val) {
  const raw = String(val ?? '').trim();
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function parseArtifactUpload(req, sp, config) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (contentType.includes('application/json')) {
    const body = await readJsonBody(req, Math.ceil(MAX_ARTIFACT_BYTES * 1.45));
    const fileName = String(body?.file_name ?? body?.filename ?? '').trim();
    if (!fileName) {
      const err = new Error(tr('file_name 不能为空', 'file_name cannot be empty'));
      err.statusCode = 400;
      throw err;
    }
    const b64 = String(body?.content_base64 ?? '').trim();
    if (!b64) {
      const err = new Error(tr('content_base64 不能为空', 'content_base64 cannot be empty'));
      err.statusCode = 400;
      throw err;
    }
    const buf = Buffer.from(b64, 'base64');
    if (buf.length === 0) {
      const err = new Error(tr('附件内容不能为空', 'Artifact content cannot be empty'));
      err.statusCode = 400;
      throw err;
    }
    if (buf.length > MAX_ARTIFACT_BYTES) {
      const err = new Error('Payload too large (max 50MB)');
      err.statusCode = 413;
      throw err;
    }
    return {
      file_name: fileName,
      mime_type: String(body?.mime_type || 'application/octet-stream').trim() || 'application/octet-stream',
      file_size: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      data_buffer: buf,
      temp_file_path: '',
      stage: String(body?.stage ?? '').trim(),
      note: String(body?.note ?? '').trim(),
      round_number: body?.round_number ?? null
    };
  }

  const fileName = String(
    sp.get('filename') ||
      sp.get('file_name') ||
      safeDecodeHeader(req.headers['x-artifact-filename']) ||
      ''
  ).trim();
  if (!fileName) {
    const err = new Error('filename query param or X-Artifact-Filename header is required');
    err.statusCode = 400;
    throw err;
  }

  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_ARTIFACT_BYTES) {
    const err = new Error('Payload too large (max 50MB)');
    err.statusCode = 413;
    throw err;
  }

  const stage = String(sp.get('stage') || safeDecodeHeader(req.headers['x-artifact-stage']) || '').trim();
  const note = String(sp.get('note') || safeDecodeHeader(req.headers['x-artifact-note']) || '').trim();
  const roundRaw = sp.get('round_number') || req.headers['x-artifact-round-number'] || '';
  const round_number = roundRaw !== '' ? Number(roundRaw) : null;
  const rawContentMime = contentType.split(';')[0].trim();
  const mime_type =
    String(
      sp.get('mime_type') ||
        safeDecodeHeader(req.headers['x-artifact-mime-type']) ||
        (rawContentMime && rawContentMime !== 'application/octet-stream' ? rawContentMime : '') ||
        'application/octet-stream'
    ).trim() || 'application/octet-stream';

  const stageDir = config?.artifactsDir ? path.join(config.artifactsDir, '_tmp') : os.tmpdir();
  fs.mkdirSync(stageDir, { recursive: true });
  const tempPath = path.join(stageDir, `upload-${crypto.randomBytes(8).toString('hex')}.tmp`);
  const hash = crypto.createHash('sha256');
  const writeStream = fs.createWriteStream(tempPath);
  let totalBytes = 0;

  try {
    for await (const chunk of req) {
      totalBytes += chunk.length;
      if (totalBytes > MAX_ARTIFACT_BYTES) {
        const err = new Error('Payload too large (max 50MB)');
        err.statusCode = 413;
        throw err;
      }
      hash.update(chunk);
      if (!writeStream.write(chunk)) {
        await new Promise((resolve, reject) => {
          writeStream.once('drain', resolve);
          writeStream.once('error', reject);
        });
      }
    }
    await new Promise((resolve, reject) => {
      writeStream.once('finish', resolve);
      writeStream.once('error', reject);
      writeStream.end();
    });
  } catch (err) {
    writeStream.destroy();
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore temp file cleanup error
    }
    throw err;
  }

  if (totalBytes <= 0) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore temp file cleanup error
    }
    const err = new Error(tr('附件内容不能为空', 'Artifact content cannot be empty'));
    err.statusCode = 400;
    throw err;
  }

  return {
    file_name: fileName,
    mime_type,
    file_size: totalBytes,
    sha256: hash.digest('hex'),
    data_buffer: null,
    temp_file_path: tempPath,
    stage,
    note,
    round_number
  };
}

function sendArtifactDownload(req, res, filePath, artifact, inlineRequested = false) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return sendJson(res, 404, { error: tr('附件文件不存在', 'Artifact file does not exist') });
  }
  const baseMime =
    String(artifact?.mime_type || 'application/octet-stream')
      .split(';')[0]
      .trim()
      .toLowerCase() || 'application/octet-stream';
  const allowInline = Boolean(inlineRequested && INLINE_ARTIFACT_MIMES.has(baseMime));
  const dispositionType = allowInline ? 'inline' : 'attachment';
  const rawName = String(artifact?.file_name || 'artifact.bin');
  const asciiName = rawName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'artifact.bin';
  const contentType = baseMime === 'text/plain' ? 'text/plain; charset=utf-8' : baseMime;

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Content-Disposition': `${dispositionType}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(rawName)}`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=60',
    ...CORS_HEADERS
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Failed to read artifact' });
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.mjs', '.json', '.svg', '.txt']);
const staticGzipCache = new Map();

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  if (res._acceptsGzip && rawBuf.length >= 1024) {
    const gz = zlib.gzipSync(rawBuf, { level: 6 });
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Content-Length': gz.length,
      Vary: 'Accept-Encoding',
      ...CORS_HEADERS,
      ...extraHeaders
    });
    return res.end(gz);
  }
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': rawBuf.length,
    Vary: 'Accept-Encoding',
    ...CORS_HEADERS,
    ...extraHeaders
  });
  return res.end(rawBuf);
}

function sendEmpty(res, statusCode, extraHeaders = {}) {
  res.writeHead(statusCode, {
    ...CORS_HEADERS,
    ...extraHeaders
  });
  res.end();
}

async function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  const chunks = [];
  let total = 0;

  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim();
  if (!raw) {
    const err = new Error('Empty request body');
    err.statusCode = 400;
    throw err;
  }

  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON payload');
    err.statusCode = 400;
    throw err;
  }
}

async function readOptionalJsonBody(req, maxBytes = 64 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim();
  if (!raw) {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON payload');
    err.statusCode = 400;
    throw err;
  }
}

function extractApiKey(req) {
  const auth = String(req.headers.authorization || '').trim();
  if (/^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  const headerKey = String(req.headers['x-api-key'] || '').trim();
  return headerKey;
}

function safeKeyEqual(aStr, bStr) {
  const a = Buffer.from(String(aStr ?? ''));
  const b = Buffer.from(String(bStr ?? ''));
  if (a.length === 0 || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function getClientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}

function isSecureRequest(req) {
  if (req.socket?.encrypted) {
    return true;
  }
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function getBaseUrl(req, config) {
  const hostHeader = String(req.headers.host || '').trim();
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
  return hostHeader ? `${proto}://${hostHeader}` : `http://${config.host}:${config.port}`;
}

function resolveShareMcpPrompts(payload, req, config) {
  if (!payload || typeof payload !== 'object') return payload;
  const baseUrl = getBaseUrl(req, config);
  const mcpUrl = `${baseUrl}/mcp`;
  const patchPromptText = (text) =>
    text
      .replaceAll('<AgentFlow 服务地址>/mcp', mcpUrl)
      .replaceAll('<AgentFlow 服务地址>', baseUrl)
      .replaceAll('<AgentFlow Server URL>/mcp', mcpUrl)
      .replaceAll('<AgentFlow Server URL>', baseUrl)
      .replaceAll('<AgentReporter 服务地址>/mcp', mcpUrl)
      .replaceAll('<AgentReporter 服务地址>', baseUrl);
  const patchArtifact = (art) => {
    if (art && typeof art === 'object' && art.download_path && !art.download_url) {
      art.download_url = `${baseUrl}${art.download_path}`;
    }
  };
  const patchArtifactList = (list) => {
    if (Array.isArray(list)) {
      list.forEach(patchArtifact);
    }
  };
  const patchShare = (share) => {
    if (!share || typeof share !== 'object') return;
    if (typeof share.mcp_prompt === 'string') {
      share.mcp_prompt = patchPromptText(share.mcp_prompt);
    }
    patchArtifactList(share.artifacts);
  };
  if (Array.isArray(payload.shares)) {
    payload.shares.forEach(patchShare);
  }
  if (payload.share) {
    patchShare(payload.share);
  }
  if (Array.isArray(payload.relay_chain)) {
    payload.relay_chain.forEach((step) => patchArtifactList(step?.artifacts));
  }
  patchArtifact(payload.artifact);
  patchArtifactList(payload.artifacts);
  patchArtifactList(payload.chain_artifacts);
  if (typeof payload.mcp_prompt === 'string') {
    payload.mcp_prompt = patchPromptText(payload.mcp_prompt);
  }
  return payload;
}

function decodePathParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    const err = new Error('Invalid URL parameter');
    err.statusCode = 400;
    throw err;
  }
}

function buildMcpConfigPayload(req, config) {
  const baseUrl = getBaseUrl(req, config);
  const mcpUrl = `${baseUrl}/mcp`;
  const stdioScriptPath = path.join(config.packageRoot, 'src', 'mcp-stdio.js');

  const tokenPlaceholder = config.adminApiKey ? '<ADMIN_API_KEY>' : '<MR_PAT_TOKEN>';
  const authNeeded = Boolean(config.adminApiKey || config.authEnabled);
  const authHeaders = authNeeded ? { Authorization: `Bearer ${tokenPlaceholder}` } : undefined;

  const httpConfig = authHeaders
    ? { type: 'http', url: mcpUrl, headers: authHeaders }
    : { type: 'http', url: mcpUrl };

  const stdioConfig = {
    command: 'node',
    args: ['--no-warnings', stdioScriptPath],
    env: {
      DB_PATH: config.dbPath
    }
  };

  const stdioRemoteConfig = {
    command: 'node',
    args: ['--no-warnings', stdioScriptPath],
    env: {
      SERVER_URL: baseUrl,
      ...(authNeeded ? { ADMIN_API_KEY: tokenPlaceholder } : {})
    }
  };

  return {
    base_url: baseUrl,
    personal_token_supported: true,
    token_rotate_endpoint: '/api/auth/token/rotate',
    http: {
      url: mcpUrl,
      transport: 'streamable-http',
      protocol_versions: ['2025-03-26', '2024-11-05'],
      auth_required: Boolean(config.adminApiKey)
    },
    stdio: {
      ...stdioConfig,
      remote_env_example: stdioRemoteConfig.env
    },
    clients: {
      'claude-code': {
        name: 'Claude Code',
        config_file: tr('~/.claude.json 或项目根目录 .mcp.json', '~/.claude.json or project root .mcp.json'),
        http: {
          mcpServers: {
            'agent-flow': httpConfig
          }
        },
        stdio: {
          mcpServers: {
            'agent-flow': stdioConfig
          }
        },
        cli_command: `claude mcp add --transport http agent-flow ${mcpUrl}`
      },
      antigravity: {
        name: 'Antigravity',
        config_file: '~/.gemini/antigravity/mcp_config.json',
        http: {
          mcpServers: {
            'agent-flow': {
              serverUrl: mcpUrl,
              ...(authHeaders ? { headers: authHeaders } : {})
            }
          }
        },
        stdio: {
          mcpServers: {
            'agent-flow': stdioConfig
          }
        }
      },
      codex: {
        name: 'Codex',
        config_file: '~/.codex/config.toml',
        http: {
          mcp_servers: {
            'agent-flow': {
              url: mcpUrl
            }
          }
        },
        stdio: {
          mcp_servers: {
            'agent-flow': stdioConfig
          }
        },
        toml_snippet: [
          '[mcp_servers.agent-flow]',
          `url = "${mcpUrl}"`,
          '',
          tr('# 或使用本地 stdio 模式:', '# Or use local stdio mode:'),
          '# [mcp_servers.agent-flow]',
          '# command = "node"',
          `# args = ["--no-warnings", "${stdioScriptPath}"]`
        ].join('\n')
      },
      cursor: {
        name: 'Cursor',
        config_file: '~/.cursor/mcp.json',
        http: {
          mcpServers: {
            'agent-flow': {
              url: mcpUrl,
              ...(authHeaders ? { headers: authHeaders } : {})
            }
          }
        },
        stdio: {
          mcpServers: {
            'agent-flow': stdioConfig
          }
        }
      },
      workbuddy: {
        name: 'WorkBuddy / CodeBuddy',
        config_file: '~/.codebuddy/mcp.json',
        http: {
          mcpServers: {
            'agent-flow': httpConfig
          }
        },
        stdio: {
          mcpServers: {
            'agent-flow': stdioConfig
          }
        }
      }
    },
    sample_prompts: tr(
      [
        '帮我查一下订单中心项目最近推进到哪一步了？主要改了哪些文件？',
        '张伟最近在干啥？主要在用哪些 AI 工具和模型？',
        '过去 7 天团队整体 Token 消耗、费用估算和各智能体占比怎么样？',
        '帮我查看当前我权限范围内的组织架构树和各部门成员分布。',
        '查看同事分享给我的会话，读取最新那条并总结关键结论形成记忆',
        '把我最近在订单中心完成的会话分享给设计部同事，并附上交接说明'
      ],
      [
        'Check the recent progress of the order-center project and list the main files modified.',
        'What has Alice been working on recently, and which AI agents and models is she using?',
        'Summarize our team token usage, estimated cost, and agent breakdown over the last 7 days.',
        'Show the organization tree and member distribution within my permission scope.',
        'List sessions shared with me by colleagues, read the latest one, and summarize key takeaways.',
        'Share my recent order-center session with the Design team along with handoff notes.'
      ]
    )
  };
}

function serveStaticFile(req, res, pathname, publicDir) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return sendJson(res, 400, { error: 'Bad request path' });
  }

  const relativePath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const resolvedPublic = path.resolve(publicDir);
  const targetPath = path.resolve(resolvedPublic, relativePath);

  if (targetPath !== resolvedPublic && !targetPath.startsWith(resolvedPublic + path.sep)) {
    return sendJson(res, 403, { error: 'Forbidden' });
  }

  let filePath = targetPath;
  let stat;
  try {
    stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
      stat = fs.statSync(filePath);
    }
  } catch {
    return sendJson(res, 404, { error: 'Not found' });
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const etag = `W/"${stat.size}-${Math.trunc(stat.mtimeMs)}"`;
  const cacheControl = ext === '.html' ? 'no-cache' : 'public, max-age=300';

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, {
      ETag: etag,
      'Cache-Control': cacheControl,
      Vary: 'Accept-Encoding',
      ...CORS_HEADERS
    });
    return res.end();
  }

  const canGzip = Boolean(res._acceptsGzip && COMPRESSIBLE_EXTS.has(ext) && stat.size >= 1024);
  let body;
  if (canGzip) {
    const cached = staticGzipCache.get(filePath);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      body = cached.gz;
    } else {
      const raw = fs.readFileSync(filePath);
      const gz = zlib.gzipSync(raw, { level: 6 });
      staticGzipCache.set(filePath, { size: stat.size, mtimeMs: stat.mtimeMs, gz });
      body = gz;
    }
  } else {
    body = fs.readFileSync(filePath);
  }

  const headers = {
    'Content-Type': contentType,
    'Content-Length': body.length,
    'Cache-Control': cacheControl,
    ETag: etag,
    Vary: 'Accept-Encoding',
    ...CORS_HEADERS
  };
  if (canGzip) {
    headers['Content-Encoding'] = 'gzip';
  }
  res.writeHead(200, headers);

  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(body);
  }
}

const DOWNLOAD_PLATFORMS = [
  { key: 'macos-dmg', filename: 'AgentFlow-macos.dmg' },
  { key: 'windows-amd64', filename: 'AgentFlow-windows-amd64.exe' },
  { key: 'linux-amd64', filename: 'agent-flow-linux-amd64' }
];

const LEGACY_DOWNLOAD_ALIASES = {
  'AgentReporter-macos.dmg': 'AgentFlow-macos.dmg',
  'AgentReporter-windows-amd64.exe': 'AgentFlow-windows-amd64.exe',
  'agent-reporter-linux-amd64': 'agent-flow-linux-amd64'
};

const manifestHashCache = new Map();

function resolveDownloadBinary(filename, config) {
  const searchDirs = [
    config.downloadsDir,
    path.resolve(config.packageRoot, '..', 'agent-flow-plugin', 'dist')
  ];
  const candidateNames = [filename];
  if (LEGACY_DOWNLOAD_ALIASES[filename]) {
    candidateNames.push(LEGACY_DOWNLOAD_ALIASES[filename]);
  }

  for (const name of candidateNames) {
    for (const dir of searchDirs) {
      if (!dir) continue;
      const resolvedDir = path.resolve(dir);
      const candidate = path.resolve(resolvedDir, name);
      if (candidate !== resolvedDir && !candidate.startsWith(resolvedDir + path.sep)) {
        continue;
      }
      try {
        const st = fs.statSync(candidate);
        if (st.isFile()) {
          return { filePath: candidate, stat: st };
        }
      } catch {
        // Try next directory
      }
    }
  }
  return null;
}

function getFileSha256Cached(filePath, stat) {
  const cached = manifestHashCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.sha256;
  }
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  const sha256 = hash.digest('hex');
  manifestHashCache.set(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    sha256
  });
  return sha256;
}

function buildDownloadsManifest(config) {
  const binaries = {};
  for (const entry of DOWNLOAD_PLATFORMS) {
    const found = resolveDownloadBinary(entry.filename, config);
    if (!found) continue;
    binaries[entry.key] = {
      filename: entry.filename,
      size: found.stat.size,
      sha256: getFileSha256Cached(found.filePath, found.stat),
      url: `/downloads/${entry.filename}`,
      updated_at: found.stat.mtime.toISOString()
    };
  }

  const manifest = {
    version: config.version,
    binaries
  };

  const patcher = resolveDownloadBinary('agent-flow-patch.exe', config);
  if (patcher) {
    manifest.helpers = {
      'windows-amd64-patcher': {
        filename: 'agent-flow-patch.exe',
        size: patcher.stat.size,
        sha256: getFileSha256Cached(patcher.filePath, patcher.stat),
        url: '/downloads/agent-flow-patch.exe',
        updated_at: patcher.stat.mtime.toISOString()
      }
    };
  }

  const patchesDir = path.resolve(config.downloadsDir, 'patches');
  const chainPath = path.join(patchesDir, 'chain.json');
  try {
    const rawChain = fs.readFileSync(chainPath, 'utf8');
    const parsedChain = JSON.parse(rawChain);
    const chainPatches = parsedChain?.patches;
    if (chainPatches && typeof chainPatches === 'object') {
      const patches = {};
      for (const [platform, entries] of Object.entries(chainPatches)) {
        if (!Array.isArray(entries)) continue;
        const validEntries = [];
        for (const entry of entries) {
          if (!entry || typeof entry.filename !== 'string') continue;
          const filename = entry.filename.trim();
          if (!filename || filename === '.' || filename === '..' || !/^[a-zA-Z0-9._-]+$/.test(filename)) {
            continue;
          }
          const candidate = path.resolve(patchesDir, filename);
          if (candidate !== patchesDir && !candidate.startsWith(patchesDir + path.sep)) {
            continue;
          }
          try {
            const st = fs.statSync(candidate);
            if (!st.isFile()) continue;
            validEntries.push({
              from_version: String(entry.from_version || ''),
              to_version: String(entry.to_version || ''),
              from_sha256: String(entry.from_sha256 || '').toLowerCase(),
              to_sha256: String(entry.to_sha256 || '').toLowerCase(),
              filename,
              size: Number.isFinite(Number(entry.size)) && Number(entry.size) > 0 ? Number(entry.size) : st.size,
              sha256: String(entry.sha256 || '').toLowerCase() || getFileSha256Cached(candidate, st),
              url: `/downloads/patches/${filename}`,
              format: String(entry.format || 'afd1'),
              created_at: String(entry.created_at || st.mtime.toISOString())
            });
          } catch {
            // Skip patch entry whose file is missing on disk
          }
        }
        if (validEntries.length > 0) {
          patches[platform] = validEntries;
        }
      }
      if (Object.keys(patches).length > 0) {
        manifest.patches = patches;
      }
    }
  } catch {
    // Missing or invalid chain.json leaves manifest.patches omitted
  }

  return manifest;
}

function streamBinaryFile(req, res, filePath, stat, { filename, contentType, errorLabel = 'Failed to read file' }) {
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'public, max-age=300',
    ...CORS_HEADERS
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: errorLabel });
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

function validateSafePathFilename(pathname, prefix) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return { errorStatus: 400, errorMessage: 'Bad request path' };
  }
  const filename = decoded.slice(prefix.length);
  if (!filename || filename === '.' || filename === '..' || !/^[a-zA-Z0-9._-]+$/.test(filename)) {
    return { errorStatus: 403, errorMessage: 'Forbidden' };
  }
  return { filename };
}

function serveDownloadFile(req, res, pathname, config) {
  const check = validateSafePathFilename(pathname, '/downloads/');
  if (check.errorStatus) {
    return sendJson(res, check.errorStatus, { error: check.errorMessage });
  }
  const { filename } = check;

  const found = resolveDownloadBinary(filename, config);
  if (!found) {
    return sendJson(res, 404, { error: 'Binary not found' });
  }

  const contentType = filename.toLowerCase().endsWith('.dmg')
    ? 'application/x-apple-diskimage'
    : 'application/octet-stream';

  return streamBinaryFile(req, res, found.filePath, found.stat, {
    filename,
    contentType,
    errorLabel: 'Failed to read binary'
  });
}

function servePatchFile(req, res, pathname, config) {
  const check = validateSafePathFilename(pathname, '/downloads/patches/');
  if (check.errorStatus) {
    return sendJson(res, check.errorStatus, { error: check.errorMessage });
  }
  const { filename } = check;

  const patchesDir = path.resolve(config.downloadsDir, 'patches');
  const candidate = path.resolve(patchesDir, filename);
  if (candidate !== patchesDir && !candidate.startsWith(patchesDir + path.sep)) {
    return sendJson(res, 403, { error: 'Forbidden' });
  }

  let stat;
  try {
    stat = fs.statSync(candidate);
  } catch {
    return sendJson(res, 404, { error: 'Patch file not found' });
  }
  if (!stat.isFile()) {
    return sendJson(res, 404, { error: 'Patch file not found' });
  }

  try {
    const realPatchesDir = fs.realpathSync(patchesDir);
    const realCandidate = fs.realpathSync(candidate);
    if (!realCandidate.startsWith(realPatchesDir + path.sep)) {
      return sendJson(res, 403, { error: 'Forbidden' });
    }
  } catch {
    return sendJson(res, 404, { error: 'Patch file not found' });
  }

  const contentType = filename.toLowerCase().endsWith('.json')
    ? 'application/json; charset=utf-8'
    : 'application/octet-stream';

  return streamBinaryFile(req, res, candidate, stat, {
    filename,
    contentType,
    errorLabel: 'Failed to read patch file'
  });
}

async function readBinaryBody(req, maxBytes) {
  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    const err = new Error(`Payload too large (max ${Math.round(maxBytes / (1024 * 1024))}MB)`);
    err.statusCode = 413;
    throw err;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error(`Payload too large (max ${Math.round(maxBytes / (1024 * 1024))}MB)`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function scheduleProcessRestart({ config, repo, reason, toVersion }) {
  if (typeof config.onUpgradeRestart === 'function') {
    setTimeout(() => {
      config.onUpgradeRestart({ exitCode: RESTART_EXIT_CODE, reason, toVersion });
    }, 50);
    return;
  }
  if (config.launcherManaged || process.env.AGENTFLOW_LAUNCHER === '1') {
    setTimeout(() => {
      try {
        repo?.close?.();
      } catch {
        // Ignore DB close error on restart
      }
      console.log(`[progress-dashboard-server] exiting (${RESTART_EXIT_CODE}) for ${reason} -> v${toVersion}`);
      process.exit(RESTART_EXIT_CODE);
    }, 100);
  }
}

/**
 * Create HTTP request handler for REST API, Streamable HTTP MCP (/mcp), and static dashboard UI.
 */
export function createApiHandler({ config, repo }) {
  const mcp = createMcpHandler(repo);
  const loginRateLimiter = createLoginRateLimiter();
  const cliExchangeRateLimiter = createLoginRateLimiter({ maxAttempts: 15, windowMs: 5 * 60_000 });
  const demoCreateRateLimiter = createLoginRateLimiter({ maxAttempts: 10, windowMs: 10 * 60_000 });

  if (config.authEnabled && typeof repo.ensureDefaultAdmin === 'function') {
    repo.ensureDefaultAdmin({
      username: config.adminUsername,
      password: config.adminPassword,
      isDefaultPassword: config.adminPasswordIsDefault
    });
  }

  function resolveAdminAuth(req) {
    const headerKey = extractApiKey(req);
    if (config.adminApiKey && headerKey && safeKeyEqual(headerKey, config.adminApiKey)) {
      return {
        authenticated: true,
        method: 'api_key',
        token: '',
        invalidCredential: false,
        user: enrichUserRecord({
          id: 0,
          username: 'api-key',
          display_name: tr('API Key 超级管理员', 'API Key Super Admin'),
          role: 'super_admin',
          enterprise_id: null,
          department_id: null,
          must_change_password: false
        })
      };
    }

    if (headerKey && headerKey.startsWith('mr_pat_')) {
      const patUser = typeof repo.getUserByApiToken === 'function' ? repo.getUserByApiToken(headerKey) : null;
      if (patUser) {
        return {
          authenticated: true,
          method: 'pat',
          token: headerKey,
          invalidCredential: false,
          user: patUser
        };
      }
      return {
        authenticated: false,
        method: 'none',
        token: '',
        invalidCredential: true,
        user: null
      };
    }

    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = String(cookies[SESSION_COOKIE_NAME] || '').trim();

    if (config.authEnabled) {
      const candidateToken = cookieToken || headerKey;
      if (candidateToken) {
        const session = repo.getSessionByToken(candidateToken);
        if (session) {
          return {
            authenticated: true,
            method: 'session',
            token: candidateToken,
            invalidCredential: false,
            user: enrichUserRecord(session)
          };
        }
      }
      return {
        authenticated: false,
        method: 'none',
        token: '',
        invalidCredential: Boolean(headerKey),
        user: null
      };
    }

    if (config.adminApiKey) {
      return {
        authenticated: false,
        method: 'none',
        token: '',
        invalidCredential: Boolean(headerKey),
        user: null
      };
    }

    if (headerKey) {
      return {
        authenticated: false,
        method: 'none',
        token: '',
        invalidCredential: true,
        user: null
      };
    }

    return {
      authenticated: true,
      method: 'none',
      token: '',
      invalidCredential: false,
      user: null
    };
  }

  function effectiveRole(auth) {
    if (!auth?.user) {
      return 'super_admin';
    }
    return normalizeRole(auth.user.role);
  }

  return async function handleRequest(req, res) {
    let parsedUrl = null;
    try {
      parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      parsedUrl = null;
    }
    const reqLang = resolveRequestLang(req, parsedUrl);
    return runWithLang(reqLang, async () => {
    try {
      res._acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
      const method = (req.method || 'GET').toUpperCase();
      if (method === 'OPTIONS') {
        return sendEmpty(res, 204);
      }

      const url = parsedUrl || new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const sp = url.searchParams;

      // 1. Health check (always public)
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          status: 'ok',
          version: config.version,
          db_events: repo.getEventCount(),
          auth_required: Boolean(config.authEnabled || config.ingestApiKey || config.adminApiKey),
          ingest_auth_required: Boolean(config.ingestApiKey),
          admin_auth_required: Boolean(config.authEnabled || config.adminApiKey),
          login_required: Boolean(config.authEnabled),
          demo_sandbox_enabled: Boolean(config.demoSandboxEnabled)
        });
      }

      // 1.1 Public release notes changelog
      if (method === 'GET' && pathname === '/api/release-notes') {
        return sendJson(res, 200, getReleaseNotesPayload(config.version));
      }

      // 1.2 Public server release manifest & bundle endpoints (Contract D upstream)
      if ((method === 'GET' || method === 'HEAD') && pathname === '/api/server-release/manifest.json') {
        const body = JSON.stringify(getServerReleaseManifest(config));
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-cache',
          ...CORS_HEADERS
        });
        if (method === 'HEAD') {
          res.end();
        } else {
          res.end(body);
        }
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/api/server-release/bundle/')) {
        const check = validateSafePathFilename(pathname, '/api/server-release/bundle/');
        if (check.errorStatus) {
          return sendJson(res, check.errorStatus, { error: check.errorMessage });
        }
        const resolved = resolveServerReleaseBundle(check.filename, config);
        return streamBinaryFile(req, res, resolved.filePath, resolved.stat, {
          filename: check.filename,
          contentType: 'application/gzip',
          errorLabel: 'Failed to read server bundle'
        });
      }

      // 1.3 Backend self-upgrade endpoints (super_admin only)
      if (pathname.startsWith('/api/admin/upgrade/')) {
        const auth = resolveAdminAuth(req);
        if (!auth.authenticated) {
          return sendJson(res, 401, { error: 'Unauthorized: please log in or provide a valid admin API key' });
        }
        if (effectiveRole(auth) !== 'super_admin') {
          return sendJson(res, 403, {
            error: tr('Forbidden: 仅超级管理员可执行系统升级操作', 'Forbidden: Only super admins can perform system upgrades')
          });
        }

        if (method === 'GET' && pathname === '/api/admin/upgrade/status') {
          return sendJson(res, 200, { ok: true, status: getUpgradeStatus(config) });
        }

        if (method === 'GET' && pathname === '/api/admin/upgrade/check') {
          const check = await checkRemoteUpgrade(config, { sourceUrl: sp.get('source') || '' });
          return sendJson(res, 200, { ok: true, check });
        }

        if (method === 'POST' && pathname === '/api/admin/upgrade/apply') {
          const body = await readOptionalJsonBody(req, 64 * 1024);
          const syncDownloads = body?.sync_downloads === undefined ? true : Boolean(body.sync_downloads);
          const result = await applyRemoteUpgrade({
            config,
            repo,
            sourceUrl: body?.source_url || '',
            syncDownloads,
            force: Boolean(body?.force)
          });
          if (result.restarting) {
            res.once('finish', () => {
              scheduleProcessRestart({
                config,
                repo,
                reason: 'online-upgrade',
                toVersion: result.to_version
              });
            });
          }
          return sendJson(res, 200, { ok: true, result });
        }

        if (method === 'POST' && pathname === '/api/admin/upgrade/upload') {
          const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
          if (
            contentType &&
            contentType !== 'application/gzip' &&
            contentType !== 'application/x-gzip' &&
            contentType !== 'application/octet-stream'
          ) {
            return sendJson(res, 415, {
              error: 'Unsupported Content-Type: expected application/gzip or application/octet-stream'
            });
          }
          const bundleBuffer = await readBinaryBody(req, MAX_SERVER_BUNDLE_BYTES);
          const expectedSha256 = String(req.headers['x-expected-sha256'] || '').trim();
          const syncRaw = sp.get('sync_downloads');
          const syncDownloads = syncRaw === '1' || syncRaw === 'true';
          const forceRaw = sp.get('force');
          const result = await applyBundleBuffer({
            config,
            repo,
            bundleBuffer,
            expectedSha256,
            source: 'upload',
            sourceUrl: sp.get('source') || '',
            syncDownloads,
            force: forceRaw === '1' || forceRaw === 'true'
          });
          if (result.restarting) {
            res.once('finish', () => {
              scheduleProcessRestart({
                config,
                repo,
                reason: 'offline-upload',
                toVersion: result.to_version
              });
            });
          }
          return sendJson(res, 200, { ok: true, result });
        }

        if (method === 'POST' && pathname === '/api/admin/upgrade/rollback') {
          const result = rollbackUpgrade({ config });
          if (result.restarting) {
            res.once('finish', () => {
              scheduleProcessRestart({
                config,
                repo,
                reason: 'rollback',
                toVersion: result.to_version
              });
            });
          }
          return sendJson(res, 200, { ok: true, result });
        }

        return sendJson(res, 404, { error: `Unknown upgrade route: ${method} ${pathname}` });
      }

      // 1.5 Admin authentication endpoints
      if (method === 'GET' && pathname === '/api/auth/me') {
        const auth = resolveAdminAuth(req);
        return sendJson(res, 200, {
          authenticated: auth.authenticated,
          login_required: Boolean(config.authEnabled),
          auth_method: auth.method,
          admin_api_key_configured: Boolean(config.adminApiKey),
          demo_sandbox_enabled: Boolean(config.demoSandboxEnabled),
          user: auth.user
        });
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        if (!config.authEnabled) {
          return sendJson(res, 400, {
            error: tr(
              '当前服务未启用账号密码登录（AUTH_ENABLED=false）',
              'Username/password login is disabled on this server (AUTH_ENABLED=false)'
            )
          });
        }

        const body = await readJsonBody(req, 64 * 1024);
        const identifier = String(body?.username ?? body?.identifier ?? body?.email ?? '').trim();
        const password = String(body?.password ?? '');
        const limitKey = `${getClientIp(req)}:${identifier.toLowerCase()}`;
        const rate = loginRateLimiter.check(limitKey);
        if (!rate.allowed) {
          return sendJson(
            res,
            429,
            {
              error: tr(
                `登录失败次数过多，请在 ${rate.retryAfterSec} 秒后重试`,
                `Too many failed login attempts, please retry in ${rate.retryAfterSec}s`
              )
            },
            { 'Retry-After': String(rate.retryAfterSec) }
          );
        }

        const user = repo.authenticateAdmin(identifier, password);
        if (!user) {
          loginRateLimiter.recordFailure(limitKey);
          return sendJson(res, 401, {
            error: tr('用户名/邮箱或密码错误', 'Invalid username/email or password')
          });
        }

        loginRateLimiter.reset(limitKey);
        const session = repo.createSession(user, config.sessionTtlHours);
        const cookie = buildSessionCookie(session.token, {
          maxAgeSec: config.sessionTtlHours * 3600,
          secure: isSecureRequest(req)
        });
        return sendJson(
          res,
          200,
          { ok: true, user: session.user, expires_at: session.expires_at },
          { 'Set-Cookie': cookie }
        );
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        const cookies = parseCookies(req.headers.cookie);
        const token = String(cookies[SESSION_COOKIE_NAME] || extractApiKey(req) || '').trim();
        if (token) {
          repo.deleteSessionByToken(token);
        }
        return sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': buildClearCookie({ secure: isSecureRequest(req) }) }
        );
      }

      if (method === 'POST' && pathname === '/api/auth/demo') {
        if (!config.demoSandboxEnabled || !config.authEnabled) {
          return sendJson(res, 403, {
            error: tr(
              '当前服务未开启公开体验沙盒（DEMO_SANDBOX_ENABLED=false）',
              'Public demo sandbox is disabled on this server (DEMO_SANDBOX_ENABLED=false)'
            )
          });
        }

        const clientIp = getClientIp(req);
        const rate = demoCreateRateLimiter.check(clientIp);
        if (!rate.allowed) {
          return sendJson(
            res,
            429,
            {
              error: tr(
                `创建体验账号过于频繁，请在 ${rate.retryAfterSec} 秒后重试`,
                `Too many demo account requests, please retry in ${rate.retryAfterSec}s`
              )
            },
            { 'Retry-After': String(rate.retryAfterSec) }
          );
        }
        demoCreateRateLimiter.recordFailure(clientIp);

        const body = await readOptionalJsonBody(req, 16 * 1024);
        const created = repo.createDemoSandboxAccount({
          displayName: body?.display_name || '',
          lang: getCurrentLang(),
          ttlDays: config.demoSandboxTtlDays,
          maxUsers: config.demoSandboxMaxUsers
        });

        const session = repo.createSession(created.user, config.sessionTtlHours);
        const cookie = buildSessionCookie(session.token, {
          maxAgeSec: config.sessionTtlHours * 3600,
          secure: isSecureRequest(req)
        });
        return sendJson(
          res,
          201,
          {
            ok: true,
            user: session.user,
            credentials: created.credentials,
            expires_at: session.expires_at,
            seeded_events: created.seeded_events,
            sample_share_id: created.sample_share_id
          },
          { 'Set-Cookie': cookie }
        );
      }

      if (method === 'POST' && pathname === '/api/auth/password') {
        const auth = resolveAdminAuth(req);
        if (!auth.authenticated || auth.method !== 'session' || !auth.user?.id) {
          return sendJson(res, 401, {
            error: tr('请先使用账号登录后再修改密码', 'Please sign in with your account before changing password')
          });
        }

        const body = await readJsonBody(req, 64 * 1024);
        const currentPassword = String(body?.current_password ?? '');
        const newPassword = String(body?.new_password ?? '');
        if (newPassword.length < 6) {
          return sendJson(res, 400, {
            error: tr('新密码长度不能少于 6 位', 'New password must be at least 6 characters')
          });
        }

        const verified = repo.authenticateAdmin(auth.user.username, currentPassword);
        if (!verified) {
          return sendJson(res, 400, {
            error: tr('当前密码不正确', 'Current password is incorrect')
          });
        }

        repo.updateAdminPassword(auth.user.id, newPassword);
        repo.deleteAllUserSessions(auth.user.id);
        const refreshedUser = { ...auth.user, must_change_password: false };
        const session = repo.createSession(refreshedUser, config.sessionTtlHours);
        const cookie = buildSessionCookie(session.token, {
          maxAgeSec: config.sessionTtlHours * 3600,
          secure: isSecureRequest(req)
        });
        return sendJson(
          res,
          200,
          { ok: true, user: session.user, expires_at: session.expires_at },
          { 'Set-Cookie': cookie }
        );
      }

      if (method === 'POST' && pathname === '/api/auth/token/rotate') {
        const auth = resolveAdminAuth(req);
        if (!auth.authenticated || auth.method !== 'session' || !auth.user?.id) {
          return sendJson(res, 401, {
            error: tr(
              '请先使用账号密码登录后再生成个人 MCP Token',
              'Please sign in with your account before generating a personal MCP Token'
            )
          });
        }
        const token = repo.rotateUserApiToken(auth.user.id);
        if (!token) {
          return sendJson(res, 404, { error: 'User not found' });
        }
        const mcpHttpUrl = `${getBaseUrl(req, config)}/mcp`;
        return sendJson(res, 200, {
          ok: true,
          token,
          mcp_http_url: mcpHttpUrl
        });
      }

      // 1.6 CLI browser-based login & personal API key issuance
      if (method === 'POST' && pathname === '/api/auth/cli/start') {
        if (!config.authEnabled) {
          return sendJson(res, 400, {
            error: tr(
              '当前服务未启用账号密码登录（AUTH_ENABLED=false）',
              'Username/password login is disabled on this server (AUTH_ENABLED=false)'
            )
          });
        }
        const created = repo.createCliAuthRequest({ ttlSec: 600 });
        const baseUrl = getBaseUrl(req, config);
        const authorizeUrl = `${baseUrl}/?cli_auth=${encodeURIComponent(created.request_id)}&code=${encodeURIComponent(created.user_code)}`;
        return sendJson(res, 200, {
          request_id: created.request_id,
          poll_secret: created.poll_secret,
          user_code: created.user_code,
          authorize_url: authorizeUrl,
          expires_in: created.expires_in,
          poll_interval_ms: 1500
        });
      }

      if (method === 'GET' && pathname === '/api/auth/cli/status') {
        const requestId = String(sp.get('request_id') || '').trim();
        const meta = repo.getCliAuthRequestMeta(requestId);
        if (!meta) {
          return sendJson(res, 404, {
            error: tr('授权请求不存在或已过期', 'Authorization request not found or expired')
          });
        }
        return sendJson(res, 200, meta);
      }

      if (method === 'POST' && pathname === '/api/auth/cli/approve') {
        const auth = resolveAdminAuth(req);
        if (!auth.authenticated || auth.method !== 'session' || !auth.user?.id) {
          return sendJson(res, 401, {
            error: tr('请先登录您的账号后再确认授权', 'Please sign in to your account before approving authorization')
          });
        }
        const body = await readJsonBody(req, 64 * 1024);
        const requestId = String(body?.request_id ?? '').trim();
        const userCode = String(body?.user_code ?? '').trim();

        const ent = auth.user.enterprise_id ? repo.getEnterpriseById(auth.user.enterprise_id) : null;
        const orgSlug = auth.user.enterprise_slug || ent?.slug || 'default';
        const enterpriseName = auth.user.enterprise_name || ent?.name || tr('默认企业', 'Default Enterprise');

        const apiKey = repo.issueUserApiKey(auth.user.id, 'cli-login');
        if (!apiKey) {
          return sendJson(res, 404, { error: tr('用户不存在', 'User not found') });
        }

        const payload = {
          server_url: getBaseUrl(req, config),
          api_key: apiKey,
          org: orgSlug,
          enterprise_name: enterpriseName,
          employee: {
            id: auth.user.employee_id || auth.user.username,
            name: auth.user.display_name || auth.user.username,
            email: auth.user.email || '',
            department: auth.user.department_name || ''
          }
        };

        const outcome = repo.approveCliAuthRequest(requestId, userCode, payload);
        if (!outcome.ok) {
          const status = outcome.status === 'not_found' ? 404 : 400;
          return sendJson(res, status, { error: outcome.error, status: outcome.status });
        }
        const deeplinkUrl = `agentflow://auth/callback?exchange_code=${encodeURIComponent(outcome.exchange_code || '')}`;
        return sendJson(res, 200, {
          ok: true,
          user_code: outcome.user_code,
          exchange_code: outcome.exchange_code,
          deeplink_url: deeplinkUrl,
          org: orgSlug,
          enterprise_name: enterpriseName,
          employee: payload.employee
        });
      }

      if (method === 'POST' && pathname === '/api/auth/cli/exchange') {
        const ipKey = `cli-exchange:${getClientIp(req)}`;
        const rate = cliExchangeRateLimiter.check(ipKey);
        if (!rate.allowed) {
          return sendJson(
            res,
            429,
            {
              status: 'rate_limited',
              error: tr(
                `尝试次数过多，请在 ${rate.retryAfterSec} 秒后重试`,
                `Too many attempts, please retry in ${rate.retryAfterSec}s`
              )
            },
            { 'Retry-After': String(rate.retryAfterSec) }
          );
        }

        const body = await readJsonBody(req, 32 * 1024);
        const exchangeCode = String(body?.exchange_code ?? body?.code ?? '').trim();
        if (!exchangeCode) {
          return sendJson(res, 400, {
            status: 'invalid',
            error: tr('请输入授权码', 'Please enter the authorization code')
          });
        }

        const outcome = repo.exchangeCliAuthCode(exchangeCode);
        if (outcome.status === 'approved') {
          cliExchangeRateLimiter.reset(ipKey);
          return sendJson(res, 200, outcome);
        }
        if (outcome.status === 'consumed') {
          return sendJson(res, 409, {
            status: 'consumed',
            error: tr('该授权码已被使用', 'This authorization code has already been used')
          });
        }
        if (outcome.status === 'expired') {
          return sendJson(res, 410, {
            status: 'expired',
            error: tr('授权码已过期，请在客户端重新发起授权', 'Authorization code expired; please restart login in the client')
          });
        }
        cliExchangeRateLimiter.recordFailure(ipKey);
        const statusCode = outcome.status === 'invalid' ? 400 : 404;
        return sendJson(res, statusCode, {
          status: outcome.status,
          error:
            outcome.status === 'invalid'
              ? tr('授权码格式无效，请核对后重试', 'Invalid authorization code format; please check and retry')
              : tr('授权码无效或已失效', 'Authorization code is invalid or expired')
        });
      }

      if (method === 'POST' && pathname === '/api/auth/cli/poll') {
        const body = await readJsonBody(req, 64 * 1024);
        const requestId = String(body?.request_id ?? '').trim();
        const pollSecret = String(body?.poll_secret ?? '').trim();
        const resPoll = repo.consumeCliAuthRequest(requestId, pollSecret);
        if (resPoll.status === 'unauthorized') {
          return sendJson(res, 401, { error: 'Invalid poll secret' });
        }
        if (resPoll.status === 'invalid') {
          return sendJson(res, 400, { error: 'Missing request_id or poll_secret' });
        }
        return sendJson(res, 200, resPoll);
      }

      // 2. Ingestion endpoints
      if (method === 'POST' && (pathname === '/api/v1/events' || pathname === '/api/v1/events/batch')) {
        const providedKey = extractApiKey(req);
        let forcedEnterpriseId = '';
        let authenticatedUser = null;

        if (providedKey) {
          if (providedKey.startsWith('mr_pat_')) {
            const patUser =
              typeof repo.getUserByApiToken === 'function' ? repo.getUserByApiToken(providedKey) : null;
            if (!patUser) {
              return sendJson(res, 401, { error: 'Unauthorized: invalid personal API key' });
            }
            authenticatedUser = patUser;
          } else {
            const matchedEnt = repo.getEnterpriseByIngestKey(providedKey);
            if (matchedEnt) {
              forcedEnterpriseId = matchedEnt.id;
            } else if (config.ingestApiKey && safeKeyEqual(providedKey, config.ingestApiKey)) {
              forcedEnterpriseId = '';
            } else if (providedKey.startsWith('mr_ing_') || config.ingestApiKey) {
              return sendJson(res, 401, { error: 'Unauthorized: invalid or missing ingest API key' });
            }
          }
        } else if (config.ingestApiKey) {
          return sendJson(res, 401, { error: 'Unauthorized: invalid or missing ingest API key' });
        }

        const body = await readJsonBody(req, 10 * 1024 * 1024);
        let events;
        if (pathname === '/api/v1/events/batch') {
          if (Array.isArray(body)) {
            events = body;
          } else if (body && Array.isArray(body.events)) {
            events = body.events;
          } else {
            return sendJson(res, 400, { error: 'Expected { events: [...] } or an array of events' });
          }
        } else {
          if (Array.isArray(body)) {
            events = body;
          } else if (body && Array.isArray(body.events)) {
            events = body.events;
          } else if (body && body.event && typeof body.event === 'object') {
            events = [body.event];
          } else if (body && typeof body === 'object') {
            events = [body];
          } else {
            return sendJson(res, 400, { error: 'Expected an event JSON object' });
          }
        }

        try {
          const result = repo.ingestEvents(events, {
            enterpriseId: forcedEnterpriseId,
            authenticatedUser
          });
          return sendJson(res, 200, result);
        } catch (err) {
          return sendJson(res, 400, { error: err?.message || 'Invalid event payload' });
        }
      }

      // 2.5 Public read-only shared session links & artifact downloads (no authentication required)
      const publicArtifactDownloadMatch = pathname.match(
        /^\/api(?:\/v1)?\/public\/shares\/([^/]+)\/artifacts\/([^/]+)\/download$/
      );
      if ((method === 'GET' || method === 'HEAD') && publicArtifactDownloadMatch) {
        const token = decodePathParam(publicArtifactDownloadMatch[1]);
        const artifactId = decodePathParam(publicArtifactDownloadMatch[2]);
        const { artifact, file_path } = repo.getPublicShareLinkArtifactForDownload(token, artifactId);
        const inlineReq = sp.get('inline') === '1' || sp.get('inline') === 'true';
        return sendArtifactDownload(req, res, file_path, artifact, inlineReq);
      }

      const publicShareMatch = pathname.match(/^\/api\/public\/shares\/([^/]+)$/);
      if (method === 'GET' && publicShareMatch) {
        const token = decodePathParam(publicShareMatch[1]);
        const data = repo.getPublicSharedSessionByToken(token, {
          limit: sp.get('limit'),
          record_view: sp.get('record_view') !== 'false',
          baseUrl: getBaseUrl(req, config)
        });
        return sendJson(res, 200, data);
      }

      // 3. Protected Admin / RBAC REST APIs
      if (pathname.startsWith('/api/v1/')) {
        const auth = resolveAdminAuth(req);
        if (!auth.authenticated) {
          return sendJson(res, 401, { error: 'Unauthorized: please log in or provide a valid admin API key' });
        }

        const role = effectiveRole(auth);
        const getScope = () =>
          repo.resolveUserScope(auth.user, {
            enterpriseId: sp.get('enterprise_id') || ''
          });

        const readAnalyticsQuery = () => {
          const mineRaw = sp.get('mine_only');
          return {
            days: sp.get('days'),
            startDate: sp.get('start_date') || '',
            endDate: sp.get('end_date') || '',
            tzOffsetMin: sp.get('tz_offset') ?? sp.get('tz_offset_min') ?? '',
            department: sp.get('department') || '',
            departmentId: sp.get('department_id') || '',
            employeeId: sp.get('employee_id') || '',
            model: sp.get('model') || '',
            agent: sp.get('agent') || '',
            mineOnly: mineRaw === '1' || mineRaw === 'true'
          };
        };

        // 3.1 Analytics endpoints (all scoped by RBAC)
        if (method === 'GET' && pathname === '/api/v1/dashboard/overview') {
          return sendJson(
            res,
            200,
            repo.getDashboardOverview({
              ...readAnalyticsQuery(),
              scope: getScope(),
              user: auth.user
            })
          );
        }

        if (method === 'GET' && pathname === '/api/v1/projects') {
          return sendJson(
            res,
            200,
            repo.listProjects({
              ...readAnalyticsQuery(),
              scope: getScope()
            })
          );
        }

        const projAliasMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+?)(?:\/alias)?$/);
        if (projAliasMatch && (method === 'PATCH' || method === 'PUT')) {
          if (role !== 'super_admin' && role !== 'org_admin' && role !== 'dept_admin') {
            return sendJson(res, 403, {
              error: tr('Forbidden: 仅管理员可修改项目显示名', 'Forbidden: Only admins can update project display names')
            });
          }
          const projectKey = decodeURIComponent(projAliasMatch[1]);
          const body = await readJsonBody(req, 32 * 1024);
          const enterpriseId =
            role === 'super_admin'
              ? String(body?.enterprise_id || sp.get('enterprise_id') || '').trim()
              : String(auth.user?.enterprise_id || 'ent-default').trim();
          const result = repo.setProjectAlias({
            enterpriseId,
            projectKey,
            displayName: body?.display_name ?? body?.project_name ?? '',
            updatedBy: auth.user?.username || 'admin'
          });
          return sendJson(res, 200, { ok: true, ...result });
        }

        const projMatch = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/timeline$/);
        if (method === 'GET' && projMatch) {
          const projectKey = decodeURIComponent(projMatch[1]);
          const data = repo.getProjectTimeline(projectKey, {
            ...readAnalyticsQuery(),
            limit: sp.get('limit'),
            sessionId: sp.get('session_id') || '',
            scope: getScope()
          });
          if (!data) {
            return sendJson(res, 404, { error: `Project not found: ${projectKey}` });
          }
          return sendJson(res, 200, data);
        }

        if (method === 'GET' && pathname === '/api/v1/employees') {
          return sendJson(
            res,
            200,
            repo.listEmployees({
              ...readAnalyticsQuery(),
              scope: getScope()
            })
          );
        }

        const empMatch = pathname.match(/^\/api\/v1\/employees\/([^/]+)\/activity$/);
        if (method === 'GET' && empMatch) {
          const employeeId = decodeURIComponent(empMatch[1]);
          const data = repo.getEmployeeActivity(employeeId, {
            ...readAnalyticsQuery(),
            limit: sp.get('limit'),
            scope: getScope()
          });
          if (!data) {
            return sendJson(res, 404, { error: `Employee not found: ${employeeId}` });
          }
          return sendJson(res, 200, data);
        }

        if (method === 'GET' && pathname === '/api/v1/tokens/usage') {
          return sendJson(
            res,
            200,
            repo.getTokenUsage({
              days: sp.get('days'),
              group_by: sp.get('group_by') || 'day',
              scope: getScope()
            })
          );
        }

        if (method === 'GET' && pathname === '/api/v1/events/search') {
          return sendJson(
            res,
            200,
            repo.searchEvents({
              q: sp.get('q') || '',
              project: sp.get('project') || '',
              employee: sp.get('employee') || '',
              agent: sp.get('agent') || '',
              department: sp.get('department') || '',
              model: sp.get('model') || '',
              days: sp.get('days'),
              limit: sp.get('limit'),
              scope: getScope()
            })
          );
        }

        // Global FTS5 search across knowledge, events, and accessible shared relays
        if (method === 'GET' && pathname === '/api/v1/search') {
          const mineRaw = sp.get('mine_only');
          return sendJson(
            res,
            200,
            repo.globalSearch({
              q: sp.get('q') || '',
              types: sp.get('types') || 'events,knowledge,shares',
              project: sp.get('project') || '',
              employee: sp.get('employee') || '',
              agent: sp.get('agent') || '',
              department: sp.get('department') || '',
              model: sp.get('model') || '',
              category: sp.get('category') || '',
              days: sp.get('days') || 30,
              limit: sp.get('limit') || 20,
              mineOnly: mineRaw === '1' || mineRaw === 'true',
              scope: getScope(),
              user: auth.user
            })
          );
        }

        // Team Memory (Knowledge Notes) endpoints
        if (method === 'GET' && pathname === '/api/v1/knowledge') {
          return sendJson(
            res,
            200,
            repo.listKnowledgeNotes({
              q: sp.get('q') || '',
              project: sp.get('project') || '',
              category: sp.get('category') || '',
              tag: sp.get('tag') || '',
              status: sp.get('status') || 'active',
              limit: sp.get('limit') || 50,
              offset: sp.get('offset') || 0,
              user: auth.user,
              scope: getScope()
            })
          );
        }

        if (method === 'POST' && pathname === '/api/v1/knowledge') {
          const body = await readJsonBody(req, 256 * 1024);
          const note = repo.createKnowledgeNote(body, { user: auth.user, scope: getScope() });
          return sendJson(res, 201, { ok: true, note });
        }

        const knowledgeDetailMatch = pathname.match(/^\/api\/v1\/knowledge\/([^/]+)$/);
        if (knowledgeDetailMatch) {
          const noteId = decodeURIComponent(knowledgeDetailMatch[1]);
          if (method === 'GET') {
            return sendJson(
              res,
              200,
              { note: repo.getKnowledgeNote(noteId, { user: auth.user, scope: getScope() }) }
            );
          }
          if (method === 'PATCH') {
            const body = await readJsonBody(req, 256 * 1024);
            const note = repo.updateKnowledgeNote(noteId, body, { user: auth.user, scope: getScope() });
            return sendJson(res, 200, { ok: true, note });
          }
          if (method === 'DELETE') {
            const hard = sp.get('hard') === 'true' || sp.get('hard') === '1';
            return sendJson(res, 200, repo.deleteKnowledgeNote(noteId, { user: auth.user, scope: getScope(), hard }));
          }
        }

        if (method === 'GET' && pathname === '/api/v1/mcp/config') {
          return sendJson(res, 200, buildMcpConfigPayload(req, config));
        }

        // 3.12 Remote Session Management endpoints
        if (method === 'GET' && pathname === '/api/v1/sessions') {
          const mineRaw = sp.get('mine_only');
          return sendJson(
            res,
            200,
            repo.listRemoteSessions({
              days: sp.get('days'),
              startDate: sp.get('start_date') || '',
              endDate: sp.get('end_date') || '',
              tzOffsetMin: sp.get('tz_offset') ?? sp.get('tz_offset_min') ?? '',
              agent: sp.get('agent') || '',
              project: sp.get('project') || '',
              q: sp.get('q') || '',
              limit: sp.get('limit'),
              mineOnly: mineRaw === '1' || mineRaw === 'true',
              employeeId: sp.get('employee_id') || '',
              scope: getScope(),
              user: auth.user
            })
          );
        }

        if (method === 'POST' && pathname === '/api/v1/sessions/batch-delete') {
          const body = await readJsonBody(req, 128 * 1024);
          const sessionIds = Array.isArray(body) ? body : body?.session_ids;
          const result = repo.batchDeleteRemoteSessions(sessionIds, {
            scope: getScope(),
            user: auth.user
          });
          return sendJson(res, 200, result);
        }

        const sessionDetailMatch = pathname.match(/^\/api\/v1\/sessions\/([^/]+)$/);
        if (sessionDetailMatch) {
          const sessionId = decodePathParam(sessionDetailMatch[1]);
          if (method === 'GET') {
            const detail = repo.getRemoteSessionDetail(sessionId, {
              limit: sp.get('limit'),
              scope: getScope(),
              user: auth.user,
              baseUrl: getBaseUrl(req, config)
            });
            return sendJson(res, 200, detail);
          }
          if (method === 'DELETE') {
            const result = repo.deleteRemoteSession(sessionId, {
              scope: getScope(),
              user: auth.user
            });
            return sendJson(res, 200, result);
          }
        }

        // 3.15 Session Sharing & Relay Handoff endpoints
        if (method === 'GET' && pathname === '/api/v1/shares/links') {
          const revokedRaw = sp.get('include_revoked');
          return sendJson(
            res,
            200,
            repo.listSessionShareLinks(
              {
                session_id: sp.get('session_id') || '',
                include_revoked: revokedRaw === 'true' || revokedRaw === '1',
                enterpriseId: sp.get('enterprise_id') || ''
              },
              {
                user: auth.user,
                baseUrl: getBaseUrl(req, config)
              }
            )
          );
        }

        if (method === 'POST' && pathname === '/api/v1/shares/links') {
          const body = await readJsonBody(req, 128 * 1024);
          const link = repo.createSessionShareLink(body, {
            user: auth.user,
            scope: getScope(),
            baseUrl: getBaseUrl(req, config)
          });
          return sendJson(res, 201, { ok: true, link });
        }

        const linkArtifactCreateMatch = pathname.match(/^\/api\/v1\/shares\/links\/([^/]+)\/artifacts$/);
        if (method === 'POST' && linkArtifactCreateMatch) {
          const linkId = decodePathParam(linkArtifactCreateMatch[1]);
          const uploaded = await parseArtifactUpload(req, sp, config);
          try {
            const artifact = repo.createShareLinkArtifact(linkId, uploaded, { user: auth.user });
            return sendJson(res, 201, { ok: true, artifact });
          } catch (err) {
            if (uploaded.temp_file_path) {
              try {
                fs.unlinkSync(uploaded.temp_file_path);
              } catch {
                // Ignore temp cleanup
              }
            }
            throw err;
          }
        }

        const linkArtifactItemMatch = pathname.match(
          /^\/api\/v1\/shares\/links\/([^/]+)\/artifacts\/([^/]+)$/
        );
        if (method === 'DELETE' && linkArtifactItemMatch) {
          const linkId = decodePathParam(linkArtifactItemMatch[1]);
          const artifactId = decodePathParam(linkArtifactItemMatch[2]);
          const result = repo.deleteShareLinkArtifact(linkId, artifactId, { user: auth.user });
          return sendJson(res, 200, result);
        }

        const shareLinkMatch = pathname.match(/^\/api\/v1\/shares\/links\/([^/]+)$/);
        if (method === 'DELETE' && shareLinkMatch) {
          const linkId = decodePathParam(shareLinkMatch[1]);
          const result = repo.revokeSessionShareLink(linkId, { user: auth.user });
          return sendJson(res, 200, result);
        }

        if (method === 'GET' && pathname === '/api/v1/shares/colleagues') {
          return sendJson(
            res,
            200,
            repo.listShareColleagues({
              enterpriseId: sp.get('enterprise_id') || '',
              user: auth.user
            })
          );
        }

        if (method === 'GET' && pathname === '/api/v1/shares/my-sessions') {
          return sendJson(
            res,
            200,
            repo.listShareableSessions({
              days: sp.get('days'),
              q: sp.get('q') || '',
              limit: sp.get('limit'),
              scope: getScope()
            })
          );
        }

        if (method === 'GET' && pathname === '/api/v1/shares') {
          const unackRaw = sp.get('unacknowledged_only');
          const revokedRaw = sp.get('include_revoked');
          const listPayload = repo.listSharedSessions(
            {
              box: sp.get('box') || 'received',
              stage: sp.get('stage') || '',
              project: sp.get('project') || '',
              q: sp.get('q') || '',
              unacknowledged_only: unackRaw === 'true' || unackRaw === '1',
              include_revoked: revokedRaw === 'true' || revokedRaw === '1',
              enterpriseId: sp.get('enterprise_id') || '',
              limit: sp.get('limit')
            },
            { user: auth.user }
          );
          return sendJson(res, 200, resolveShareMcpPrompts(listPayload, req, config));
        }

        if (method === 'POST' && pathname === '/api/v1/shares') {
          const body = await readJsonBody(req, 128 * 1024);
          const share = repo.createSessionShare(body, {
            user: auth.user,
            scope: getScope()
          });
          return sendJson(res, 201, resolveShareMcpPrompts({ ok: true, share }, req, config));
        }

        const shareAckMatch = pathname.match(/^\/api\/v1\/shares\/([^/]+)\/ack$/);
        if (method === 'POST' && shareAckMatch) {
          const shareId = decodeURIComponent(shareAckMatch[1]);
          const body = await readOptionalJsonBody(req, 64 * 1024);
          const result = repo.acknowledgeSharedSession(
            shareId,
            {
              memory_note: body?.memory_note ?? '',
              linked_session_id: body?.linked_session_id ?? '',
              status: body?.status ?? 'acknowledged'
            },
            { user: auth.user }
          );
          return sendJson(res, 200, result);
        }

        const shareArtifactDownloadMatch = pathname.match(
          /^\/api\/v1\/shares\/([^/]+)\/artifacts\/([^/]+)\/download$/
        );
        if ((method === 'GET' || method === 'HEAD') && shareArtifactDownloadMatch) {
          const shareId = decodePathParam(shareArtifactDownloadMatch[1]);
          const artifactId = decodePathParam(shareArtifactDownloadMatch[2]);
          const { artifact, file_path } = repo.getShareArtifactForDownload(shareId, artifactId, {
            user: auth.user
          });
          const inlineReq = sp.get('inline') === '1' || sp.get('inline') === 'true';
          return sendArtifactDownload(req, res, file_path, artifact, inlineReq);
        }

        const shareArtifactCreateMatch = pathname.match(/^\/api\/v1\/shares\/([^/]+)\/artifacts$/);
        if (method === 'POST' && shareArtifactCreateMatch) {
          const shareId = decodePathParam(shareArtifactCreateMatch[1]);
          const uploaded = await parseArtifactUpload(req, sp, config);
          try {
            const artifact = repo.createShareArtifact(shareId, uploaded, { user: auth.user });
            const mcp_prompt = repo.getShareMcpPrompt(shareId, { user: auth.user });
            return sendJson(res, 201, resolveShareMcpPrompts({ ok: true, artifact, mcp_prompt }, req, config));
          } catch (err) {
            if (uploaded.temp_file_path) {
              try {
                fs.unlinkSync(uploaded.temp_file_path);
              } catch {
                // Ignore temp cleanup
              }
            }
            throw err;
          }
        }

        const shareArtifactItemMatch = pathname.match(/^\/api\/v1\/shares\/([^/]+)\/artifacts\/([^/]+)$/);
        if (shareArtifactItemMatch && method === 'GET') {
          const shareId = decodePathParam(shareArtifactItemMatch[1]);
          const artifactId = decodePathParam(shareArtifactItemMatch[2]);
          const result = repo.getShareArtifactContent(
            shareId,
            artifactId,
            {
              offset: sp.get('offset'),
              max_chars: sp.get('max_chars'),
              include_image: sp.get('include_image') !== 'false'
            },
            { user: auth.user }
          );
          return sendJson(res, 200, resolveShareMcpPrompts(result, req, config));
        }
        if (method === 'DELETE' && shareArtifactItemMatch) {
          const shareId = decodePathParam(shareArtifactItemMatch[1]);
          const artifactId = decodePathParam(shareArtifactItemMatch[2]);
          const result = repo.deleteShareArtifact(shareId, artifactId, { user: auth.user });
          const mcp_prompt = repo.getShareMcpPrompt(shareId, { user: auth.user });
          return sendJson(res, 200, resolveShareMcpPrompts({ ...result, mcp_prompt }, req, config));
        }

        const shareDetailMatch = pathname.match(/^\/api\/v1\/shares\/([^/]+)$/);
        if (shareDetailMatch) {
          const shareId = decodeURIComponent(shareDetailMatch[1]);
          if (method === 'GET') {
            const detail = repo.getSharedSession(
              shareId,
              {
                limit: sp.get('limit'),
                include_events: sp.get('include_events') !== 'false',
                record_view: sp.get('record_view') !== 'false'
              },
              { user: auth.user }
            );
            return sendJson(res, 200, resolveShareMcpPrompts(detail, req, config));
          }
          if (method === 'PATCH') {
            const body = await readJsonBody(req, 128 * 1024);
            const share = repo.updateSessionShare(shareId, body, { user: auth.user });
            return sendJson(res, 200, resolveShareMcpPrompts({ ok: true, share }, req, config));
          }
          if (method === 'DELETE') {
            const result = repo.revokeSessionShare(shareId, { user: auth.user });
            return sendJson(res, 200, result);
          }
        }

        // 3.2 Enterprise management endpoints
        if (method === 'GET' && pathname === '/api/v1/enterprises') {
          return sendJson(res, 200, { enterprises: repo.listEnterprisesForUser(auth.user) });
        }

        if (method === 'POST' && pathname === '/api/v1/enterprises') {
          if (role !== 'super_admin') {
            return sendJson(res, 403, {
              error: tr('Forbidden: 仅平台超级管理员可创建企业', 'Forbidden: Only platform super admins can create enterprises')
            });
          }
          const body = await readJsonBody(req, 64 * 1024);
          const enterprise = repo.createEnterprise({
            name: body?.name,
            slug: body?.slug
          });
          return sendJson(res, 201, { ok: true, enterprise });
        }

        const rotateEntMatch = pathname.match(/^\/api\/v1\/enterprises\/([^/]+)\/rotate-ingest-key$/);
        if (method === 'POST' && rotateEntMatch) {
          const entId = decodeURIComponent(rotateEntMatch[1]);
          const allowed =
            role === 'super_admin' || (role === 'org_admin' && auth.user?.enterprise_id === entId);
          if (!allowed) {
            return sendJson(res, 403, {
              error: tr('Forbidden: 无权轮换该企业的上报密钥', 'Forbidden: Not allowed to rotate the ingest key for this enterprise')
            });
          }
          const enterprise = repo.rotateEnterpriseIngestKey(entId);
          if (!enterprise) {
            return sendJson(res, 404, { error: `Enterprise not found: ${entId}` });
          }
          return sendJson(res, 200, { ok: true, enterprise });
        }

        // 3.3 Organization tree & department endpoints
        if (method === 'GET' && pathname === '/api/v1/org/tree') {
          const data = repo.getOrgTree({
            enterpriseId: sp.get('enterprise_id') || '',
            user: auth.user
          });
          if (!data.enterprise) {
            return sendJson(res, 404, { error: 'Enterprise not found' });
          }
          return sendJson(res, 200, data);
        }

        if (method === 'POST' && pathname === '/api/v1/org/departments') {
          if (role !== 'super_admin' && role !== 'org_admin') {
            return sendJson(res, 403, {
              error: tr('Forbidden: 无权创建部门', 'Forbidden: Not allowed to create departments')
            });
          }
          const body = await readJsonBody(req, 64 * 1024);
          let targetEntId = body?.enterprise_id ? String(body.enterprise_id).trim() : '';
          if (role === 'org_admin') {
            if (targetEntId && targetEntId !== auth.user?.enterprise_id) {
              return sendJson(res, 403, {
                error: tr('Forbidden: 企业管理员不可跨企业创建部门', 'Forbidden: Org admins cannot create departments across enterprises')
              });
            }
            targetEntId = auth.user?.enterprise_id || '';
          } else if (!targetEntId) {
            targetEntId = 'ent-default';
          }

          const department = repo.createDepartment({
            enterprise_id: targetEntId,
            parent_id: body?.parent_id ?? null,
            name: body?.name,
            code: body?.code ?? '',
            sort_order: body?.sort_order ?? 0
          });
          return sendJson(res, 201, { ok: true, department });
        }

        const deptMatch = pathname.match(/^\/api\/v1\/org\/departments\/([^/]+)$/);
        if (deptMatch && (method === 'PATCH' || method === 'DELETE')) {
          if (role !== 'super_admin' && role !== 'org_admin') {
            return sendJson(res, 403, {
              error: tr('Forbidden: 无权操作部门', 'Forbidden: Not allowed to manage departments')
            });
          }
          const deptId = decodeURIComponent(deptMatch[1]);
          const existing = repo.getDepartmentById(deptId);
          if (!existing) {
            return sendJson(res, 404, { error: `Department not found: ${deptId}` });
          }
          if (role === 'org_admin' && existing.enterprise_id !== auth.user?.enterprise_id) {
            return sendJson(res, 403, {
              error: tr('Forbidden: 企业管理员不可操作其他企业的部门', 'Forbidden: Org admins cannot manage departments of other enterprises')
            });
          }

          if (method === 'PATCH') {
            const body = await readJsonBody(req, 64 * 1024);
            const department = repo.updateDepartment(deptId, {
              name: body?.name,
              code: body?.code,
              sort_order: body?.sort_order,
              parent_id: body?.parent_id
            });
            return sendJson(res, 200, { ok: true, department });
          }

          repo.deleteDepartment(deptId);
          return sendJson(res, 200, { ok: true });
        }

        // 3.4 Organization user management endpoints
        if (pathname === '/api/v1/org/users' && method === 'GET') {
          if (role !== 'super_admin' && role !== 'org_admin') {
            return sendJson(res, 403, {
              error: tr(
                'Forbidden: 仅超级管理员或企业管理员可查看成员列表',
                'Forbidden: Only super admins or org admins can list organization members'
              )
            });
          }
          const reqEntId = String(sp.get('enterprise_id') || '').trim();
          if (role === 'org_admin') {
            if (reqEntId && reqEntId !== auth.user?.enterprise_id) {
              return sendJson(res, 403, {
                error: tr('Forbidden: 企业管理员不可跨企业查看成员', 'Forbidden: Org admins cannot view members of other enterprises')
              });
            }
            return sendJson(res, 200, {
              users: repo.listOrgUsers({ enterpriseId: auth.user?.enterprise_id || '' })
            });
          }
          return sendJson(res, 200, { users: repo.listOrgUsers({ enterpriseId: reqEntId }) });
        }

        if (pathname === '/api/v1/org/users' && method === 'POST') {
          if (role !== 'super_admin' && role !== 'org_admin') {
            return sendJson(res, 403, {
              error: tr('Forbidden: 无权创建成员账号', 'Forbidden: Not allowed to create member accounts')
            });
          }
          const body = await readJsonBody(req, 64 * 1024);
          let targetEntId = body?.enterprise_id;
          if (role === 'org_admin') {
            if (String(body?.role || '') === 'super_admin') {
              return sendJson(res, 403, {
                error: tr('Forbidden: 企业管理员不可创建超级管理员', 'Forbidden: Org admins cannot create super admins')
              });
            }
            if (targetEntId && String(targetEntId).trim() !== auth.user?.enterprise_id) {
              return sendJson(res, 403, {
                error: tr('Forbidden: 企业管理员不可跨企业创建成员', 'Forbidden: Org admins cannot create members across enterprises')
              });
            }
            targetEntId = auth.user?.enterprise_id;
          }
          const user = repo.createOrgUser({
            username: body?.username,
            password: body?.password,
            display_name: body?.display_name,
            role: body?.role || 'employee',
            enterprise_id: targetEntId,
            department_id: body?.department_id ?? null,
            employee_id: body?.employee_id ? String(body.employee_id).trim() : undefined,
            email: body?.email ?? '',
            must_change_password: body?.must_change_password ?? false
          });
          return sendJson(res, 201, { ok: true, user });
        }

        const userMatch = pathname.match(/^\/api\/v1\/org\/users\/([^/]+)$/);
        if (userMatch && (method === 'PATCH' || method === 'DELETE')) {
          if (role !== 'super_admin' && role !== 'org_admin') {
            return sendJson(res, 403, {
              error: tr('Forbidden: 无权修改或删除成员账号', 'Forbidden: Not allowed to update or delete member accounts')
            });
          }
          const targetId = Number(decodeURIComponent(userMatch[1]));
          if (!Number.isFinite(targetId) || targetId <= 0) {
            return sendJson(res, 400, { error: 'Invalid user id' });
          }
          const target = repo.getUserById(targetId);
          if (!target) {
            return sendJson(res, 404, { error: `User not found: ${targetId}` });
          }

          if (role === 'org_admin') {
            if (target.enterprise_id !== auth.user?.enterprise_id || target.role === 'super_admin') {
              return sendJson(res, 403, {
                error: tr(
                  'Forbidden: 无权操作其他企业或超级管理员账号',
                  'Forbidden: Not allowed to manage users of other enterprises or super admins'
                )
              });
            }
          }

          if (method === 'PATCH') {
            const body = await readJsonBody(req, 64 * 1024);
            if (role === 'org_admin') {
              if (body?.role !== undefined && String(body.role) === 'super_admin') {
                return sendJson(res, 403, {
                  error: tr(
                    'Forbidden: 企业管理员不可提升账号为超级管理员',
                    'Forbidden: Org admins cannot promote accounts to super admin'
                  )
                });
              }
              if (body?.enterprise_id !== undefined && body.enterprise_id !== auth.user?.enterprise_id) {
                return sendJson(res, 403, {
                  error: tr(
                    'Forbidden: 企业管理员不可跨企业迁移成员',
                    'Forbidden: Org admins cannot move members across enterprises'
                  )
                });
              }
            }
            const updated = repo.updateOrgUser(targetId, body);
            return sendJson(res, 200, { ok: true, user: updated });
          }

          // DELETE
          if (auth.user?.id && Number(auth.user.id) === targetId) {
            return sendJson(res, 400, {
              error: tr('不能删除当前登录账号自己', 'Cannot delete your own currently signed-in account')
            });
          }
          repo.deleteOrgUser(targetId);
          return sendJson(res, 200, { ok: true });
        }

        return sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
      }

      // 4. Streamable HTTP MCP Endpoint (/mcp)
      if (pathname === '/mcp') {
        const auth = resolveAdminAuth(req);
        if (auth.invalidCredential) {
          return sendJson(res, 401, { error: 'Unauthorized: invalid MCP token or API key' });
        }
        if (!auth.authenticated && (config.authEnabled || config.adminApiKey)) {
          return sendJson(res, 401, {
            error: 'Unauthorized: please provide a valid personal API key (mr_pat_...) or admin API key'
          });
        }

        // When ADMIN_API_KEY is unset and no credentials are supplied, preserve local compatibility
        const mcpUser = auth.authenticated ? auth.user : null;
        const mcpScope = repo.resolveUserScope(mcpUser);

        if (method === 'POST') {
          const payload = await readJsonBody(req, 2 * 1024 * 1024);
          const incomingSessionId = String(req.headers['mcp-session-id'] || '').trim();
          const isInitialize =
            payload && !Array.isArray(payload) && payload.method === 'initialize';
          const sessionId = incomingSessionId || (isInitialize ? crypto.randomUUID() : '');

          const result = await mcp.handlePayload(payload, {
            scope: mcpScope,
            user: mcpUser,
            baseUrl: getBaseUrl(req, config)
          });
          const extraHeaders = sessionId ? { 'Mcp-Session-Id': sessionId } : {};

          if (result === null) {
            return sendEmpty(res, 202, extraHeaders);
          }
          return sendJson(res, 200, result, extraHeaders);
        }

        if (method === 'DELETE') {
          return sendJson(res, 200, { ok: true });
        }

        if (method === 'GET') {
          return sendJson(
            res,
            405,
            { error: 'Method Not Allowed: use POST /mcp for Streamable HTTP JSON-RPC' },
            { Allow: 'POST, DELETE, OPTIONS' }
          );
        }

        return sendJson(res, 405, { error: 'Method Not Allowed' });
      }

      // 4.5 Public binary downloads & manifest (/downloads/manifest.json, /downloads/:filename)
      if ((method === 'GET' || method === 'HEAD') && pathname === '/downloads/manifest.json') {
        const body = JSON.stringify(buildDownloadsManifest(config));
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-cache',
          ...CORS_HEADERS
        });
        if (method === 'HEAD') {
          res.end();
        } else {
          res.end(body);
        }
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/downloads/patches/')) {
        return servePatchFile(req, res, pathname, config);
      }

      if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/downloads/')) {
        return serveDownloadFile(req, res, pathname, config);
      }

      // 5. Static Dashboard UI files (also route /s/:token to SPA index.html for public share links)
      if (method === 'GET' || method === 'HEAD') {
        const staticTarget = /^\/s\/[^/]+$/.test(pathname) ? '/' : pathname;
        return serveStaticFile(req, res, staticTarget, config.publicDir);
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err?.statusCode || 500;
      return sendJson(res, status, { error: err?.message || 'Internal server error' });
    }
    });
  };
}
