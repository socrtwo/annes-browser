import { DebouncedWriter, readJson } from './storage.ts';
import { isStorableUrl, type UrlEntry } from './url-store.ts';

/**
 * Bookmarks as a tree: two fixed folders (the Bookmarks menu and the
 * Bookmarks bar) holding bookmarks, folders and separators in a chosen
 * order. Loaded like every profile file: anything malformed is dropped,
 * never trusted. Version 1 files (a flat list) are moved into the menu.
 *
 * Ids are assigned at load time and are stable only for the life of the
 * process; they are what the UI sends back.
 */

export type NodeKind = 'bookmark' | 'folder' | 'separator';

export interface BookmarkNode {
  id: number;
  kind: NodeKind;
  title: string;
  /** Bookmarks only. */
  url?: string;
  /** When added, ms since the epoch. */
  time: number;
  /** Has been read (reading-list style); bookmarks only. */
  read?: boolean;
  /** Shown as a tile on the Speed Dial page; bookmarks and folders. */
  dial?: boolean;
}

/** The two folders every profile has; they cannot be renamed, moved or removed. */
export const MENU_ROOT = 1;
export const BAR_ROOT = 2;
const ROOT_TITLES: Record<number, string> = { [MENU_ROOT]: 'Bookmarks menu', [BAR_ROOT]: 'Bookmarks bar' };

const MAX_TITLE = 500;
const MAX_NODES = 20_000;
const MAX_DEPTH = 32;

const cleanTitle = (t: unknown, fallback: string) =>
  // eslint-disable-next-line no-control-regex
  (typeof t === 'string' ? t.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_TITLE) : '') || fallback.slice(0, MAX_TITLE);

interface Stored { kind: NodeKind; title?: string; url?: string; time?: number; read?: boolean; dial?: boolean; children?: Stored[] }

export type SortKey = 'name' | 'address' | 'added';

export class BookmarkStore {
  private readonly nodes = new Map<number, BookmarkNode>();
  private readonly children = new Map<number, number[]>();
  private readonly parent = new Map<number, number>();
  private nextId = 3;
  private readonly listeners = new Set<() => void>();
  private readonly writer: DebouncedWriter | undefined;
  readonly loadProblems: string[] = [];

  constructor(options: { path?: string; writeDelayMs?: number } = {}) {
    for (const id of [MENU_ROOT, BAR_ROOT]) {
      this.nodes.set(id, { id, kind: 'folder', title: ROOT_TITLES[id]!, time: 0 });
      this.children.set(id, []);
    }
    if (options.path) {
      this.writer = new DebouncedWriter(options.path, () => this.toJSON(), options.writeDelayMs);
      const read = readJson(options.path);
      if (read.kind === 'corrupt') this.loadProblems.push(`${options.path} was unreadable and was moved to ${read.movedTo}`);
      if (read.kind === 'ok') this.load(read.value);
    }
  }

  // ---- loading and saving ----

