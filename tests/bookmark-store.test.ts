import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BAR_ROOT, BookmarkStore, MENU_ROOT } from '../app/core/data/bookmark-store.ts';

const tmp = () => join(mkdtempSync(join(tmpdir(), 'anne-bm-')), 'bookmarks.json');
const titles = (s: BookmarkStore, f: number) => s.list(f).map((n) => (n.kind === 'separator' ? '---' : n.title));

describe('bookmark tree', () => {
  it('keeps the flat interface: add, has, search, removeUrl', () => {
    const s = new BookmarkStore();
    expect(s.add('https://a.example/', 'A', 1)).toBe(true);
    expect(s.add('https://a.example/', 'A again', 2)).toBe(true);
    expect(s.size).toBe(1);
    expect(s.add('javascript:alert(1)', 'x', 3)).toBe(false);
    expect(s.has('https://a.example/')).toBe(true);
    expect(s.search('a.example').map((e) => e.title)).toEqual(['A']);
    expect(s.removeUrl('https://a.example/')).toBe(true);
    expect(s.size).toBe(0);
  });

  it('makes folders, separators and hand-made bookmarks, and sorts by runs', () => {
    const s = new BookmarkStore();
    const work = s.newFolder('Work', MENU_ROOT, 1);
    s.newBookmark('zeta', 'https://z.example/', MENU_ROOT, 2);
    s.newSeparator(MENU_ROOT, 3);
    s.newBookmark('beta', 'https://b.example/', MENU_ROOT, 4);
    s.newBookmark('alpha', 'https://a.example/', MENU_ROOT, 5);
    s.newBookmark('Report', 'https://r.example/', work, 6);
    expect(titles(s, MENU_ROOT)).toEqual(['Work', 'zeta', '---', 'beta', 'alpha']);
    s.sort(MENU_ROOT);
    expect(titles(s, MENU_ROOT)).toEqual(['Work', 'zeta', '---', 'alpha', 'beta']);
    expect(s.path(work)).toEqual(['Bookmarks menu', 'Work']);
    expect(s.bookmarksIn(MENU_ROOT).map((e) => e.title)).toEqual(['Report', 'zeta', 'alpha', 'beta']);
  });

  it('edits, moves and removes, but never loses the two fixed folders or nests a folder in itself', () => {
    const s = new BookmarkStore();
    const outer = s.newFolder('Outer', MENU_ROOT, 1);
    const inner = s.newFolder('Inner', outer, 2);
    const b = s.newBookmark('x', 'https://x.example/', inner, 3);
    s.edit(b, { title: 'X site', url: 'https://x2.example/' });
    expect(s.get(b)).toMatchObject({ title: 'X site', url: 'https://x2.example/' });
    expect(() => s.edit(b, { url: 'data:text/html,hi' })).toThrow();
    expect(() => s.move(outer, inner)).toThrow(/itself/);
    s.move(b, BAR_ROOT);
    expect(titles(s, BAR_ROOT)).toEqual(['X site']);
    expect(s.remove(MENU_ROOT)).toBe(false);
    expect(() => s.edit(BAR_ROOT, { title: 'mine' })).toThrow();
    s.remove(outer);
    expect(s.list(MENU_ROOT)).toEqual([]);
    expect(s.node(inner)).toBeUndefined();
  });

  it('saves the tree and loads it back; old flat files move into the menu', () => {
    const path = tmp();
    const s = new BookmarkStore({ path, writeDelayMs: 0 });
    const f = s.newFolder('F', BAR_ROOT, 1);
    s.newBookmark('in f', 'https://f.example/', f, 2);
    s.newSeparator(MENU_ROOT, 3);
    s.flush();
    const again = new BookmarkStore({ path });
    expect(titles(again, BAR_ROOT)).toEqual(['F']);
    expect(again.bookmarksIn(BAR_ROOT).map((e) => e.url)).toEqual(['https://f.example/']);
    expect(titles(again, MENU_ROOT)).toEqual(['---']);

    const old = tmp();
    writeFileSync(old, JSON.stringify({ version: 1, entries: [{ url: 'https://old.example/', title: 'Old', time: 5, count: 1 }, { url: 'javascript:x' }] }));
    const migrated = new BookmarkStore({ path: old });
    expect(titles(migrated, MENU_ROOT)).toEqual(['Old']);
    expect(migrated.loadProblems.join()).toMatch(/1 invalid bookmark entry was dropped/);
  });

  it('drops anything malformed on load', () => {
    const path = tmp();
    writeFileSync(path, JSON.stringify({ version: 2, menu: [{ kind: 'folder', title: 'ok', children: [{ kind: 'bookmark', url: 'file:///x', title: 't' }, { kind: 'weird' }, 7] }], bar: 'nope' }));
    const s = new BookmarkStore({ path });
    expect(titles(s, MENU_ROOT)).toEqual(['ok']);
    expect(s.bookmarksIn(MENU_ROOT).map((e) => e.url)).toEqual(['file:///x']);
    expect(JSON.parse(readFileSync(path, 'utf8')).version).toBe(2);
  });
});
