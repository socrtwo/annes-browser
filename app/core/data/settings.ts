import { isLanguageTag } from '../locale.ts';
import { DEFAULT_DISPLAY, type DisplaySetting, isDisplay } from '../display.ts';
import { DEFAULT_TOOLBAR, isToolbarOrder, TEXT_SIZES, type TextSize } from '../toolbar.ts';
import { readJson, writeJsonAtomic } from './storage.ts';

/**
 * User settings. One JSON file per profile. Unknown keys are dropped on load
 * and invalid values fall back to their defaults, so a hand-edited or old
 * file can never put the browser into a state the code does not expect.
 */

export interface Settings {
  version: 1;
  /** Menu layout id for new windows. */
  layout: string;
  /** Keymap id for new windows. */
  keymap: string;
  /** Page loaded by Home and by new tabs. */
  homePage: string;
  /** Search URL with exactly one `%s`. */
  searchTemplate: string;
  /** Which bars the window shows. */
  bars: Bars;
  /** Show addresses in full (scheme, `www.`, trailing slash) instead of shortened. */
  fullUrls: boolean;
  /** How web traffic leaves the computer. */
  proxy: ProxySetting;
  /** Interface language tag (`es`, `fr`), or '' for English. Takes effect when the browser starts. */
  locale: string;
  /** Details AutoFill Form may put into a form, when asked. Empty strings mean "not given". */
  contact: ContactDetails;
  /** The toolbar's buttons, in order, and whether they are locked against change. */
  toolbar: ToolbarSetting;
  /** Text size for every page (text only; images keep their size). */
  textSize: TextSize;
  /** Where the sidebar is drawn, and the page kept in its web panel ('' for none). */
  sidebar: SidebarSetting;
  /** The tab strip down the side of the window instead of across the top, and narrowed to icons. */
  tabStrip: TabStripSetting;
  /** How pages are drawn (font, colours, dark mode, link underlines, delayed images) and the interface's colours. */
  display: DisplaySetting;
  /** The Speed Dial page's background: a `#rrggbb` colour, or '' for the page's own. */
  speedDialColor: string;
}

/** A Speed Dial background: a `#rrggbb` colour, or '' for none. Never an image. */
export function isDialColor(v: unknown): v is string {
  return v === '' || (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v));
}

export interface TabStripSetting {
  vertical: boolean;
  collapsed: boolean;
}

const isTabStrip = (v: unknown): v is TabStripSetting =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 2
  && typeof (v as Record<string, unknown>)['vertical'] === 'boolean' && typeof (v as Record<string, unknown>)['collapsed'] === 'boolean';

export interface ToolbarSetting {
  buttons: string[];
  locked: boolean;
}

export const SIDEBAR_POSITIONS = ['left', 'right', 'floating'] as const;
export type SidebarPosition = (typeof SIDEBAR_POSITIONS)[number];

export interface SidebarSetting {
  position: SidebarPosition;
  /** An http or https address, or ''. */
  webPanel: string;
}

const isToolbar = (v: unknown): v is ToolbarSetting =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 2
  && isToolbarOrder((v as Record<string, unknown>)['buttons']) && typeof (v as Record<string, unknown>)['locked'] === 'boolean';

/** A web panel's page: an http or https address with no embedded credentials. */
export function isValidWebPanel(url: unknown): url is string {
  if (url === '') return true;
  if (typeof url !== 'string' || url.length > MAX_URL) return false;
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
  } catch {
    return false;
  }
}

const isSidebar = (v: unknown): v is SidebarSetting =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 2
  && (SIDEBAR_POSITIONS as readonly unknown[]).includes((v as Record<string, unknown>)['position'])
  && isValidWebPanel((v as Record<string, unknown>)['webPanel']);

export const CONTACT_KEYS = ['name', 'email', 'phone', 'address', 'city', 'postcode', 'country'] as const;
export type ContactDetails = Record<(typeof CONTACT_KEYS)[number], string>;
const EMPTY_CONTACT: ContactDetails = { name: '', email: '', phone: '', address: '', city: '', postcode: '', country: '' };

// eslint-disable-next-line no-control-regex
const isContactValue = (v: unknown) => typeof v === 'string' && v.length <= 200 && !/[\u0000-\u001f\u007f]/.test(v);
const isContact = (v: unknown): v is ContactDetails =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === CONTACT_KEYS.length
  && CONTACT_KEYS.every((k) => isContactValue((v as Record<string, unknown>)[k]));

