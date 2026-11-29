import { readJson, writeJsonAtomic } from '../data/storage.ts';

/**
 * Switches that change what pages may do: scripts, pop-ups, sending the
 * referring address, and HTTPS-only browsing. Each has a default for every
 * site and optional per-site exceptions, keyed by host name.
 *
 * This module only decides. Enforcement lives in the main process:
 *  - scripts: a `script-src 'none'` policy added to the site's documents;
 *  - referrer: the Referer header removed from cross-site requests;
 *  - pop-ups: the window-open handler;
 *  - HTTPS-only: top-level http:// requests redirected to https://.
 */

export const SWITCHES = ['javascript', 'popups', 'referrer', 'httpsOnly'] as const;
export type Switch = (typeof SWITCHES)[number];

export type Defaults = Record<Switch, boolean>;
/** Per-site exception: only the switches that differ from the default. */
export type SiteRule = Partial<Record<Switch, boolean>>;

export interface SiteSettingsData {
  version: 1;
  defaults: Defaults;
  sites: Record<string, SiteRule>;
}

/**
 * Scripts on; pop-ups a page opens by itself blocked; referrer sent (as every
 * browser does by default); HTTPS-only off (many old sites, and this browser's
 * historic protocols, have no HTTPS).
 */
export const DEFAULT_SWITCHES: Defaults = { javascript: true, popups: false, referrer: true, httpsOnly: false };

const MAX_SITES = 5000;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$|^\[[0-9a-f:.]+\]$/;

/** Host name of a web address, lower case; undefined for anything that is not http(s). */
export function siteOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    const host = u.hostname.toLowerCase();
    return HOST.test(host) ? host : undefined;
  } catch {
    return undefined;
  }
}

/** Hosts that are this computer: HTTPS-only never applies to them (they rarely have certificates). */
export function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
}

export function parseSiteSettings(raw: unknown): { data: SiteSettingsData; dropped: number } {
  const data: SiteSettingsData = { version: 1, defaults: { ...DEFAULT_SWITCHES }, sites: {} };
  let dropped = 0;
  if (typeof raw !== 'object' || raw === null) return { data, dropped };
  const r = raw as { defaults?: unknown; sites?: unknown };
  if (typeof r.defaults === 'object' && r.defaults !== null) {
    for (const k of SWITCHES) {
      const v = (r.defaults as Record<string, unknown>)[k];
      if (typeof v === 'boolean') data.defaults[k] = v;
      else if (v !== undefined) dropped++;
    }
  }
  if (typeof r.sites === 'object' && r.sites !== null && !Array.isArray(r.sites)) {
    for (const [host, rule] of Object.entries(r.sites as Record<string, unknown>)) {
      if (Object.keys(data.sites).length >= MAX_SITES || !HOST.test(host) || typeof rule !== 'object' || rule === null) { dropped++; continue; }
      const clean: SiteRule = {};
      for (const k of SWITCHES) {
        const v = (rule as Record<string, unknown>)[k];
        if (typeof v === 'boolean') clean[k] = v;
      }
      if (Object.keys(clean).length > 0) data.sites[host] = clean;
    }
  }
  return { data, dropped };
}

export class SiteSettings {
  private data: SiteSettingsData;
  private readonly path: string | undefined;
  private readonly listeners = new Set<() => void>();
  readonly loadProblems: string[] = [];

  constructor(path?: string) {
    this.path = path;
    const read = path ? readJson(path) : undefined;
    if (read?.kind === 'corrupt') this.loadProblems.push(`site settings were unreadable and were moved to ${read.movedTo}`);
    const parsed = parseSiteSettings(read?.kind === 'ok' ? read.value : undefined);
    if (parsed.dropped > 0) this.loadProblems.push(`${parsed.dropped} invalid site setting${parsed.dropped === 1 ? ' was' : 's were'} dropped`);
    this.data = parsed.data;
  }

  private save(): void {
    if (this.path) writeJsonAtomic(this.path, this.data);
    for (const l of this.listeners) l();
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  defaults(): Defaults {
    return { ...this.data.defaults };
  }

  /** The exception stored for a site, if any (not the effective value). */
  rule(host: string): SiteRule {
    return { ...(Object.hasOwn(this.data.sites, host) ? this.data.sites[host] : {}) };
  }

  /** The effective value of a switch for a site (or the default, with no site). */
  allows(sw: Switch, host: string | undefined): boolean {
    const rule = host !== undefined && Object.hasOwn(this.data.sites, host) ? this.data.sites[host]![sw] : undefined;
    return rule ?? this.data.defaults[sw];
  }

  setDefault(sw: Switch, value: boolean): void {
    this.data.defaults[sw] = value;
    this.save();
  }

  /** Set a per-site exception, or remove it with `undefined` (back to the default). */
  setSite(host: string, sw: Switch, value: boolean | undefined): void {
    if (!HOST.test(host)) throw new Error('not a site name');
    const rule = { ...(Object.hasOwn(this.data.sites, host) ? this.data.sites[host] : {}) };
    if (value === undefined) delete rule[sw]; else rule[sw] = value;
    if (Object.keys(rule).length === 0) delete this.data.sites[host];
    else {
      if (!Object.hasOwn(this.data.sites, host) && Object.keys(this.data.sites).length >= MAX_SITES) throw new Error('too many site exceptions');
      this.data.sites[host] = rule;
    }
    this.save();
  }

  /** Forget every per-site exception (Clear Browsing Data). Defaults are settings and stay. */
  forgetSites(): void {
    this.data.sites = {};
    this.save();
  }

  // ---- decisions the main process enforces ----

  /** Should scripts be blocked in a document served from `url`? */
  blocksScripts(url: string): boolean {
    const host = siteOf(url);
    return host !== undefined && !this.allows('javascript', host);
  }

  /**
   * Should the Referer header be removed from a request to `url`? Only cross-site
   * referrers are removed (same-site ones are how a site's own pages work), and the
   * switch that counts is the referring site's: "pages of this site do not tell others".
   */
  stripsReferrer(url: string, referrer: string | undefined): boolean {
    const from = siteOf(referrer);
    const to = siteOf(url);
    if (from === undefined || from === to) return false;
    return !this.allows('referrer', from);
  }

  /** The https:// address a top-level http:// request should be sent to instead, if HTTPS-only applies. */
  httpsUpgrade(url: string): string | undefined {
    let u: URL;
    try { u = new URL(url); } catch { return undefined; }
    if (u.protocol !== 'http:') return undefined;
    const host = siteOf(url);
    if (host === undefined || isLoopbackHost(host) || !this.allows('httpsOnly', host)) return undefined;
    // A non-default http port has no https equivalent to guess; leave such addresses alone.
    if (u.port !== '') return undefined;
    u.protocol = 'https:';
    return u.href;
  }

  /**
   * May the page at `opener` open a window now? Pop-ups that follow a click or key
   * press in the page (within `activationMs`) are what the user asked for; others
   * need the site to be allowed.
   */
  allowsPopup(opener: string, msSinceUserInput: number | undefined, activationMs = 5000): boolean {
    if (msSinceUserInput !== undefined && msSinceUserInput >= 0 && msSinceUserInput <= activationMs) return true;
    return this.allows('popups', siteOf(opener));
  }
}

/** The response header that turns scripts off in a document. Added to the page's own policies, never replacing them. */
export const NO_SCRIPT_CSP = "script-src 'none'";
