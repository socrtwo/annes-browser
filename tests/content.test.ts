import { describe, expect, it } from 'vitest';
import {
  backgroundImageUrl, cleanText, formSubmitDecision, imagePropertiesText, imageTypeOf, isSecretHeader, pageAddress, parseFrameCapture,
  parseImageInfo, parseLinkList, parseMediaState, playbackRate, redactHeaders, ReportShelf, zoomPercent, MAX_LISTED_LINKS,
} from '../app/core/content.ts';
import { linksPage, headersPage } from '../app/core/pages.ts';
import { DEFAULT_DISPLAY, isDisplay, isFontFamily, isFontSize, pageCss } from '../app/core/display.ts';
import { DEFAULT_SETTINGS, parseSettings } from '../app/core/data/settings.ts';

describe('page content: checking what a page reports', () => {
  it('cleans page text for dialogs: no control or direction characters, bounded', () => {
    expect(cleanText('a\u202ebc\u0000d\n e')).toBe('a bc d e');
    expect(cleanText('x'.repeat(500), 10)).toBe('x'.repeat(10));
    expect(cleanText(42)).toBe('');
  });

  it('accepts only the schemes a command allows, and never embedded credentials', () => {
    expect(pageAddress('https://e.example/a b', ['https'])).toBe('https://e.example/a%20b');
    expect(pageAddress('file:///etc/passwd', ['http', 'https'])).toBeUndefined();
    expect(pageAddress('javascript:alert(1)', ['http', 'https'])).toBeUndefined();
    expect(pageAddress('https://user:pw@e.example/', ['https'])).toBeUndefined();
    expect(pageAddress('https://e.example/' + 'a'.repeat(9000), ['https'])).toBeUndefined();
    expect(pageAddress({}, ['https'])).toBeUndefined();
  });

  it('bounds playback speeds to 0.25..4', () => {
    expect(playbackRate(0.25)).toBe(0.25);
    expect(playbackRate(4)).toBe(4);
    for (const bad of [0, 0.2, 4.01, Number.NaN, Infinity, '2', -1]) expect(playbackRate(bad)).toBeUndefined();
  });

  it('checks the media state shape', () => {
    const ok = { kind: 'video', paused: true, muted: false, loop: false, controls: true, rate: 1.5, pip: false };
    expect(parseMediaState(ok)).toEqual(ok);
    expect(parseMediaState('none')).toBe('none');
    expect(parseMediaState({ ...ok, kind: 'iframe' })).toBeUndefined();
    expect(parseMediaState({ ...ok, muted: 'yes' })).toBeUndefined();
    expect(parseMediaState({ ...ok, rate: 1e9 })).toMatchObject({ rate: 16 });
  });

  it('accepts only a PNG data address as a captured frame', () => {
    expect(parseFrameCapture('data:image/png;base64,iVBORw0KGgo=')).toEqual({ png: 'data:image/png;base64,iVBORw0KGgo=' });
    expect(parseFrameCapture('tainted')).toBe('tainted');
    expect(parseFrameCapture('data:text/html;base64,PGI+')).toBeUndefined();
    expect(parseFrameCapture('https://e.example/frame.png')).toBeUndefined();
    expect(parseFrameCapture('data:image/png;base64,AAA"<script>')).toBeUndefined();
  });

  it('describes an image from checked numbers and cleaned text', () => {
    const info = parseImageInfo({ src: 'https://e.example/p/cat.JPG', w: 640, h: 480, dw: 320, dh: 240, alt: 'a \u202ecat\n', bytes: 2048 }, '')!;
    expect(info).toMatchObject({ url: 'https://e.example/p/cat.JPG', width: 640, height: 480, alt: 'a cat', bytes: 2048 });
    const text = imagePropertiesText(info);
    expect(text).toContain('Type: JPEG image');
    expect(text).toContain('640 × 480 pixels');
    expect(text).toContain('Shown at: 320 × 240');
    expect(text).toContain('2.0 KB');
    expect(parseImageInfo({ src: 'javascript:1', w: -5, h: 'x' }, 'https://e.example/f.png')).toMatchObject({ url: 'https://e.example/f.png', width: 0, height: 0 });
    expect(imageTypeOf('data:image/svg+xml;base64,AA')).toBe('image/svg+xml');
  });

  it('takes background images only from web addresses or image data', () => {
    expect(backgroundImageUrl('https://e.example/bg.png')).toBe('https://e.example/bg.png');
    expect(backgroundImageUrl('data:image/png;base64,iVBORw0KGgo=')).toBeDefined();
    for (const bad of ['file:///etc/hosts', 'anne://pages/about', 'data:text/html;base64,PGI+', 'data:image/svg+xml,<svg>', 'blob:https://e.example/1', '']) {
      expect(backgroundImageUrl(bad), bad).toBeUndefined();
    }
  });

  it('decides whether a form may be sent', () => {
    expect(formSubmitDecision('http://e.example/', 'http://e.example/go', 'get')).toEqual({ action: 'submit' });
    expect(formSubmitDecision('https://e.example/', 'https://e.example/go', 'POST')).toEqual({ action: 'submit' });
    expect(formSubmitDecision('https://e.example/', 'http://e.example/go', 'post').action).toBe('warn');
    expect(formSubmitDecision('http://e.example/', 'file:///etc/passwd', 'get').action).toBe('refuse');
    expect(formSubmitDecision('http://e.example/', 'javascript:alert(1)', 'get').action).toBe('refuse');
    expect(formSubmitDecision('http://e.example/', 'mailto:a@e.example', 'post').action).toBe('refuse');
    expect(formSubmitDecision('http://e.example/', 'http://e.example/', 'dialog').action).toBe('refuse');
  });

  it('lists links, opening only web and Gopher ones, bounded', () => {
    const r = parseLinkList([
      { text: 'Good', href: 'https://e.example/a' }, { text: 'Local', href: 'file:///etc/passwd' }, { text: 'Inner', href: 'anne://pages/about' },
      { text: 'Script', href: 'javascript:alert(1)' }, { text: 7, href: 'gopher://g.example/' }, { href: 5 }, null,
    ])!;
    expect(r.links.map((l) => l.openable)).toEqual([true, false, false, false, true]);
    expect(r.links[4]!.text).toBe('');
    expect(parseLinkList(Array.from({ length: MAX_LISTED_LINKS + 5 }, () => ({ text: 'a', href: 'https://e.example/' })))!.truncated).toBe(true);
    expect(parseLinkList('nope')).toBeUndefined();
  });

  it('renders the links page with every page string escaped and only web links as links', () => {
    const { links } = parseLinkList([
      { text: '<script>alert(1)</script>', href: 'https://e.example/"onmouseover="x' },
      { text: 'local', href: 'file:///etc/passwd' },
    ])!;
    const html = linksPage({ kind: 'links', title: '<b>t</b>', url: 'https://e.example/', links, truncated: false });
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('&#60;script&#62;');
    expect(html).not.toContain('"onmouseover="');
    expect(html).not.toMatch(/href="file:/);
    expect((html.match(/<a href=/g) ?? []).length).toBe(1);
  });

  it('hides cookies and credentials in headers, and escapes the rest', () => {
    for (const n of ['Set-Cookie', 'cookie', 'Authorization', 'Proxy-Authorization', 'X-Api-Key', 'X-Auth-Token', 'X-CSRF-Token', 'X-Session-Id']) expect(isSecretHeader(n), n).toBe(true);
    for (const n of ['Content-Type', 'Server', 'Cache-Control']) expect(isSecretHeader(n), n).toBe(false);
    const kept = redactHeaders({ 'set-cookie': ['a=secret1', 'b=secret2'], 'x-thing': ['<b>bold</b>'], 'content-type': 'text/html' });
    expect(kept).toEqual([['content-type', 'text/html'], ['set-cookie', '(hidden)'], ['set-cookie', '(hidden)'], ['x-thing', '<b>bold</b>']]);
    const html = headersPage({ kind: 'headers', title: 't', url: 'https://e.example/', status: 'HTTP/1.1 200 OK', headers: kept });
    expect(html).not.toContain('secret1');
    expect(html).not.toContain('<b>bold');
    expect(html).toContain('&#60;b&#62;bold');
    expect(redactHeaders(Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`h${i}`, ['v']]))).length).toBe(200);
  });

  it('reads zoom levels from 25 to 500 percent', () => {
    expect(zoomPercent(150)).toBe(150);
    expect(zoomPercent(' 125% ')).toBe(125);
    for (const bad of [24, 501, '1e3', 'big', '', Number.NaN]) expect(zoomPercent(bad)).toBeUndefined();
  });

  it('keeps reports by unguessable id, drops the oldest, and forgets a private window\'s', () => {
    let n = 0;
    const shelf = new ReportShelf(() => `id${++n}`, 2);
    const r = { kind: 'links' as const, title: '', url: '', links: [], truncated: false };
    const a = shelf.add(r, 'private-1');
    const b = shelf.add(r);
    expect(shelf.get(a, 'links')).toBe(r);
    expect(shelf.get(a, 'headers')).toBeUndefined();
    shelf.dropOwner('private-1');
    expect(shelf.get(a, 'links')).toBeUndefined();
    shelf.add(r); shelf.add(r);
    expect(shelf.get(b, 'links')).toBeUndefined();
  });
});

