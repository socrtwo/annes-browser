import { writeFile } from 'node:fs/promises';
import { clipboard, ClipboardItem, dialog, nativeImage, type WebContents } from 'electron';
import {
  backgroundImageUrl, formSubmitDecision, imagePropertiesText, MAX_FRAME_PIXELS, MAX_RATE, MIN_RATE, pageAddress, parseFrameCapture,
  parseImageInfo, parseLinkList, parseMediaState, playbackRate, RATE_CHOICES, type ReportShelf, zoomPercent, cleanText,
} from '../core/content.ts';
import {
  type DisplaySetting, GENERIC_FONTS, IMAGE_ANIMATIONS, type ImageAnimation, isFontFamily, isFontSize, LINK_UNDERLINES, THEMES,
} from '../core/display.ts';
import type { SettingsStore } from '../core/data/settings.ts';
import type { CommandRegistry } from '../core/registry.ts';
import { sanitizeFilename } from '../core/security/downloads.ts';
import { decideNavigation, PAGES_ORIGIN } from '../core/security/url-policy.ts';
import { documentHeaders, heldImageTabs } from './security.ts';
import { type BrowserWindow, tabDisplays } from './window.ts';

/**
 * Commands that act on a page's content and on how it is drawn: media, images, frames, forms, the
 * list of links, the headers a page came with, and the drawing switches (dark mode, colours, fonts,
 * underlines, background images, delayed images, zoom, hiding the interface, themes).
 *
 * Page scripts run only on the user's command, in their own isolated world, and report plain data
 * that is checked in app/core/content.ts. Addresses a page reports are only ever opened, fetched or
 * downloaded after a scheme check, and links are opened with the page's own authority. The drawing
 * switches never run script: they choose a user style sheet (app/core/display.ts) or an engine
 * setting.
 */

const WORLD = 1012;

/** Shared helpers in the page's isolated world. `Z` turns window coordinates into the page's CSS pixels. */
const prelude = (zoom: number) => `
  const K = window.__anneContent || (window.__anneContent = {});
  const Z = ${Number.isFinite(zoom) && zoom > 0 ? zoom : 1};
  const at = (x, y) => (x === null ? [] : document.elementsFromPoint(x / Z, y / Z));
  const inside = (e, x, y) => { const r = e.getBoundingClientRect(); return x / Z >= r.left && x / Z <= r.right && y / Z >= r.top && y / Z <= r.bottom; };
  const pickMedia = (x, y, videoOnly) => {
    const fits = (e) => e instanceof HTMLMediaElement && (!videoOnly || e instanceof HTMLVideoElement);
    const all = [...document.querySelectorAll(videoOnly ? 'video' : 'video, audio')].filter(fits);
    if (x !== null) return at(x, y).find(fits) || all.find((m) => inside(m, x, y)) || null;
    return all.find((m) => !m.paused && !m.ended) || (all.length === 1 ? all[0] : null) || all.find((m) => m.getClientRects().length > 0) || null;
  };
  const mediaState = (m) => ({ kind: m instanceof HTMLVideoElement ? 'video' : 'audio', paused: m.paused, muted: m.muted, loop: m.loop, controls: m.controls, rate: m.playbackRate, pip: document.pictureInPictureElement === m });
  const pickImage = (x, y, url) => at(x, y).find((e) => e instanceof HTMLImageElement) || [...document.images].find((i) => i.currentSrc === url || i.src === url) || null;
  const FORM = HTMLFormElement.prototype;
  const get = (proto, name, obj) => Object.getOwnPropertyDescriptor(proto, name).get.call(obj);
  const pickForm = (x, y) => {
    const of = (e) => {
      if (!(e instanceof HTMLElement)) return null;
      const owner = 'form' in e && e.form instanceof HTMLFormElement ? e.form : null;
      return owner || e.closest('form');
    };
    if (x !== null) { for (const e of at(x, y)) { const f = of(e); if (f) return f; } return null; }
    const f = of(document.activeElement);
    return f || (document.forms.length === 1 ? document.forms[0] : null);
  };
  const submitter = (f) => [...get(FORM, 'elements', f)].find((e) => (e instanceof HTMLButtonElement && e.type === 'submit') || (e instanceof HTMLInputElement && (e.type === 'submit' || e.type === 'image'))) || null;
  const formTarget = (f, s) => ({
    action: String(s && s.hasAttribute('formaction') ? s.formAction : get(FORM, 'action', f)).slice(0, 8193),
    method: String(s && s.hasAttribute('formmethod') ? s.formMethod : get(FORM, 'method', f)),
  });
`;

