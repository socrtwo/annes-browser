import { describe, expect, it } from 'vitest';
import {
  hintLabels, HintSession, isFollowableHref, isMarkName, MAX_LINKS, numberLabels, parseLinkTargets, parsePageLinks,
  pickPageLink, rewindIndex, rootUrl, scrollPercent, siteKey, upUrl,
} from '../app/core/keynav.ts';

describe('hint labels', () => {
  it('are all the same length, unique, and none is a prefix of another', () => {
    for (const n of [1, 2, 9, 10, 81, 82, 700]) {
      const labels = hintLabels(n);
      expect(labels).toHaveLength(n);
      expect(new Set(labels).size).toBe(n);
      expect(new Set(labels.map((l) => l.length)).size).toBe(1);
      for (const a of labels) for (const b of labels) if (a !== b) expect(b.startsWith(a)).toBe(false);
    }
    expect(hintLabels(9)[0]).toBe('a');
    expect(hintLabels(10)[0]).toBe('aa');
  });
  it('are bounded and use only the alphabet', () => {
    expect(hintLabels(0)).toEqual([]);
    expect(hintLabels(-5)).toEqual([]);
    expect(hintLabels(1e9)).toHaveLength(MAX_LINKS);
    expect(hintLabels(500).every((l) => /^[asdfghjkl]+$/.test(l))).toBe(true);
    expect(numberLabels(3)).toEqual(['1', '2', '3']);
  });
});

describe('choosing a hint', () => {
  it('chooses a letter label once it is typed in full, ignoring other keys', () => {
    const s = new HintSession(hintLabels(20));
    expect(s.press('x')).toEqual({ kind: 'none', typed: '' });
    expect(s.press('S')).toEqual({ kind: 'pending', typed: 's' });
    expect(s.press('5')).toEqual({ kind: 'none', typed: 's' });
    expect(s.back()).toEqual({ kind: 'pending', typed: '' });
    expect(s.press('s')).toEqual({ kind: 'pending', typed: 's' });
    expect(s.press('d')).toEqual({ kind: 'chosen', index: hintLabels(20).indexOf('sd') });
    expect(s.typed).toBe('');
  });
  it('a typed prefix that no label has is refused', () => {
    const s = new HintSession(hintLabels(10)); // aa..as, sa? no: 10 labels = aa..al, sa
    s.press('s');
    expect(s.press('s')).toEqual({ kind: 'none', typed: 's' });
  });
  it('chooses a number when no longer number could follow, or on Enter', () => {
    const s = new HintSession(numberLabels(25), true);
    expect(s.press('0')).toEqual({ kind: 'none', typed: '' });
    expect(s.press('3')).toEqual({ kind: 'chosen', index: 2 });
    expect(s.press('2')).toEqual({ kind: 'pending', typed: '2' });
    expect(s.press('6')).toEqual({ kind: 'none', typed: '2' });
    expect(s.press('5')).toEqual({ kind: 'chosen', index: 24 });
    s.press('1');
    expect(s.enter()).toEqual({ kind: 'chosen', index: 0 });
    expect(s.enter()).toEqual({ kind: 'none', typed: '' });
    expect(s.press('a')).toEqual({ kind: 'none', typed: '' });
  });
});

describe('what a page reports about its links', () => {
  it('keeps only well-formed entries with addresses that lead somewhere', () => {
    const raw = [
      { x: 1, y: 2, w: 3, h: 4, href: 'https://a.example/' },
      { x: 1, y: 2, w: 3, h: 4, href: 'javascript:alert(1)' },
      { x: 1, y: 2, w: 3, h: 4, href: ' JavaScript:alert(1)' },
      { x: 1, y: 2, w: 3, h: 4, href: 'data:text/html,x' },
      { x: 1, y: 2, w: 3, h: 4, href: 'not a url' },
      { x: Infinity, y: 2, w: 3, h: 4, href: 'https://a.example/' },
      { x: 1, y: 2, w: -3, h: 4, href: 'https://a.example/' },
      { x: '1', y: 2, w: 3, h: 4, href: 'https://a.example/' },
      { x: 1, y: 2, w: 3, h: 4, href: `https://a.example/${'x'.repeat(9000)}` },
      null, 'https://b.example/', [1, 2],
      { x: 1.6, y: 2, w: 3, h: 4, href: 'file:///etc/passwd' },
    ];
    expect(parseLinkTargets(raw)).toEqual([
      { x: 1, y: 2, w: 3, h: 4, href: 'https://a.example/' },
      { x: 2, y: 2, w: 3, h: 4, href: 'file:///etc/passwd' },
    ]);
    expect(parseLinkTargets('x')).toEqual([]);
    expect(parseLinkTargets(Array.from({ length: 5000 }, () => raw[0]))).toHaveLength(MAX_LINKS);
  });
  it('script addresses are never followable', () => {
    expect(isFollowableHref('vbscript:x')).toBe(false);
    expect(isFollowableHref('gopher://h/1/')).toBe(true);
    expect(isFollowableHref(5)).toBe(false);
  });
});

