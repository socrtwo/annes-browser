import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cleanUrl, durationText, engineOf, imageSearchUrl, isDialColor, isTrackingParam, isUserAgentId, quickmarkName, reloadSeconds, reportFor,
  shortcutFile, shortcutKind, shortcutTitle, textFragmentUrl, USER_AGENTS, userAgentString,
} from '../app/core/tools.ts';
import { Quickmarks, SavedSessions } from '../app/core/data/saved-sessions.ts';
import { BookmarkStore, MENU_ROOT } from '../app/core/data/bookmark-store.ts';
import { mostVisitedPage, speedDialPage } from '../app/core/pages.ts';
import { DEFAULT_SETTINGS, parseSettings } from '../app/core/data/settings.ts';

describe('Copy Clean Address', () => {
  it('removes tracking parameters and keeps the rest exactly', () => {
    expect(cleanUrl('https://example.com/a?utm_source=x&id=7&UTM_Medium=y&fbclid=abc&q=a%20b#top')).toBe('https://example.com/a?id=7&q=a%20b#top');
    expect(cleanUrl('https://example.com/?gclid=1&mc_eid=2&msclkid=3')).toBe('https://example.com/');
    expect(cleanUrl('https://example.com/?%75tm_source=x&keep=1')).toBe('https://example.com/?keep=1');
    expect(cleanUrl('https://example.com/?a=1&&b=2')).toBe('https://example.com/?a=1&b=2');
  });
  it('drops credentials and refuses anything but web addresses', () => {
    expect(cleanUrl('https://user:pw@example.com/?utm_x=1')).toBe('https://example.com/');
    expect(cleanUrl('javascript:alert(1)')).toBeUndefined();
    expect(cleanUrl('file:///etc/passwd')).toBeUndefined();
    expect(cleanUrl('not a url')).toBeUndefined();
  });
  it('knows the families of tracking names', () => {
    for (const n of ['utm_campaign', 'pk_kwd', 'hsa_acc', 'gclid', 'FBCLID', 'mc_cid']) expect(isTrackingParam(n)).toBe(true);
    for (const n of ['id', 'q', 'page', 'utm']) expect(isTrackingParam(n)).toBe(false);
  });
});

describe('Copy Link to Highlight', () => {
  it('builds a text directive with the separators encoded', () => {
    expect(textFragmentUrl('https://example.com/p#old', 'Hello, world - and & more')).toBe('https://example.com/p#:~:text=Hello%2C%20world%20%2D%20and%20%26%20more');
    expect(textFragmentUrl('https://example.com/', '  spaced\n\tout  ')).toBe('https://example.com/#:~:text=spaced%20out');
  });
  it('names only the start and end of a long passage', () => {
    const words = Array.from({ length: 30 }, (_, i) => `w${i}`).join(' ');
    expect(textFragmentUrl('https://example.com/', words)).toBe('https://example.com/#:~:text=w0%20w1%20w2%20w3,w26%20w27%20w28%20w29');
  });
  it('replaces the page\'s own fragment (including an earlier directive) and refuses other pages', () => {
    expect(textFragmentUrl('https://example.com/#:~:text=x', 'y')).toBe('https://example.com/#:~:text=y');
    expect(textFragmentUrl('https://example.com/', '   ')).toBeUndefined();
    expect(textFragmentUrl('anne://pages/home', 'x')).toBeUndefined();
    expect(textFragmentUrl('https://example.com/', 5)).toBeUndefined();
  });
  it('cannot be made to carry characters a URL may not', () => {
    const u = textFragmentUrl('https://example.com/', 'a"<b>\'()*!é')!;
    expect(u).toMatch(/^[\x21-\x7e]+$/);
    expect(decodeURIComponent(u.split('text=')[1]!)).toBe('a"<b>\'()*!é');
  });
});

describe('desktop shortcuts', () => {
  it('chooses the file type for the system', () => {
    expect(shortcutKind('win32')).toBe('url');
    expect(shortcutKind('darwin')).toBe('webloc');
    expect(shortcutKind('linux')).toBe('desktop');
  });
  it('write the address and title as single values', () => {
    expect(shortcutFile('url', 'https://example.com/a b', 'x')).toBe('[InternetShortcut]\r\nURL=https://example.com/a%20b\r\n');
    const d = shortcutFile('desktop', 'https://example.com/', 'My page')!;
    expect(d).toBe('[Desktop Entry]\nVersion=1.0\nType=Link\nName=My page\nURL=https://example.com/\nIcon=text-html\n');
    expect(shortcutFile('webloc', 'https://example.com/?a=1&b=<2>', '')).toContain('<string>https://example.com/?a=1&amp;b=%3C2%3E</string>');
  });
  it('a title or address cannot add a line or a key', () => {
    const d = shortcutFile('desktop', 'https://example.com/\nExec=evil', 'Title\nExec=rm -rf ~\r\nType=Application X=1\\n')!;
    const lines = d.trim().split('\n');
    expect(lines).toHaveLength(6);
    expect(lines.filter((l) => l.startsWith('Exec='))).toHaveLength(0);
    expect(lines.filter((l) => l.startsWith('Type='))).toEqual(['Type=Link']);
    expect(lines[3]).toBe('Name=Title Exec=rm -rf ~ Type=Application X=1\\\\n');
    const u = shortcutFile('url', 'https://example.com/%0D%0AIconFile=x', '')!;
    expect(u.split('\r\n')).toEqual(['[InternetShortcut]', 'URL=https://example.com/%0D%0AIconFile=x', '']);
  });
  it('are made only for web pages', () => {
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'anne://pages/home', 'data:text/html,x', 'smb://host/share']) {
      for (const kind of ['url', 'desktop', 'webloc'] as const) expect(shortcutFile(kind, url, 't')).toBeUndefined();
    }
    expect(shortcutFile('url', 'https://u:p@example.com/', '')).toBe('[InternetShortcut]\r\nURL=https://example.com/\r\n');
  });
  it('titles are one bounded line', () => {
    expect(shortcutTitle('a‮b\u0007c', 'f')).toBe('a b c');
    expect(shortcutTitle('', 'example.com')).toBe('example.com');
    expect([...shortcutTitle('x'.repeat(5000), 'f')]).toHaveLength(200);
  });
});