/**
 * Run a script in the page's isolated world. Only constants and values encoded with JSON.stringify
 * go into it. `gesture` marks it as a user action (needed to start playback or Picture in Picture).
 */
const run = (wc: WebContents, body: string, gesture = false): Promise<unknown> =>
  wc.isDestroyed() ? Promise.resolve(undefined)
    : wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: `(async () => { ${prelude(wc.getZoomFactor())} ${body} })()` }], gesture).catch(() => undefined);

/** Window coordinates from a context-menu argument pair, or null for "no point given". */
const point = (x: unknown, y: unknown): [number, number] | null =>
  typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) < 1e5 && Math.abs(y) < 1e5 ? [Math.round(x), Math.round(y)] : null;
const pointJs = (p: [number, number] | null) => (p ? `${p[0]}, ${p[1]}` : 'null, null');

/** Zoom levels the zoom commands step through. */
export const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

/** The active tab's zoom: the page's, or (with Zoom Text Only) its text's. */
export function currentZoom(w: BrowserWindow): number {
  const wc = w.activeContents;
  if (!wc) return 1;
  const d = tabDisplays.get(wc);
  return d?.zoomTextOnly ? d.textZoom ?? 1 : wc.getZoomFactor();
}

/** Set the active tab's zoom. With Zoom Text Only on, only text is scaled (see app/core/display.ts). */
export function setZoom(w: BrowserWindow, factor: number): void {
  const wc = w.activeContents;
  if (!wc || !Number.isFinite(factor)) return;
  const f = Math.min(5, Math.max(0.25, factor));
  const d = tabDisplays.get(wc);
  if (d?.zoomTextOnly) {
    tabDisplays.set(wc, { ...d, textZoom: f });
    w.refreshPageStyle(wc);
  } else {
    wc.setZoomFactor(f);
  }
}

export function stepZoom(w: BrowserWindow, direction: 1 | -1): void {
  const now = currentZoom(w);
  const next = direction > 0 ? ZOOM_STEPS.find((z) => z > now + 0.001) : ZOOM_STEPS.findLast((z) => z < now - 0.001);
  if (next !== undefined) setZoom(w, next);
}

export interface ContentServices {
  settings: SettingsStore;
  reports: ReportShelf;
}

const PRIVATE_SETTINGS = 'Settings cannot be changed from a private window.';
const percent = (f: number) => `${Math.round(f * 100)}%`;

