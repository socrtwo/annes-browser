/**
 * Keyboard browsing: hint labels and the typing that chooses one, checks on what a page reports
 * about its links, the rules for finding "next page" links, URL arithmetic for Up and Site Root,
 * and the history choice for Rewind. Pure functions; nothing here touches a page.
 *
 * Everything a page reports is untrusted. The checks here bound sizes and types; whatever address
 * is finally chosen still goes through the navigation policy as a link click would.
 */
import { gopherUrl, parseGopherUrl } from './gopher/parse.ts';

/** Keys hint labels are made of: the home row, so a label is quick to type. */
export const HINT_ALPHABET = 'asdfghjkl';
/** The most links a page may report for one hint session. */
export const MAX_LINKS = 1500;
export const MAX_HREF = 8192;
const MAX_COORD = 10_000_000;
const MAX_SIZE = 100_000;

/**
 * Labels for `count` links, all the same length, so none is a prefix of another and a label is
 * chosen the moment its last letter is typed.
 */
export function hintLabels(count: number, alphabet = HINT_ALPHABET): string[] {
  const n = Math.max(0, Math.min(Math.trunc(count), MAX_LINKS));
  const k = alphabet.length;
  if (n === 0 || k < 2) return [];
  let length = 1;
  while (k ** length < n) length++;
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    let label = '';
    for (let v = i, j = 0; j < length; j++, v = Math.floor(v / k)) label = alphabet[v % k]! + label;
    out.push(label);
  }
  return out;
}

/** Labels for numbered links (Lynx style): 1, 2, 3, ... */
export function numberLabels(count: number): string[] {
  const n = Math.max(0, Math.min(Math.trunc(count), MAX_LINKS));
  return Array.from({ length: n }, (_, i) => String(i + 1));
}

export type HintPress =
  | { kind: 'pending'; typed: string }
  | { kind: 'chosen'; index: number }
  /** The key matches no label; nothing changed. */
  | { kind: 'none'; typed: string };

/**
 * The typing that picks a label. Letters: a label is chosen when it is typed in full. Numbers: a
 * number is chosen as soon as no longer number could follow, or with Enter.
 */
export class HintSession {
  readonly labels: readonly string[];
  readonly numeric: boolean;
  typed = '';

  constructor(labels: readonly string[], numeric = false) {
    this.labels = labels;
    this.numeric = numeric;
  }

  /** One typed character (letters are taken in lower case). */
  press(key: string): HintPress {
    const ch = key.toLowerCase();
    if (ch.length !== 1 || !(this.numeric ? /[0-9]/ : /[a-z]/).test(ch)) return { kind: 'none', typed: this.typed };
    const next = this.typed + ch;
    if (this.numeric) {
      if (next === '0' || Number(next) > this.labels.length) return { kind: 'none', typed: this.typed };
      this.typed = next;
      // Nothing longer can follow: choose now.
      if (Number(next) * 10 > this.labels.length) return this.choose(Number(next) - 1);
      return { kind: 'pending', typed: next };
    }
    if (!this.labels.some((l) => l.startsWith(next))) return { kind: 'none', typed: this.typed };
    this.typed = next;
    const exact = this.labels.indexOf(next);
    return exact >= 0 ? this.choose(exact) : { kind: 'pending', typed: next };
  }

  /** Enter: choose the label typed so far, if it is a whole one. */
  enter(): HintPress {
    const exact = this.labels.indexOf(this.typed);
    return exact >= 0 && this.typed !== '' ? this.choose(exact) : { kind: 'none', typed: this.typed };
  }

  back(): HintPress {
    this.typed = this.typed.slice(0, -1);
    return { kind: 'pending', typed: this.typed };
  }

  private choose(index: number): HintPress {
    this.typed = '';
    return { kind: 'chosen', index };
  }
}

/** Addresses a hint is never offered for: they would run script, not lead anywhere. */
const SCRIPT_SCHEMES = /^(javascript|vbscript|data):/i;

export function isFollowableHref(href: unknown): href is string {
  return typeof href === 'string' && href.length > 0 && href.length <= MAX_HREF && !SCRIPT_SCHEMES.test(href.trim()) && URL.canParse(href);
}

export interface LinkTarget {
  /** Position of the link in document coordinates, and its size. */
  x: number;
  y: number;
  w: number;
  h: number;
  href: string;
}

const coord = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MAX_COORD;
const size = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_SIZE;

/** Check a page's list of links: at most `max` entries, numbers in range, addresses that parse and lead somewhere. */
export function parseLinkTargets(raw: unknown, max = MAX_LINKS): LinkTarget[] {
  if (!Array.isArray(raw)) return [];
  const out: LinkTarget[] = [];
  for (const item of raw.slice(0, max)) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const { x, y, w, h, href } = item as Record<string, unknown>;
    if (!coord(x) || !coord(y) || !size(w) || !size(h) || !isFollowableHref(href)) continue;
    out.push({ x: Math.round(x as number), y: Math.round(y as number), w: Math.round(w as number), h: Math.round(h as number), href });
  }
  return out;
}

export interface PageLink {
  href: string;
  /** The link's rel tokens, lower case. */
  rel: string[];
  /** Its visible text (or label), trimmed and lower case. */
  text: string;
}

