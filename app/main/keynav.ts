import type { Input, WebContents } from 'electron';
import {
  hintLabels, HintSession, isMarkName, MAX_LINKS, numberLabels, parseLinkTargets, parsePageLinks, pickPageLink, rewindIndex,
  rootUrl, scrollPercent, upUrl, type LinkTarget,
} from '../core/keynav.ts';
import type { CommandRegistry } from '../core/registry.ts';
import type { BrowserWindow, KeyCapture } from './window.ts';

/**
 * Keyboard browsing: link hints, numbered links, the link focus walk, marks, scrolling, page-structure
 * navigation and a few edits of the focused field.
 *
 * The page's part is small and runs only on the user's command, in its own isolated world: it
 * reports where the visible links are (a bounded list of positions and addresses), draws and removes
 * labels, moves focus and scrolls. It never decides anything. Keys typed while hints show are read
 * in the main process (the window's key dispatcher, before the page sees them), and the address
 * chosen is opened exactly as a click on that link would be: through the navigation policy with the
 * page's own authority (web content, from the page's address), or the existing commands for new
 * tabs, private windows, the clipboard and downloads, which apply the same policy. So a page cannot
 * make a hint open anything a click on the link could not.
 *
 * Labels are drawn in a closed shadow root, so page script cannot read or restyle them through the
 * usual DOM calls. It can still remove or cover the element that holds them, which only hides them.
 * Only the top-level document is labelled; links inside frames are not.
 */

const WORLD = 1010;

/** Styles are set through the style object, not a style sheet, so a page's content policy cannot block them. */
const PRELUDE = `
  const K = window.__anneKeynav || (window.__anneKeynav = {});
  const css = (el, props) => { for (const [k, v] of Object.entries(props)) el.style.setProperty(k, v, 'important'); return el; };
  const layer = () => {
    if (K.host && K.host.isConnected) return K;
    const h = document.createElement('div');
    K.root = h.attachShadow({ mode: 'closed' });
    css(h, { all: 'initial', position: 'absolute', left: '0', top: '0', width: '0', height: '0', overflow: 'visible', 'z-index': '2147483647', 'pointer-events': 'none', display: 'block' });
    K.layer = css(document.createElement('div'), { position: 'absolute', left: '0', top: '0' });
    K.root.append(K.layer);
    (document.documentElement || document).append(h);
    K.host = h;
    return K;
  };
  const origin = () => { const r = K.host.getBoundingClientRect(); return [r.left + scrollX, r.top + scrollY]; };
  const shown = (el) => (typeof el.checkVisibility !== 'function' || el.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
`;

const run = (wc: WebContents, body: string): Promise<unknown> =>
  wc.isDestroyed() ? Promise.resolve(undefined) : wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: `(() => { ${PRELUDE} ${body} })()` }], false).catch(() => undefined);

/** The page's links: those in view, or every one in the document. Positions are in document coordinates. */
async function collectLinks(wc: WebContents, scope: 'view' | 'document'): Promise<LinkTarget[] | undefined> {
  const raw = await run(wc, `
    const all = ${scope === 'document'};
    const out = [];
    for (const a of document.querySelectorAll('a[href]')) {
      if (out.length >= ${MAX_LINKS}) break;
      if (!(a instanceof HTMLAnchorElement) || !shown(a)) continue;
      let r = null;
      for (const c of a.getClientRects()) {
        if (c.width < 1 || c.height < 1) continue;
        if (all || (c.bottom > 0 && c.right > 0 && c.top < innerHeight && c.left < innerWidth)) { r = c; break; }
      }
      if (r) out.push({ x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height, href: String(a.href).slice(0, 8193) });
    }
    return out;
  `);
  return raw === undefined ? undefined : parseLinkTargets(raw);
}

