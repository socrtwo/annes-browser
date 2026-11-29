import type { UrlEntry } from './url-store.ts';

/**
 * Bookmarks as a Netscape bookmark file (bookmarks.html), the format every
 * browser since Netscape 2 imports. Titles and addresses come from web pages,
 * so every value is escaped: the file is itself opened in browsers, and an
 * unescaped title could carry markup or script into it.
 */
const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Only addresses a browser would open from a bookmark: never script or data URLs. */
const exportable = (url: string) => /^(https?|ftp|gopher|file):/i.test(url) && URL.canParse(url);

export function bookmarksToHtml(entries: readonly UrlEntry[]): string {
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<!-- This is an automatically generated file. It will be read and overwritten. DO NOT EDIT! -->',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    "<TITLE>Bookmarks</TITLE>",
    '<H1>Bookmarks</H1>',
    '<DL><p>',
  ];
  for (const e of entries) {
    if (!exportable(e.url)) continue;
    const added = Math.floor(e.time / 1000);
    lines.push(`    <DT><A HREF="${escapeHtml(e.url)}" ADD_DATE="${added}">${escapeHtml(e.title || e.url)}</A>`);
  }
  lines.push('</DL><p>', '');
  return lines.join('\n');
}