export function registerContent(registry: CommandRegistry<BrowserWindow>, s: ContentServices): void {
  const on = registry.register.bind(registry);
  const page = (w: BrowserWindow) => w.activeContents;
  /** Change the stored display settings, never from a private window. */
  const display = (w: BrowserWindow, patch: Partial<DisplaySetting>): boolean => {
    if (w.isPrivate) { w.showNotice(PRIVATE_SETTINGS); return false; }
    s.settings.update({ display: { ...s.settings.get().display, ...patch } });
    return true;
  };
  /** True if the page still shows `url` (the user may have navigated while a script ran). */
  const still = (wc: WebContents, url: string) => !wc.isDestroyed() && wc.getURL() === url;

  // ---- media ----
  type MediaAction = 'play' | 'mute' | 'loop' | 'controls' | 'rate' | 'pip';
  const media = async (w: BrowserWindow, action: MediaAction, args: Record<string, unknown>, rate = 1) => {
    const wc = page(w);
    if (!wc) return undefined;
    const p = point(args['x'], args['y']);
    const op = {
      play: 'if (m.paused) { try { await m.play(); } catch { /* the page or the engine refused */ } } else m.pause();',
      mute: 'm.muted = !m.muted;',
      loop: 'm.loop = !m.loop;',
      controls: 'm.controls = !m.controls;',
      rate: `m.playbackRate = ${rate};`,
      pip: `if (!(m instanceof HTMLVideoElement)) return 'not-video';
        try { if (document.pictureInPictureElement === m) await document.exitPictureInPicture(); else await m.requestPictureInPicture(); } catch { /* refused */ }`,
    }[action];
    const r = parseMediaState(await run(wc, `const m = pickMedia(${pointJs(p)}, ${action === 'pip'}); if (!m) return 'none'; ${op} return mediaState(m);`, action === 'play' || action === 'pip'));
    if (r === undefined) { w.showNotice('Media on this page cannot be controlled.'); return undefined; }
    if (r === 'none' || r === 'not-video') { w.showNotice(action === 'pip' ? 'There is no video here.' : 'There is no video or sound here. Right-click one, or start one playing.'); return undefined; }
    return r;
  };
  on('page.media-play-pause', async (w, args) => { const r = await media(w, 'play', args); if (r) w.showNotice(r.paused ? 'Paused.' : 'Playing.'); });
  on('page.media-mute', async (w, args) => { const r = await media(w, 'mute', args); if (r) w.showNotice(r.muted ? 'Muted.' : 'Sound on.'); });
  on('page.media-loop', async (w, args) => { const r = await media(w, 'loop', args); if (r) w.showNotice(r.loop ? 'Repeats when it ends.' : 'Stops when it ends.'); });
  on('page.media-controls', async (w, args) => { const r = await media(w, 'controls', args); if (r) w.showNotice(r.controls ? 'Controls shown.' : 'Controls hidden.'); });
  on('page.media-speed', async (w, args) => {
    let rate: number | undefined;
    if (args['rate'] !== undefined) {
      rate = playbackRate(args['rate']);
      if (rate === undefined) throw new Error(`a playback speed is a number from ${MIN_RATE} to ${MAX_RATE}`);
    } else {
      const { response } = await dialog.showMessageBox(w.win, {
        type: 'question', buttons: ['Cancel', ...RATE_CHOICES.map((r) => (r === 1 ? 'Normal' : `${r}×`))], defaultId: 0, cancelId: 0, noLink: true,
        message: 'Playback speed',
      });
      if (response < 1) return;
      rate = RATE_CHOICES[response - 1]!;
    }
    const r = await media(w, 'rate', args, rate);
    if (r) w.showNotice(`Playing at ${r.rate === 1 ? 'normal speed' : `${r.rate}× speed`}.`);
  });
  on('page.picture-in-picture', async (w, args) => {
    const r = await media(w, 'pip', args);
    if (r) w.showNotice(r.pip ? 'The video plays in its own small window.' : 'Picture in Picture is off for this video (or this video cannot be shown that way).');
  });
  on('page.capture-video-frame', async (w, args) => {
    const wc = page(w);
    if (!wc) return;
    const mode = args['mode'];
    if (mode !== undefined && mode !== 'copy' && mode !== 'save') throw new Error('mode must be "copy" or "save"');
    const p = point(args['x'], args['y']);
    // A frame of a video from another site without its permission "taints" the canvas: the engine
    // then refuses to give the picture out, and so does this command. It is not worked around.
    const r = parseFrameCapture(await run(wc, `
      const v = pickMedia(${pointJs(p)}, true);
      if (!v) return 'none';
      if (v.readyState < 2 || !v.videoWidth || !v.videoHeight) return 'not-ready';
      if (v.videoWidth * v.videoHeight > ${MAX_FRAME_PIXELS}) return 'too-large';
      const c = document.createElement('canvas');
      c.width = v.videoWidth; c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      try { return c.toDataURL('image/png'); } catch { return 'tainted'; }
    `));
    if (r === 'none') return w.showNotice('There is no video here.');
    if (r === 'not-ready') return w.showNotice('The video has no picture to copy yet.');
    if (r === 'too-large') return w.showNotice('This video frame is too large to copy.');
    if (r === 'tainted') return w.showNotice('This video comes from another site that does not allow its pictures to be copied.');
    const image = r ? nativeImage.createFromDataURL(r.png) : undefined;
    if (!image || image.isEmpty()) return w.showNotice('The video frame could not be copied.');
    if (mode !== 'save') { await copyImage(image); return w.showNotice('Video frame copied as an image.'); }
    const { canceled, filePath } = await dialog.showSaveDialog(w.win, {
      defaultPath: `${sanitizeFilename(wc.getTitle() || 'video', 'video')} frame.png`, filters: [{ name: 'PNG image', extensions: ['png'] }],
    });
    if (canceled || !filePath) return;
    await writeFile(filePath, image.toPNG());
    w.showNotice(`Saved ${sanitizeFilename(filePath)}.`);
  });

  // ---- images ----
  on('page.image-properties', async (w, { url, x, y }) => {
    const wc = page(w);
    if (!wc) return;
    const given = typeof url === 'string' ? url : '';
    const p = point(x, y);
    const raw = await run(wc, `
      const img = pickImage(${pointJs(p)}, ${JSON.stringify(given.slice(0, 8192))});
      if (!img) return null;
      const src = img.currentSrc || img.src;
      const t = performance.getEntriesByName(src)[0];
      return { src: String(src).slice(0, 8193), w: img.naturalWidth, h: img.naturalHeight, dw: img.width, dh: img.height, alt: String(img.alt).slice(0, 1200), bytes: t ? (t.encodedBodySize || t.transferSize || 0) : 0 };
    `);
    const fallback = pageAddress(given, ['http', 'https', 'data', 'file', 'blob']);
    const info = parseImageInfo(raw, fallback ?? '');
    if (!info || !info.url) return w.showNotice('Right-click an image, then choose Image Properties.');
    await dialog.showMessageBox(w.win, { type: 'info', buttons: ['OK'], defaultId: 0, noLink: true, message: 'Image Properties', detail: imagePropertiesText(info) });
  });
  on('page.reload-image', async (w, { url, x, y }) => {
    const wc = page(w);
    if (!wc) return;
    const target = pageAddress(url, ['http', 'https']);
    if (!target) return w.showNotice('Only images from web addresses can be fetched again.');
    // Fetched again past the cache, in the page's own session, then the image is told to load again.
    const here = wc.getURL();
    const sameSite = (() => { try { return new URL(target).origin === new URL(here).origin; } catch { return false; } })();
    await wc.session.fetch(target, { cache: 'reload', credentials: sameSite ? 'include' : 'omit', signal: AbortSignal.timeout(15_000) } as RequestInit)
      .then((res) => res.body?.cancel()).catch(() => undefined);
    if (!still(wc, here)) return;
    const done = await run(wc, `
      const img = pickImage(${pointJs(point(x, y))}, ${JSON.stringify(target)});
      if (!img) return false;
      const ss = img.getAttribute('srcset'), src = img.getAttribute('src');
      img.removeAttribute('src');
      if (ss !== null) img.setAttribute('srcset', ss);
      if (src !== null) img.setAttribute('src', src);
      return true;
    `);
    w.showNotice(done === true ? 'Image fetched again.' : 'The image was fetched again; reload the page to see it.');
  });
  on('file.print-image', (w, { url }) => {
    const wc = page(w);
    const target = pageAddress(url, ['http', 'https']);
    if (!wc || !target) return w.showNotice('Only images from web addresses can be printed on their own.');
    const before = w.activeContents;
    // Opened as Open Image in New Tab opens it: with the page's authority.
    w.newTab(target, 'web-content', wc.getURL());
    const tab = w.activeContents;
    if (!tab || tab === before) return;
    tab.once('did-finish-load', () => { if (!tab.isDestroyed() && tab.getURL() === target) tab.print(); });
  });
  /** The background image under a point (or the page's), as an address the command may use. */
  const backgroundAt = async (wc: WebContents, x: unknown, y: unknown): Promise<string | 'none' | 'refused'> => {
    const raw = await run(wc, `
      const start = at(${pointJs(point(x, y))})[0] || document.body || document.documentElement;
      for (let e = start; e; e = e.parentElement) {
        const m = /url\\(\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)'|([^)\\s]*))\\s*\\)/.exec(getComputedStyle(e).backgroundImage);
        if (m) return String(m[1] ?? m[2] ?? m[3] ?? '').replace(/\\\\(.)/g, '$1').slice(0, 21000000);
      }
      const root = /url\\(\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*\\)/.exec(getComputedStyle(document.documentElement).backgroundImage);
      return root ? root[1] : null;
    `);
    if (raw === null || raw === undefined) return 'none';
    return backgroundImageUrl(raw) ?? 'refused';
  };
  const NO_BACKGROUND = 'This page has no background image here.';
  const REFUSED_BACKGROUND = 'Only background images from web addresses (or embedded in the page) can be copied or saved.';
  on('edit.copy-background-image', async (w, { x, y }) => {
    const wc = page(w);
    if (!wc) return;
    const here = wc.getURL();
    const src = await backgroundAt(wc, x, y);
    if (src === 'none') return w.showNotice(NO_BACKGROUND);
    if (src === 'refused') return w.showNotice(REFUSED_BACKGROUND);
    let image: Electron.NativeImage | undefined;
    if (src.startsWith('data:')) image = nativeImage.createFromDataURL(src);
    else {
      // Fetched in the page's session; cookies only go with it to the page's own site.
      const sameSite = (() => { try { return new URL(src).origin === new URL(here).origin; } catch { return false; } })();
      const bytes = await (async () => {
        const res = await wc.session.fetch(src, { credentials: sameSite ? 'include' : 'omit', signal: AbortSignal.timeout(15_000) } as RequestInit);
        if (!res.ok || !/^image\//i.test(res.headers.get('content-type') ?? '')) { void res.body?.cancel(); return undefined; }
        const reader = res.body?.getReader();
        const parts: Uint8Array[] = [];
        let size = 0;
        while (reader) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > 20 * 1024 * 1024) { void reader.cancel(); return undefined; }
          parts.push(value);
        }
        return Buffer.concat(parts);
      })().catch(() => undefined);
      if (bytes) image = nativeImage.createFromBuffer(bytes);
    }
    if (!image || image.isEmpty()) return w.showNotice('The background image could not be copied (its type may not be supported).');
    await copyImage(image);
    w.showNotice('Background image copied.');
  });
  on('file.save-background-image', async (w, { x, y }) => {
    const wc = page(w);
    if (!wc) return;
    const src = await backgroundAt(wc, x, y);
    if (src === 'none') return w.showNotice(NO_BACKGROUND);
    if (src === 'refused') return w.showNotice(REFUSED_BACKGROUND);
    // The ordinary download path: a save dialog with a cleaned name, and the program-file warning.
    wc.downloadURL(src);
  });

  // ---- frames ----
  /** The frame the user last right-clicked in the active tab (never its top-level page). */
  const frame = (w: BrowserWindow, label: string) => {
    const f = w.contextFrameOf();
    if (!f || !f.parent) { w.showNotice(`Right-click inside a frame first, then choose ${label}.`); return undefined; }
    return f;
  };
  on('page.reload-frame', (w) => { frame(w, 'Reload Frame')?.reload(); });
  on('page.view-frame-source', (w) => {
    const f = frame(w, 'View Frame Source');
    const top = page(w)?.getURL();
    if (!f) return;
    // The frame's address came from the page: shown only if the page itself could have opened it.
    const allowed = /^(https?|file):/i.test(f.url) && decideNavigation({ url: f.url, initiator: 'web-content', ...(top !== undefined && { from: top }) }).action === 'allow';
    if (!allowed) return w.showNotice('The source of this frame cannot be shown.');
    w.newTab(`view-source:${f.url}`, 'user-command');
  });
  on('file.save-frame-as', (w) => {
    const f = frame(w, 'Save Frame As');
    const wc = page(w);
    if (!f || !wc) return;
    const url = pageAddress(f.url, ['http', 'https']);
    if (!url) return w.showNotice('Only frames from web addresses can be saved.');
    // Downloaded in the tab's own session, through the ordinary download path.
    wc.downloadURL(url);
  });

  // ---- forms ----
  on('page.reset-form', async (w, { x, y }) => {
    const wc = page(w);
    if (!wc) return;
    const r = await run(wc, `const f = pickForm(${pointJs(point(x, y))}); if (!f) return false; FORM.reset.call(f); return true;`);
    w.showNotice(r === true ? 'Form reset.' : 'Right-click in a form (or click in one of its fields), then choose Reset Form.');
  });
  on('page.submit-form', async (w, { x, y }) => {
    const wc = page(w);
    if (!wc) return;
    const here = wc.getURL();
    const raw = await run(wc, `
      const f = pickForm(${pointJs(point(x, y))});
      if (!f) return null;
      K.form = f; K.submitter = submitter(f);
      return formTarget(f, K.submitter);
    `);
    if (typeof raw !== 'object' || raw === null) return w.showNotice('Right-click in a form (or click in one of its fields), then choose Submit Form.');
    const { action, method } = raw as Record<string, unknown>;
    const decision = formSubmitDecision(here, action, method);
    if (decision.action === 'refuse') return w.showNotice(decision.reason);
    if (decision.action === 'warn') {
      const { response } = await dialog.showMessageBox(w.win, {
        type: 'warning', buttons: ['Cancel', 'Send Anyway'], defaultId: 0, cancelId: 0, noLink: true,
        message: 'Send this form without encryption?', detail: decision.reason,
      });
      if (response !== 1 || !still(wc, here)) return;
    }
    // Sent exactly as the page's own submit button would send it (its checks and handlers run), and
    // only if the form still goes where it was checked to go. The navigation passes the tab's guard.
    const sent = await run(wc, `
      const f = K.form;
      if (!f || !f.isConnected) return 'gone';
      const s = K.submitter && K.submitter.isConnected && K.submitter.form === f ? K.submitter : null;
      if (formTarget(f, s).action !== ${JSON.stringify(String(action))}) return 'changed';
      if (s) FORM.requestSubmit.call(f, s); else FORM.requestSubmit.call(f);
      return 'sent';
    `, true);
    if (sent !== 'sent') w.showNotice('The form changed, so it was not sent.');
  });

  // ---- page information ----
  on('page.links-list', async (w) => {
    const wc = page(w);
    if (!wc) return;
    const here = wc.getURL();
    const parsed = parseLinkList(await run(wc, `
      const out = [];
      for (const a of document.querySelectorAll('a[href], area[href]')) {
        if (out.length > 3000) break;
        if (!(a instanceof HTMLAnchorElement || a instanceof HTMLAreaElement)) continue;
        out.push({ text: String(a.innerText || a.getAttribute('aria-label') || a.title || a.getAttribute('alt') || '').slice(0, 800), href: String(a.href).slice(0, 8193) });
      }
      return out;
    `));
    if (!parsed) return w.showNotice('The links of this page cannot be listed.');
    if (!still(wc, here)) return;
    const id = s.reports.add({ kind: 'links', title: cleanText(wc.getTitle(), 200) || 'page', url: cleanText(here, 2000), ...parsed }, w.isPrivate ? w.partition : '');
    w.newTab(`${PAGES_ORIGIN}/links?id=${id}`, 'internal');
  });
  on('page.show-http-headers', (w) => {
    const wc = page(w);
    if (!wc) return;
    const here = wc.getURL();
    if (!/^https?:/i.test(here)) return w.showNotice('Only pages from web servers have HTTP headers.');
    const kept = documentHeaders.get(wc.id);
    const sameDocument = (a: string, b: string) => a.split('#')[0] === b.split('#')[0];
    if (!kept || !sameDocument(kept.url, here)) return w.showNotice('The headers of this page were not kept. Reload the page, then choose Show HTTP Headers again.');
    const id = s.reports.add({ kind: 'headers', title: cleanText(wc.getTitle(), 200) || 'page', url: cleanText(here, 2000), status: kept.status, headers: kept.headers }, w.isPrivate ? w.partition : '');
    w.newTab(`${PAGES_ORIGIN}/headers?id=${id}`, 'internal');
  });
  on('view.toggle-source', (w) => {
    const wc = page(w);
    if (!wc) return;
    const here = wc.getURL();
    if (here.startsWith('view-source:')) return w.navigate(here.slice('view-source:'.length), 'user-command');
    if (!/^(https?|file):/i.test(here)) return w.showNotice('Only web pages and local files have a source to show.');
    w.navigate(`view-source:${here}`, 'user-command');
  });

  // ---- how this document is drawn (page script, this document only) ----
  on('view.page-direction', async (w) => {
    const wc = page(w);
    if (!wc) return;
    const r = await run(wc, `const r = document.documentElement; const next = getComputedStyle(r).direction === 'rtl' ? 'ltr' : 'rtl'; r.dir = next; return next;`);
    if (r !== 'ltr' && r !== 'rtl') return w.showNotice('The direction of this page cannot be changed.');
    w.showNotice(r === 'rtl' ? 'This page now runs right to left.' : 'This page now runs left to right.');
  });
  on('view.page-style-none', async (w) => {
    const wc = page(w);
    if (!wc) return;
    const r = await run(wc, `
      if (K.styleOff) { for (const sh of K.styleOff) sh.disabled = false; K.styleOff = null; return 'on'; }
      const off = [];
      for (const sh of [...document.styleSheets, ...(document.adoptedStyleSheets || [])]) if (!sh.disabled) { sh.disabled = true; off.push(sh); }
      K.styleOff = off;
      return 'off';
    `);
    if (r !== 'on' && r !== 'off') return w.showNotice('The style of this page cannot be changed.');
    w.showNotice(r === 'off' ? 'Page style off: the page is shown without its style sheets (styles written on single elements stay). Choose No Page Style again to bring it back.' : 'Page style restored.');
  });
  on('view.page-style-basic', async (w) => {
    const wc = page(w);
    if (!wc) return;
    const r = await run(wc, `
      if (K.styleOff) { for (const sh of K.styleOff) sh.disabled = false; K.styleOff = null; }
      let alternates = 0;
      for (const l of document.querySelectorAll('link[rel][href]')) {
        if (!(l instanceof HTMLLinkElement) || !/(^|\\s)stylesheet(\\s|$)/i.test(l.rel) || !l.sheet) continue;
        const alt = /(^|\\s)alternate(\\s|$)/i.test(l.rel);
        l.sheet.disabled = alt;
        if (alt) alternates++;
      }
      return alternates;
    `);
    if (typeof r !== 'number') return w.showNotice('The style of this page cannot be changed.');
    w.showNotice(r > 0 ? `The page's default style is used; ${r} alternative style${r === 1 ? ' is' : 's are'} off.` : 'The page\'s default style is used. It offers no alternative styles.');
  });

  // ---- drawing switches: stored settings ----
  on('view.force-dark', (w) => {
    const next = !s.settings.get().display.forceDark;
    if (display(w, { forceDark: next })) w.showNotice(next ? 'Pages are drawn dark: their colours are inverted and pictures turned back. Pages that are already dark become light.' : 'Pages are drawn in their own colours.');
  });
  on('view.page-colors', (w) => {
    const next = !s.settings.get().display.pageColors;
    if (display(w, { pageColors: next })) w.showNotice(next ? 'Pages use their own colours.' : 'Pages are drawn black on white, with plain link colours.');
  });
  on('view.link-underline', (w, { style }) => {
    const now = s.settings.get().display.linkUnderline;
    const next = style === undefined ? LINK_UNDERLINES[(LINK_UNDERLINES.indexOf(now) + 1) % LINK_UNDERLINES.length]! : style;
    if (!(LINK_UNDERLINES as readonly unknown[]).includes(next)) throw new Error('style must be "normal", "none" or "heavy"');
    if (display(w, { linkUnderline: next as DisplaySetting['linkUnderline'] })) {
      w.showNotice(next === 'none' ? 'Links are never underlined.' : next === 'heavy' ? 'Links are always underlined, heavily.' : 'Links are underlined as each page draws them.');
    }
  });
  on('view.text-font', (w, { family, size }) => {
    if (family === undefined && size === undefined) {
      const now = s.settings.get().display.fontFamily;
      w.setOverlay(undefined);
      return w.openPrompt({ label: `Font for page text: a font's name or ${GENERIC_FONTS.join(', ')}; blank for each page's own`, value: now, command: 'view.text-font', arg: 'family' });
    }
    const patch: Partial<DisplaySetting> = {};
    if (family !== undefined) {
      const f = String(family).trim().replace(/\s+/g, ' ');
      const name = /^(default|page|none)$/i.test(f) ? '' : (GENERIC_FONTS as readonly string[]).find((g) => g === f.toLowerCase()) ?? f;
      if (!isFontFamily(name)) throw new Error('a font name is plain text: letters, digits, spaces, dots, hyphens and underscores');
      patch.fontFamily = name;
    }
    if (size !== undefined) {
      if (!isFontSize(size)) throw new Error('a text size is a whole number of pixels from 8 to 48, or 0 for each page\'s own');
      patch.fontSize = size;
    }
    w.closePrompt();
    if (!display(w, patch)) return;
    const d = s.settings.get().display;
    w.showNotice(`Page text: ${d.fontFamily || "each page's own font"}, ${d.fontSize ? `${d.fontSize} pixels` : "each page's own size"}. Text a page fixes in pixels keeps its size; symbol fonts may show as letters.`);
  });
  on('view.delay-images', (w) => {
    const next = !s.settings.get().display.delayImages;
    if (!display(w, { delayImages: next })) return;
    if (!next) heldImageTabs.clear();
    w.showNotice(next ? 'Pages opened from now on load without images. Choose Load Images to fetch them.' : 'Images load with their pages again. Choose Load Images for a page that is still without them.');
  });
  on('view.theme', (w, { theme }) => {
    if (theme === undefined) return w.setOverlay('settings');
    if (!(THEMES as readonly unknown[]).includes(theme)) throw new Error(`theme must be one of ${THEMES.join(', ')}`);
    display(w, { theme: theme as DisplaySetting['theme'] });
  });

  // ---- drawing switches: this tab only, not stored ----
  const tabSwitch = (w: BrowserWindow, change: (d: import('../core/display.ts').TabDisplay) => import('../core/display.ts').TabDisplay) => {
    const wc = page(w);
    if (!wc) return undefined;
    const next = change({ ...tabDisplays.get(wc) });
    tabDisplays.set(wc, next);
    w.refreshPageStyle(wc);
    w.refreshState();
    return next;
  };
  on('view.background-images', (w) => {
    const d = tabSwitch(w, (d) => ({ ...d, backgroundImages: d.backgroundImages === false }));
    if (d) w.showNotice(d.backgroundImages === false ? 'Background images are hidden in this tab.' : 'Background images are shown again.');
  });
  on('view.line-wrap', (w) => {
    const source = page(w)?.getURL().startsWith('view-source:') ?? false;
    // Page source starts unwrapped and plain text wrapped, so the first choice is the other way round.
    const d = tabSwitch(w, (d) => ({ ...d, lineWrap: d.lineWrap === undefined ? source : !d.lineWrap }));
    if (d) w.showNotice(d.lineWrap ? 'Long lines wrap to the window in this tab.' : 'Long lines are kept whole in this tab.');
  });
  on('view.zoom-text-only', (w) => {
    const wc = page(w);
    if (!wc) return;
    const d = tabDisplays.get(wc) ?? {};
    if (d.zoomTextOnly) {
      const f = d.textZoom ?? 1;
      tabSwitch(w, (x) => ({ ...x, zoomTextOnly: false, textZoom: 1 }));
      wc.setZoomFactor(f);
      return w.showNotice('Zoom enlarges the whole page again.');
    }
    // Carry the page's zoom over to the text, so the text keeps its size.
    const f = wc.getZoomFactor();
    wc.setZoomFactor(1);
    tabSwitch(w, (x) => ({ ...x, zoomTextOnly: true, textZoom: f }));
    w.showNotice('Zoom now changes text only in this tab. Text a page fixes in pixels, and images, keep their size.');
  });
  on('view.zoom-set', (w, { percent: p, text }) => {
    if (p === undefined && text === undefined) {
      w.setOverlay(undefined);
      return w.openPrompt({ label: 'Zoom level in percent (25 to 500)', value: String(Math.round(currentZoom(w) * 100)), command: 'view.zoom-set', arg: 'text' });
    }
    const v = zoomPercent(p ?? text);
    if (v === undefined) throw new Error('a zoom level is a number from 25 to 500');
    w.closePrompt();
    setZoom(w, v / 100);
    w.showNotice(`Zoom: ${percent(v / 100)}.`);
  });
  on('view.animate-images', (w, { mode }) => {
    const wc = page(w);
    if (!wc) return;
    const now = animation.get(wc) ?? 'loop';
    const next = mode === undefined ? IMAGE_ANIMATIONS[(IMAGE_ANIMATIONS.indexOf(now) + 1) % IMAGE_ANIMATIONS.length]! : mode;
    if (!(IMAGE_ANIMATIONS as readonly unknown[]).includes(next)) throw new Error('mode must be "loop", "once" or "still"');
    const policy = ({ loop: 'animate', once: 'animateOnce', still: 'noAnimation' } as const)[next as ImageAnimation];
    wc.setImageAnimationPolicy(policy);
    animation.set(wc, next as ImageAnimation);
    w.showNotice(next === 'loop' ? 'Animated images play in a loop in this tab.' : next === 'once' ? 'Animated images play once in this tab.' : 'Animated images stay still in this tab.');
  });
  on('view.load-images', async (w) => {
    const wc = page(w);
    if (!wc) return;
    heldImageTabs.delete(wc.id);
    const n = await run(wc, `
      let n = 0;
      for (const img of document.images) {
        if (img.complete && img.naturalWidth > 0) continue;
        n++;
        const ss = img.getAttribute('srcset'), src = img.getAttribute('src');
        img.removeAttribute('src');
        if (ss !== null) img.setAttribute('srcset', ss);
        if (src !== null) img.setAttribute('src', src);
      }
      for (const so of document.querySelectorAll('picture source[srcset]')) so.setAttribute('srcset', so.getAttribute('srcset'));
      return n;
    `);
    w.showNotice(typeof n === 'number' && n > 0 ? `Loading ${n} image${n === 1 ? '' : 's'}. Background images appear when the page is reloaded.` : 'Images load normally in this tab until it opens another page.');
  });
  on('view.redraw', (w) => page(w)?.invalidate());
  on('view.hide-ui', (w) => {
    w.setUiHidden(!w.uiHidden);
    if (w.uiHidden) w.showNotice('The interface is hidden. Press Escape (or choose Toggle UI again) to bring it back.');
  });
}

/** Put an image on the clipboard, as PNG. */
function copyImage(image: Electron.NativeImage): Promise<void> {
  return clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) })]);
}

/** Each tab's animated-image choice, for cycling. */
const animation = new WeakMap<WebContents, ImageAnimation>();
