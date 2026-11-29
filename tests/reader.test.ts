import { describe, expect, it } from 'vitest';
import { readerExpiredPage, readerPage } from '../app/core/pages.ts';
import { MAX_READER_BLOCKS, ReaderShelf, readerSourceUrl, validateReaderDoc } from '../app/core/reader.ts';

const long = 'A sentence of ordinary article text that goes on for a while. '.repeat(5);

describe('reader view', () => {
  it('keeps only well-formed text blocks', () => {
    const doc = validateReaderDoc({
      title: '  A   title\n', blocks: [
        { kind: 'h', level: 1, text: 'Heading' }, { kind: 'p', text: long }, { kind: 'script', text: 'alert(1)' },
        { kind: 'p', text: 42 }, null, 'p', { kind: 'p', text: '   ' }, { kind: 'h', level: 99, text: 'Odd level' },
        { kind: 'pre', text: 'line 1\n  line 2\n' }, { kind: 'p', html: '<b>x</b>', text: 'has extra fields' },
      ],
    }, 'https://news.example/story');
    expect(doc?.title).toBe('A title');
    expect(doc?.blocks.map((b) => b.kind)).toEqual(['h', 'p', 'h', 'pre', 'p']);
    expect(doc?.blocks[2]).toEqual({ kind: 'h', text: 'Odd level', level: 2 });
    expect(doc?.blocks[3]!.text).toBe('line 1\n  line 2');
    expect(Object.keys(doc!.blocks[4]!)).toEqual(['kind', 'text']);
  });

  it('refuses pages with no real text, wrong shapes, and addresses it will not link to', () => {
    expect(validateReaderDoc({ title: 't', blocks: [{ kind: 'p', text: 'short' }] }, 'https://a.example/')).toBeUndefined();
    for (const raw of [undefined, null, 'x', 7, [], { blocks: 'no' }, { title: 't' }]) expect(validateReaderDoc(raw, 'https://a.example/')).toBeUndefined();
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'anne://chrome/index.html', 'data:text/html,x', '']) {
      expect(validateReaderDoc({ blocks: [{ kind: 'p', text: long }] }, url), url).toBeUndefined();
      expect(readerSourceUrl(url)).toBeUndefined();
    }
  });

  it('bounds how much it takes', () => {
    const blocks = Array.from({ length: MAX_READER_BLOCKS + 500 }, () => ({ kind: 'p', text: 'x'.repeat(50_000) }));
    const doc = validateReaderDoc({ blocks }, 'https://a.example/');
    expect(doc!.blocks.length).toBeLessThanOrEqual(MAX_READER_BLOCKS);
    expect(doc!.blocks.reduce((n, b) => n + b.text.length, 0)).toBeLessThanOrEqual(1_500_000);
    expect(doc!.blocks[0]!.text.length).toBe(20_000);
  });

  it('renders text only: markup from the page is shown, not obeyed', () => {
    const evil = '<script>alert(1)</script><img src=x onerror=alert(2)><a href="javascript:alert(3)">x</a>';
    const doc = validateReaderDoc({ title: `</title>${evil}`, blocks: [{ kind: 'p', text: evil + long }, { kind: 'li', text: evil }, { kind: 'pre', text: evil }, { kind: 'quote', text: evil }, { kind: 'h', level: 2, text: evil }] },
      'https://a.example/?q="><script>alert(4)</script>')!;
    const html = readerPage(doc);
    expect(html).not.toMatch(/<script|<img|href="javascript/i);
    expect(html.match(/<a /g)?.length).toBe(1);
    expect(html).toContain('&#60;script&#62;alert(1)');
    expect(html).toContain('<ul><li>');
  });

  it('strips control and text-direction characters', () => {
    const doc = validateReaderDoc({ blocks: [{ kind: 'p', text: `safe‮gnp.exe\u0000⁦ ${long}` }] }, 'https://a.example/')!;
    expect(doc.blocks[0]!.text.startsWith('safegnp.exe ')).toBe(true);
  });

  it('keeps a bounded shelf, and links back only to web addresses when one has expired', () => {
    let n = 0;
    const shelf = new ReaderShelf(() => `id${++n}`, 2);
    const doc = validateReaderDoc({ blocks: [{ kind: 'p', text: long }] }, 'https://a.example/')!;
    const first = shelf.add(doc); shelf.add(doc); shelf.add(doc);
    expect(shelf.get(first)).toBeUndefined();
    expect(shelf.get('id3')).toBe(doc);
    expect(shelf.get(null)).toBeUndefined();
    expect(readerExpiredPage('https://a.example/x')).toContain('href="https://a.example/x"');
    expect(readerExpiredPage('javascript:alert(1)')).not.toContain('href');
  });
});