describe('scheduled reload interval', () => {
  it('accepts 5 seconds to 24 hours', () => {
    expect(reloadSeconds(5)).toBe(5);
    expect(reloadSeconds(86400)).toBe(86400);
    expect(reloadSeconds('30')).toBe(30);
    expect(reloadSeconds('30s')).toBe(30);
    expect(reloadSeconds(' 5m ')).toBe(300);
    expect(reloadSeconds('1h30m')).toBe(5400);
  });
  it('refuses anything else', () => {
    for (const v of [4, 86401, 2.5, -10, NaN, Infinity, '', 'abc', '1d', '5 minutes', '0s', '25h', true, undefined]) expect(reloadSeconds(v)).toBeUndefined();
  });
  it('reads back as text', () => {
    expect(durationText(5400)).toBe('1 h 30 min');
    expect(durationText(45)).toBe('45 s');
  });
});

describe('user agents', () => {
  it('are a fixed list of one-line strings', () => {
    for (const id of Object.keys(USER_AGENTS)) {
      expect(isUserAgentId(id)).toBe(true);
      const s = userAgentString(id as keyof typeof USER_AGENTS, 142, 'ENGINE');
      expect(s).toMatch(/^[\x20-\x7e]+$/);
    }
    expect(userAgentString('default', 142, 'ENGINE')).toBe('ENGINE');
    expect(userAgentString('chrome-windows', 142, '')).toContain('Chrome/142.0.0.0');
  });
  it('take nothing from outside the list', () => {
    expect(isUserAgentId('constructor')).toBe(false);
    expect(isUserAgentId('x\r\nCookie: a')).toBe(false);
    expect(userAgentString('chrome-windows', 1.5, '')).toContain('Chrome/140.0.0.0');
  });
});

describe('reports and image search', () => {
  it('name exactly what goes into the form', () => {
    const b = reportFor('broken', 'https://u:p@example.com/page?q=1#frag')!;
    expect(b.form).toBe(`https://github.com/socrtwo/annes-browser/issues/new?title=${encodeURIComponent('Broken site: example.com')}&body=${encodeURIComponent('Address: https://example.com/page?q=1\n\nWhat goes wrong:\n')}`);
    expect(b.sent).toBe('Broken site: example.com\nhttps://example.com/page?q=1');
    const d = reportFor('deceptive', 'http://evil.example/login')!;
    expect(d.form).toBe('https://safebrowsing.google.com/safebrowsing/report_phish/?url=http%3A%2F%2Fevil.example%2Flogin');
    expect(reportFor('broken', 'file:///etc/passwd')).toBeUndefined();
    expect(reportFor('deceptive', 'anne://pages/home')).toBeUndefined();
  });
  it('search by image only for web images, only with engines that can', () => {
    expect(imageSearchUrl('google', 'https://example.com/a.png')).toBe('https://lens.google.com/uploadbyurl?url=https%3A%2F%2Fexample.com%2Fa.png');
    expect(imageSearchUrl('bing', 'https://example.com/a.png')).toContain('q=imgurl%3Ahttps%3A%2F%2Fexample.com%2Fa.png');
    expect(imageSearchUrl('duckduckgo', 'https://example.com/a.png')).toBeUndefined();
    expect(imageSearchUrl('google', 'data:image/png;base64,AAAA')).toBeUndefined();
    expect(imageSearchUrl('google', 'blob:https://example.com/1')).toBeUndefined();
    expect(imageSearchUrl('__proto__', 'https://example.com/a.png')).toBeUndefined();
    expect(engineOf(DEFAULT_SETTINGS.searchTemplate)).toBe('duckduckgo');
    expect(engineOf('https://example.com/?q=%s')).toBeUndefined();
  });
});

