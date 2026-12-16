import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PACKAGE_ROOT = path.resolve(__dirname, '..');
export const VERSION = '0.2.32';

/**
 * Per-1M-token USD pricing table for cost estimation.
 * Prices are approximate list rates in USD per 1,000,000 tokens.
 */
export const MODEL_PRICING = [
  // Anthropic Claude
  { match: /^claude-opus-4|^claude-4-opus/, pricing: { input: 15.0, output: 75.0, cache_read: 1.5, cache_creation: 18.75, reasoning: 75.0 } },
  { match: /^claude-sonnet-4|^claude-4-sonnet|^claude-3-7-sonnet|^claude-3-5-sonnet/, pricing: { input: 3.0, output: 15.0, cache_read: 0.3, cache_creation: 3.75, reasoning: 15.0 } },
  { match: /^claude-haiku-4|^claude-3-5-haiku|^claude-3-haiku/, pricing: { input: 0.8, output: 4.0, cache_read: 0.08, cache_creation: 1.0, reasoning: 4.0 } },

  // OpenAI GPT & Codex / o-series
  { match: /^gpt-5-codex|^gpt-5(\b|-)|^codex/, pricing: { input: 1.25, output: 10.0, cache_read: 0.125, cache_creation: 1.25, reasoning: 10.0 } },
  { match: /^gpt-4\.1-mini|^gpt-4o-mini|^o4-mini|^o3-mini|^codex-mini/, pricing: { input: 0.4, output: 1.6, cache_read: 0.1, cache_creation: 0.4, reasoning: 1.6 } },
  { match: /^gpt-4\.1|^gpt-4o|^o3(\b|-)|^o1(\b|-)/, pricing: { input: 2.5, output: 10.0, cache_read: 0.625, cache_creation: 2.5, reasoning: 10.0 } },

  // Google Gemini
  { match: /^gemini-3-pro|^gemini-2\.5-pro|^gemini-1\.5-pro/, pricing: { input: 1.25, output: 10.0, cache_read: 0.31, cache_creation: 1.25, reasoning: 10.0 } },
  { match: /^gemini-2\.5-flash|^gemini-2\.0-flash|^gemini-3-flash|^gemini-flash/, pricing: { input: 0.15, output: 0.6, cache_read: 0.0375, cache_creation: 0.15, reasoning: 0.6 } },

  // Tencent Hunyuan
  { match: /^hunyuan-turbos|^hunyuan-turbo/, pricing: { input: 0.12, output: 0.3, cache_read: 0.03, cache_creation: 0.12, reasoning: 0.3 } },
  { match: /^hunyuan-coder|^hunyuan-pro|^hunyuan-large|^hunyuan/, pricing: { input: 0.5, output: 2.0, cache_read: 0.1, cache_creation: 0.5, reasoning: 2.0 } },

  // DeepSeek / Qwen / GLM common coding models
  { match: /^deepseek-reasoner|^deepseek-r1/, pricing: { input: 0.55, output: 2.19, cache_read: 0.14, cache_creation: 0.55, reasoning: 2.19 } },
  { match: /^deepseek/, pricing: { input: 0.27, output: 1.1, cache_read: 0.07, cache_creation: 0.27, reasoning: 1.1 } },
  { match: /^qwen3-coder|^qwen-max|^qwen/, pricing: { input: 0.4, output: 1.6, cache_read: 0.1, cache_creation: 0.4, reasoning: 1.6 } },
  { match: /^glm/, pricing: { input: 0.3, output: 1.2, cache_read: 0.08, cache_creation: 0.3, reasoning: 1.2 } }
];

export const DEFAULT_PRICING = {
  input: 2.0,
  output: 8.0,
  cache_read: 0.2,
  cache_creation: 2.5,
  reasoning: 8.0
};

/**
 * Look up per-1M-token USD pricing for a model identifier.
 */
export function getModelPricing(model) {
  const normalized = String(model || '').trim().toLowerCase();
  if (!normalized || normalized === 'unknown') {
    return DEFAULT_PRICING;
  }
  for (const entry of MODEL_PRICING) {
    if (entry.match.test(normalized)) {
      return entry.pricing;
    }
  }
  return DEFAULT_PRICING;
}

/**
 * Estimate USD cost from model name and token counts.
 */
export function estimateCostUsd(model, tokens = {}) {
  const pricing = getModelPricing(model);
  const input = Math.max(0, Number(tokens.input_tokens) || 0);
  const output = Math.max(0, Number(tokens.output_tokens) || 0);
  const cacheRead = Math.max(0, Number(tokens.cache_read_tokens) || 0);
  const cacheCreation = Math.max(0, Number(tokens.cache_creation_tokens) || 0);
  const reasoning = Math.max(0, Number(tokens.reasoning_tokens) || 0);

  const usd =
    (input * pricing.input +
      output * pricing.output +
      cacheRead * pricing.cache_read +
      cacheCreation * pricing.cache_creation +
      reasoning * (pricing.reasoning ?? pricing.output)) /
    1_000_000;

  return Math.round(usd * 1_000_000) / 1_000_000;
}

function resolveDbPath(rawDbPath) {
  if (!rawDbPath) {
    return path.resolve(PACKAGE_ROOT, 'data/model-reporter.db');
  }
  if (rawDbPath === ':memory:' || rawDbPath.startsWith('file:')) {
    return rawDbPath;
  }
  return path.resolve(rawDbPath);
}

