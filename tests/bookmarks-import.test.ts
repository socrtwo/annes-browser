import { describe, expect, it } from 'vitest';
import { BookmarkStore, MENU_ROOT } from '../app/core/data/bookmark-store.ts';
import { bookmarksToHtml } from '../app/core/data/bookmarks-html.ts';
import { decodeText, parseBookmarksHtml } from '../app/core/data/bookmarks-import.ts';

const FILE = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE><H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1600000000" PERSONAL_TOOLBAR_FOLDER="true">Bar &amp; Grill</H3>
    <DL><p>
        <DT><A HREF="https://a.example/?x=1&amp;y=2" ADD_DATE="1600000001" ICON="data:image/png;base64,AAAA">A &lt;site&gt;</A>
        <HR>
        <DT><H3>Inner</H3>
        <DL><p>
            <DT><A HREF='http://b.example/'>B</A>
        </DL><p>
    </DL><p>
    <DT><A HREF="javascript:alert(document.cookie)">bookmarklet</A>
    <DT><A HREF="data:text/html,<script>alert(1)</script>">data</A>
    <DT><A HREF="place:sort=8">Most Visited</A>
    <DT><A HREF="https://c.example/"><script>alert(1)</script>C <b>bold</b></A>
</DL><p>`;

describe('bookmark import', () => {
  it('reads folders, bookmarks, separators and dates as plain data', () => {
    const { nodes, truncated } = parseBookmarksHtml(FILE);
    expect(truncated).toBe(false);
    expect(nodes[0]).toMatchObject({ kind: 'folder', title: 'Bar & Grill', time: 1_600_000_000_000 });
    expect(nodes[0]!.children!.map((n) => n.kind)).toEqual(['bookmark', 'separator', 'folder']);
    expect(nodes[0]!.children![0]).toMatchObject({ title: 'A <site>', url: 'https://a.example/?x=1&y=2', time: 1_600_000_001_000 });
    expect(nodes[0]!.children![2]!.children).toEqual([{ kind: 'bookmark', title: 'B', url: 'http://b.example/', time: 0 }]);
    expect(nodes.at(-1)).toMatchObject({ title: 'alert(1)C bold', url: 'https://c.example/' });
  });

  it('the store keeps only what a bookmark may hold', () => {
    const s = new BookmarkStore();
    const result = s.importInto(MENU_ROOT, parseBookmarksHtml(FILE).nodes);
    expect(result).toEqual({ bookmarks: 3, folders: 2, dropped: 3 });
    const urls = s.bookmarksIn(MENU_ROOT).map((e) => e.url);
    expect(urls).toEqual(['https://a.example/?x=1&y=2', 'http://b.example/', 'https://c.example/']);
    expect(JSON.stringify(s.toJSON())).not.toMatch(/javascript:|data:|place:|<script>/);
  });

  it('round-trips what Export Bookmarks writes', () => {
    const html = bookmarksToHtml([{ id: 1, url: 'https://x.example/?a=1&b="2"', title: `Tom & Jerry's <page>`, time: 1_700_000_000_000, count: 1 }]);
    expect(parseBookmarksHtml(html).nodes).toEqual([{ kind: 'bookmark', title: `Tom & Jerry's <page>`, url: 'https://x.example/?a=1&b="2"', time: 1_700_000_000_000 }]);
  });

  it('survives hostile and broken files', () => {
    expect(parseBookmarksHtml('').nodes).toEqual([]);
    expect(parseBookmarksHtml('</DL></DL></DL><DT><A HREF="https://ok.example/">ok').nodes).toEqual([{ kind: 'bookmark', title: 'ok', url: 'https://ok.example/', time: 0 }]);
    const deep = '<DT><H3>f</H3><DL>'.repeat(200) + '<DT><A HREF="https://deep.example/">d</A>';
    const s = new BookmarkStore();
    s.importInto(MENU_ROOT, parseBookmarksHtml(deep).nodes);
    expect(s.bookmarksIn(MENU_ROOT).length).toBe(1); // kept, but folders stop nesting at the limit
    const many = '<DT><A HREF="https://m.example/">m</A>'.repeat(30_000);
    const r = parseBookmarksHtml(many);
    expect(r.truncated).toBe(true);
    expect(r.nodes.length).toBe(20_000);
    const slow = '<A HREF="' + 'a'.repeat(200_000) + ' <DL '.repeat(20_000);
    const t = Date.now();
    parseBookmarksHtml(slow);
    expect(Date.now() - t).toBeLessThan(2000);
    const unclosed = '<A HREF="https://u.example/">u '.repeat(20_000);
    const t2 = Date.now();
    expect(parseBookmarksHtml(unclosed).nodes.length).toBe(20_000);
    expect(Date.now() - t2).toBeLessThan(2000);
    expect(decodeText('&#x1F600;&#0;&#xD800;&bogus;&amp;amp;')).toBe('😀&bogus;&amp;');
  });
});
