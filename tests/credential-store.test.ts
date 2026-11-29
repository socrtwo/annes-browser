import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Cipher, CredentialStore, CredentialUnavailable, loginOrigin } from '../app/core/data/credential-store.ts';

/** A stand-in for the system keychain: reversible, and visibly not the plain text. */
const cipher: Cipher = {
  available: () => true,
  encrypt: (p) => Buffer.from([...Buffer.from(p, 'utf8')].map((b) => b ^ 0x5a)),
  decrypt: (d) => Buffer.from([...d].map((b) => b ^ 0x5a)).toString('utf8'),
};
const tmp = () => join(mkdtempSync(join(tmpdir(), 'anne-cred-')), 'logins.json');

describe('saved logins', () => {
  it('belong to HTTPS origins (or this computer), exactly', () => {
    expect(loginOrigin('https://Example.com:443/login?x')).toBe('https://example.com');
    expect(loginOrigin('https://example.com:8443/')).toBe('https://example.com:8443');
    expect(loginOrigin('http://127.0.0.1:8080/x')).toBe('http://127.0.0.1:8080');
    for (const u of ['http://example.com/', 'file:///x', 'https://user:pw@example.com/', 'javascript:1', 'gopher://x/', '', undefined]) expect(loginOrigin(u), String(u)).toBeUndefined();
  });

  it('never writes a password in the clear, and gives it back only through reveal', () => {
    const path = tmp();
    const s = new CredentialStore(cipher, path);
    expect(s.put('https://a.example/login', 'anne', 'correct horse battery')).toBe('added');
    const file = readFileSync(path, 'utf8');
    expect(file).not.toContain('correct horse');
    expect(JSON.stringify(s.list())).not.toContain('correct horse');
    const again = new CredentialStore(cipher, path);
    const [login] = again.forUrl('https://a.example/other/page');
    expect(login).toMatchObject({ origin: 'https://a.example', username: 'anne' });
    expect(Object.keys(login!)).toEqual(['id', 'origin', 'username']);
    expect(again.reveal(login!.id)).toBe('correct horse battery');
  });

  it('offers a login only on the exact origin it was saved for', () => {
    const s = new CredentialStore(cipher);
    s.put('https://bank.example/', 'me', 'pw');
    for (const other of ['http://bank.example/', 'https://evil.bank.example/', 'https://bank.example.evil.test/', 'https://bank.example:8443/', 'https://xbank.example/']) {
      expect(s.forUrl(other), other).toEqual([]);
    }
    expect(s.forUrl('https://bank.example/deep/path').length).toBe(1);
  });

  it('replaces the same user on the same site, keeps different users apart', () => {
    const s = new CredentialStore(cipher);
    s.put('https://a.example/', 'u1', 'old');
    expect(s.put('https://a.example/x', 'u1', 'new')).toBe('replaced');
    s.put('https://a.example/', 'u2', 'two');
    expect(s.size).toBe(2);
    expect(s.reveal(s.forUrl('https://a.example/').find((c) => c.username === 'u1')!.id)).toBe('new');
    expect(s.remove(s.list('u2')[0]!.id)).toBe(true);
    s.clear();
    expect(s.size).toBe(0);
  });

  it('refuses plain http sites, empty passwords, and everything when there is no keychain', () => {
    const s = new CredentialStore(cipher);
    expect(() => s.put('http://shop.example/', 'u', 'p')).toThrow(/HTTPS/);
    expect(() => s.put('https://a.example/', 'u', '')).toThrow();
    expect(() => s.put('https://a.example/', 'u', 'x'.repeat(2000))).toThrow();
    const none = new CredentialStore({ ...cipher, available: () => false });
    expect(none.available).toBe(false);
    expect(() => none.put('https://a.example/', 'u', 'p')).toThrow(CredentialUnavailable);
    expect(() => none.reveal(1)).toThrow(CredentialUnavailable);
  });

  it('drops malformed entries when loading', () => {
    const path = tmp();
    writeFileSync(path, JSON.stringify({ version: 1, entries: [
      { origin: 'https://ok.example', username: 'u', secret: cipher.encrypt('p').toString('base64') },
      { origin: 'https://ok.example', username: 'u', secret: 'AAAA' },
      { origin: 'http://plain.example', username: 'u', secret: 'AAAA' },
      { origin: 'https://ok.example/path', username: 'u', secret: 'AAAA' },
      { origin: 'https://b.example', username: 'u', secret: 'not base64!' },
      { origin: 'https://c.example', username: 'bad\nname', secret: 'AAAA' },
      7,
    ] }));
    const s = new CredentialStore(cipher, path);
    expect(s.list().map((c) => c.origin)).toEqual(['https://ok.example']);
    expect(s.loadProblems.join()).toMatch(/6 invalid saved logins were dropped/);
  });
});