describe('next and previous page links', () => {
  const link = (href: string, text: string, rel = '') => ({ href: `https://s.example/${href}`, text, rel });
  it('prefers rel=next/prev', () => {
    const links = parsePageLinks([link('n', 'Next'), link('r', 'whatever', 'NEXT nofollow'), link('p', 'x', 'prev')]);
    expect(pickPageLink(links, 'next')).toBe('https://s.example/r');
    expect(pickPageLink(links, 'prev')).toBe('https://s.example/p');
  });
  it('then an exact text, then a short text with the word', () => {
    const links = parsePageLinks([link('a', 'The next big thing in a very long headline'), link('b', 'Next chapter'), link('c', '  NEXT  »')]);
    expect(pickPageLink(links, 'next')).toBe('https://s.example/c');
    expect(pickPageLink(parsePageLinks([link('a', 'The next big thing in a very long headline'), link('b', 'Next chapter')]), 'next')).toBe('https://s.example/b');
    expect(pickPageLink(parsePageLinks([link('a', '«'), link('b', '›')]), 'prev')).toBe('https://s.example/a');
    expect(pickPageLink(parsePageLinks([link('a', 'Home')]), 'next')).toBeUndefined();
    expect(pickPageLink(parsePageLinks([link('a', 'nextgen')]), 'next')).toBeUndefined();
  });
  it('drops links that would run script', () => {
    expect(pickPageLink(parsePageLinks([{ href: 'javascript:go()', rel: 'next', text: 'next' }]), 'next')).toBeUndefined();
  });
});

describe('Up and Site Root', () => {
  it('drops the query and fragment first, then a path segment', () => {
    expect(upUrl('https://a.example/x/y/z?q=1#f')).toBe('https://a.example/x/y/z');
    expect(upUrl('https://a.example/x/y/z')).toBe('https://a.example/x/y/');
    expect(upUrl('https://a.example/x/y/')).toBe('https://a.example/x/');
    expect(upUrl('https://a.example/x')).toBe('https://a.example/');
    expect(upUrl('https://a.example/')).toBeUndefined();
    expect(upUrl('ftp://f.example/pub/dir/')).toBe('ftp://f.example/pub/');
    expect(upUrl('http://a.example:8080/x/')).toBe('http://a.example:8080/');
  });
  it('never carries credentials, and refuses other schemes', () => {
    expect(upUrl('https://user:pw@a.example/x/y')).toBe('https://a.example/x/');
    for (const u of ['file:///etc/passwd', 'anne://pages/about', 'data:text/html,x', 'javascript:x', 'mailto:a@b', 'not a url']) {
      expect(upUrl(u)).toBeUndefined();
      expect(rootUrl(u)).toBeUndefined();
    }
  });
  it('Site Root', () => {
    expect(rootUrl('https://user:pw@a.example:444/x/y?z')).toBe('https://a.example:444/');
    expect(rootUrl('https://a.example/')).toBeUndefined();
    expect(rootUrl('https://a.example/?q')).toBe('https://a.example/');
  });
  it('walks gopher selectors, keeping the port', () => {
    expect(upUrl('gopher://g.example:7070/1/docs/sub/')).toBe('gopher://g.example:7070/1/docs/');
    expect(upUrl('gopher://g.example/0/docs/file.txt')).toBe('gopher://g.example/1/docs/');
    expect(upUrl('gopher://g.example/1/docs')).toBe('gopher://g.example/');
    expect(upUrl('gopher://g.example/')).toBeUndefined();
    expect(upUrl('gopher://g.example/7/find%09word')).toBe('gopher://g.example/7/find');
    expect(rootUrl('gopher://g.example:7070/1/docs/sub/')).toBe('gopher://g.example:7070/');
    expect(rootUrl('gopher://g.example/')).toBeUndefined();
  });
});

describe('Rewind', () => {
  const h = ['https://a.example/', 'https://b.example/1', 'https://www.b.example/2', 'https://b.example/3', 'https://c.example/'];
  it('goes to the first page of the current site in the unbroken run before it', () => {
    expect(rewindIndex(h, 3)).toBe(1);
    expect(rewindIndex(h, 1)).toBeUndefined();
    expect(rewindIndex(h, 4)).toBeUndefined();
    expect(rewindIndex(['file:///a', 'file:///b'], 1)).toBeUndefined();
    expect(rewindIndex(h, 9)).toBeUndefined();
    expect(siteKey('gopher://g.example:70/1/')).toBe('g.example');
  });
});

describe('marks and percentages', () => {
  it('accept only what they should', () => {
    expect(isMarkName('a')).toBe(true);
    for (const v of ['A', 'ab', '', '1', 1]) expect(isMarkName(v)).toBe(false);
    expect(scrollPercent(0)).toBe(0);
    expect(scrollPercent(100)).toBe(100);
    for (const v of [-1, 101, NaN, Infinity, '50']) expect(scrollPercent(v)).toBeUndefined();
  });
});
