import crypto from 'node:crypto';

export const SESSION_COOKIE_NAME = 'mr_session';

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;

/**
 * Hash a plaintext password using scrypt with a random 16-byte salt.
 */
export function hashPassword(password) {
  const pwd = String(password ?? '');
  const saltHex = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(pwd, saltHex, KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${saltHex}$${derived.toString('hex')}`;
}

/**
 * Verify a plaintext password against a stored scrypt hash string.
 */
export function verifyPassword(password, storedHash) {
  const pwd = String(password ?? '');
  const parts = String(storedHash ?? '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') {
    return false;
  }

  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltHex = parts[4];
  const expectedHex = parts[5];

  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p) || !saltHex || !expectedHex) {
    return false;
  }

  try {
    const expected = Buffer.from(expectedHex, 'hex');
    if (expected.length === 0) {
      return false;
    }
    const derived = crypto.scryptSync(pwd, saltHex, expected.length, { N, r, p });
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/**
 * Generate a cryptographically random URL-safe session token.
 */
export function generateSessionToken() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Compute SHA-256 hex digest of a session token for database storage.
 */
export function hashSessionToken(token) {
  return crypto.createHash('sha256').update(String(token ?? '')).digest('hex');
}

/**
 * Parse HTTP Cookie header into a key/value map.
 */
export function parseCookies(cookieHeader) {
  const result = {};
  const raw = String(cookieHeader ?? '');
  if (!raw) {
    return result;
  }
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) {
      continue;
    }
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!name) {
      continue;
    }
    try {
      result[name] = decodeURIComponent(val);
    } catch {
      result[name] = val;
    }
  }
  return result;
}

/**
 * Build Set-Cookie header value for an authenticated admin session.
 */
export function buildSessionCookie(token, { maxAgeSec = 7 * 86400, secure = false } = {}) {
  const safeMaxAge = Math.max(60, Math.floor(Number(maxAgeSec) || 7 * 86400));
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${safeMaxAge}`
  ];
  if (secure) {
    attrs.push('Secure');
  }
  return attrs.join('; ');
}

/**
 * Build Set-Cookie header value that clears the admin session cookie.
 */
export function buildClearCookie({ secure = false } = {}) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (secure) {
    attrs.push('Secure');
  }
  return attrs.join('; ');
}

/**
 * Create an in-memory sliding-window login failure rate limiter.
 */
export function createLoginRateLimiter({ maxAttempts = 10, windowMs = 5 * 60_000 } = {}) {
  const attempts = new Map();

  function pruneIfExpired(key, now) {
    const entry = attempts.get(key);
    if (!entry) {
      return null;
    }
    if (now >= entry.resetAt) {
      attempts.delete(key);
      return null;
    }
    return entry;
  }

  return {
    check(key) {
      const now = Date.now();
      const entry = pruneIfExpired(key, now);
      if (!entry || entry.count < maxAttempts) {
        return { allowed: true, retryAfterSec: 0 };
      }
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
      };
    },
    recordFailure(key) {
      const now = Date.now();
      const existing = pruneIfExpired(key, now);
      if (!existing) {
        attempts.set(key, { count: 1, resetAt: now + windowMs });
        return;
      }
      existing.count += 1;
    },
    reset(key) {
      attempts.delete(key);
    }
  };
}
