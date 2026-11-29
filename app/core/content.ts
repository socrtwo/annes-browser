/**
 * Commands that act on what a page contains: its media, images, frames, forms, links and the
 * headers it was sent with.
 *
 * The page's part runs in an isolated world and hands back plain data. Everything here treats
 * that data as hostile: types are checked, sizes bounded, addresses limited to the schemes each
 * command may use, and text cleaned of control and direction-override characters before it is
 * shown in a native dialog or (escaped) in an internal page.
 */

// Control characters, bidirectional overrides and isolates, line and paragraph separators.
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** Text from a page, made safe to show as one line: no control or direction characters, spaces collapsed, bounded. */
export function cleanText(v: unknown, max = 200): string {
  if (typeof v !== 'string') return '';
  return v.slice(0, max * 4).replace(UNSAFE_TEXT, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

const MAX_URL = 8192;

/** An address the page reported, if it parses and uses one of `schemes`. Credentials make it unusable. */
export function pageAddress(v: unknown, schemes: readonly string[]): string | undefined {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_URL) return undefined;
  let u: URL;
  try { u = new URL(v); } catch { return undefined; }
  if (!schemes.includes(u.protocol.slice(0, -1))) return undefined;
  if (u.username || u.password) return undefined;
  return u.href;
}

// ---------------------------------------------------------------- media

export const MIN_RATE = 0.25;
export const MAX_RATE = 4;
/** Speeds offered when none is given. */
export const RATE_CHOICES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

/** A playback speed: a finite number from 0.25 to 4. */
export function playbackRate(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= MIN_RATE && v <= MAX_RATE ? v : undefined;
}

export interface MediaState {
  kind: 'video' | 'audio';
  paused: boolean;
  muted: boolean;
  loop: boolean;
  controls: boolean;
  rate: number;
  pip: boolean;
}

/** What the media script reported: the element's state after the action, or why there was none. */
export function parseMediaState(raw: unknown): MediaState | 'none' | 'not-video' | undefined {
  if (raw === 'none' || raw === 'not-video') return raw;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r['kind'] !== 'video' && r['kind'] !== 'audio') return undefined;
  for (const k of ['paused', 'muted', 'loop', 'controls', 'pip']) if (typeof r[k] !== 'boolean') return undefined;
  const rate = typeof r['rate'] === 'number' && Number.isFinite(r['rate']) ? Math.min(16, Math.max(0, r['rate'])) : 1;
  return { kind: r['kind'], paused: r['paused'] as boolean, muted: r['muted'] as boolean, loop: r['loop'] as boolean, controls: r['controls'] as boolean, rate, pip: r['pip'] as boolean };
}

/** Largest video frame copied, in pixels, and the longest image data accepted for it. */
export const MAX_FRAME_PIXELS = 8192 * 8192;
export const MAX_FRAME_DATA = 64 * 1024 * 1024;

/** A captured frame: a PNG data address, or why there is none. */
export function parseFrameCapture(raw: unknown): { png: string } | 'none' | 'not-ready' | 'tainted' | 'too-large' | undefined {
  if (raw === 'none' || raw === 'not-ready' || raw === 'tainted' || raw === 'too-large') return raw;
  if (typeof raw !== 'string' || raw.length > MAX_FRAME_DATA) return undefined;
  return /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(raw) ? { png: raw } : undefined;
}

// ---------------------------------------------------------------- images

export interface ImageInfo {
  url: string;
  width: number;
  height: number;
  shownWidth: number;
  shownHeight: number;
  alt: string;
  /** Bytes transferred, when the page's timing data gives it (0 when unknown). */
  bytes: number;
}

const dim = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e6 ? Math.round(v) : 0);

export function parseImageInfo(raw: unknown, fallbackUrl: string): ImageInfo | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const url = pageAddress(r['src'], ['http', 'https', 'data', 'file', 'blob']) ?? fallbackUrl;
  return {
    url, width: dim(r['w']), height: dim(r['h']), shownWidth: dim(r['dw']), shownHeight: dim(r['dh']), alt: cleanText(r['alt'], 300),
    bytes: typeof r['bytes'] === 'number' && Number.isFinite(r['bytes']) && r['bytes'] > 0 && r['bytes'] < 1e12 ? Math.round(r['bytes']) : 0,
  };
}