/** Draw labels beside links. Labels are made here (letters or digits), never by the page. */
function drawLabels(wc: WebContents, links: readonly LinkTarget[], labels: readonly string[], numbered: boolean): Promise<unknown> {
  const items = links.map((l, i) => [l.x, l.y, labels[i]!]).filter(([, , t]) => /^[a-z0-9]{1,6}$/.test(String(t)));
  return run(wc, `
    const k = layer();
    k.layer.replaceChildren();
    k.labels = [];
    const [ox, oy] = origin();
    for (const [x, y, t] of ${JSON.stringify(items)}) {
      const e = css(document.createElement('span'), {
        position: 'absolute', left: (x - ox) + 'px', top: (y - oy) + 'px', font: 'bold 11px/1.25 monospace', 'letter-spacing': '0',
        padding: '0 2px', 'border-radius': '2px', 'white-space': 'nowrap', 'text-transform': 'none', 'box-shadow': '0 1px 2px rgba(0,0,0,.4)',
        ...(${numbered} ? { background: '#203a72', color: '#fff', border: '1px solid #0d1d40' } : { background: '#ffd76e', color: '#1a1200', border: '1px solid #b07f17' }),
      });
      e.textContent = ${numbered} ? '[' + t + ']' : t.toUpperCase();
      k.layer.append(e);
      k.labels.push([t, e]);
    }
    return k.labels.length;
  `);
}

/** Dim the labels that no longer match what has been typed, and mark labels already used. */
function filterLabels(wc: WebContents, typed: string, used: readonly string[] = []): Promise<unknown> {
  if (!/^[a-z0-9]{0,6}$/.test(typed)) return Promise.resolve();
  return run(wc, `
    if (!K.labels) return;
    const used = new Set(${JSON.stringify(used.filter((u) => /^[a-z0-9]{1,6}$/.test(u)))});
    for (const [t, e] of K.labels) {
      css(e, { display: t.startsWith(${JSON.stringify(typed)}) ? 'inline' : 'none', opacity: used.has(t) ? '0.45' : '1' });
    }
  `);
}

function clearLabels(wc: WebContents): Promise<unknown> {
  return run(wc, 'if (K.layer) K.layer.replaceChildren(); K.labels = []; if (K.host) K.host.remove(); K.host = undefined;');
}

type Walk = 'first' | 'last' | 'next' | 'previous';
/** Move keyboard focus along the page's links, as Tab does but links only. */
function focusLink(wc: WebContents, walk: Walk): Promise<unknown> {
  return run(wc, `
    const links = [...document.querySelectorAll('a[href]')].filter((a) => a instanceof HTMLAnchorElement && a.getClientRects().length > 0 && shown(a));
    if (links.length === 0) return false;
    const at = links.indexOf(document.activeElement);
    const walk = ${JSON.stringify(walk)};
    const i = walk === 'first' ? 0 : walk === 'last' ? links.length - 1 : walk === 'next' ? Math.min(at + 1, links.length - 1) : at < 0 ? links.length - 1 : Math.max(at - 1, 0);
    links[i].focus({ preventScroll: true });
    links[i].scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    return true;
  `);
}

/** The address of the focused link, if a link has focus. */
async function focusedLink(wc: WebContents): Promise<string | undefined> {
  const href = await run(wc, 'const a = document.activeElement; return a instanceof HTMLAnchorElement && a.hasAttribute("href") ? String(a.href).slice(0, 8193) : null;');
  return parseLinkTargets([{ x: 0, y: 0, w: 0, h: 0, href }])[0]?.href;
}

function focusFirstInput(wc: WebContents): Promise<unknown> {
  return run(wc, `
    const sel = 'input:not([type]),input[type=text],input[type=search],input[type=email],input[type=url],input[type=tel],input[type=password],input[type=number],textarea,[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"]';
    const fields = [...document.querySelectorAll(sel)].filter((e) => !e.disabled && !e.readOnly && e.getClientRects().length > 0 && shown(e));
    const inView = (e) => { const r = e.getBoundingClientRect(); return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth; };
    const f = fields.find(inView) || fields[0];
    if (!f) return false;
    f.focus({ preventScroll: true });
    f.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    return true;
  `);
}

export const SCROLLS = ['top', 'bottom', 'up', 'down', 'left', 'right', 'far-left', 'far-right', 'page-up', 'page-down', 'half-page-up', 'half-page-down', 'percent'] as const;
export type Scroll = typeof SCROLLS[number];

/**
 * Scroll the page, or the scrolling box the focus (or the middle of the window) is in when the page
 * itself does not scroll. Only a constant operation and a checked number go into the script.
 */
