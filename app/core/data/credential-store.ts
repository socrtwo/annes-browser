import { readJson, writeJsonAtomic } from './storage.ts';

/**
 * Saved logins. Each password is encrypted by the operating system's keychain
 * (through the `Cipher` the main process supplies) before it touches the
 * disk; this module never sees a key and never writes a password in the
 * clear. The file holds site, user name and ciphertext only.
 *
 * A login belongs to one exact origin (scheme, host and port). It is offered
 * for that origin and no other: not for subdomains, not for http when it was
 * saved on https.
 */

export interface Cipher {
  /** False when the system has no real keychain; the store then refuses to save or reveal. */
  available(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(data: Buffer): string;
}

export interface Credential {
  id: number;
  origin: string;
  username: string;
}

interface Entry extends Credential { secret: string }

const MAX_ENTRIES = 5000;
const MAX_USERNAME = 500;
const MAX_PASSWORD = 1000;
const MAX_SECRET = 16 * 1024;

const isLoopback = (host: string) => host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);

/**
 * The origin a login may be saved for: https, or http on this computer only
 * (a password sent over plain http elsewhere can be read on the way, so it is
 * not worth keeping). Returns the canonical origin or undefined.
 */
export function loginOrigin(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (u.username || u.password) return undefined;
    if (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopback(u.hostname))) return u.origin;
  } catch { /* not a URL */ }
  return undefined;
}

// eslint-disable-next-line no-control-regex
const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, '');

/** A user name as it is stored: no control characters, bounded. */
export const cleanUsername = (s: string): string => clean(s).slice(0, MAX_USERNAME);

export class CredentialUnavailable extends Error {
  constructor() {
    super('this computer has no keychain to protect passwords with');
    this.name = 'CredentialUnavailable';
  }
}

export class CredentialStore {
  private entries: Entry[] = [];
  private nextId = 1;
  private readonly path: string | undefined;
  private readonly cipher: Cipher;
  private readonly listeners = new Set<() => void>();
  readonly loadProblems: string[] = [];

  constructor(cipher: Cipher, path?: string) {
    this.cipher = cipher;
    this.path = path;
    const read = path ? readJson(path) : undefined;
    if (read?.kind === 'corrupt') this.loadProblems.push(`saved logins were unreadable and were moved to ${read.movedTo}`);
    if (read?.kind === 'ok') this.load(read.value);
  }

  private load(raw: unknown): void {
    const list = typeof raw === 'object' && raw !== null && Array.isArray((raw as { entries?: unknown }).entries) ? (raw as { entries: unknown[] }).entries : [];
    let dropped = 0;
    for (const e of list.slice(0, MAX_ENTRIES * 2)) {
      const r = e as Record<string, unknown>;
      const ok = typeof e === 'object' && e !== null
        && typeof r['origin'] === 'string' && loginOrigin(r['origin']) === r['origin']
        && typeof r['username'] === 'string' && r['username'].length <= MAX_USERNAME && clean(r['username']) === r['username']
        && typeof r['secret'] === 'string' && r['secret'].length > 0 && r['secret'].length <= MAX_SECRET && /^[A-Za-z0-9+/]+=*$/.test(r['secret'])
        && this.entries.length < MAX_ENTRIES
        && !this.entries.some((x) => x.origin === r['origin'] && x.username === r['username']);
      if (!ok) { dropped++; continue; }
      this.entries.push({ id: this.nextId++, origin: r['origin'] as string, username: r['username'] as string, secret: r['secret'] as string });
    }
    if (dropped > 0) this.loadProblems.push(`${dropped} invalid saved login${dropped === 1 ? ' was' : 's were'} dropped`);
  }

  private save(): void {
    if (this.path) writeJsonAtomic(this.path, { version: 1, entries: this.entries.map(({ id: _id, ...rest }) => rest) });
    for (const l of this.listeners) l();
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get available(): boolean {
    return this.cipher.available();
  }

  get size(): number {
    return this.entries.length;
  }

  private publicView(e: Entry): Credential {
    return { id: e.id, origin: e.origin, username: e.username };
  }

  /** Logins whose site or user name contains every word of the query. Never includes passwords. */
  list(query = ''): Credential[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    return this.entries
      .filter((e) => words.every((w) => `${e.origin}\n${e.username}`.toLowerCase().includes(w)))
      .sort((a, b) => a.origin.localeCompare(b.origin) || a.username.localeCompare(b.username))
      .map((e) => this.publicView(e));
  }

  /** Logins saved for exactly the origin of `url`. */
  forUrl(url: string | undefined): Credential[] {
    const origin = loginOrigin(url);
    return origin === undefined ? [] : this.entries.filter((e) => e.origin === origin).map((e) => this.publicView(e));
  }

  get(id: number): Credential | undefined {
    const e = this.entries.find((x) => x.id === id);
    return e && this.publicView(e);
  }

  /** Save (or replace) the login for a page's origin. Returns whether it replaced an existing one. */
  put(url: string, username: string, password: string): 'added' | 'replaced' {
    if (!this.cipher.available()) throw new CredentialUnavailable();
    const origin = loginOrigin(url);
    if (origin === undefined) throw new Error('passwords are saved only for HTTPS sites');
    const user = cleanUsername(username);
    if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD) throw new Error('there is no password to save');
    const secret = this.cipher.encrypt(password).toString('base64');
    if (secret.length > MAX_SECRET) throw new Error('that password is too long to save');
    const existing = this.entries.find((e) => e.origin === origin && e.username === user);
    if (existing) { existing.secret = secret; this.save(); return 'replaced'; }
    if (this.entries.length >= MAX_ENTRIES) throw new Error('too many saved logins');
    this.entries.push({ id: this.nextId++, origin, username: user, secret });
    this.save();
    return 'added';
  }

  /** The password of a saved login. The caller decides, with the user, whether it may be shown or used. */
  reveal(id: number): string {
    if (!this.cipher.available()) throw new CredentialUnavailable();
    const e = this.entries.find((x) => x.id === id);
    if (!e) throw new Error('that login is no longer saved');
    return this.cipher.decrypt(Buffer.from(e.secret, 'base64'));
  }

  remove(id: number): boolean {
    const n = this.entries.length;
    this.entries = this.entries.filter((e) => e.id !== id);
    if (this.entries.length === n) return false;
    this.save();
    return true;
  }

  clear(): void {
    this.entries = [];
    this.save();
  }
}
