import type {
  ThemePatternRule,
  TranslationTheme,
  UrlPatternConfig,
} from './types';

// Match anchored ends once, then locate intermediate literals in order using
// KMP. Each character is scanned a bounded number of times, even for repeated
// prefixes such as *aaaaab*aaaaab*. No user pattern is compiled as a regex.
function matchComponent(value: string, pattern: string): boolean {
  const parts = pattern.split('*');
  if (parts.length === 1) return value === pattern;
  const prefix = parts[0];
  const suffix = parts[parts.length - 1];
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return false;
  let pos = prefix.length;
  const end = value.length - suffix.length;
  if (pos > end) return false;
  for (let i = 1; i < parts.length - 1; i++) {
    const word = parts[i];
    if (!word) continue;
    const failure = new Uint32Array(word.length);
    for (let j = 1, n = 0; j < word.length; j++) {
      while (n && word[j] !== word[n]) n = failure[n - 1];
      if (word[j] === word[n]) n++;
      failure[j] = n;
    }
    let matched = 0;
    while (pos < end && matched < word.length) {
      const ch = value[pos++];
      while (matched && ch !== word[matched]) matched = failure[matched - 1];
      if (ch === word[matched]) matched++;
    }
    if (matched !== word.length) return false;
  }
  return true;
}

function splitAuthorityHostAndPort(authority: string): {
  hostPat: string;
  portPat: string | null;
} {
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx !== -1) {
      const hostPat = authority.slice(0, closeIdx + 1);
      const rest = authority.slice(closeIdx + 1);
      return {
        hostPat,
        portPat: rest.startsWith(':') ? rest.slice(1) : null,
      };
    }
  }
  const colonIdx = authority.indexOf(':');
  if (colonIdx === -1) {
    return { hostPat: authority, portPat: null };
  }
  return {
    hostPat: authority.slice(0, colonIdx),
    portPat: authority.slice(colonIdx + 1),
  };
}

function splitUrl(value: string) {
  const sep = value.indexOf('://');
  const hasScheme = sep >= 0 && !/[/?#]/.test(value.slice(0, sep));
  const scheme = hasScheme ? value.slice(0, sep) : '';
  const rest = hasScheme ? value.slice(sep + 3) : value;
  const idx = rest.search(/[/?#]/);
  const authority = idx < 0 ? rest : rest.slice(0, idx);
  return {
    scheme, authority, tail: idx < 0 ? '' : rest.slice(idx),
    ...splitAuthorityHostAndPort(authority),
  };
}

export function matchesUrlGlob(url: string, pattern: string): boolean {
  if (!url || !pattern) return false;
  const glob = pattern.trim().toLowerCase();
  if (!glob) return false;
  let input: URL;
  try {
    input = new URL(url);
  } catch {
    return false;
  }
  const scheme = input.protocol.slice(0, -1);
  const host = input.hostname;
  const http = scheme === 'https' || scheme === 'http';
  if (glob === '<all_urls>' || glob === '*' || glob === '*://*/*') return http && !!host;
  const rule = splitUrl(glob);
  const matchesScheme = !rule.scheme || rule.scheme === '*'
    ? http : matchComponent(scheme, rule.scheme);
  if (!matchesScheme) return false;
  if (rule.portPat !== null && (!input.port || !matchComponent(input.port, rule.portPat))) return false;

  const subdomains = rule.hostPat.startsWith('*.') ||
    (!rule.scheme && !rule.tail && !rule.hostPat.includes('*'));
  const base = rule.hostPat.startsWith('*.') ? rule.hostPat.slice(2) : rule.hostPat;
  if (!host && rule.authority) return false;
  if (!matchComponent(host, base) && !(subdomains && matchComponent(host, '*.' + base))) return false;
  return !rule.tail || matchComponent((input.pathname + input.search + input.hash).toLowerCase(), rule.tail);
}

export function matchesAnyUrlGlob(url: string, patterns: readonly string[]): boolean {
  for (const p of patterns) {
    if (matchesUrlGlob(url, p)) return true;
  }
  return false;
}

export function isUnsupportedBrowserUrl(url: string): boolean {
  return /^(?:chrome|chrome-extension|edge|about|moz-extension|view-source|devtools):/i.test(
    String(url ?? '').trim(),
  );
}

function reservedV4(a: number, b: number, c: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192) return b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99);
  if (a === 198) return b === 18 || b === 19 || (b === 51 && c === 100);
  return a === 203 && b === 0 && c === 113;
}

// URL.hostname has already validated the literal and converted dotted IPv6 tails to hex.
function reservedV6(host: string): boolean {
  const [left, right] = host.slice(1, -1).split('::');
  const parts = (s: string) => s ? s.split(':').map(x => parseInt(x, 16)) : [];
  const words = parts(left);
  const tail = parts(right);
  while (words.length + tail.length < 8) words.push(0);
  const [a, b, c, d, e, f, g, h] = words.concat(tail);
  const embedded = (hi: number, lo: number) => reservedV4(hi >>> 8, hi & 255, lo >>> 8);

  if ((a & 0xfe00) === 0xfc00 || a >= 0xfe80) return true; // ULA, link/site-local, multicast
  if (a === 0x2002) return embedded(b, c); // 6to4
  if (a === 0x2001 && b === 0) {
    // Teredo carries a server address and a bitwise-inverted client address (RFC 4380).
    return embedded(c, d) || embedded(g ^ 0xffff, h ^ 0xffff);
  }
  if (a === 0x64 && b === 0xff9b) {
    return c === 1 || (!(c || d || e || f) && embedded(g, h)); // local /48 or NAT64 /96
  }
  // Compatible (includes :: and ::1), mapped and translated IPv4.
  return !(a || b || c || d) &&
    ((!e && (!f || f === 0xffff)) || (e === 0xffff && !f)) && embedded(g, h);
}

export function isPrivateOrLocalUrl(rawUrl: string | URL): boolean {
  try {
    const parsed = typeof rawUrl === 'string' ? new URL(rawUrl) : rawUrl;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (host.startsWith('[')) return reservedV6(host);
    if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) {
      const [a, b, c] = host.split('.').map(Number);
      return reservedV4(a, b, c);
    }
    return host === 'localhost' || /\.(?:localhost|local|lan|internal|home\.arpa)$/.test(host);
  } catch {
    return false;
  }
}