function parseBooleanFlag(value, defaultValue = true) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  const norm = String(value).trim().toLowerCase();
  if (['false', '0', 'no', 'off'].includes(norm)) {
    return false;
  }
  if (['true', '1', 'yes', 'on'].includes(norm)) {
    return true;
  }
  return defaultValue;
}

function resolveDbSidecarDir(rawDir, dbPath, dirName, tmpPrefix) {
  const explicit = String(rawDir ?? '').trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  if (dbPath === ':memory:' || String(dbPath || '').startsWith('file:')) {
    return path.join(os.tmpdir(), `${tmpPrefix}-${process.pid}`);
  }
  return path.join(path.dirname(dbPath), dirName);
}

function normalizeUpgradeSourceUrl(rawUrl) {
  const clean = String(rawUrl ?? '').trim().replace(/\/+$/, '');
  return clean || 'https://flow.joyangs.cn';
}

function parsePositiveInt(value, defaultValue) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : defaultValue;
}

/**
 * Load runtime configuration from environment variables with optional overrides.
 */
export function loadConfig(overrides = {}) {
  const env = process.env;
  const portRaw = overrides.port ?? env.PORT ?? 8787;
  const port = Number.isFinite(Number(portRaw)) ? Number(portRaw) : 8787;

  const sessionTtlHours = parsePositiveInt(overrides.sessionTtlHours ?? env.SESSION_TTL_HOURS, 168);

  const authEnabled = parseBooleanFlag(overrides.authEnabled ?? env.AUTH_ENABLED, true);
  const adminUsername = String(overrides.adminUsername ?? env.ADMIN_USERNAME ?? 'admin').trim() || 'admin';
  const hasExplicitPassword =
    overrides.adminPassword !== undefined
      ? String(overrides.adminPassword) !== ''
      : Boolean(env.ADMIN_PASSWORD);
  const adminPassword = hasExplicitPassword
    ? String(overrides.adminPassword ?? env.ADMIN_PASSWORD)
    : 'admin123';

  const dbPath = resolveDbPath(overrides.dbPath ?? env.DB_PATH ?? '');
  const artifactsDir = resolveDbSidecarDir(
    overrides.artifactsDir ?? env.ARTIFACTS_DIR ?? '',
    dbPath,
    'share-artifacts',
    'model-reporter-artifacts'
  );
  const serverReleasesDir = resolveDbSidecarDir(
    overrides.serverReleasesDir ?? env.SERVER_RELEASES_DIR ?? '',
    dbPath,
    'releases',
    'model-reporter-releases'
  );
  const serverBackupsDir = resolveDbSidecarDir(
    overrides.serverBackupsDir ?? env.SERVER_BACKUPS_DIR ?? '',
    dbPath,
    'backups',
    'model-reporter-backups'
  );
  const packageRoot = overrides.packageRoot ? path.resolve(overrides.packageRoot) : PACKAGE_ROOT;

  return {
    version: String(overrides.version ?? VERSION),
    port,
    host: String(overrides.host ?? env.HOST ?? '127.0.0.1'),
    dbPath,
    artifactsDir,
    serverReleasesDir,
    serverBackupsDir,
    upgradeSourceUrl: normalizeUpgradeSourceUrl(
      overrides.upgradeSourceUrl ?? env.UPGRADE_SOURCE_URL ?? 'https://flow.joyangs.cn'
    ),
    selfUpgradeEnabled: parseBooleanFlag(overrides.selfUpgradeEnabled ?? env.SELF_UPGRADE_ENABLED, true),
    upgradeHealthTimeoutMs: parsePositiveInt(
      overrides.upgradeHealthTimeoutMs ?? env.UPGRADE_HEALTH_TIMEOUT_MS,
      15000
    ),
    launcherManaged: parseBooleanFlag(overrides.launcherManaged ?? env.AGENTFLOW_LAUNCHER, false),
    deploymentMode: String(overrides.deploymentMode ?? env.DEPLOYMENT_MODE ?? '').trim(),
    nodeVersion: String(overrides.nodeVersion ?? '').trim(),
    serverReleaseMinNodeVersion:
      String(
        overrides.serverReleaseMinNodeVersion ?? env.SERVER_RELEASE_MIN_NODE_VERSION ?? '22.0.0'
      ).trim() || '22.0.0',
    onUpgradeRestart: typeof overrides.onUpgradeRestart === 'function' ? overrides.onUpgradeRestart : null,
    ingestApiKey: String(overrides.ingestApiKey ?? env.INGEST_API_KEY ?? '').trim(),
    adminApiKey: String(overrides.adminApiKey ?? env.ADMIN_API_KEY ?? '').trim(),
    authEnabled,
    adminUsername,
    adminPassword,
    adminPasswordIsDefault: !hasExplicitPassword,
    sessionTtlHours,
    demoSandboxEnabled: parseBooleanFlag(overrides.demoSandboxEnabled ?? env.DEMO_SANDBOX_ENABLED, false),
    demoSandboxTtlDays: parsePositiveInt(overrides.demoSandboxTtlDays ?? env.DEMO_SANDBOX_TTL_DAYS, 7),
    demoSandboxMaxUsers: parsePositiveInt(overrides.demoSandboxMaxUsers ?? env.DEMO_SANDBOX_MAX_USERS, 500),
    publicDir: path.resolve(overrides.publicDir ?? env.PUBLIC_DIR ?? path.join(packageRoot, 'public')),
    downloadsDir: path.resolve(
      overrides.downloadsDir ?? env.DOWNLOADS_DIR ?? path.join(packageRoot, 'downloads')
    ),
    packageRoot
  };
}
