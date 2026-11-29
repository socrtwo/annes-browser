/**
 * Read a Netscape bookmark file (bookmarks.html): the format Chrome, Edge,
 * Firefox, Safari, Opera and every older browser export.
 *
 * The file is untrusted input from another program. It is never rendered or
 * handed to an HTML parser: a small scanner picks out the five tags the
 * format uses and treats everything else as text. What comes out is plain
 * data (titles, addresses, dates), which the bookmark store validates again
 * before keeping any of it; script and data addresses are dropped there.
 */

export interface ImportedNode {
  kind: 'bookmark' | 'folder' | 'separator';
  title?: string;
  url?: string;
  time?: number;
  children?: ImportedNode[];
}

export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
const MAX_NODES = 20_000;
const MAX_DEPTH = 32;

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Remove `<...>` runs in one pass. (A regular expression for this goes quadratic on a run of `<`.) */
function stripTags(s: string): string {
  if (!s.includes('<')) return s;
  let out = '';
  let from = 0;
  for (;;) {
    const open = s.indexOf('<', from);
    if (open < 0) return out + s.slice(from);
    const close = s.indexOf('>', open + 1);
    // An unclosed `<` is kept as text, as the pattern this replaces did.
    if (close < 0) return out + s.slice(from);
    out += s.slice(from, open);
    from = close + 1;
  }
}

/** Text content: tags removed, the few entities bookmark files use decoded, whitespace collapsed. */
export function decodeText(s: string): string {
  return stripTags(s)
    .replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (whole, body: string) => {
      if (body[0] === '#') {
        const code = body[1]!.toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
      }
      return Object.hasOwn(NAMED, body.toLowerCase()) ? NAMED[body.toLowerCase()]! : whole;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function attribute(attrs: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
  return m ? decodeText(m[1] ?? m[2] ?? m[3] ?? '') : undefined;
}

/** Seconds since 1970, as bookmark files write dates, to milliseconds; 0 if absent or absurd. */
function date(attrs: string): number {
  const n = Number(attribute(attrs, 'add_date'));
  return Number.isFinite(n) && n > 0 && n < 4_102_444_800 ? Math.floor(n) * 1000 : 0;
}

export function parseBookmarksHtml(text: string): { nodes: ImportedNode[]; truncated: boolean } {
  const root: ImportedNode[] = [];
  const stack: ImportedNode[][] = [root];
  let pendingFolder: ImportedNode | undefined;
  let count = 0;
  let truncated = false;
  // Tags are found by hand with indexOf, so each character of the file is looked at a bounded
  // number of times whatever the file contains. `tag.lastIndex` is where the scan continues.
  const NAME = /^(\/?)(dl|h3|a|hr)(?![a-z0-9])/i;
  const tag = { lastIndex: 0 };
  const lower = text.toLowerCase();
  const noCloser = new Set<string>();
  let lastGt = -2;
  for (;;) {
    const open = text.indexOf('<', tag.lastIndex);
    if (open < 0) break;
    const head = NAME.exec(text.slice(open + 1, open + 5));
    if (!head) { tag.lastIndex = open + 1; continue; }
    // The end of this tag. Once no `>` is left in the file, no tag can end: stop.
    if (lastGt !== -1 && lastGt < open) lastGt = text.indexOf('>', open);
    if (lastGt === -1) break;
    const attrStart = open + 1 + head[0].length;
    // A tag with absurdly long attributes is not a bookmark; step past its start.
    if (lastGt - attrStart > 4096) { tag.lastIndex = open + 1; continue; }
    tag.lastIndex = lastGt + 1;
    if (count >= MAX_NODES) { truncated = true; break; }
    const closing = head[1] === '/';
    const name = head[2]!.toLowerCase();
    const attrs = text.slice(attrStart, lastGt);
    const here = stack.at(-1)!;
    if (name === 'hr' && !closing) { here.push({ kind: 'separator' }); count++; continue; }
    if (name === 'dl') {
      if (!closing) {
        // A list belongs to the folder heading just before it; a list with no heading is the file's own top level.
        if (pendingFolder && stack.length < MAX_DEPTH) { stack.push(pendingFolder.children!); pendingFolder = undefined; }
        else stack.push(here);
      } else if (stack.length > 1) stack.pop();
      continue;
    }
    if (closing) continue;
    // <h3> and <a>: the title is the text up to the closing tag.
    // Once a search finds no closing tag, none exists further on either: do not search again.
    const end = noCloser.has(name) ? -1 : lower.indexOf(`</${name}`, tag.lastIndex);
    if (end < 0) noCloser.add(name);
    const title = decodeText(text.slice(tag.lastIndex, end < 0 ? Math.min(text.length, tag.lastIndex + 2000) : Math.min(end, tag.lastIndex + 2000)));
    if (end >= 0) tag.lastIndex = end;
    if (name === 'h3') {
      pendingFolder = { kind: 'folder', title, time: date(attrs), children: [] };
      here.push(pendingFolder);
    } else {
      const url = attribute(attrs, 'href');
      if (url) here.push({ kind: 'bookmark', title, url, time: date(attrs) });
    }
    count++;
  }
  return { nodes: root, truncated };
}
