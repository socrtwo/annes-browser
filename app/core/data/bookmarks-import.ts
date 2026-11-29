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

/** Text content: tags removed, the few entities bookmark files use decoded, whitespace collapsed. */
export function decodeText(s: string): string {
  return s
    .replace(/<[^>]*>/g, '')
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
  // Attributes are bounded so a file of unclosed tags cannot make each attempt scan to the end.
  const tag = /<(\/?)(dl|h3|a|hr)\b([^>]{0,4096})>/gi;
  const lower = text.toLowerCase();
  const noCloser = new Set<string>();
  for (let m = tag.exec(text); m; m = tag.exec(text)) {
    if (count >= MAX_NODES) { truncated = true; break; }
    const closing = m[1] === '/';
    const name = m[2]!.toLowerCase();
    const attrs = m[3] ?? '';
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