function scroll(wc: WebContents, op: Scroll, percent = 0): Promise<unknown> {
  return run(wc, `
    const op = ${JSON.stringify(op)}, pct = ${Number(percent)};
    const root = document.scrollingElement || document.documentElement;
    const boxOf = (el) => {
      for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
        const st = getComputedStyle(n);
        if (/(auto|scroll|overlay)/.test(st.overflowY + ' ' + st.overflowX) && (n.scrollHeight > n.clientHeight + 1 || n.scrollWidth > n.clientWidth + 1)) return n;
      }
      return null;
    };
    const rootScrolls = root.scrollHeight > root.clientHeight + 1 || root.scrollWidth > root.clientWidth + 1;
    const active = document.activeElement && document.activeElement !== document.body ? boxOf(document.activeElement) : null;
    const t = active || (rootScrolls ? root : boxOf(document.elementFromPoint(innerWidth / 2, innerHeight / 2))) || root;
    const h = t === root ? innerHeight : t.clientHeight, w = t === root ? innerWidth : t.clientWidth;
    const maxY = t.scrollHeight - t.clientHeight, maxX = t.scrollWidth - t.clientWidth;
    let x = t.scrollLeft, y = t.scrollTop;
    const LINE = 40;
    switch (op) {
      case 'top': y = 0; break;
      case 'bottom': y = maxY; break;
      case 'up': y -= LINE; break;
      case 'down': y += LINE; break;
      case 'left': x -= LINE; break;
      case 'right': x += LINE; break;
      case 'far-left': x = 0; break;
      case 'far-right': x = maxX; break;
      case 'page-up': y -= Math.max(LINE, h - LINE); break;
      case 'page-down': y += Math.max(LINE, h - LINE); break;
      case 'half-page-up': y -= Math.round(h / 2); break;
      case 'half-page-down': y += Math.round(h / 2); break;
      case 'percent': y = Math.round(maxY * pct / 100); break;
    }
    t.scrollTo({ left: x, top: y, behavior: 'instant' });
    return true;
  `);
}

