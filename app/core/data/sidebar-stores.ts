import { DebouncedWriter, readJson } from './storage.ts';
import { isStorableUrl } from './url-store.ts';

/**
 * Two small profile lists shown in the sidebar: the reading list (pages kept
 * to read later) and notes (short texts with the page they came from).
 * Loaded like bookmarks: anything malformed is dropped, never trusted, and
 * writes are coalesced and atomic. Ids are assigned at load time and are
 * stable only for the life of the process; they are what the UI sends back.
 */

const MAX_TITLE = 500;
export const MAX_NOTE = 2000;
const MAX_READING = 2_000;
const MAX_NOTES = 1_000;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_KEEP_NEWLINES = /[\u0000-\u0009\u000b-\u001f\u007f‎‏‪-‮⁦-⁩]/g;

const cleanTitle = (t: unknown, fallback: string) =>
  (typeof t === 'string' ? t.replace(CONTROL, ' ').trim().slice(0, MAX_TITLE) : '') || fallback.slice(0, MAX_TITLE);

/** A note's text: plain text, no control or direction-override characters (line breaks kept), bounded. */
export function cleanNote(text: unknown): string {
  if (typeof text !== 'string') return '';
  return text.replace(/\r\n?/g, '\n').replace(CONTROL_KEEP_NEWLINES, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_NOTE);
}

const validTime = (t: unknown) => (typeof t === 'number' && Number.isFinite(t) && t >= 0 ? t : 0);

abstract class ListStore<T extends { id: number; time: number }> {
  protected items: T[] = [];
  private nextId = 1;
  private readonly listeners = new Set<() => void>();
  private readonly writer: DebouncedWriter | undefined;
  readonly loadProblems: string[] = [];
  protected abstract readonly cap: number;

  constructor(options: { path?: string; writeDelayMs?: number }) {
    if (options.path) this.writer = new DebouncedWriter(options.path, () => this.toJSON(), options.writeDelayMs);
  }

  /** Read the file; called by subclasses once their fields are set. */
  protected loadFrom(path: string | undefined): void {
    if (!path) return;
    const read = readJson(path);
    if (read.kind === 'corrupt') this.loadProblems.push(`${path} was unreadable and was moved to ${read.movedTo}`);
    if (read.kind !== 'ok') return;
    const entries = (read.value as { entries?: unknown } | null)?.entries;
    if (!Array.isArray(entries)) return;
    let dropped = 0;
    for (const raw of entries) {
      const item = typeof raw === 'object' && raw !== null && this.items.length < this.cap ? this.parse(raw as Record<string, unknown>) : undefined;
      if (item) this.items.push({ ...item, id: this.nextId++ } as T);
      else dropped++;
    }
    if (dropped > 0) this.loadProblems.push(`${dropped} invalid entr${dropped === 1 ? 'y was' : 'ies were'} dropped from ${path}`);
  }

  protected abstract parse(raw: Record<string, unknown>): Omit<T, 'id'> | undefined;

  toJSON(): { version: 1; entries: Omit<T, 'id'>[] } {
    return { version: 1, entries: this.items.map(({ id: _id, ...rest }) => rest) };
  }

  protected insert(item: Omit<T, 'id'>): number {
    const id = this.nextId++;
    this.items.unshift({ ...item, id } as T);
    if (this.items.length > this.cap) this.items.length = this.cap;
    this.changed();
    return id;
  }

  protected changed(): void {
    this.writer?.schedule();
    for (const l of this.listeners) l();
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  flush(): void {
    this.writer?.flush();
  }

  get size(): number {
    return this.items.length;
  }

  get(id: number): T | undefined {
    const e = this.items.find((x) => x.id === id);
    return e ? { ...e } : undefined;
  }

  remove(id: number): boolean {
    const i = this.items.findIndex((x) => x.id === id);
    if (i < 0) return false;
    this.items.splice(i, 1);
    this.changed();
    return true;
  }

  protected abstract haystack(item: T): string;

  /** Newest first. Every word of the query must appear. */
  search(query: string, limit = 500): T[] {
    const words = query.toLowerCase().slice(0, 200).split(/\s+/).filter(Boolean).slice(0, 8);
    return [...this.items].sort((a, b) => b.time - a.time || b.id - a.id)
      .filter((e) => { const hay = this.haystack(e).toLowerCase(); return words.every((w) => hay.includes(w)); })
      .slice(0, limit).map((e) => ({ ...e }));
  }
}

export interface ReadingEntry {
  id: number;
  url: string;
  title: string;
  /** When added, ms since the epoch. */
  time: number;
  read: boolean;
}

export class ReadingList extends ListStore<ReadingEntry> {
  protected readonly cap = MAX_READING;

  constructor(options: { path?: string; writeDelayMs?: number } = {}) {
    super(options);
    this.loadFrom(options.path);
  }

  protected parse(r: Record<string, unknown>): Omit<ReadingEntry, 'id'> | undefined {
    if (typeof r['url'] !== 'string' || !isStorableUrl(r['url']) || this.items.some((e) => e.url === r['url'])) return undefined;
    return { url: r['url'], title: cleanTitle(r['title'], r['url']), time: validTime(r['time']), read: r['read'] === true };
  }

  protected haystack(e: ReadingEntry): string {
    return `${e.title}\n${e.url}`;
  }

  has(url: string): boolean {
    return this.items.some((e) => e.url === url);
  }

  /** Keep a page to read later. `exists` if it is already on the list (it is marked unread again). */
  add(url: string, title: string, now: number): 'added' | 'exists' | 'refused' {
    if (!isStorableUrl(url)) return 'refused';
    const existing = this.items.find((e) => e.url === url);
    if (existing) {
      if (existing.read) { existing.read = false; this.changed(); }
      return 'exists';
    }
    this.insert({ url, title: cleanTitle(title, url), time: now, read: false });
    return 'added';
  }

  setRead(id: number, read: boolean): boolean {
    const e = this.items.find((x) => x.id === id);
    if (!e) return false;
    if (e.read !== read) { e.read = read; this.changed(); }
    return true;
  }
}

export interface Note {
  id: number;
  text: string;
  /** The page the note came from, or '' for none. */
  url: string;
  /** That page's title when the note was made. */
  title: string;
  time: number;
}

export class NoteStore extends ListStore<Note> {
  protected readonly cap = MAX_NOTES;

  constructor(options: { path?: string; writeDelayMs?: number } = {}) {
    super(options);
    this.loadFrom(options.path);
  }

  protected parse(r: Record<string, unknown>): Omit<Note, 'id'> | undefined {
    const text = cleanNote(r['text']);
    const url = typeof r['url'] === 'string' && isStorableUrl(r['url']) ? r['url'] : '';
    if (!text) return undefined;
    return { text, url, title: url ? cleanTitle(r['title'], url) : '', time: validTime(r['time']) };
  }

  protected haystack(n: Note): string {
    return `${n.text}\n${n.title}\n${n.url}`;
  }

  /**
   * Add a note. The source page is kept only if it is an address worth storing
   * (not internal pages, script or data). Returns the new id, or undefined for empty text.
   */
  add(text: string, source: { url: string; title: string } | undefined, now: number): number | undefined {
    const clean = cleanNote(text);
    if (!clean) return undefined;
    const url = source && isStorableUrl(source.url) ? source.url : '';
    return this.insert({ text: clean, url, title: url ? cleanTitle(source?.title, url) : '', time: now });
  }
}