describe('quickmarks and saved sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'anne-tools-'));
  it('quickmark names are short tokens', () => {
    expect(quickmarkName(' News ')).toBe('news');
    expect(quickmarkName('a_b-1')).toBe('a_b-1');
    for (const v of ['', '-a', 'a b', 'x'.repeat(33), 'a/b', 'é', 5]) expect(quickmarkName(v)).toBeUndefined();
  });
  it('quickmarks keep only storable addresses and survive a restart', () => {
    const path = join(dir, 'quickmarks.json');
    const q = new Quickmarks(path);
    q.set('News', 'https://news.example/');
    expect(() => q.set('bad', 'javascript:alert(1)')).toThrow();
    expect(() => q.set('bad name', 'https://x.example/')).toThrow();
    q.set('news', 'https://news2.example/');
    expect(new Quickmarks(path).list()).toEqual([{ name: 'news', url: 'https://news2.example/' }]);
    writeFileSync(path, JSON.stringify({ version: 1, entries: [{ name: 'ok', url: 'https://ok.example/' }, { name: 'x y', url: 'https://a/' }, { name: 'js', url: 'javascript:1' }, 7] }));
    const loaded = new Quickmarks(path);
    expect(loaded.list().map((m) => m.name)).toEqual(['ok']);
    expect(loaded.loadProblems).toHaveLength(1);
    expect(loaded.remove('OK')).toBe(true);
  });
  it('saved sessions use the session file\'s validation', () => {
    const path = join(dir, 'sessions.json');
    const s = new SavedSessions(path);
    const session = { version: 2 as const, windows: [{ tabs: [{ url: 'https://a.example/', pinned: true as const }, { url: 'https://b.example/', group: 0 }], groups: [{ name: 'Work', color: 'blue' as const }], name: 'Main' }] };
    s.save(' Work‮ day ', session, 1000);
    expect(() => s.save('', session, 1)).toThrow();
    expect(() => s.save('empty', { version: 2, windows: [{ tabs: [{ url: 'javascript:alert(1)' }], groups: [] }] }, 1)).toThrow();
    const again = new SavedSessions(path);
    expect(again.list().map((x) => x.name)).toEqual(['Work day']);
    expect(again.find('work DAY')?.session).toEqual(session);
    s.save('work day', { version: 2, windows: [{ tabs: [{ url: 'https://c.example/' }], groups: [] }] }, 2000);
    expect(new SavedSessions(path).list()).toHaveLength(1);
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    raw.entries.push({ name: 'evil', time: 1, session: { version: 2, windows: [{ tabs: [{ url: 'data:text/html,x' }] }] } }, { name: '', session: session });
    writeFileSync(path, JSON.stringify(raw));
    const third = new SavedSessions(path);
    expect(third.list().map((x) => x.name)).toEqual(['work day']);
    expect(third.loadProblems).toHaveLength(1);
    expect(third.remove(third.list()[0]!.id)).toBe(true);
    expect(new SavedSessions(path).list()).toEqual([]);
  });
});

describe('Speed Dial', () => {
  it('marks bookmarks and folders, and keeps the mark in the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'anne-dial-'));
    const path = join(dir, 'bookmarks.json');
    const b = new BookmarkStore({ path, writeDelayMs: 0 });
    const folder = b.newFolder('Work', MENU_ROOT, 1);
    const mark = b.newBookmark('Mail', 'https://mail.example/', folder, 2);
    b.setDial(mark, true);
    b.setDial(folder, true);
    expect(() => b.setDial(MENU_ROOT, true)).toThrow();
    expect(b.dialNodes().map((n) => n.title)).toEqual(['Work', 'Mail']);
    b.flush();
    const again = new BookmarkStore({ path });
    expect(again.dialNodes().map((n) => n.title)).toEqual(['Work', 'Mail']);
    const id = again.dialNodes()[1]!.id;
    again.setDial(id, false);
    expect(again.dialNodes().map((n) => n.title)).toEqual(['Work']);
  });
  it('the page is links only, escaped, with a colour background and no images', () => {
    const html = speedDialPage([
      { title: '<img src=x onerror=alert(1)>', url: 'https://a.example/"><script>' },
      { title: 'Local', url: 'file:///etc/passwd' },
      { title: 'Script', url: 'javascript:alert(1)' },
      { title: 'Folder', folder: 7, count: 2 },
    ], '#123abc');
    expect(html).not.toMatch(/<img|<script/i);
    expect(html).toContain('href="https://a.example/&#34;&#62;&#60;script&#62;"');
    expect(html).not.toContain('href="file:');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('href="anne://pages/speed-dial?folder=7"');
    expect(html).toContain('body{background:#123abc}');
    expect(speedDialPage([], 'url(https://x.example/a.png)')).not.toContain('url(');
    expect(isDialColor('#fff')).toBe(false);
    expect(parseSettings({ speedDialColor: 'red; background:url(x)' }, { layouts: ['modern'], keymaps: ['default'] }).rejected).toEqual(['speedDialColor']);
  });
  it('the most-visited page escapes titles and links only web pages', () => {
    const html = mostVisitedPage([{ title: '<b>x</b>', url: 'https://a.example/', count: 9 }, { title: 'f', url: 'file:///etc/hosts', count: 3 }]);
    expect(html).toContain('&#60;b&#62;x&#60;/b&#62;');
    expect(html).not.toContain('href="file:');
  });
});