export interface ProxySetting {
  /** `system`: the operating system's setting. `direct`: never a proxy. `manual`: everything through `server`. */
  mode: 'system' | 'direct' | 'manual';
  /** `scheme://host:port` for manual mode, otherwise ''. */
  server: string;
}

const PROXY_SCHEMES = ['http', 'https', 'socks4', 'socks5'];

/**
 * A proxy server address: a known scheme, a plain host name or IP literal and a port, and nothing
 * else (no credentials, path or list). Everything the user browses would pass through it, so only
 * an exact, simple form is accepted.
 */
export function isValidProxyServer(server: unknown): server is string {
  if (typeof server !== 'string' || server.length > 300) return false;
  const m = /^([a-z0-9]+):\/\/(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?):(\d{1,5})$/i.exec(server);
  if (!m || !PROXY_SCHEMES.includes(m[1]!.toLowerCase())) return false;
  const port = Number(m[4]);
  return port >= 1 && port <= 65535;
}

const isProxy = (v: unknown): v is ProxySetting => {
  if (typeof v !== 'object' || v === null || Array.isArray(v) || Object.keys(v).length !== 2) return false;
  const p = v as Record<string, unknown>;
  if (p['mode'] === 'manual') return isValidProxyServer(p['server']);
  return (p['mode'] === 'system' || p['mode'] === 'direct') && p['server'] === '';
};

/** The proxy configuration Chromium takes. Manual mode has no direct fallback: if the proxy is down, pages fail to load. */
export function proxyConfig(p: ProxySetting): { mode: 'system' | 'direct' | 'fixed_servers'; proxyRules?: string; proxyBypassRules?: string } {
  // No bypass list: with a manual proxy, names on the local network go through it too. (Chromium itself keeps this computer's own addresses direct.)
  if (p.mode === 'manual') return { mode: 'fixed_servers', proxyRules: p.server };
  return { mode: p.mode };
}

export interface Bars {
  tabs: boolean;
  toolbar: boolean;
  address: boolean;
  bookmarks: boolean;
  status: boolean;
  menu: boolean;
}

export const BAR_NAMES = ['tabs', 'toolbar', 'address', 'bookmarks', 'status', 'menu'] as const;
export type BarName = (typeof BAR_NAMES)[number];

const isBars = (v: unknown): v is Bars =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
  && Object.keys(v).length === BAR_NAMES.length
  && BAR_NAMES.every((k) => typeof (v as Record<string, unknown>)[k] === 'boolean');

export const SEARCH_ENGINES: Readonly<Record<string, { label: string; template: string }>> = {
  duckduckgo: { label: 'DuckDuckGo', template: 'https://duckduckgo.com/?q=%s' },
  google: { label: 'Google', template: 'https://www.google.com/search?q=%s' },
  bing: { label: 'Bing', template: 'https://www.bing.com/search?q=%s' },
  startpage: { label: 'Startpage', template: 'https://www.startpage.com/do/search?q=%s' },
  wikipedia: { label: 'Wikipedia', template: 'https://en.wikipedia.org/w/index.php?search=%s' },
  archive: { label: 'Internet Archive', template: 'https://archive.org/search?query=%s' },
};

export const DEFAULT_HOME_PAGE = 'anne://pages/home';

export const DEFAULT_SETTINGS: Settings = {
  version: 1,
  layout: 'modern',
  keymap: 'default',
  homePage: DEFAULT_HOME_PAGE,
  searchTemplate: SEARCH_ENGINES['duckduckgo']!.template,
  bars: { tabs: true, toolbar: true, address: true, bookmarks: false, status: true, menu: true },
  fullUrls: true,
  proxy: { mode: 'system', server: '' },
  contact: { ...EMPTY_CONTACT },
  locale: '',
  toolbar: { buttons: [...DEFAULT_TOOLBAR], locked: false },
  textSize: 'medium',
  sidebar: { position: 'left', webPanel: '' },
  tabStrip: { vertical: false, collapsed: false },
  display: { ...DEFAULT_DISPLAY },
  speedDialColor: '',
};

