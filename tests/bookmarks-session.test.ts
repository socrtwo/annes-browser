import { describe, expect, it } from 'vitest';
import { bookmarksToHtml } from '../app/core/data/bookmarks-html.ts';
import { parseSession } from '../app/core/data/session.ts';

const entry = (url: string, title: string) => ({ id: 1, url, title, time: 1_700_000_000_000, count: 1 });

describe('bookmark export (Netscape format)', () => {
  it('writes a file other browsers import, with titles and addresses escaped', () => {
    const html = bookmarksToHtml([
      entry('https://example.com/?a=1&b=2', 'Tom & Jerry <b>'),
      entry('https://x.example/"><script>alert(1)</script>', `it's "quoted"`),
    ]);
    expect(html.startsWith('<!DOCTYPE NETSCAPE-Bookmark-file-1>')).toBe(true);
    expect(html).toContain('<DT><A HREF="https://example.com/?a=1&amp;b=2" ADD_DATE="1700000000">Tom &amp; Jerry &lt;b&gt;</A>');
    expect(html).not.toMatch(/<script>/i);
    expect(html).toContain('it&#39;s &quot;quoted&quot;');
  });
  it('leaves out addresses a bookmark should never hold', () => {
    const html = bookmarksToHtml([entry('javascript:alert(1)', 'x'), entry('data:text/html,hi', 'y'), entry('https://ok.example/', 'ok')]);
    expect(html).not.toMatch(/javascript:|data:/);
    expect(html).toContain('https://ok.example/');
  });
});

describe('saved session', () => {
  it('keeps windows and tabs of allowed kinds, drops the rest', () => {
    expect(parseSession({ windows: [['https://a.example/', 'javascript:alert(1)', 42, 'anne://pages/home'], [], 'x', ['data:text/html,x']] }))
      .toEqual({ version: 1, windows: [['https://a.example/', 'anne://pages/home']] });
  });
  it('treats anything malformed as no session', () => {
    for (const raw of [undefined, null, 'x', { windows: 'no' }, []]) expect(parseSession(raw)).toEqual({ version: 1, windows: [] });
  });
});
