import { describe, expect, it } from 'vitest';
import { canonicalEncoding, detectEncoding, withCharset } from '../app/core/encoding.ts';

const hex = (h: string) => Uint8Array.from(Buffer.from(h, 'hex'));
// Short sentences in each language, encoded outside this file.
const SAMPLES: [string, string][] = [
  ['shift_jis', '82b182ea82cd93fa967b8cea82cc8365834c8358836782c582b7814295b68e9a8352815b836882f08a6d944682b582dc82b78142'],
  ['euc-jp', 'a4b3a4eca4cfc6fccbdcb8eca4cea5c6a5ada5b9a5c8a4c7a4b9a1a3cab8bbfaa5b3a1bca5c9a4f2b3cec7a7a4b7a4dea4b9a1a3'],
  ['gbk', 'd5e2cac7d2bbb8f6d6d0cec4cdf8d2b3a3acced2c3c7d4dad5e2c0efb2e2cad4cec4d7d6b1e0c2ebb5c4bcecb2e2a1a3'],
  ['big5', 'b36fac4fa440add3a4a4a4e5baf4adb6a141a7daadcca662b36fb8ccb4fab8d5a4e5a672bd73bd58aabac0cbb4faa143'],
  ['euc-kr', 'c0ccb0cdc0ba20c7d1b1b9beee20c5d8bdbac6aec0d4b4cfb4d92e20b9aec0da20c0cec4dab5f9c0bb20c8aec0cec7d5b4cfb4d92e'],
  ['windows-1251', 'ddf2ee20f0f3f1f1eae8e920f2e5eaf1f220e4ebff20eff0eee2e5f0eae820eaeee4e8f0eee2eae820f1f2f0e0ede8f6fb2e'],
  ['koi8-r', 'fcd4cf20d2d5d3d3cbc9ca20d4c5cbd3d420c4ccd120d0d2cfd7c5d2cbc920cbcfc4c9d2cfd7cbc920d3d4d2c1cec9c3d92e'],
  ['windows-1252', '566f696ce020756e207465787465206672616ee761697320617665632064657320616363656e74733a20e974e92c206e61ef76652c20639c75722e'],
  ['utf-8', '566f696cc3a020756e207465787465206672616ec3a76169733a20c3a974c3a92e'],
];

describe('repair text encoding', () => {
  for (const [charset, bytes] of SAMPLES) {
    it(`recognises ${charset}`, () => {
      expect(detectEncoding(hex(bytes))).toBe(charset);
      // The same text inside markup, as a page would have it.
      const page = Buffer.concat([Buffer.from('<html><head><title>'), Buffer.from(bytes, 'hex'), Buffer.from('</title></head><body><p class="x">'), Buffer.from(bytes, 'hex'), Buffer.from('</p></body></html>')]);
      expect(detectEncoding(page)).toBe(charset);
    });
  }

  it('has nothing to say about plain ASCII, and never throws on noise', () => {
    expect(detectEncoding(Buffer.from('<p>plain</p>'))).toBeUndefined();
    expect(detectEncoding(new Uint8Array(0))).toBeUndefined();
    const noise = Uint8Array.from({ length: 5000 }, (_, i) => (i * 7919 + 13) % 256);
    expect(typeof detectEncoding(noise)).toBe('string');
  });

  it('looks at a bounded part of a large page in reasonable time', () => {
    const big = Buffer.alloc(8 * 1024 * 1024, Buffer.from(SAMPLES[0]![1], 'hex'));
    const t = Date.now();
    expect(detectEncoding(big)).toBe('shift_jis');
    expect(Date.now() - t).toBeLessThan(3000);
  });

  it('accepts only real encoding names', () => {
    expect(canonicalEncoding('Shift_JIS')).toBe('shift_jis');
    expect(canonicalEncoding('latin1')).toBe('windows-1252');
    for (const bad of ['utf-16le', 'utf-16', 'nonsense', '', 'utf-8; x', 'utf-8\r\nSet-Cookie: a=b', 7, undefined, 'x'.repeat(50)]) expect(canonicalEncoding(bad), String(bad)).toBeUndefined();
  });

  it('rewrites the content type of text only', () => {
    expect(withCharset('text/html; charset=iso-8859-1', 'shift_jis')).toBe('text/html; charset=shift_jis');
    expect(withCharset(undefined, 'utf-8')).toBe('text/html; charset=utf-8');
    expect(withCharset('TEXT/Plain', 'utf-8')).toBe('text/plain; charset=utf-8');
    expect(withCharset('application/pdf', 'utf-8')).toBeUndefined();
    expect(withCharset('text/html\r\nX: y', 'utf-8')).toBeUndefined();
  });
});