const TYPE_BY_EXTENSION: Record<string, string> = {
  png: 'PNG image', jpg: 'JPEG image', jpeg: 'JPEG image', gif: 'GIF image', webp: 'WebP image', avif: 'AVIF image', svg: 'SVG image',
  bmp: 'BMP image', ico: 'Icon', apng: 'Animated PNG image', jxl: 'JPEG XL image', tif: 'TIFF image', tiff: 'TIFF image',
};

/** The image's type, from a data address's declared type or the address's file extension. */
export function imageTypeOf(url: string): string {
  const data = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)[;,]/i.exec(url);
  if (data) return data[1]!.toLowerCase();
  try {
    const ext = /\.([a-z0-9]{2,5})$/i.exec(new URL(url).pathname)?.[1]?.toLowerCase();
    return (ext && TYPE_BY_EXTENSION[ext]) || 'Unknown (from the address)';
  } catch { return 'Unknown'; }
}

export function formatBytes(n: number): string {
  if (n <= 0) return 'Unknown';
  if (n < 1024) return `${n} bytes`;
  return n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB (${n.toLocaleString('en')} bytes)` : `${(n / 1048576).toFixed(1)} MB (${n.toLocaleString('en')} bytes)`;
}

/** The text of the Image Properties dialog. Every page string in it has been cleaned. */
export function imagePropertiesText(info: ImageInfo): string {
  const shownUrl = info.url.startsWith('data:') ? `${info.url.slice(0, 60)}… (${info.url.length.toLocaleString('en')} characters)` : info.url.slice(0, 2000);
  return [
    `Address: ${cleanText(shownUrl, 2100)}`,
    `Type: ${imageTypeOf(info.url)}`,
    `Size: ${info.width && info.height ? `${info.width} × ${info.height} pixels` : 'Unknown (not loaded)'}`,
    ...(info.shownWidth && info.shownHeight && (info.shownWidth !== info.width || info.shownHeight !== info.height) ? [`Shown at: ${info.shownWidth} × ${info.shownHeight} pixels`] : []),
    `File size: ${formatBytes(info.bytes)}`,
    ...(info.alt ? [`Alternative text: ${info.alt}`] : []),
  ].join('\n');
}

/** A background image address the page's style gave: only web addresses and image data. */
export function backgroundImageUrl(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  if (/^data:image\/(png|jpeg|gif|webp|bmp|avif);base64,[A-Za-z0-9+/]+=*$/i.test(v) && v.length <= 20 * 1024 * 1024) return v;
  return pageAddress(v, ['http', 'https']);
}

// ---------------------------------------------------------------- forms

export type FormDecision = { action: 'submit' } | { action: 'warn'; reason: string } | { action: 'refuse'; reason: string };

/**
 * Whether a form may be sent as if its submit button were pressed. The form's own address must be a
 * web address; sending from an encrypted page to an unencrypted one needs the user's confirmation.
 * The navigation itself still passes the navigation policy like any other.
 */
export function formSubmitDecision(pageUrl: string, action: unknown, method: unknown): FormDecision {
  const target = pageAddress(action, ['http', 'https']);
  if (!target) return { action: 'refuse', reason: 'This form does not send to a web address, so it is not sent.' };
  const m = typeof method === 'string' ? method.toLowerCase() : 'get';
  if (m !== 'get' && m !== 'post') return { action: 'refuse', reason: 'This form is not sent to a web server.' };
  if (pageUrl.startsWith('https:') && target.startsWith('http:')) {
    return { action: 'warn', reason: `This page is encrypted, but the form would be sent unencrypted to ${new URL(target).host}. Others on the network could read it.` };
  }
  return { action: 'submit' };
}

// ---------------------------------------------------------------- links list

export interface PageLink { text: string; href: string; openable: boolean }
export interface LinksReport { kind: 'links'; title: string; url: string; links: PageLink[]; truncated: boolean }

export const MAX_LISTED_LINKS = 3000;

/**
 * The page's links as the script reported them. Only web and Gopher addresses become links in the
 * list; anything else (local files, internal pages, script) is shown as text only.
 */
export function parseLinkList(raw: unknown): { links: PageLink[]; truncated: boolean } | undefined {
  if (!Array.isArray(raw)) return undefined;
  const links: PageLink[] = [];
  for (const item of raw.slice(0, MAX_LISTED_LINKS)) {
    if (typeof item !== 'object' || item === null) continue;
    const { text, href } = item as Record<string, unknown>;
    if (typeof href !== 'string' || href.length === 0 || href.length > MAX_URL) continue;
    const openable = pageAddress(href, ['http', 'https', 'gopher']);
    links.push({ text: cleanText(text, 200), href: openable ?? cleanText(href, 300), openable: openable !== undefined });
  }
  return { links, truncated: raw.length > MAX_LISTED_LINKS };
}

// ---------------------------------------------------------------- headers

export interface HeadersReport { kind: 'headers'; title: string; url: string; status: string; headers: [string, string][] }

export const MAX_HEADERS = 200;
export const MAX_HEADER_VALUE = 4096;

/** Header names whose values are secrets or credentials: never kept or shown. */
export function isSecretHeader(name: string): boolean {
  const n = name.toLowerCase();
  return n === 'set-cookie' || n === 'set-cookie2' || n === 'cookie' || n.includes('authorization') || n.includes('auth-token')
    || n.includes('api-key') || n.includes('apikey') || n.includes('secret') || n.includes('token') || n.includes('session') || n.includes('password');
}

/**
 * Response headers as they are kept for Show HTTP Headers: bounded, sorted by name, secret values
 * replaced by "(hidden)". Run when the headers arrive, so secrets are never held.
 */
export function redactHeaders(headers: Record<string, string[] | string> | undefined): [string, string][] {
  const out: [string, string][] = [];
  for (const [name, values] of Object.entries(headers ?? {})) {
    if (out.length >= MAX_HEADERS) break;
    const clean = cleanText(name, 100);
    if (!clean) continue;
    for (const v of Array.isArray(values) ? values : [values]) {
      if (out.length >= MAX_HEADERS) break;
      out.push([clean, isSecretHeader(clean) ? '(hidden)' : cleanText(String(v), MAX_HEADER_VALUE)]);
    }
  }
  return out.sort((a, b) => a[0].toLowerCase().localeCompare(b[0].toLowerCase()));
}

// ---------------------------------------------------------------- zoom

export const MIN_ZOOM_PERCENT = 25;
export const MAX_ZOOM_PERCENT = 500;

/** A zoom level in percent (25 to 500), from a number or typed text such as "150" or "150%". */
export function zoomPercent(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d{1,3}(\.\d+)?\s*%?\s*$/.test(v) ? Number.parseFloat(v) : Number.NaN;
  return Number.isFinite(n) && n >= MIN_ZOOM_PERCENT && n <= MAX_ZOOM_PERCENT ? Math.round(n) : undefined;
}

// ---------------------------------------------------------------- reports kept for internal pages

export type PageReport = LinksReport | HeadersReport;

/** Reports waiting to be shown in an internal page, by an unguessable id. Memory only; the oldest are dropped. */
export class ReportShelf {
  private readonly items = new Map<string, { report: PageReport; owner: string }>();
  private readonly newId: () => string;
  private readonly limit: number;

  constructor(newId: () => string, limit = 20) {
    this.newId = newId;
    this.limit = limit;
  }

  /** `owner` names the private window's session the report came from ('' for normal windows). */
  add(report: PageReport, owner = ''): string {
    const id = this.newId();
    this.items.set(id, { report, owner });
    while (this.items.size > this.limit) this.items.delete(this.items.keys().next().value as string);
    return id;
  }

  get(id: string | null | undefined, kind: PageReport['kind']): PageReport | undefined {
    const r = id ? this.items.get(id)?.report : undefined;
    return r?.kind === kind ? r : undefined;
  }

  dropOwner(owner: string): void {
    for (const [id, item] of this.items) if (item.owner === owner) this.items.delete(id);
  }

  clear(): void {
    this.items.clear();
  }
}
