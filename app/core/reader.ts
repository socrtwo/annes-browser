/**
 * Reader View: the main text of a page, shown without its scripts, styles,
 * images or layout.
 *
 * The page itself is untrusted, and so is anything a script running in it
 * hands back. So the text travels as plain data (a list of blocks of text),
 * is checked here field by field, and is written into a script-free internal
 * page with every character escaped. No markup, attribute or address from the
 * page is ever copied through.
 */

export const READER_KINDS = ['h', 'p', 'li', 'pre', 'quote'] as const;
export type ReaderKind = (typeof READER_KINDS)[number];
export interface ReaderBlock { kind: ReaderKind; text: string; level?: number }
export interface ReaderDoc { title: string; url: string; blocks: ReaderBlock[] }

export const MAX_READER_BLOCKS = 3000;
export const MAX_READER_BLOCK_CHARS = 20_000;
export const MAX_READER_CHARS = 1_500_000;
/** Less text than this is not an article; the command says so instead of showing an empty page. */
export const MIN_READER_CHARS = 200;

// Control characters other than tab and newline (kept for preformatted text).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const tidy = (s: string, pre: boolean) => {
  const t = s.replace(CONTROL, '');
  return pre ? t.trimEnd() : t.replace(/\s+/g, ' ').trim();
};

/** The original address, if it is one Reader View may link back to. */
export function readerSourceUrl(url: unknown): string | undefined {
  if (typeof url !== 'string' || url.length > 4096) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:' && u.protocol !== 'gopher:') return undefined;
    // A user name or password in an address is never shown or linked.
    u.username = '';
    u.password = '';
    return u.href;
  } catch { return undefined; }
}

/**
 * Check what the extraction script returned. Anything of the wrong shape is
 * dropped; if the whole thing is unusable the result is undefined.
 */
export function validateReaderDoc(raw: unknown, pageUrl: string): ReaderDoc | undefined {
  const url = readerSourceUrl(pageUrl);
  if (url === undefined || typeof raw !== 'object' || raw === null) return undefined;
  const r = raw as { title?: unknown; blocks?: unknown };
  if (!Array.isArray(r.blocks)) return undefined;
  const blocks: ReaderBlock[] = [];
  let total = 0;
  for (const b of r.blocks.slice(0, MAX_READER_BLOCKS * 2)) {
    if (typeof b !== 'object' || b === null) continue;
    const { kind, text, level } = b as Record<string, unknown>;
    if (typeof kind !== 'string' || !(READER_KINDS as readonly string[]).includes(kind) || typeof text !== 'string') continue;
    const clean = tidy(text.slice(0, MAX_READER_BLOCK_CHARS), kind === 'pre');
    if (!clean) continue;
    if (blocks.length >= MAX_READER_BLOCKS || total + clean.length > MAX_READER_CHARS) break;
    total += clean.length;
    const block: ReaderBlock = { kind: kind as ReaderKind, text: clean };
    if (kind === 'h') block.level = typeof level === 'number' && Number.isInteger(level) && level >= 1 && level <= 6 ? level : 2;
    blocks.push(block);
  }
  if (total < MIN_READER_CHARS) return undefined;
  const title = typeof r.title === 'string' ? tidy(r.title.slice(0, 300), false) : '';
  return { title: title || new URL(url).hostname || 'Reader View', url, blocks };
}

/** Reader documents waiting to be shown, by an unguessable id. Kept in memory only; the oldest are dropped. */
export class ReaderShelf {
  private readonly docs = new Map<string, ReaderDoc>();
  private readonly owners = new Map<string, string>();
  private readonly limit: number;
  private readonly newId: () => string;

  constructor(newId: () => string, limit = 30) {
    this.newId = newId;
    this.limit = limit;
  }

  /** `owner` names who the text belongs to (a private window's session), so it can be dropped with it. */
  add(doc: ReaderDoc, owner = ''): string {
    const id = this.newId();
    this.docs.set(id, doc);
    this.owners.set(id, owner);
    while (this.docs.size > this.limit) { const old = this.docs.keys().next().value as string; this.docs.delete(old); this.owners.delete(old); }
    return id;
  }

  get(id: string | null | undefined): ReaderDoc | undefined {
    return id ? this.docs.get(id) : undefined;
  }

  /** Forget everything that belongs to `owner`. */
  dropOwner(owner: string): void {
    for (const [id, o] of this.owners) if (o === owner) { this.docs.delete(id); this.owners.delete(id); }
  }

  clear(): void {
    this.owners.clear();
    this.docs.clear();
  }
}
