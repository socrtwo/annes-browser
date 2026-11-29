import { cleanName } from '../tabs.ts';
import { quickmarkName } from '../tools.ts';
import { parseSession, type SavedSession } from './session.ts';
import { readJson, writeJsonAtomic } from './storage.ts';
import { isStorableUrl } from './url-store.ts';

/**
 * Two small profile lists: named saved sessions (Save Session, Load Session) and quickmarks
 * (short names for addresses). Loaded like every profile file: anything malformed is dropped,
 * never trusted. Each saved session is read with the same validation as `session.json`
 * (version 2: tabs, pins, groups, window names). Written atomically on every change; both are small.
 * Ids are assigned at load time and are stable only for the life of the process.
 */

export const MAX_SESSION_NAME = 60;
const MAX_SESSIONS = 50;
const MAX_QUICKMARKS = 500;

/** A session's name: one line of plain text, bounded; empty if nothing is left. */
export const cleanSessionName = (raw: unknown): string => cleanName(raw, MAX_SESSION_NAME);

export interface NamedSession {
  id: number;
  name: string;
  /** When saved, ms since the epoch. */
  time: number;
  session: SavedSession;
}

abstract class SmallStore {
  private readonly path: string | undefined;
  private readonly listeners = new Set<() => void>();
  readonly loadProblems: string[] = [];
  protected nextId = 1;

  constructor(path: string | undefined) {
    this.path = path;
  }

  protected read(): unknown[] {
    if (!this.path) return [];
    const r = readJson(this.path);
    if (r.kind === 'corrupt') this.loadProblems.push(`${this.path} was unreadable and was moved to ${r.movedTo}`);
    if (r.kind !== 'ok') return [];
    const entries = (r.value as { entries?: unknown } | null)?.entries;
    return Array.isArray(entries) ? entries : [];
  }

  protected abstract snapshot(): unknown[];

  protected changed(): void {
    if (this.path) writeJsonAtomic(this.path, { version: 1, entries: this.snapshot() });
    for (const l of this.listeners) l();
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export class SavedSessions extends SmallStore {
  private items: NamedSession[] = [];

  constructor(path?: string) {
    super(path);
    let dropped = 0;
    for (const raw of this.read()) {
      const r = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {};
      const name = cleanSessionName(r['name']);
      const session = parseSession(r['session']);
      const time = typeof r['time'] === 'number' && Number.isFinite(r['time']) && r['time'] >= 0 ? r['time'] : 0;
      if (!name || session.windows.length === 0 || this.items.length >= MAX_SESSIONS || this.find(name)) { dropped++; continue; }
      this.items.push({ id: this.nextId++, name, time, session });
    }
    if (dropped) this.loadProblems.push(`${dropped} invalid saved session${dropped === 1 ? ' was' : 's were'} dropped`);
  }

  protected snapshot(): unknown[] {
    return this.items.map(({ name, time, session }) => ({ name, time, session }));
  }

  /** Newest first. */
  list(): NamedSession[] {
    return [...this.items].sort((a, b) => b.time - a.time || b.id - a.id).map((s) => ({ ...s }));
  }

  find(name: string): NamedSession | undefined {
    const key = cleanSessionName(name).toLowerCase();
    const s = this.items.find((x) => x.name.toLowerCase() === key);
    return s && { ...s };
  }

  get(id: number): NamedSession | undefined {
    const s = this.items.find((x) => x.id === id);
    return s && { ...s };
  }

  /** Save under a name, replacing a session of the same name. Throws if the name or the session is empty, or the list is full. */
  save(name: string, session: SavedSession, now: number): NamedSession {
    const clean = cleanSessionName(name);
    if (!clean) throw new Error('a session needs a name');
    const checked = parseSession(session);
    if (checked.windows.length === 0) throw new Error('there are no tabs to save');
    const existing = this.items.find((x) => x.name.toLowerCase() === clean.toLowerCase());
    if (existing) Object.assign(existing, { name: clean, time: now, session: checked });
    else {
      if (this.items.length >= MAX_SESSIONS) throw new Error(`at most ${MAX_SESSIONS} sessions can be saved`);
      this.items.push({ id: this.nextId++, name: clean, time: now, session: checked });
    }
    this.changed();
    return this.find(clean)!;
  }

  remove(id: number): boolean {
    const i = this.items.findIndex((x) => x.id === id);
    if (i < 0) return false;
    this.items.splice(i, 1);
    this.changed();
    return true;
  }
}

export interface Quickmark {
  name: string;
  url: string;
}

export class Quickmarks extends SmallStore {
  private items: Quickmark[] = [];

  constructor(path?: string) {
    super(path);
    let dropped = 0;
    for (const raw of this.read()) {
      const r = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {};
      const name = quickmarkName(r['name']);
      const url = r['url'];
      if (!name || typeof url !== 'string' || !isStorableUrl(url) || this.items.length >= MAX_QUICKMARKS || this.get(name)) { dropped++; continue; }
      this.items.push({ name, url });
    }
    if (dropped) this.loadProblems.push(`${dropped} invalid quickmark${dropped === 1 ? ' was' : 's were'} dropped`);
  }

  protected snapshot(): unknown[] {
    return this.items.map((q) => ({ ...q }));
  }

  /** Sorted by name. */
  list(): Quickmark[] {
    return [...this.items].sort((a, b) => a.name.localeCompare(b.name)).map((q) => ({ ...q }));
  }

  get(name: string): Quickmark | undefined {
    const key = quickmarkName(name);
    const q = key === undefined ? undefined : this.items.find((x) => x.name === key);
    return q && { ...q };
  }

  /** Set a quickmark (replacing one of the same name). Throws on a bad name or an address that cannot be kept. */
  set(name: string, url: string): Quickmark {
    const key = quickmarkName(name);
    if (!key) throw new Error('a quickmark name is 1 to 32 letters, digits, "-" or "_"');
    if (!isStorableUrl(url)) throw new Error('this address cannot be kept as a quickmark');
    const existing = this.items.find((x) => x.name === key);
    if (existing) existing.url = url;
    else {
      if (this.items.length >= MAX_QUICKMARKS) throw new Error(`at most ${MAX_QUICKMARKS} quickmarks can be kept`);
      this.items.push({ name: key, url });
    }
    this.changed();
    return { name: key, url };
  }

  remove(name: string): boolean {
    const key = quickmarkName(name);
    const i = key === undefined ? -1 : this.items.findIndex((x) => x.name === key);
    if (i < 0) return false;
    this.items.splice(i, 1);
    this.changed();
    return true;
  }
}