/** A deep copy, so a caller can never change the store's (or the defaults') nested objects. */
function copySettings(s: Settings): Settings {
  return { ...s, bars: { ...s.bars }, proxy: { ...s.proxy }, contact: { ...s.contact }, toolbar: { ...s.toolbar, buttons: [...s.toolbar.buttons] }, sidebar: { ...s.sidebar }, tabStrip: { ...s.tabStrip }, display: { ...s.display } };
}

export interface KnownIds {
  layouts: readonly string[];
  keymaps: readonly string[];
}

const MAX_URL = 2048;

/** A home page may be any page a user could open, but never script or data. */
export function isValidHomePage(url: unknown): url is string {
  if (typeof url !== 'string' || url.length > MAX_URL) return false;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.username || u.password) return false;
  if (['https:', 'http:', 'gopher:', 'file:'].includes(u.protocol)) return true;
  return u.protocol === 'anne:' && u.host === 'pages';
}

/** A search template must be an HTTPS URL with exactly one `%s` placeholder. */
export function isValidSearchTemplate(t: unknown): t is string {
  if (typeof t !== 'string' || t.length > MAX_URL || t.split('%s').length !== 2) return false;
  try {
    const u = new URL(t.replace('%s', 'test'));
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

export interface ParsedSettings {
  settings: Settings;
  /** Fields that were present but invalid, and fell back to defaults. */
  rejected: string[];
}

export function parseSettings(raw: unknown, known: KnownIds): ParsedSettings {
  const out: Settings = copySettings(DEFAULT_SETTINGS);
  const rejected: string[] = [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { settings: out, rejected: raw === undefined ? [] : ['(file)'] };
  const r = raw as Record<string, unknown>;
  const take = <K extends keyof Settings>(key: K, ok: (v: unknown) => boolean) => {
    if (!Object.hasOwn(r, key)) return;
    if (ok(r[key])) out[key] = r[key] as Settings[K];
    else rejected.push(key);
  };
  take('layout', (v) => typeof v === 'string' && known.layouts.includes(v));
  take('keymap', (v) => typeof v === 'string' && known.keymaps.includes(v));
  take('homePage', isValidHomePage);
  take('searchTemplate', isValidSearchTemplate);
  take('bars', isBars);
  take('fullUrls', (v) => typeof v === 'boolean');
  out.bars = { ...out.bars };
  take('proxy', isProxy);
  out.proxy = { ...out.proxy };
  take('contact', isContact);
  take('locale', (v) => v === '' || isLanguageTag(v));
  take('toolbar', isToolbar);
  take('textSize', (v) => (TEXT_SIZES as readonly unknown[]).includes(v));
  take('sidebar', isSidebar);
  take('tabStrip', isTabStrip);
  take('display', isDisplay);
  take('speedDialColor', isDialColor);
  return { settings: copySettings(out), rejected };
}

export class SettingsError extends Error {
  constructor(message: string) { super(message); this.name = 'SettingsError'; }
}

export class SettingsStore {
  private current: Settings;
  private readonly path: string;
  private readonly known: KnownIds;
  private readonly listeners = new Set<(s: Settings) => void>();
  /** Problems found on load, for the caller to report. */
  readonly loadProblems: string[] = [];

  constructor(path: string, known: KnownIds) {
    this.path = path;
    this.known = known;
    const read = readJson(path);
    if (read.kind === 'corrupt') this.loadProblems.push(`settings file was unreadable and was moved to ${read.movedTo}`);
    const parsed = parseSettings(read.kind === 'ok' ? read.value : undefined, known);
    for (const k of parsed.rejected) this.loadProblems.push(`invalid setting "${k}" was reset to its default`);
    this.current = parsed.settings;
  }

  get(): Settings {
    return copySettings(this.current);
  }

  /** Validate and apply a change, then write the file. Throws SettingsError and changes nothing if any field is invalid. */
  update(patch: Partial<Omit<Settings, 'version'>>): Settings {
    const merged = { ...this.current, ...patch };
    const { settings, rejected } = parseSettings(merged, this.known);
    if (rejected.length > 0) throw new SettingsError(`invalid setting: ${rejected.join(', ')}`);
    this.current = settings;
    writeJsonAtomic(this.path, this.current);
    for (const l of this.listeners) l(this.get());
    return this.get();
  }

  onDidChange(listener: (s: Settings) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
