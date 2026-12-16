import { AsyncLocalStorage } from 'node:async_hooks';

export const DEFAULT_LANG = 'zh-CN';
export const SUPPORTED_LANGS = ['zh-CN', 'en'];

const langStorage = new AsyncLocalStorage();

/**
 * Normalize an explicit language tag into 'zh-CN', 'en', or '' if unrecognized.
 */
export function normalizeLangTag(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
  if (!s) return '';
  if (s === 'zh' || s.startsWith('zh-')) {
    return 'zh-CN';
  }
  if (s === 'en' || s.startsWith('en-')) {
    return 'en';
  }
  return '';
}

/**
 * Parse an HTTP Accept-Language header into 'zh-CN' or 'en'.
 * Missing headers or wildcard-only ('*') headers default to 'zh-CN' for API backwards compatibility.
 */
export function parseAcceptLanguage(headerValue) {
  const raw = String(headerValue || '').trim();
  if (!raw) return DEFAULT_LANG;

  const entries = [];
  const parts = raw.split(',');
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i].trim();
    if (!part) continue;
    const segments = part.split(';');
    const tag = segments[0].trim().toLowerCase().replace(/_/g, '-');
    if (!tag || tag === '*') continue;

    let q = 1.0;
    for (let j = 1; j < segments.length; j += 1) {
      const param = segments[j].trim().toLowerCase();
      if (param.startsWith('q=')) {
        const parsed = Number(param.slice(2));
        if (Number.isFinite(parsed)) {
          q = Math.max(0, Math.min(1, parsed));
        }
      }
    }
    if (q <= 0) continue;
    entries.push({ tag, q, index: i });
  }

  if (entries.length === 0) {
    return DEFAULT_LANG;
  }

  entries.sort((a, b) => {
    if (b.q !== a.q) return b.q - a.q;
    return a.index - b.index;
  });

  const best = entries[0].tag;
  if (best === 'zh' || best.startsWith('zh-')) {
    return 'zh-CN';
  }
  return 'en';
}

/**
 * Resolve effective request language from query (?lang=), X-AgentFlow-Lang header, or Accept-Language.
 */
export function resolveRequestLang(req, urlObj = null) {
  const queryLang = normalizeLangTag(urlObj?.searchParams?.get('lang'));
  if (queryLang) return queryLang;

  const headerLang = normalizeLangTag(req?.headers?.['x-agentflow-lang']);
  if (headerLang) return headerLang;

  return parseAcceptLanguage(req?.headers?.['accept-language']);
}

/**
 * Execute fn within an AsyncLocalStorage language scope.
 */
export function runWithLang(lang, fn) {
  const normalized = normalizeLangTag(lang) || DEFAULT_LANG;
  return langStorage.run(normalized, fn);
}

/**
 * Return the active request language ('zh-CN' or 'en'), defaulting to 'zh-CN'.
 */
export function getCurrentLang() {
  return langStorage.getStore() || DEFAULT_LANG;
}

/**
 * Select localized string based on active or supplied language.
 */
export function tr(zhText, enText, lang = getCurrentLang()) {
  return lang === 'en' ? enText : zhText;
}