describe('display settings and the page style sheet', () => {
  it('validates font names as plain text only', () => {
    for (const ok of ['', 'serif', 'monospace', 'DejaVu Sans', 'Noto_Serif-Bold 2', 'Font.Name']) expect(isFontFamily(ok), ok).toBe(true);
    for (const bad of ['a"b', "x'; } body { display:none", 'a;b', 'a{b}', ' lead', 'trail ', 'two  spaces', 'x\\y', 'a'.repeat(65), 5, '/* */']) expect(isFontFamily(bad), String(bad)).toBe(false);
    expect(isFontSize(0)).toBe(true);
    expect(isFontSize(16)).toBe(true);
    for (const bad of [7, 49, 12.5, '16']) expect(isFontSize(bad)).toBe(false);
  });

  it('builds nothing when everything is the page\'s own', () => {
    expect(pageCss(100, DEFAULT_DISPLAY)).toBeUndefined();
  });

  it('combines text size, font size and text-only zoom into one root size', () => {
    expect(pageCss(120, DEFAULT_DISPLAY)).toBe('html { font-size: 120% !important; }');
    expect(pageCss(100, { ...DEFAULT_DISPLAY, fontSize: 20 })).toContain('font-size: 125%');
    expect(pageCss(100, DEFAULT_DISPLAY, { zoomTextOnly: true, textZoom: 1.5 })).toContain('font-size: 150%');
    // Text-only zoom left on with no zoom applies nothing.
    expect(pageCss(100, DEFAULT_DISPLAY, { zoomTextOnly: false, textZoom: 3 })).toBeUndefined();
  });

  it('quotes installed font names and leaves generic families bare', () => {
    expect(pageCss(100, { ...DEFAULT_DISPLAY, fontFamily: 'DejaVu Sans' })).toContain('font-family: "DejaVu Sans", sans-serif !important');
    expect(pageCss(100, { ...DEFAULT_DISPLAY, fontFamily: 'monospace' })).toContain('font-family: monospace, monospace !important');
  });

  it('adds the colour, underline, background, wrap and dark rules', () => {
    const all = pageCss(100, { ...DEFAULT_DISPLAY, pageColors: false, linkUnderline: 'none', forceDark: true }, { backgroundImages: false, lineWrap: true })!;
    expect(all).toContain('color: #000 !important');
    expect(all).toContain('text-decoration: none !important');
    expect(all).toContain('background-image: none !important');
    expect(all).toContain('white-space: pre-wrap !important');
    expect(all).toContain('invert(1)');
    expect(pageCss(100, { ...DEFAULT_DISPLAY, linkUnderline: 'heavy' })).toContain('text-decoration-thickness');
  });

  it('stores display settings only in their exact shape', () => {
    expect(isDisplay(DEFAULT_DISPLAY)).toBe(true);
    expect(isDisplay({ ...DEFAULT_DISPLAY, theme: 'neon' })).toBe(false);
    expect(isDisplay({ ...DEFAULT_DISPLAY, fontFamily: 'x"y' })).toBe(false);
    expect(isDisplay({ ...DEFAULT_DISPLAY, extra: 1 })).toBe(false);
    const known = { layouts: ['modern'], keymaps: ['default'] };
    const parsed = parseSettings({ ...DEFAULT_SETTINGS, display: { ...DEFAULT_DISPLAY, theme: 'neon' } }, known);
    expect(parsed.rejected).toEqual(['display']);
    expect(parsed.settings.display).toEqual(DEFAULT_DISPLAY);
    expect(parseSettings({ ...DEFAULT_SETTINGS, display: { ...DEFAULT_DISPLAY, forceDark: true } }, known).settings.display.forceDark).toBe(true);
  });
});