async function scrollPosition(wc: WebContents): Promise<{ x: number; y: number } | undefined> {
  const r = await run(wc, 'return [scrollX, scrollY];');
  if (!Array.isArray(r) || r.length !== 2 || !r.every((v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e8)) return undefined;
  return { x: r[0] as number, y: r[1] as number };
}

/** Candidate links for Next Page and Previous Page: `<link rel>` first, then the page's visible links. */
async function pageLinks(wc: WebContents) {
  return parsePageLinks(await run(wc, `
    const out = [];
    for (const l of document.querySelectorAll('link[rel][href]')) if (l instanceof HTMLLinkElement) out.push({ href: String(l.href), rel: String(l.rel), text: '' });
    for (const a of document.querySelectorAll('a[href]')) {
      if (out.length >= 3000) break;
      if (!(a instanceof HTMLAnchorElement)) continue;
      const visible = a.getClientRects().length > 0 && shown(a);
      if (!visible && !a.rel) continue;
      const text = visible ? (a.innerText || a.getAttribute('aria-label') || a.title || '') : '';
      out.push({ href: String(a.href).slice(0, 8193), rel: String(a.rel), text: String(text).slice(0, 200) });
    }
    return out;
  `));
}

/** The selected text: in the focused field if it has a selection, else in the page. */
async function selectionText(wc: WebContents): Promise<string> {
  const text = await run(wc, `
    const a = document.activeElement;
    if ((a instanceof HTMLInputElement || a instanceof HTMLTextAreaElement) && typeof a.selectionStart === 'number' && a.selectionEnd > a.selectionStart) {
      try { return a.value.slice(a.selectionStart, a.selectionEnd).slice(0, 1000); } catch { /* not a text input */ }
    }
    return String(getSelection()).slice(0, 1000);
  `);
  return typeof text === 'string' ? text.slice(0, 1000) : '';
}

/** The focused text field, or the editable region holding the focus. */
const EDITABLE = `
  const a = document.activeElement;
  const field = a && ((a instanceof HTMLInputElement && /^(text|search|email|url|tel|password|number)$/.test(a.type)) || a instanceof HTMLTextAreaElement || a.isContentEditable) ? a : null;
`;

/** Switch the focused field between left-to-right and right-to-left. Returns the new direction. */
async function toggleDirection(wc: WebContents): Promise<'ltr' | 'rtl' | undefined> {
  const r = await run(wc, `${EDITABLE}
    if (!field) return null;
    const next = getComputedStyle(field).direction === 'rtl' ? 'ltr' : 'rtl';
    field.dir = next;
    return next;
  `);
  return r === 'ltr' || r === 'rtl' ? r : undefined;
}

/** Have the engine check the whole focused field again: turning its spelling attribute off and on does that. */
async function recheckSpelling(wc: WebContents): Promise<boolean> {
  return (await run(wc, `${EDITABLE}
    if (!field || field instanceof HTMLInputElement && field.type === 'password') return false;
    field.spellcheck = false;
    field.spellcheck = true;
    field.blur();
    field.focus({ preventScroll: true });
    return true;
  `)) === true;
}

// ---- hint sessions ----

/** Number every link in the document. Returns how many, or undefined if the page cannot be labelled. */
async function drawNumbers(wc: WebContents): Promise<number | undefined> {
  const links = await collectLinks(wc, 'document');
  if (links === undefined) return undefined;
  if (links.length > 0) await drawLabels(wc, links, numberLabels(links.length), true);
  return links.length;
}

type HintAction = 'open' | 'tab' | 'tab-foreground' | 'private' | 'copy' | 'download' | 'multiple' | 'number';

/** Pages whose numbered links are showing (Lynx style), and the address they were numbered for. */
const numbered = new WeakMap<WebContents, string>();
/** Marks: per tab, a letter to a scroll position on a page. Kept in memory only. */
const marks = new WeakMap<WebContents, Map<string, { url: string; x: number; y: number }>>();

const typing = (input: Input) => !input.control && !input.alt && !input.meta;

async function startHints(w: BrowserWindow, action: HintAction): Promise<void> {
  const wc = w.activeContents;
  if (!wc) return;
  const url = wc.getURL();
  const isNumber = action === 'number';
  const links = await collectLinks(wc, isNumber ? 'document' : 'view');
  if (links === undefined) return w.showNotice('Links cannot be labelled on this page.');
  if (links.length === 0) return w.showNotice(isNumber ? 'This page has no links.' : 'No links are in view.');
  if (wc.isDestroyed() || w.activeContents !== wc || wc.getURL() !== url) return;
  const labels = isNumber ? numberLabels(links.length) : hintLabels(links.length);
  await drawLabels(wc, links, labels, isNumber);
  const session = new HintSession(labels, isNumber);
  const used: string[] = [];

  const act = (target: LinkTarget) => {
    // The page must still be the one the links were read from.
    if (wc.isDestroyed() || w.activeContents !== wc || wc.getURL() !== url) return w.showNotice('The page changed; choose the link again.');
    const href = target.href;
    switch (action) {
      case 'open':
      case 'number':
        return w.navigate(href, 'web-content', url, wc);
      case 'tab':
      case 'multiple':
        return w.runCommand('tab.open-link-background', { url: href });
      case 'tab-foreground':
        return w.runCommand('tab.open-link', { url: href });
      case 'private':
        return w.runCommand('tab.open-link-private-window', { url: href });
      case 'copy':
        w.runCommand('edit.copy-link', { url: href });
        return w.showNotice('Link address copied.');
      case 'download':
        return w.runCommand('file.save-link', { url: href });
    }
  };

  const capture: KeyCapture = {
    label: isNumber ? 'NUMBER' : action === 'multiple' ? 'HINTS (several)' : 'HINTS',
    contents: wc,
    key(input) {
      if (!typing(input)) return false;
      if (input.key === 'Escape') { w.endKeyCapture(capture); return true; }
      const r = input.key === 'Backspace' ? session.back() : input.key === 'Enter' ? session.enter() : session.press(input.key);
      if (r.kind === 'chosen') {
        if (action === 'multiple') {
          used.push(labels[r.index]!);
          void filterLabels(wc, '', used);
        } else {
          w.endKeyCapture(capture);
        }
        act(links[r.index]!);
      } else if (r.kind === 'pending') {
        void filterLabels(wc, r.typed, used);
      }
      // Every other key is held back from the page while labels show.
      return true;
    },
    end() {
      // Numbers that were showing before come back; everything else is taken away.
      if (numbered.get(wc) === wc.getURL()) void drawNumbers(wc);
      else void clearLabels(wc);
    },
  };
  w.setKeyCapture(capture);
}

/** Wait for one letter key, then run `then` with it. Escape (or any other key) cancels. */
function readLetter(w: BrowserWindow, label: string, then: (letter: string) => void): void {
  const wc = w.activeContents;
  if (!wc) return;
  const capture: KeyCapture = {
    label, contents: wc,
    key(input) {
      if (!typing(input)) return false;
      w.endKeyCapture(capture);
      const letter = input.key.toLowerCase();
      if (isMarkName(letter)) then(letter);
      return true;
    },
    end() {},
  };
  w.setKeyCapture(capture);
}

const PAGE_LINK_DENIED = 'This page has no link to its next page.';

/** Handlers for the keyboard-browsing commands. */
export function registerKeyNav(registry: CommandRegistry<BrowserWindow>): void {
  const on = registry.register.bind(registry);
  const page = (w: BrowserWindow) => w.activeContents;

  // -- hints --
  on('input.hints-open', (w) => startHints(w, 'open'));
  on('input.hints-new-tab', (w) => startHints(w, 'tab'));
  on('input.hints-new-tab-foreground', (w) => startHints(w, 'tab-foreground'));
  on('input.hints-private', (w) => startHints(w, 'private'));
  on('input.hints-copy-link', (w) => startHints(w, 'copy'));
  on('input.hints-download', (w) => startHints(w, 'download'));
  on('input.hints-multiple', (w) => startHints(w, 'multiple'));
  on('input.follow-link-number', (w) => startHints(w, 'number'));
  on('input.view-numbered-links', async (w) => {
    const wc = page(w);
    if (!wc) return;
    const url = wc.getURL();
    if (numbered.get(wc) === url) {
      numbered.delete(wc);
      await clearLabels(wc);
      return w.showNotice('Link numbers hidden.');
    }
    const count = await drawNumbers(wc);
    if (count === undefined) return w.showNotice('Links cannot be numbered on this page.');
    if (count === 0) return w.showNotice('This page has no links.');
    if (wc.isDestroyed() || wc.getURL() !== url) return;
    numbered.set(wc, url);
    w.showNotice(`${count} link${count === 1 ? '' : 's'} numbered. Choose Follow Link by Number and type a number to follow one.`);
  });

  // -- link focus walk --
  const walk = async (w: BrowserWindow, which: Walk) => {
    const wc = page(w);
    if (!wc) return;
    wc.focus();
    if ((await focusLink(wc, which)) !== true) w.showNotice('This page has no links.');
  };
  on('input.first-link', (w) => walk(w, 'first'));
  on('input.last-link', (w) => walk(w, 'last'));
  on('input.next-link', (w) => walk(w, 'next'));
  on('input.previous-link', (w) => walk(w, 'previous'));
  on('input.follow-link', async (w) => {
    const wc = page(w);
    if (!wc) return;
    const url = wc.getURL();
    const href = await focusedLink(wc);
    if (!href) return w.showNotice('No link is highlighted. Use Next Link to move to one.');
    if (wc.getURL() === url) w.navigate(href, 'web-content', url, wc);
  });

  // -- modes --
  on('input.insert-mode', (w) => {
    page(w)?.focus();
    if (!w.modal) return w.showNotice('Keys already go to the page.');
    w.setModal(false);
    w.showNotice('Insert mode: keys go to the page. Escape brings the command keys back.');
  });
  on('input.pass-next-key', (w) => w.passNextKey());
  on('input.caret-mode', (w) => {
    const wc = page(w);
    if (!wc) return;
    const on = !wc.isCaretBrowsingEnabled();
    wc.setCaretBrowsingEnabled(on);
    wc.focus();
    w.refreshState();
    w.showNotice(on ? 'Caret browsing is on for this tab: the arrow keys move a cursor through the text, and Shift with them selects.' : 'Caret browsing is off.');
  });

  // -- marks --
  const setMark = async (w: BrowserWindow, letter: string) => {
    const wc = page(w);
    const at = wc && await scrollPosition(wc);
    if (!wc || !at) return w.showNotice('A mark cannot be set on this page.');
    let m = marks.get(wc);
    if (!m) marks.set(wc, (m = new Map()));
    m.set(letter, { url: wc.getURL(), ...at });
    w.showNotice(`Mark ${letter} set.`);
  };
  const jumpMark = async (w: BrowserWindow, letter: string) => {
    const wc = page(w);
    const mark = wc && marks.get(wc)?.get(letter);
    if (!wc || !mark) return w.showNotice(`No mark ${letter} in this tab.`);
    if (mark.url !== wc.getURL()) return w.showNotice(`Mark ${letter} was set on another page.`);
    await run(wc, `scrollTo({ left: ${mark.x}, top: ${mark.y}, behavior: 'instant' }); return true;`);
  };
  on('input.set-mark', (w, { letter }) => {
    if (letter === undefined) return readLetter(w, 'MARK: type a letter', (l) => void setMark(w, l));
    if (!isMarkName(letter)) throw new Error('a mark is one letter, a to z');
    return setMark(w, letter);
  });
  on('input.jump-mark', (w, { letter }) => {
    if (letter === undefined) return readLetter(w, 'JUMP: type a letter', (l) => void jumpMark(w, l));
    if (!isMarkName(letter)) throw new Error('a mark is one letter, a to z');
    return jumpMark(w, letter);
  });

  on('input.focus-input', async (w) => {
    const wc = page(w);
    if (!wc) return;
    wc.focus();
    if ((await focusFirstInput(wc)) !== true) return w.showNotice('This page has no text field to type in.');
    // Typing should reach the field: leave the single-key command mode.
    if (w.modal) w.setModal(false);
  });

  // -- scrolling --
  for (const op of SCROLLS) {
    on(`view.scroll-${op}`, async (w, { percent }) => {
      const wc = page(w);
      if (!wc) return;
      let p = 0;
      if (op === 'percent') {
        const v = scrollPercent(percent);
        if (v === undefined) throw new Error('a percentage is a number from 0 to 100');
        p = v;
      }
      await scroll(wc, op, p);
    });
  }

  // -- page structure --
  const followPageLink = async (w: BrowserWindow, dir: 'next' | 'prev'): Promise<boolean> => {
    const wc = page(w);
    if (!wc) return false;
    const url = wc.getURL();
    const href = pickPageLink(await pageLinks(wc), dir);
    if (!href || wc.isDestroyed() || wc.getURL() !== url) return false;
    w.navigate(href, 'web-content', url, wc);
    return true;
  };
  on('nav.next-page', async (w) => { if (!(await followPageLink(w, 'next'))) w.showNotice(PAGE_LINK_DENIED); });
  on('nav.previous-page', async (w) => { if (!(await followPageLink(w, 'prev'))) w.showNotice('This page has no link to its previous page.'); });
  // Computed from the page's own address, as if the user had edited it: the user's authority.
  on('nav.up', (w) => {
    const target = upUrl(page(w)?.getURL() ?? '');
    if (!target) return w.showNotice('There is no level above this address.');
    w.navigate(target, 'user-command');
  });
  on('nav.up-to-root', (w) => {
    const target = rootUrl(page(w)?.getURL() ?? '');
    if (!target) return w.showNotice('This is already the top of the site.');
    w.navigate(target, 'user-command');
  });
  on('nav.rewind', (w) => {
    const h = page(w)?.navigationHistory;
    if (!h) return;
    const i = rewindIndex(h.getAllEntries().map((e) => e.url), h.getActiveIndex());
    if (i === undefined) return w.showNotice('This is the first page of this site in this tab.');
    h.goToIndex(i);
  });
  on('nav.fast-forward', async (w) => {
    if (await followPageLink(w, 'next')) return;
    const h = page(w)?.navigationHistory;
    if (!h || !h.canGoForward()) return w.showNotice('There is no next page and nothing ahead in this tab\'s history.');
    h.goToIndex(h.getAllEntries().length - 1);
  });

  // -- find and edit --
  const findSelection = async (w: BrowserWindow, forward: boolean) => {
    const wc = page(w);
    if (!wc) return;
    const text = (await selectionText(wc)).trim();
    if (!text) return w.showNotice('Select some text first.');
    w.find(text, forward);
  };
  on('edit.find-selection', (w) => findSelection(w, true));
  on('edit.find-selection-back', (w) => findSelection(w, false));
  on('edit.find-incremental', (w) => w.toggleFindIncremental());
  on('edit.text-direction', async (w) => {
    const wc = page(w);
    if (!wc) return;
    const dir = await toggleDirection(wc);
    if (!dir) return w.showNotice('Click in a text field first.');
    w.showNotice(dir === 'rtl' ? 'This field now runs right to left.' : 'This field now runs left to right.');
  });
  on('edit.check-spelling-now', async (w) => {
    const wc = page(w);
    if (!wc) return;
    if (!wc.session.isSpellCheckerEnabled()) return w.showNotice('Spelling is not being checked. Turn on Check Spelling first.');
    if (!(await recheckSpelling(wc))) return w.showNotice('Click in a text field first.');
    w.showNotice('Spelling checked: misspelled words in this field are underlined. Right-click one for suggestions.');
  });
}
