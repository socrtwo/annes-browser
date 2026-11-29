import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, isValidWebPanel, parseSettings, SettingsStore } from '../app/core/data/settings.ts';
import { cleanNote, MAX_NOTE, NoteStore, ReadingList } from '../app/core/data/sidebar-stores.ts';
import { isSidebarPanel, parseListRequest } from '../app/core/ipc.ts';
import {
  DEFAULT_TOOLBAR, isToolbarOrder, parseToolbarOrder, securityOf, shownButtons, TEXT_SIZES, textSizeCss, TOOLBAR_BUTTONS,
} from '../app/core/toolbar.ts';
import { loadCatalog } from '../tools/build-catalog.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'anne-test-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const known = { layouts: ['modern'], keymaps: ['default'] };

describe('toolbar arrangement', () => {
  it('accepts known buttons, once each, with the address field exactly once', () => {
    expect(isToolbarOrder([...DEFAULT_TOOLBAR])).toBe(true);
    expect(isToolbarOrder(['address'])).toBe(true);
    expect(isToolbarOrder(['back', 'forward'])).toBe(false);
    expect(isToolbarOrder(['address', 'back', 'back'])).toBe(false);
    expect(isToolbarOrder(['address', 'launch-missiles'])).toBe(false);
    expect(isToolbarOrder(['address', 1])).toBe(false);
    expect(isToolbarOrder('address')).toBe(false);
  });
  it('parses the comma-separated form the interface sends, and nothing else', () => {
    expect(parseToolbarOrder('home, address ,menu')).toEqual(['home', 'address', 'menu']);
    expect(parseToolbarOrder('home,constructor')).toBeUndefined();
    expect(parseToolbarOrder('__proto__,address')).toBeUndefined();
    expect(parseToolbarOrder('x'.repeat(500))).toBeUndefined();
    expect(parseToolbarOrder(['address'])).toBeUndefined();
  });
  it('adds the menu button when the layout has no menu bar, once', () => {
    expect(shownButtons(['address'], true)).toEqual(['address', 'menu']);
    expect(shownButtons(['menu', 'address'], true)).toEqual(['menu', 'address']);
    expect(shownButtons(['address'], false)).toEqual(['address']);
  });
  it('every button runs a command that exists in the catalog and can run without arguments', () => {
    const catalog = loadCatalog();
    for (const b of TOOLBAR_BUTTONS) {
      const c = catalog.commands.find((x) => x.id === b.command);
      expect(c, b.command).toBeDefined();
      expect((c!.args ?? []).every((a) => a.optional), b.command).toBe(true);
    }
  });
});

describe('text size', () => {
  it('is a constant user style sheet per size, and none for Medium', () => {
    expect(textSizeCss('medium')).toBeUndefined();
    expect(textSizeCss('largest')).toBe('html { font-size: 150% !important; }');
    const sheets = TEXT_SIZES.map(textSizeCss).filter(Boolean);
    expect(new Set(sheets).size).toBe(4);
  });
});

describe('security indicator', () => {
  it('comes from the scheme only', () => {
    expect(securityOf('https://example.com/')).toBe('https');
    expect(securityOf('http://example.com/')).toBe('http');
    expect(securityOf('gopher://example.com/')).toBe('http');
    expect(securityOf('anne://pages/home')).toBe('internal');
    expect(securityOf('file:///tmp/x')).toBe('file');
    expect(securityOf('view-source:https://example.com/')).toBe('https');
    expect(securityOf('view-source:http://example.com/')).toBe('http');
    expect(securityOf('')).toBeUndefined();
    expect(securityOf('about:blank')).toBeUndefined();
  });
});

describe('presentation settings', () => {
  it('defaults to the installed toolbar, medium text and a left sidebar', () => {
    const s = parseSettings({}, known).settings;
    expect(s.toolbar).toEqual({ buttons: [...DEFAULT_TOOLBAR], locked: false });
    expect(s.textSize).toBe('medium');
    expect(s.sidebar).toEqual({ position: 'left', webPanel: '' });
  });
  it('rejects malformed values and keeps the defaults', () => {
    const { settings, rejected } = parseSettings({
      toolbar: { buttons: ['back'], locked: false }, textSize: 'huge', sidebar: { position: 'top', webPanel: '' },
    }, known);
    expect(rejected.sort()).toEqual(['sidebar', 'textSize', 'toolbar']);
    expect(settings.toolbar).toEqual(DEFAULT_SETTINGS.toolbar);
    expect(parseSettings({ toolbar: { buttons: ['address'], locked: 'yes' } }, known).rejected).toEqual(['toolbar']);
    expect(parseSettings({ toolbar: { buttons: ['address'], locked: true, extra: 1 } }, known).rejected).toEqual(['toolbar']);
  });
  it('keeps only web addresses for the web panel', () => {
    expect(isValidWebPanel('')).toBe(true);
    expect(isValidWebPanel('https://example.com/')).toBe(true);
    for (const bad of ['file:///etc/passwd', 'anne://pages/home', 'javascript:alert(1)', 'https://u:p@example.com/', 'not a url', 7]) {
      expect(isValidWebPanel(bad), String(bad)).toBe(false);
    }
    expect(parseSettings({ sidebar: { position: 'right', webPanel: 'file:///etc/passwd' } }, known).rejected).toEqual(['sidebar']);
  });
  it('never hands out its own nested objects', () => {
    const store = new SettingsStore(join(dir, 'settings.json'), known);
    store.get().toolbar.buttons.push('menu');
    store.get().sidebar.position = 'floating';
    expect(store.get().toolbar.buttons).toEqual([...DEFAULT_TOOLBAR]);
    expect(store.get().sidebar.position).toBe('left');
    store.update({ toolbar: { buttons: ['address', 'home'], locked: true } });
    expect(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).toolbar).toEqual({ buttons: ['address', 'home'], locked: true });
    expect(() => store.update({ toolbar: { buttons: ['home'], locked: false } })).toThrow();
    expect(DEFAULT_SETTINGS.toolbar.buttons).toEqual([...DEFAULT_TOOLBAR]);
  });
});