/** Check a page's report of candidate "next"/"previous" links. */
export function parsePageLinks(raw: unknown, max = 3000): PageLink[] {
  if (!Array.isArray(raw)) return [];
  const out: PageLink[] = [];
  for (const item of raw.slice(0, max)) {
    if (typeof item !== 'object' || item === null) continue;
    const { href, rel, text } = item as Record<string, unknown>;
    if (!isFollowableHref(href) || typeof rel !== 'string' || typeof text !== 'string') continue;
    out.push({
      href,
      rel: rel.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 10),
      text: text.slice(0, 200).toLowerCase().replace(/\s+/g, ' ').trim(),
    });
  }
  return out;
}

// Exact texts first, then texts that contain one of the words (short texts only, so a paragraph
// that happens to mention "next" is not followed).
const EXACT: Record<'next' | 'prev', RegExp> = {
  next: /^(next|next page|next ?[›»>→]|[›»→]|>|>>|≫|more|older posts|older entries)$/,
  prev: /^(prev|previous|previous page|[‹«<←] ?prev(ious)?|[‹«←]|<|<<|≪|newer posts|newer entries)$/,
};
const WORD: Record<'next' | 'prev', RegExp> = {
  next: /(^|[^a-z])(next)([^a-z]|$)|[›»→≫]/,
  prev: /(^|[^a-z])(prev|previous)([^a-z]|$)|[‹«←≪]/,
};

/**
 * The address of the page's "next" (or "previous") page: a `rel=next` link first, then a link
 * whose text says so. Undefined if the page offers none.
 */
export function pickPageLink(links: readonly PageLink[], dir: 'next' | 'prev'): string | undefined {
  const rels = dir === 'next' ? ['next'] : ['prev', 'previous'];
  const byRel = links.find((l) => l.rel.some((r) => rels.includes(r)));
  if (byRel) return byRel.href;
  const exact = links.find((l) => EXACT[dir].test(l.text));
  if (exact) return exact.href;
  return links.find((l) => l.text.length <= 30 && WORD[dir].test(l.text))?.href;
}

/** Schemes whose addresses are a hierarchy Up and Site Root can walk. */
const HIERARCHICAL = new Set(['http:', 'https:', 'ftp:']);

/**
 * One level up: first the query and fragment are dropped, then the last path segment. Only for
 * http, https, ftp and gopher addresses; undefined at the top or for anything else. Credentials
 * in the address are never carried over.
 */
export function upUrl(url: string): string | undefined {
  if (/^gopher:/i.test(url)) return gopherUp(url);
  let u: URL;
  try { u = new URL(url); } catch { return undefined; }
  if (!HIERARCHICAL.has(u.protocol)) return undefined;
  u.username = '';
  u.password = '';
  if (u.search || u.hash) { u.search = ''; u.hash = ''; return u.href; }
  const path = u.pathname.replace(/\/+$/, '');
  if (path === '') return undefined;
  u.pathname = path.slice(0, path.lastIndexOf('/') + 1);
  return u.href;
}

/** The top of the site: the address with no path, query or fragment. Undefined if already there. */
export function rootUrl(url: string): string | undefined {
  if (/^gopher:/i.test(url)) {
    let req;
    try { req = parseGopherUrl(url); } catch { return undefined; }
    if (req.selector.length === 0 && !req.search) return undefined;
    return `gopher://${req.port === 70 ? req.host : `${req.host}:${req.port}`}/`;
  }
  let u: URL;
  try { u = new URL(url); } catch { return undefined; }
  if (!HIERARCHICAL.has(u.protocol)) return undefined;
  if (u.pathname === '/' && !u.search && !u.hash) return undefined;
  return `${u.protocol}//${u.host}/`;
}

function gopherUp(url: string): string | undefined {
  let req;
  try { req = parseGopherUrl(url); } catch { return undefined; }
  if (req.search) return gopherUrl({ host: req.host, port: req.port, type: req.type, selector: req.selector });
  // Selectors are bytes; walk them as bytes so nothing is re-encoded on the way.
  let end = req.selector.length;
  while (end > 0 && req.selector[end - 1] === 0x2f) end--;
  if (end === 0) return undefined;
  const cut = req.selector.lastIndexOf(0x2f, end - 1);
  if (cut <= 0) return `gopher://${req.port === 70 ? req.host : `${req.host}:${req.port}`}/`;
  return gopherUrl({ host: req.host, port: req.port, type: '1', selector: req.selector.slice(0, cut + 1) });
}

/** Which site an address belongs to, for Rewind: its host without a leading "www.". */
export function siteKey(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (!['http:', 'https:', 'ftp:', 'gopher:'].includes(u.protocol) || !u.hostname) return undefined;
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch { return undefined; }
}

/**
 * Rewind: the first entry of the unbroken run of entries from the current page's site that ends at
 * the current entry. Undefined when the current entry is already the first of its site.
 */
export function rewindIndex(urls: readonly string[], active: number): number | undefined {
  const key = urls[active] === undefined ? undefined : siteKey(urls[active]!);
  if (key === undefined) return undefined;
  let i = active;
  while (i > 0 && siteKey(urls[i - 1]!) === key) i--;
  return i < active ? i : undefined;
}

/** A mark's name: one lower-case letter. */
export function isMarkName(v: unknown): v is string {
  return typeof v === 'string' && /^[a-z]$/.test(v);
}

/** A scroll percentage: a number from 0 to 100. */
export function scrollPercent(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : undefined;
}
