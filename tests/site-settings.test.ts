import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SWITCHES, isLoopbackHost, parseSiteSettings, SiteSettings, siteOf } from '../app/core/security/site-settings.ts';

describe('site settings', () => {
  it('names sites by host, only for web addresses', () => {
    expect(siteOf('https://Example.COM:8443/a?b')).toBe('example.com');
    expect(siteOf('http://[::1]:80/')).toBe('[::1]');
    for (const u of ['file:///etc/passwd', 'anne://pages/home', 'javascript:alert(1)', 'not a url', '', undefined]) expect(siteOf(u)).toBeUndefined();
    expect(isLoopbackHost('localhost') && isLoopbackHost('127.0.0.1') && isLoopbackHost('a.localhost') && isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('127.0.0.1.example.com') || isLoopbackHost('example.com')).toBe(false);
  });

  it('defaults: scripts on, unrequested pop-ups blocked, referrer sent, HTTPS-only off', () => {
    const s = new SiteSettings();
    expect(s.defaults()).toEqual(DEFAULT_SWITCHES);
    expect(s.blocksScripts('https://a.example/')).toBe(false);
    expect(s.allowsPopup('https://a.example/', undefined)).toBe(false);
    expect(s.allowsPopup('https://a.example/', 300)).toBe(true);
    expect(s.allowsPopup('https://a.example/', 60_000)).toBe(false);
    expect(s.stripsReferrer('https://b.example/', 'https://a.example/x')).toBe(false);
    expect(s.httpsUpgrade('http://a.example/x')).toBeUndefined();
  });

  it('per-site exceptions override the default, and can be removed', () => {
    const s = new SiteSettings();
    s.setSite('a.example', 'javascript', false);
    expect(s.blocksScripts('https://a.example/p')).toBe(true);
    expect(s.blocksScripts('https://b.example/p')).toBe(false);
    s.setDefault('javascript', false);
    s.setSite('b.example', 'javascript', true);
    expect(s.blocksScripts('https://b.example/')).toBe(false);
    expect(s.blocksScripts('https://c.example/')).toBe(true);
    expect(s.blocksScripts('file:///x.html')).toBe(false); // only web sites
    s.setSite('a.example', 'javascript', undefined);
    expect(s.rule('a.example')).toEqual({});
    s.setSite('p.example', 'popups', true);
    expect(s.allowsPopup('https://p.example/', undefined)).toBe(true);
    expect(() => s.setSite('bad host!', 'popups', true)).toThrow();
    expect(() => s.setSite('__proto__', 'popups', true)).toThrow();
  });

  it('removes only cross-site referrers, by the referring site’s switch', () => {
    const s = new SiteSettings();
    s.setSite('private.example', 'referrer', false);
    expect(s.stripsReferrer('https://other.example/', 'https://private.example/secret')).toBe(true);
    expect(s.stripsReferrer('https://private.example/b', 'https://private.example/a')).toBe(false);
    expect(s.stripsReferrer('https://private.example/', 'https://other.example/')).toBe(false);
    s.setDefault('referrer', false);
    expect(s.stripsReferrer('https://private.example/', 'https://other.example/')).toBe(true);
    expect(s.stripsReferrer('https://x.example/', undefined)).toBe(false);
  });

  it('HTTPS-only upgrades plain http pages, except this computer, odd ports and excepted sites', () => {
    const s = new SiteSettings();
    s.setDefault('httpsOnly', true);
    expect(s.httpsUpgrade('http://a.example/x?y#z')).toBe('https://a.example/x?y#z');
    expect(s.httpsUpgrade('https://a.example/')).toBeUndefined();
    expect(s.httpsUpgrade('http://localhost/')).toBeUndefined();
    expect(s.httpsUpgrade('http://127.0.0.1/')).toBeUndefined();
    expect(s.httpsUpgrade('http://a.example:8080/')).toBeUndefined();
    expect(s.httpsUpgrade('gopher://a.example/')).toBeUndefined();
    s.setSite('old.example', 'httpsOnly', false);
    expect(s.httpsUpgrade('http://old.example/')).toBeUndefined();
  });

  it('loads only what is valid, and saves what it changes', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'anne-site-')), 'site-settings.json');
    writeFileSync(path, JSON.stringify({ defaults: { javascript: 'yes', popups: true }, sites: { 'ok.example': { javascript: false, bogus: 1 }, 'BAD HOST': { popups: true }, 'x.example': 7, '__proto__': { popups: true } } }));
    const s = new SiteSettings(path);
    expect(s.defaults()).toEqual({ ...DEFAULT_SWITCHES, popups: true });
    expect(s.rule('ok.example')).toEqual({ javascript: false });
    expect(s.allows('popups', '__proto__')).toBe(true); // the default, not a planted rule
    expect(s.loadProblems.join()).toMatch(/invalid site setting/);
    s.setSite('new.example', 'referrer', false);
    expect(new SiteSettings(path).rule('new.example')).toEqual({ referrer: false });
    s.forgetSites();
    expect(new SiteSettings(path).rule('ok.example')).toEqual({});
    expect(parseSiteSettings('junk').data.sites).toEqual({});
  });
});