describe('sidebar lists', () => {
  it('only the known panels and lists are accepted from the interface', () => {
    expect(isSidebarPanel('web')).toBe(true);
    expect(isSidebarPanel('passwords')).toBe(false);
    expect(parseListRequest({ kind: 'reading', query: '' })).toEqual({ kind: 'reading', query: '' });
    expect(parseListRequest({ kind: 'notes', query: '' })).toEqual({ kind: 'notes', query: '' });
  });
});

describe('reading list', () => {
  it('keeps pages once, newest first, and marks them read', () => {
    const r = new ReadingList();
    expect(r.add('https://a.example/', 'A', 1)).toBe('added');
    expect(r.add('https://b.example/', 'B\u0007‮', 2)).toBe('added');
    expect(r.add('https://a.example/', 'A again', 3)).toBe('exists');
    expect(r.search('').map((e) => e.title)).toEqual(['B', 'A']);
    const a = r.search('a.example')[0]!;
    expect(r.setRead(a.id, true)).toBe(true);
    expect(r.get(a.id)?.read).toBe(true);
    // Adding it again puts it back as unread.
    expect(r.add('https://a.example/', '', 4)).toBe('exists');
    expect(r.get(a.id)?.read).toBe(false);
    expect(r.remove(a.id)).toBe(true);
    expect(r.size).toBe(1);
  });
  it('refuses addresses that are never stored', () => {
    const r = new ReadingList();
    for (const url of ['javascript:alert(1)', 'data:text/html,x', 'anne://pages/home', 'https://u:p@x.example/']) expect(r.add(url, '', 1), url).toBe('refused');
  });
  it('loads its file as untrusted data and writes it back', () => {
    const path = join(dir, 'reading-list.json');
    writeFileSync(path, JSON.stringify({ version: 1, entries: [
      { url: 'https://ok.example/', title: 'ok', time: 5, read: true },
      { url: 'javascript:alert(1)', title: 'bad' }, { url: 'https://ok.example/', title: 'dup' }, 'junk', null,
      { url: 'https://two.example/', title: 42, time: 'x', read: 'yes' },
    ] }));
    const r = new ReadingList({ path, writeDelayMs: 1 });
    expect(r.size).toBe(2);
    expect(r.loadProblems[0]).toContain('4 invalid entries');
    const two = r.search('two')[0]!;
    expect(two).toMatchObject({ title: 'https://two.example/', time: 0, read: false });
    r.add('https://three.example/', 'three', 9);
    r.flush();
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    expect(saved.entries.map((e: { url: string }) => e.url)).toEqual(['https://three.example/', 'https://ok.example/', 'https://two.example/']);
    expect(saved.entries[0]).not.toHaveProperty('id');
  });
});

describe('notes', () => {
  it('keeps text only, without control or direction-override characters, bounded', () => {
    expect(cleanNote('  a\r\nb\u0000c‮d\n\n\n\ne  ')).toBe('a\nb c d\n\ne');
    expect(cleanNote('<b>x</b>')).toBe('<b>x</b>');
    expect(cleanNote('x'.repeat(5000)).length).toBe(MAX_NOTE);
    expect(cleanNote(7)).toBe('');
  });
  it('remembers the page a note came from, when it is one worth storing', () => {
    const n = new NoteStore();
    const id = n.add('first', { url: 'https://a.example/', title: 'Page A' }, 1)!;
    expect(n.get(id)).toMatchObject({ text: 'first', url: 'https://a.example/', title: 'Page A' });
    const internal = n.add('second', { url: 'anne://pages/home', title: 'Home' }, 2)!;
    expect(n.get(internal)).toMatchObject({ url: '', title: '' });
    expect(n.add('   ', undefined, 3)).toBeUndefined();
    expect(n.search('page a').map((x) => x.id)).toEqual([id]);
    expect(n.remove(id)).toBe(true);
    expect(n.remove(id)).toBe(false);
  });
  it('drops malformed entries from its file', () => {
    const path = join(dir, 'notes.json');
    writeFileSync(path, JSON.stringify({ version: 1, entries: [{ text: 'kept', url: 'file:///x', title: 't', time: 1 }, { text: '' }, { text: 'bad url', url: 'javascript:1' }, 5] }));
    const n = new NoteStore({ path });
    expect(n.search('').map((x) => [x.text, x.url])).toEqual([['kept', 'file:///x'], ['bad url', '']]);
    expect(n.loadProblems[0]).toContain('2 invalid entries');
  });
});