  private load(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const r = raw as { version?: unknown; entries?: unknown; menu?: unknown; bar?: unknown };
    let dropped = 0;
    const take = (list: unknown, into: number, depth: number) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (this.nodes.size >= MAX_NODES) { dropped++; continue; }
        const s = item as Partial<Stored> & { count?: unknown };
        if (typeof item !== 'object' || item === null) { dropped++; continue; }
        const time = typeof s.time === 'number' && Number.isFinite(s.time) ? s.time : 0;
        // Version 1 entries have no kind: they are bookmarks.
        const kind = s.kind ?? (r.version === 1 ? 'bookmark' : undefined);
        if (kind === 'bookmark') {
          if (typeof s.url !== 'string' || !isStorableUrl(s.url)) { dropped++; continue; }
          this.insert({ kind, title: cleanTitle(s.title, s.url), url: s.url, time, ...(s.read === true && { read: true }), ...(s.dial === true && { dial: true }) }, into);
        } else if (kind === 'separator') {
          this.insert({ kind, title: '', time }, into);
        } else if (kind === 'folder' && depth < MAX_DEPTH) {
          const id = this.insert({ kind, title: cleanTitle(s.title, 'Folder'), time, ...(s.dial === true && { dial: true }) }, into);
          take(s.children, id, depth + 1);
        } else {
          dropped++;
        }
      }
    };
    if (r.version === 1) take(r.entries, MENU_ROOT, 0);
    else { take(r.menu, MENU_ROOT, 0); take(r.bar, BAR_ROOT, 0); }
    if (dropped > 0) this.loadProblems.push(`${dropped} invalid bookmark entr${dropped === 1 ? 'y was' : 'ies were'} dropped`);
  }

  toJSON(): { version: 2; menu: Stored[]; bar: Stored[] } {
    const dump = (folder: number): Stored[] => (this.children.get(folder) ?? []).map((id) => {
      const n = this.nodes.get(id)!;
      if (n.kind === 'folder') return { kind: 'folder', title: n.title, time: n.time, ...(n.dial && { dial: true }), children: dump(id) };
      if (n.kind === 'separator') return { kind: 'separator', time: n.time };
      return { kind: 'bookmark', title: n.title, url: n.url!, time: n.time, ...(n.read && { read: true }), ...(n.dial && { dial: true }) };
    });
    return { version: 2, menu: dump(MENU_ROOT), bar: dump(BAR_ROOT) };
  }

  private insert(node: Omit<BookmarkNode, 'id'>, folder: number, index?: number): number {
    const id = this.nextId++;
    this.nodes.set(id, { id, ...node });
    if (node.kind === 'folder') this.children.set(id, []);
    const list = this.children.get(folder)!;
    list.splice(index === undefined ? list.length : Math.max(0, Math.min(index, list.length)), 0, id);
    this.parent.set(id, folder);
    return id;
  }

  private changed(): void {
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

  /**
   * Add a tree read from another program's file under `folder`. Every node is validated exactly as
   * a loaded profile file is: unknown kinds, unstorable addresses (script, data, internal) and
   * anything past the size and depth limits are dropped, and counted.
   */
  importInto(folder: number, items: readonly unknown[]): { bookmarks: number; folders: number; dropped: number } {
    if (!this.isFolder(folder)) throw new Error('not a bookmark folder');
    const out = { bookmarks: 0, folders: 0, dropped: 0 };
    const take = (list: unknown, into: number, depth: number) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (typeof item !== 'object' || item === null || this.nodes.size >= MAX_NODES) { out.dropped++; continue; }
        const s = item as Partial<Stored>;
        const time = typeof s.time === 'number' && Number.isFinite(s.time) && s.time >= 0 ? s.time : 0;
        if (s.kind === 'bookmark' && typeof s.url === 'string' && isStorableUrl(s.url)) {
          this.insert({ kind: 'bookmark', title: cleanTitle(s.title, s.url), url: s.url, time }, into);
          out.bookmarks++;
        } else if (s.kind === 'separator') {
          this.insert({ kind: 'separator', title: '', time }, into);
        } else if (s.kind === 'folder' && depth < MAX_DEPTH) {
          const id = this.insert({ kind: 'folder', title: cleanTitle(s.title, 'Folder'), time }, into);
          out.folders++;
          take(s.children, id, depth + 1);
        } else {
          out.dropped++;
        }
      }
    };
    take(items, folder, this.path(folder).length);
    this.changed();
    return out;
  }

  // ---- the flat interface the rest of the browser uses ----

  private bookmarks(): BookmarkNode[] {
    return [...this.nodes.values()].filter((n) => n.kind === 'bookmark');
  }

  private toEntry(n: BookmarkNode): UrlEntry {
    return { id: n.id, url: n.url!, title: n.title, time: n.time, count: 1 };
  }

  get size(): number {
    return this.bookmarks().length;
  }

  has(url: string): boolean {
    return this.bookmarks().some((n) => n.url === url);
  }

  /** A bookmark (not a folder or separator) by id. */
  get(id: number): UrlEntry | undefined {
    const n = this.nodes.get(id);
    return n?.kind === 'bookmark' ? this.toEntry(n) : undefined;
  }

  /** Bookmark a page in the menu (or `folder`) unless it is already bookmarked anywhere. False for addresses that are never stored. */
  add(url: string, title: string, now: number, folder = MENU_ROOT): boolean {
    if (!isStorableUrl(url)) return false;
    if (this.has(url)) return true;
    if (!this.isFolder(folder) || this.nodes.size >= MAX_NODES) return false;
    this.insert({ kind: 'bookmark', title: cleanTitle(title, url), url, time: now }, folder);
    this.changed();
    return true;
  }

  /** Remove every bookmark of this address. */
  removeUrl(url: string): boolean {
    const ids = this.bookmarks().filter((n) => n.url === url).map((n) => n.id);
    for (const id of ids) this.detach(id);
    if (ids.length) this.changed();
    return ids.length > 0;
  }

  /** Remove a bookmark, separator or folder (with everything in it). The two fixed folders stay. */
  remove(id: number): boolean {
    if (!this.nodes.has(id) || id === MENU_ROOT || id === BAR_ROOT) return false;
    this.detach(id);
    this.changed();
    return true;
  }

  private detach(id: number): void {
    for (const child of this.children.get(id) ?? []) this.detach(child);
    const p = this.parent.get(id);
    if (p !== undefined) this.children.set(p, this.children.get(p)!.filter((x) => x !== id));
    this.nodes.delete(id);
    this.children.delete(id);
    this.parent.delete(id);
  }

  clear(): void {
    for (const root of [MENU_ROOT, BAR_ROOT]) for (const id of [...this.children.get(root)!]) this.detach(id);
    this.changed();
  }

  /** Bookmarks newest first; every word of the query must appear in the title or address. */
  search(query: string, limit = 200): UrlEntry[] {
    const words = query.toLowerCase().slice(0, 200).split(/\s+/).filter(Boolean).slice(0, 8);
    return this.bookmarks()
      .sort((a, b) => b.time - a.time || b.id - a.id)
      .filter((n) => words.every((w) => `${n.title}\n${n.url}`.toLowerCase().includes(w)))
      .slice(0, limit)
      .map((n) => this.toEntry(n));
  }

  // ---- the tree ----

  isFolder(id: number): boolean {
    return this.nodes.get(id)?.kind === 'folder';
  }

  node(id: number): BookmarkNode | undefined {
    const n = this.nodes.get(id);
    return n && { ...n };
  }

  parentOf(id: number): number | undefined {
    return this.parent.get(id);
  }

  /** A folder's contents, in order. */
  list(folder: number): BookmarkNode[] {
    return (this.children.get(folder) ?? []).map((id) => ({ ...this.nodes.get(id)! }));
  }

  /** Folder titles from the root down, for a heading such as "Bookmarks menu › Work". */
  path(folder: number): string[] {
    const out: string[] = [];
    for (let id: number | undefined = folder; id !== undefined && out.length <= MAX_DEPTH; id = this.parent.get(id)) out.unshift(this.nodes.get(id)?.title ?? '');
    return out;
  }

  newFolder(title: string, folder: number, now: number): number {
    if (!this.isFolder(folder) || this.path(folder).length >= MAX_DEPTH || this.nodes.size >= MAX_NODES) throw new Error('a folder cannot be created there');
    const id = this.insert({ kind: 'folder', title: cleanTitle(title, 'New folder'), time: now }, folder);
    this.changed();
    return id;
  }

  newSeparator(folder: number, now: number): number {
    if (!this.isFolder(folder) || this.nodes.size >= MAX_NODES) throw new Error('a separator cannot be added there');
    const id = this.insert({ kind: 'separator', title: '', time: now }, folder);
    this.changed();
    return id;
  }

  /** Add a bookmark typed in by hand. Unlike `add`, the same address may be bookmarked again in another folder. */
  newBookmark(title: string, url: string, folder: number, now: number): number {
    if (!isStorableUrl(url)) throw new Error('that address cannot be bookmarked');
    if (!this.isFolder(folder) || this.nodes.size >= MAX_NODES) throw new Error('a bookmark cannot be added there');
    const id = this.insert({ kind: 'bookmark', title: cleanTitle(title, url), url, time: now }, folder);
    this.changed();
    return id;
  }

  /** Change a bookmark's name and address, or a folder's name. */
  edit(id: number, change: { title?: string; url?: string }): void {
    const n = this.nodes.get(id);
    if (!n || id === MENU_ROOT || id === BAR_ROOT || n.kind === 'separator') throw new Error('that item cannot be edited');
    if (change.url !== undefined) {
      if (n.kind !== 'bookmark' || !isStorableUrl(change.url)) throw new Error('that address cannot be bookmarked');
      n.url = change.url;
    }
    if (change.title !== undefined) n.title = cleanTitle(change.title, n.url ?? 'Folder');
    this.changed();
  }

  setRead(id: number, read: boolean): void {
    const n = this.nodes.get(id);
    if (n?.kind !== 'bookmark') throw new Error('not a bookmark');
    if (read) n.read = true; else delete n.read;
    this.changed();
  }

  /** Show a bookmark or a folder (not one of the two fixed folders) as a Speed Dial tile, or take it off. */
  setDial(id: number, on: boolean): void {
    const n = this.nodes.get(id);
    if (!n || n.kind === 'separator' || id === MENU_ROOT || id === BAR_ROOT) throw new Error('only a bookmark or a folder can be a Speed Dial tile');
    if (on) n.dial = true; else delete n.dial;
    this.changed();
  }

  /** Speed Dial tiles: every bookmark and folder marked for it, in tree order (depth first). */
  dialNodes(limit = 100): BookmarkNode[] {
    const out: BookmarkNode[] = [];
    const walk = (f: number) => {
      for (const id of this.children.get(f) ?? []) {
        if (out.length >= limit) return;
        const n = this.nodes.get(id)!;
        if (n.dial) out.push({ ...n });
        if (n.kind === 'folder') walk(id);
      }
    };
    walk(BAR_ROOT);
    walk(MENU_ROOT);
    return out;
  }

  /** Move an item into a folder (at the end, or at `index`). A folder cannot go inside itself. */
  move(id: number, folder: number, index?: number): void {
    if (!this.nodes.has(id) || id === MENU_ROOT || id === BAR_ROOT || !this.isFolder(folder)) throw new Error('that item cannot be moved there');
    for (let f: number | undefined = folder; f !== undefined; f = this.parent.get(f)) if (f === id) throw new Error('a folder cannot go inside itself');
    const from = this.parent.get(id)!;
    this.children.set(from, this.children.get(from)!.filter((x) => x !== id));
    const list = this.children.get(folder)!;
    list.splice(index === undefined ? list.length : Math.max(0, Math.min(index, list.length)), 0, id);
    this.parent.set(id, folder);
    this.changed();
  }

  /** Sort a folder: folders first, then bookmarks, by name, address or date added. Separators split the folder into runs sorted separately. */
  sort(folder: number, by: SortKey = 'name'): void {
    if (!this.isFolder(folder)) throw new Error('not a folder');
    const key = (n: BookmarkNode) => (by === 'address' ? n.url ?? '' : n.title).toLocaleLowerCase();
    const cmp = (a: BookmarkNode, b: BookmarkNode) =>
      (a.kind === 'folder' ? 0 : 1) - (b.kind === 'folder' ? 0 : 1)
      || (by === 'added' ? a.time - b.time : key(a).localeCompare(key(b)))
      || a.id - b.id;
    const out: number[] = [];
    let run: BookmarkNode[] = [];
    const flush = () => { out.push(...run.sort(cmp).map((n) => n.id)); run = []; };
    for (const id of this.children.get(folder)!) {
      const n = this.nodes.get(id)!;
      if (n.kind === 'separator') { flush(); out.push(id); } else run.push(n);
    }
    flush();
    this.children.set(folder, out);
    this.changed();
  }

  /** Every bookmark inside a folder, depth first, in order. */
  bookmarksIn(folder: number): UrlEntry[] {
    const out: UrlEntry[] = [];
    const walk = (f: number) => {
      for (const id of this.children.get(f) ?? []) {
        const n = this.nodes.get(id)!;
        if (n.kind === 'bookmark') out.push(this.toEntry(n));
        else if (n.kind === 'folder') walk(id);
      }
    };
    walk(folder);
    return out;
  }
}