export function isUrlExcluded(url: string, rules: UrlPatternConfig): boolean {
  if (isUnsupportedBrowserUrl(url)) return true;
  if (rules.skipPrivateNetworks && isPrivateOrLocalUrl(url)) return true;
  return matchesAnyUrlGlob(url, rules.excludeMatches);
}

export function shouldAutoTranslateUrl(
  url: string,
  rules: UrlPatternConfig,
  autoTranslateMatches: boolean,
): boolean {
  if (isUrlExcluded(url, rules)) return false;
  if (!autoTranslateMatches) return false;
  if (rules.includeMatches.length === 0) return false;
  return matchesAnyUrlGlob(url, rules.includeMatches);
}

export function resolveThemeForUrl(
  url: string,
  defaultTheme: TranslationTheme,
  patterns: readonly ThemePatternRule[],
): TranslationTheme {
  for (const rule of patterns) {
    if (matchesUrlGlob(url, rule.pattern)) {
      return rule.theme;
    }
  }
  return defaultTheme;
}

export type SiteAutoRuleState = 'follow' | 'always' | 'never';

function extractHttpHostInfo(
  url: string,
): { hostname: string; host: string } | null {
  try {
    const parsed = new URL(String(url ?? '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const hostname = parsed.hostname.trim().toLowerCase();
    const host = parsed.host.trim().toLowerCase();
    if (!hostname || !host) return null;
    return { hostname, host };
  } catch {
    return null;
  }
}

function isGlobalCatchAllPattern(pattern: string): boolean {
  const t = String(pattern ?? '').trim().toLowerCase();
  return (
    t === '<all_urls>' ||
    t === '*://*/*' ||
    t === 'https://*/*' ||
    t === 'http://*/*' ||
    t === '*'
  );
}

function isCanonicalSiteRuleForHost(pattern: string, host: string): boolean {
  const normalized = String(pattern ?? '').trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized === `*://${host}/*` ||
    normalized === `https://${host}/*` ||
    normalized === `http://${host}/*` ||
    normalized === host
  );
}

function doesPatternMatchSiteHost(
  pattern: string,
  url: string,
  host: string,
): boolean {
  const trimmed = String(pattern ?? '').trim();
  if (!trimmed || isGlobalCatchAllPattern(trimmed)) {
    return false;
  }
  return (
    matchesUrlGlob(url, trimmed) ||
    matchesUrlGlob(`https://${host}/`, trimmed) ||
    matchesUrlGlob(`http://${host}/`, trimmed)
  );
}

export function getSiteAutoRule(
  url: string,
  rules: UrlPatternConfig,
): SiteAutoRuleState {
  const info = extractHttpHostInfo(url);
  if (!info) return 'follow';
  const { host } = info;

  if (rules.excludeMatches.some((p) => isCanonicalSiteRuleForHost(p, host))) {
    return 'never';
  }
  if (rules.includeMatches.some((p) => isCanonicalSiteRuleForHost(p, host))) {
    return 'always';
  }
  if (rules.excludeMatches.some((p) => doesPatternMatchSiteHost(p, url, host))) {
    return 'never';
  }
  if (rules.includeMatches.some((p) => doesPatternMatchSiteHost(p, url, host))) {
    return 'always';
  }
  return 'follow';
}

export function applySiteAutoRule(
  url: string,
  state: SiteAutoRuleState,
  rules: UrlPatternConfig,
): UrlPatternConfig {
  const info = extractHttpHostInfo(url);
  if (!info) {
    return {
      includeMatches: [...rules.includeMatches],
      excludeMatches: [...rules.excludeMatches],
      skipPrivateNetworks: rules.skipPrivateNetworks,
    };
  }

  const { host } = info;
  const canonical = `*://${host}/*`;
  const cleanIncludes = rules.includeMatches.filter(
    (p) => !isCanonicalSiteRuleForHost(p, host),
  );
  const cleanExcludes = rules.excludeMatches.filter(
    (p) => !isCanonicalSiteRuleForHost(p, host),
  );

  if (state === 'always') {
    return {
      includeMatches: [...cleanIncludes, canonical],
      excludeMatches: cleanExcludes,
      skipPrivateNetworks: rules.skipPrivateNetworks,
    };
  }

  if (state === 'never') {
    return {
      includeMatches: cleanIncludes,
      excludeMatches: [...cleanExcludes, canonical],
      skipPrivateNetworks: rules.skipPrivateNetworks,
    };
  }

  return {
    includeMatches: cleanIncludes,
    excludeMatches: cleanExcludes,
    skipPrivateNetworks: rules.skipPrivateNetworks,
  };
}

export {
  detectPageLanguageSample,
  evaluateAutoTranslateDecision,
  type AutoTranslateDecision,
  type AutoTranslateDecisionReason,
  type DetectPageLanguageParams,
  type EvaluateAutoTranslateParams,
  type LanguageConfidence,
  type PageLanguageDetectionResult,
} from './page-language';
