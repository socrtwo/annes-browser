import { SEARCH_ENGINES } from './data/settings.ts';

export { isDialColor } from './data/settings.ts';

/**
 * Pure helpers for the Phase 5 file, copy, tool and report commands: cleaning tracking parameters
 * from an address, links to a highlighted passage (text fragments), desktop shortcut files, the
 * reload interval, the fixed list of user-agent strings, and the addresses of the report and
 * image-search forms. Nothing here touches the network or the file system; app/main does that
 * with what these return.
 */

// ---- addresses ----

/** A web address the user may hand to another program or page: http or https, no embedded credentials. */
export function webAddress(raw: unknown): URL | undefined {
  if (typeof raw !== 'string' || raw.length > 8192) return undefined;
  let u: URL;
  try { u = new URL(raw); } catch { return undefined; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  u.username = '';
  u.password = '';
  return u;
}

/** Query parameters that only identify a click, a campaign or a mailing, removed by Copy Clean Address. */
const TRACKING = new Set([
  'fbclid', 'gclid', 'gclsrc', 'dclid', 'gbraid', 'wbraid', 'msclkid', 'mc_eid', 'mc_cid', 'igshid', 'igsh', 'yclid', 'twclid',
  'ttclid', 'li_fat_id', '_hsenc', '_hsmi', '__hssc', '__hstc', '__hsfp', 'hsctatracking', 'mkt_tok', 'oly_anon_id', 'oly_enc_id',
  'vero_id', 'vero_conv', 's_cid', 'ref_src', 'ref_url', '_openstat', 'wickedid', 'epik', 'rb_clickid', 'srsltid', 'spm', 'scm',
  'ga_source', 'ga_medium', 'ga_campaign', 'ga_content', 'ga_term', '_ga', '_gl', 'cmpid', 'sc_cid', 'si',
]);
const TRACKING_PREFIXES = ['utm_', 'pk_', 'hsa_', 'mtm_', 'piwik_'];

export function isTrackingParam(name: string): boolean {
  const n = name.toLowerCase();
  return TRACKING.has(n) || TRACKING_PREFIXES.some((p) => n.startsWith(p));
}

/**
 * The address with tracking parameters removed, and embedded credentials dropped. Other
 * parameters keep their order and their exact encoding. Only http and https addresses.
 */
export function cleanUrl(raw: string): string | undefined {
  const u = webAddress(raw);
  if (!u) return undefined;
  const kept = u.search.slice(1).split('&').filter((part) => {
    if (part === '') return false;
    const name = part.split('=')[0]!;
    let decoded = name;
    try { decoded = decodeURIComponent(name.replace(/\+/g, ' ')); } catch { /* keep the raw name */ }
    return !isTrackingParam(decoded);
  });
  u.search = kept.length ? `?${kept.join('&')}` : '';
  return u.href;
}

/** Percent-encode a piece of a text directive: everything but unreserved characters, and `-` too (it is the directive's own separator). */
const encodeTextPart = (s: string) => encodeURIComponent(s).replace(/-/g, '%2D').replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const MAX_SELECTION = 100_000;
/** Above this many words, the link names only the start and end of the passage (`text=start,end`). */
const LONG_WORDS = 10;
const EDGE_WORDS = 4;

/**
 * A link that opens the page scrolled to the selected text and highlights it: the page's address
 * (without its own fragment) and a text directive, `#:~:text=start[,end]`, as the URL Fragment Text
 * Directives specification describes. Whitespace is collapsed; `-`, `,` and `&` are encoded.
 */
export function textFragmentUrl(pageUrl: string, selection: unknown): string | undefined {
  const u = webAddress(pageUrl);
  if (!u || typeof selection !== 'string') return undefined;
  const words = selection.slice(0, MAX_SELECTION).split(/\s+/).filter(Boolean);
  if (words.length === 0) return undefined;
  u.hash = '';
  const directive = words.length > LONG_WORDS
    ? `${encodeTextPart(words.slice(0, EDGE_WORDS).join(' '))},${encodeTextPart(words.slice(-EDGE_WORDS).join(' '))}`
    : encodeTextPart(words.join(' '));
  return `${u.href}#:~:text=${directive}`;
}

// ---- desktop shortcuts ----

export type ShortcutKind = 'url' | 'desktop' | 'webloc';

/** Which shortcut file this system's desktop understands. */
export function shortcutKind(platform: string): ShortcutKind {
  return platform === 'win32' ? 'url' : platform === 'darwin' ? 'webloc' : 'desktop';
}

/** A page title as one line of plain text: no control, line-break or direction characters, bounded. */
export function shortcutTitle(raw: unknown, fallback: string): string {
  const t = typeof raw === 'string'
    // eslint-disable-next-line no-control-regex
    ? raw.slice(0, 2000).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim()
    : '';
  return [...(t || fallback)].slice(0, 200).join('').trim() || 'Shortcut';
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
/** A string value in a .desktop file: backslash escaped, everything else already a single printable line. */
const desktopValue = (s: string) => s.replace(/\\/g, '\\\\');

/**
 * The contents of a shortcut file to a web page. The address must be http or https; it is
 * written in the URL parser's own serialization, which is printable ASCII with no spaces, so it
 * cannot add a line or a key. The title (in a .desktop file only) is reduced to one line of
 * plain text first. Returns undefined for any other address.
 */
export function shortcutFile(kind: ShortcutKind, url: string, title: unknown): string | undefined {
  const u = webAddress(url);
  if (!u) return undefined;
  const href = u.href;
  if (!/^[\x21-\x7e]+$/.test(href)) return undefined;
  if (kind === 'url') return `[InternetShortcut]\r\nURL=${href}\r\n`;
  if (kind === 'webloc') {
    return '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
      + `<plist version="1.0">\n<dict>\n\t<key>URL</key>\n\t<string>${xml(href)}</string>\n</dict>\n</plist>\n`;
  }
  return `[Desktop Entry]\nVersion=1.0\nType=Link\nName=${desktopValue(shortcutTitle(title, u.hostname))}\nURL=${desktopValue(href)}\nIcon=text-html\n`;
}

// ---- scheduled reload ----

export const MIN_RELOAD_SECONDS = 5;
export const MAX_RELOAD_SECONDS = 24 * 60 * 60;

/**
 * A reload interval in whole seconds, 5 seconds to 24 hours: a number of seconds, or text such as
 * `30`, `30s`, `5m`, `1h`, `1h30m`. Anything else (or out of range) is undefined.
 */
export function reloadSeconds(raw: unknown): number | undefined {
  let n: number | undefined;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string') {
    const t = raw.trim().toLowerCase().replace(/\s+/g, '');
    if (/^\d{1,6}$/.test(t)) n = Number(t);
    else {
      const m = /^(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s)?$/.exec(t);
      if (m && t !== '') n = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
    }
  }
  if (n === undefined || !Number.isInteger(n) || n < MIN_RELOAD_SECONDS || n > MAX_RELOAD_SECONDS) return undefined;
  return n;
}

/** `90` as "1 min 30 s". */
export function durationText(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return [h && `${h} h`, m && `${m} min`, s && `${s} s`].filter(Boolean).join(' ') || '0 s';
}

// ---- user agent ----

/**
 * How the browser may identify itself to a site. A fixed list: each entry is a real browser's
 * string (Chromium-based ones carry this engine's major version), so no text from anywhere else
 * can ever become a request header.
 */
export const USER_AGENTS = {
  default: { label: "Anne's Browser (default)" },
  'chrome-windows': { label: 'Chrome on Windows' },
  'chrome-mac': { label: 'Chrome on macOS' },
  'edge-windows': { label: 'Edge on Windows' },
  'firefox-windows': { label: 'Firefox on Windows' },
  'safari-mac': { label: 'Safari on macOS' },
  'chrome-android': { label: 'Chrome on Android' },
  'safari-iphone': { label: 'Safari on iPhone' },
} as const;
export type UserAgentId = keyof typeof USER_AGENTS;
export const isUserAgentId = (v: unknown): v is UserAgentId => typeof v === 'string' && Object.hasOwn(USER_AGENTS, v);

/** The string for an entry; `default` is the engine's own (passed in). The Chromium major version must be a plain number. */
export function userAgentString(id: UserAgentId, chromeMajor: number, engineDefault: string): string {
  const m = Number.isInteger(chromeMajor) && chromeMajor > 0 && chromeMajor < 1000 ? chromeMajor : 140;
  const webkit = 'AppleWebKit/537.36 (KHTML, like Gecko)';
  switch (id) {
    case 'chrome-windows': return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${webkit} Chrome/${m}.0.0.0 Safari/537.36`;
    case 'chrome-mac': return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${webkit} Chrome/${m}.0.0.0 Safari/537.36`;
    case 'edge-windows': return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${webkit} Chrome/${m}.0.0.0 Safari/537.36 Edg/${m}.0.0.0`;
    case 'firefox-windows': return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0';
    case 'safari-mac': return 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15';
    case 'chrome-android': return `Mozilla/5.0 (Linux; Android 10; K) ${webkit} Chrome/${m}.0.0.0 Mobile Safari/537.36`;
    case 'safari-iphone': return 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
    default: return engineDefault;
  }
}

// ---- reports ----

export const BROKEN_SITE_FORM = 'https://github.com/socrtwo/annes-browser/issues/new';
export const DECEPTIVE_SITE_FORM = 'https://safebrowsing.google.com/safebrowsing/report_phish/';

/**
 * What a report about a page carries: the page's address without credentials or fragment. `form`
 * is the report form to open with it filled in; `sent` is exactly the text put into the form, for
 * the confirmation to show. Nothing is submitted: the user reads the form and sends it, or not.
 */
export function reportFor(kind: 'broken' | 'deceptive', pageUrl: string): { form: string; sent: string } | undefined {
  const u = webAddress(pageUrl);
  if (!u) return undefined;
  u.hash = '';
  const address = u.href;
  if (kind === 'deceptive') return { form: `${DECEPTIVE_SITE_FORM}?url=${encodeURIComponent(address)}`, sent: address };
  const title = `Broken site: ${u.hostname}`;
  const body = `Address: ${address}\n\nWhat goes wrong:\n`;
  return { form: `${BROKEN_SITE_FORM}?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`, sent: `${title}\n${address}` };
}

// ---- search by image ----

/** Search engines with a search-by-image address, and that address for an image. */
const IMAGE_SEARCH: Readonly<Record<string, (image: string) => string>> = {
  google: (i) => `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(i)}`,
  bing: (i) => `https://www.bing.com/images/search?view=detailv2&iss=sbi&q=${encodeURIComponent(`imgurl:${i}`)}`,
};
export const IMAGE_SEARCH_ENGINES = Object.keys(IMAGE_SEARCH);

/** The id of the built-in search engine a template belongs to, if it is one. */
export function engineOf(template: string): string | undefined {
  return Object.entries(SEARCH_ENGINES).find(([, e]) => e.template === template)?.[0];
}

/**
 * The search-by-image address for an image's own web address (http or https only; never data:
 * or blob: images, which would have to be uploaded). Undefined if the engine has none.
 */
export function imageSearchUrl(engine: string, imageUrl: unknown): string | undefined {
  const make = Object.hasOwn(IMAGE_SEARCH, engine) ? IMAGE_SEARCH[engine] : undefined;
  const u = webAddress(imageUrl);
  return make && u ? make(u.href) : undefined;
}

// ---- names ----

/** A quickmark's name: a short token (letters, digits, `-` and `_`, up to 32), compared case-insensitively. */
export function quickmarkName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const t = raw.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(t) ? t : undefined;
}
