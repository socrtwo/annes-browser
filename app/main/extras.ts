import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { app, clipboard, dialog, Menu, type MenuItemConstructorOptions, session, shell, ShareMenu, type WebContents, WebContentsView } from 'electron';
import type { BookmarkStore } from '../core/data/bookmark-store.ts';
import type { Quickmarks, SavedSessions } from '../core/data/saved-sessions.ts';
import type { SavedSession, SavedWindow } from '../core/data/session.ts';
import { SEARCH_ENGINES, type SettingsStore } from '../core/data/settings.ts';
import { isStorableUrl } from '../core/data/url-store.ts';
import type { ListItem, ListKind } from '../core/ipc.ts';
import type { CommandRegistry } from '../core/registry.ts';
import { sanitizeFilename } from '../core/security/downloads.ts';
import { type SiteSettings, siteOf, type Switch } from '../core/security/site-settings.ts';
import { decideFrameNavigation, decideNavigation, displayUrl, PAGES_ORIGIN } from '../core/security/url-policy.ts';
import {
  cleanUrl, durationText, engineOf, IMAGE_SEARCH_ENGINES, imageSearchUrl, isDialColor, isUserAgentId, quickmarkName, reloadSeconds, reportFor,
  shortcutFile, shortcutKind, textFragmentUrl, USER_AGENTS, type UserAgentId, userAgentString, webAddress,
} from '../core/tools.ts';
import { adopt, netState, WEB_PARTITION, webPreferences } from './security.ts';
import type { BrowserWindow } from './window.ts';

/**
 * The Phase 5 file, copy, session, quickmark, Speed Dial, reload, tool and report commands.
 *
 * - Addresses handed to another program, a report form or a search engine are web addresses only
 *   (http, https), and anything that leaves the machine is confirmed in a native dialog that names
 *   exactly what goes. Nothing is ever sent by itself: report forms open in a tab for the user to submit.
 * - Print Linked Page loads the link in a hidden view of the tab's own session, under the tab's
 *   navigation rules, only if a click on the link could have opened it, and throws the view away after.
 * - Saved sessions, quickmarks and Speed Dial tiles are profile data: a private window never writes them.
 * - The user agent comes from a fixed list; Work Offline turns every web session's network off.
 */

/** Isolated world for reading the selection (Copy Link to Highlight). */
const WORLD = 1013;
const PRIVATE = 'This cannot be changed from a private window.';
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export interface ExtraServices {
  settings: SettingsStore;
  bookmarks: BookmarkStore;
  site: SiteSettings;
  sessions: SavedSessions;
  quickmarks: Quickmarks;
  windows(): BrowserWindow[];
  newWindow(options: { isPrivate?: boolean; saved?: SavedWindow }): void;
  /** List data changed (the task manager after ending a process). */
  listsChanged(): void;
}

// ---- scheduled reload (per tab, in memory) ----
interface Reload { url: string; seconds: number; timer: NodeJS.Timeout }
const reloads = new Map<WebContents, Reload>();
const watched = new WeakSet<WebContents>();
function stopReload(wc: WebContents): boolean {
  const r = reloads.get(wc);
  if (!r) return false;
  clearInterval(r.timer);
  reloads.delete(wc);
  return true;
}

// ---- user agent (per tab, until it closes) ----
const agents = new WeakMap<WebContents, UserAgentId>();

/** Every web session in use: the persistent one and each private window's. */
const webSessions = (windows: BrowserWindow[]) => [...new Set([WEB_PARTITION, ...windows.map((w) => w.partition)])].map((p) => session.fromPartition(p));

/** Turn the network off (or on) in a web session, to match Work Offline. Called for each new session too. */
export function applyOffline(ses: Electron.Session): void {
  if (netState.offline) ses.enableNetworkEmulation({ offline: true });
  else ses.disableNetworkEmulation();
}

export function registerExtras(registry: CommandRegistry<BrowserWindow>, s: ExtraServices): void {
  const on = registry.register.bind(registry);
  const page = (w: BrowserWindow) => w.activeContents;
  const confirm = async (w: BrowserWindow, message: string, detail: string, button: string, type: 'question' | 'warning' = 'question') =>
    (await dialog.showMessageBox(w.win, { type, buttons: ['Cancel', button], defaultId: 1, cancelId: 0, noLink: true, message, detail })).response === 1;
  /** The page's own address, if it is a web page. */
  const webPage = (w: BrowserWindow) => webAddress(page(w)?.getURL());

  // ---- files and sharing ----
  on('file.export-pdf', async (w) => {
    const wc = page(w);
    if (!wc) return;
    const here = wc.getURL();
    if (!/^(https?|file|gopher|anne):/i.test(here) || wc.isCrashed()) return w.showNotice('This page cannot be saved as a PDF.');
    const { canceled, filePath } = await dialog.showSaveDialog(w.win, {
      defaultPath: `${sanitizeFilename(wc.getTitle() || 'page', 'page')}.pdf`, filters: [{ name: 'PDF document', extensions: ['pdf'] }],
    });
    if (canceled || !filePath || wc.isDestroyed()) return;
    if (wc.getURL() !== here) return w.showNotice('The page changed before it could be saved. Try again.');
    await writeFile(filePath, await wc.printToPDF({ printBackground: true }));
    w.showNotice(`Saved ${sanitizeFilename(basename(filePath))}.`);
  });

  on('file.print-link', async (w, { url }) => {
    const from = page(w)?.getURL();
    const target = webAddress(url);
    // Exactly what a click on the link could open, and only web pages.
    if (!target || decideNavigation({ url: target.href, initiator: 'web-content', ...(from !== undefined && { from }) }).action !== 'allow') {
      return w.showNotice('Only a web page that the link itself could open can be printed this way.');
    }
    await printHidden(w, target.href);
  });

  /** Load a page in a hidden view of the window's session, guarded like a tab, print it, and close the view. */
  const printHidden = (w: BrowserWindow, url: string) => new Promise<void>((resolve) => {
    const view = new WebContentsView({ webPreferences: webPreferences(w.partition) });
    const wc = view.webContents;
    adopt(wc);
    wc.setAudioMuted(true);
    let loaded = false;
    let done = false;
    const finish = (notice?: string) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      if (!wc.isDestroyed()) wc.close();
      if (notice && !w.win.isDestroyed()) w.showNotice(notice);
      resolve();
    };
    const deadline = setTimeout(() => finish('The linked page took too long to load, so it was not printed.'), 30_000);
    // The page may not open windows, and after it has loaded it may not go anywhere else.
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-frame-navigate', (e) => {
      if (!e.isMainFrame) { if (decideFrameNavigation(e.url, wc.getURL()).action !== 'allow') e.preventDefault(); return; }
      if (loaded || e.url !== url) e.preventDefault();
    });
    wc.on('will-redirect', (e) => {
      if (!e.isMainFrame) return;
      if (loaded || decideNavigation({ url: e.url, initiator: 'web-content', from: 'http://redirect.invalid/' }).action !== 'allow' || !/^https?:/i.test(e.url)) {
        e.preventDefault();
        if (!loaded) finish('The link redirected to an address a link may not open, so nothing was printed.');
      }
    });
    wc.on('did-fail-load', (_e, code, description, _u, isMainFrame) => { if (isMainFrame && code !== -3) finish(`The linked page could not be loaded: ${description}`); });
    wc.once('did-finish-load', () => {
      // After a failed load the engine still shows its error page and reports it loaded: print nothing then.
      if (done) return;
      loaded = true;
      if (!/^https?:/i.test(wc.getURL())) return finish('The link did not lead to a web page, so nothing was printed.');
      wc.print({ silent: false }, (ok, reason) => finish(ok || reason === 'cancelled' ? undefined : `The linked page was not printed: ${reason}`));
    });
    wc.loadURL(url).catch(() => { /* reported by did-fail-load */ });
  });

  on('file.share', async (w) => {
    const u = page(w)?.getURL() ?? '';
    if (!/^(https?|gopher):/i.test(u)) return w.showNotice('Only a web page\'s address can be shared.');
    const address = displayUrl(u);
    if (process.platform === 'darwin') {
      new ShareMenu({ urls: [address] }).popup({ window: w.win as unknown as Electron.BrowserWindow });
      return;
    }
    clipboard.writeText(address);
    w.showNotice('This system has no share menu, so the address was copied to the clipboard. Send Link starts an e-mail with it.');
  });

  on('file.open-external', async (w, { url }) => {
    const target = webAddress(typeof url === 'string' ? url : page(w)?.getURL());
    if (!target) return w.showNotice('Only web addresses (http and https) are opened in another browser.');
    if (!await confirm(w, 'Open this address in your default web browser?', target.href.slice(0, 500), 'Open')) return;
    await shell.openExternal(target.href);
  });

  on('tools.create-shortcut', async (w) => {
    const wc = page(w);
    const target = webPage(w);
    if (!wc || !target) return w.showNotice('A shortcut can be made only to a web page (http or https).');
    const kind = shortcutKind(process.platform);
    const title = wc.getTitle() || target.hostname;
    const content = shortcutFile(kind, target.href, title);
    if (!content) return w.showNotice('A shortcut cannot be made to this address.');
    let desktop = '';
    try { desktop = app.getPath('desktop'); } catch { /* no desktop folder: the dialog starts elsewhere */ }
    const name = `${sanitizeFilename(title, 'shortcut')}.${kind}`;
    const { canceled, filePath } = await dialog.showSaveDialog(w.win, {
      defaultPath: desktop ? join(desktop, name) : name, filters: [{ name: 'Shortcut', extensions: [kind] }],
    });
    if (canceled || !filePath) return;
    await writeFile(filePath, content, { encoding: 'utf8', mode: 0o644 });
    w.showNotice(`Shortcut saved: ${sanitizeFilename(basename(filePath))}.`);
  });

  // ---- copy helpers ----
  on('edit.copy-clean-url', (w, { url }) => {
    const clean = cleanUrl(typeof url === 'string' ? url : page(w)?.getURL() ?? '');
    if (!clean) return w.showNotice('Only web addresses (http and https) can be copied this way.');
    clipboard.writeText(clean);
    w.showNotice('Address copied without tracking parameters.');
  });

  on('edit.copy-link-to-highlight', async (w, { text }) => {
    const wc = page(w);
    if (!wc || !webPage(w)) return w.showNotice('Links to a highlight can be made for web pages only.');
    const here = wc.getURL();
    // Read in an isolated world: the page cannot replace getSelection or String.
    const selection = typeof text === 'string' ? text
      : await wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: 'String(getSelection()).slice(0, 100000)' }], false).catch(() => '');
    if (wc.getURL() !== here) return;
    const link = textFragmentUrl(here, selection);
    if (!link) return w.showNotice('Select some text on the page first.');
    clipboard.writeText(link);
    w.showNotice('Link to the selected text copied.');
  });

  // ---- saved sessions ----
  /** The normal windows' tabs, as Restore Previous Session keeps them. */
  const current = (): SavedSession => ({ version: 2, windows: s.windows().filter((x) => !x.isPrivate && !x.win.isDestroyed()).map((x) => x.exportTabs()).filter((x) => x.tabs.length > 0) });
  const sessionArg = (name: unknown, id: unknown) => (typeof id === 'number' ? s.sessions.get(id) : typeof name === 'string' ? s.sessions.find(name) : undefined);
  on('history.save-session', async (w, { name }) => {
    if (w.isPrivate) return w.showNotice('Sessions are not saved from a private window.');
    if (typeof name !== 'string') {
      return w.openPrompt({ label: 'Save the open windows as', value: `Session ${new Date().toISOString().slice(0, 10)}`, command: 'history.save-session', arg: 'name' });
    }
    w.closePrompt();
    const session = current();
    if (session.windows.length === 0) return w.showNotice('There are no tabs to save.');
    const existing = s.sessions.find(name);
    if (existing && !await confirm(w, `Replace the saved session "${existing.name}"?`, 'It is replaced by the windows and tabs open now.', 'Replace')) return;
    const saved = s.sessions.save(name, session, Date.now());
    const tabs = session.windows.reduce((n, x) => n + x.tabs.length, 0);
    w.showNotice(`Saved "${saved.name}": ${plural(session.windows.length, 'window')}, ${plural(tabs, 'tab')}.`);
  });
  on('history.load-session', async (w, { name, id }) => {
    if (name === undefined && id === undefined) return w.setOverlay('sessions');
    const saved = sessionArg(name, id);
    if (!saved) return w.showNotice('There is no saved session by that name.');
    const tabs = saved.session.windows.reduce((n, x) => n + x.tabs.length, 0);
    if (tabs > 30 && !await confirm(w, `Open "${saved.name}"?`, `It has ${plural(saved.session.windows.length, 'window')} and ${plural(tabs, 'tab')}.`, 'Open')) return;
    w.setOverlay(undefined);
    // Opened from a private window, its windows are private too.
    for (const x of saved.session.windows) s.newWindow({ saved: x, isPrivate: w.isPrivate });
  });
  on('history.manage-sessions', (w) => w.setOverlay('sessions'));
  on('history.most-visited', (w) => w.newTab(`${PAGES_ORIGIN}/most-visited`, 'internal'));
  on('history.delete-session', async (w, { name, id }) => {
    if (name === undefined && id === undefined) return w.setOverlay('sessions');
    if (w.isPrivate) return w.showNotice(PRIVATE);
    const saved = sessionArg(name, id);
    if (!saved) return w.showNotice('There is no saved session by that name.');
    if (!await confirm(w, `Delete the saved session "${saved.name}"?`, 'The windows open now are not affected.', 'Delete', 'warning')) return;
    s.sessions.remove(saved.id);
  });

  // ---- quickmarks ----
  const quickArg = (name: unknown, id: unknown) => (typeof id === 'number' ? s.quickmarks.list()[Math.trunc(id) - 1] : typeof name === 'string' ? s.quickmarks.get(name) : undefined);
  on('bookmark.quick-add', async (w, { name }) => {
    if (w.isPrivate) return w.showNotice('Quickmarks cannot be added from a private window.');
    const url = page(w)?.getURL() ?? '';
    if (!isStorableUrl(url)) return w.showNotice('This page cannot have a quickmark.');
    if (typeof name !== 'string') return w.openPrompt({ label: 'Quickmark name (letters, digits, - and _)', value: '', command: 'bookmark.quick-add', arg: 'name' });
    const key = quickmarkName(name);
    if (!key) return w.showNotice('A quickmark name is 1 to 32 letters, digits, "-" or "_".');
    w.closePrompt();
    const old = s.quickmarks.get(key);
    if (old && old.url !== url && !await confirm(w, `Replace the quickmark "${key}"?`, `It opens ${displayUrl(old.url).slice(0, 300)}.`, 'Replace')) return;
    s.quickmarks.set(key, url);
    w.showNotice(`Quickmark "${key}" added. Open Quickmark with that name returns here.`);
  });
  on('bookmark.quick-open', (w, { name, id }) => {
    if (name === undefined && id === undefined) {
      if (s.quickmarks.list().length === 0) return w.showNotice('There are no quickmarks yet. Choose Add Quickmark on a page.');
      return w.openPrompt({ label: 'Open quickmark', value: '', command: 'bookmark.quick-open', arg: 'name' });
    }
    const q = quickArg(name, id);
    if (!q) return w.showNotice(`There is no quickmark named "${String(name ?? '').slice(0, 40)}".`);
    w.closePrompt();
    w.setOverlay(undefined);
    w.navigate(q.url, 'user-command');
  });
  on('bookmark.quick-delete', (w, { name, id }) => {
    if (name === undefined && id === undefined) return w.setOverlay('quickmarks');
    if (w.isPrivate) return w.showNotice(PRIVATE);
    const q = quickArg(name, id);
    if (!q || !s.quickmarks.remove(q.name)) return w.showNotice('There is no such quickmark.');
    w.showNotice(`Quickmark "${q.name}" deleted.`);
  });

  // ---- Speed Dial ----
  on('bookmark.add-to-speed-dial', (w, { id }) => {
    if (w.isPrivate) return w.showNotice(PRIVATE);
    const b = s.bookmarks;
    let target = typeof id === 'number' ? id : undefined;
    if (target === undefined) {
      const wc = page(w);
      const url = wc?.getURL() ?? '';
      target = b.search('', 100_000).find((e) => e.url === url)?.id;
      if (target === undefined) {
        if (!wc || !b.add(url, wc.getTitle(), Date.now())) return w.showNotice('This page cannot be bookmarked, so it cannot be a Speed Dial tile.');
        target = b.search('', 100_000).find((e) => e.url === url)?.id;
      }
    }
    const node = target === undefined ? undefined : b.node(target);
    if (target === undefined || !node) throw new Error('no such bookmark');
    b.setDial(target, !node.dial);
    w.showNotice(node.dial ? `"${node.title.slice(0, 60)}" is no longer on the Speed Dial.` : `"${node.title.slice(0, 60)}" is on the Speed Dial (anne://pages/speed-dial).`);
  });
  on('bookmark.speed-dial-edit', (w, { color, id }) => {
    if (id === 0) return w.openPrompt({ label: 'Speed Dial background colour (#rrggbb, or empty for none)', value: s.settings.get().speedDialColor, command: 'bookmark.speed-dial-edit', arg: 'color' });
    if (color === undefined) return w.setOverlay('speeddial');
    if (w.isPrivate) return w.showNotice(PRIVATE);
    const c = String(color).trim().toLowerCase();
    if (!isDialColor(c)) return w.showNotice('The background is a colour written as #rrggbb (for example #204060), or empty for none.');
    w.closePrompt();
    s.settings.update({ speedDialColor: c });
    w.showNotice(c ? `Speed Dial background set to ${c}.` : 'Speed Dial background removed.');
  });

  // ---- reloading ----
  on('nav.scheduled-reload', (w, { seconds, text }) => {
    const wc = page(w);
    if (!wc) return;
    if (seconds === undefined && text === undefined) return w.openPrompt({ label: 'Reload this page every (for example 30s, 5m, 1h)', value: '5m', command: 'nav.scheduled-reload', arg: 'text' });
    const n = reloadSeconds(seconds ?? text);
    if (n === undefined) return w.showNotice('Choose an interval from 5 seconds to 24 hours, such as 30s, 5m or 1h.');
    const url = wc.getURL();
    if (!url || /^(about|anne):/i.test(url)) return w.showNotice('This page cannot be reloaded on a schedule.');
    w.closePrompt();
    stopReload(wc);
    const timer = setInterval(() => {
      if (wc.isDestroyed() || wc.getURL() !== url) { stopReload(wc); return; }
      wc.reload();
    }, n * 1000);
    reloads.set(wc, { url, seconds: n, timer });
    if (!watched.has(wc)) {
      watched.add(wc);
      // Leaving the page ends the schedule; a reload (same address) keeps it.
      wc.on('did-start-navigation', (d) => { const r = reloads.get(wc); if (r && d.isMainFrame && !d.isSameDocument && d.url !== r.url) stopReload(wc); });
      wc.once('destroyed', () => stopReload(wc));
    }
    w.showNotice(`This page reloads every ${durationText(n)} until the tab leaves it. Stop Scheduled Reload ends it.`);
  });
  on('nav.stop-scheduled-reload', (w) => {
    const wc = page(w);
    w.showNotice(wc && stopReload(wc) ? 'Scheduled reload stopped.' : 'This tab has no scheduled reload.');
  });

  // ---- tools ----
  on('tools.take-screenshot', async (w, { full }) => {
    const wc = page(w);
    if (!wc || wc.isCrashed()) return;
    const here = wc.getURL();
    let png: Buffer | undefined;
    let note = '';
    if (full === true) {
      try { png = await fullPage(wc); } catch { note = ' The whole page could not be captured, so only the visible part was.'; }
    }
    png ??= (await wc.capturePage()).toPNG();
    if (wc.getURL() !== here) return w.showNotice('The page changed before it was captured. Try again.');
    const { canceled, filePath } = await dialog.showSaveDialog(w.win, {
      defaultPath: `${sanitizeFilename(wc.getTitle() || 'screenshot', 'screenshot')}.png`, filters: [{ name: 'PNG image', extensions: ['png'] }],
    });
    if (canceled || !filePath) return;
    await writeFile(filePath, png);
    w.showNotice(`Screenshot saved: ${sanitizeFilename(basename(filePath))}.${note}`);
  });

  on('tools.task-manager', async (w, { id }) => {
    if (typeof id !== 'number') return w.setOverlay('tasks');
    const tab = taskTabs(w, s.windows()).find((t) => t.contents.id === id);
    if (!tab) return w.showNotice('That tab is no longer open.');
    const pid = tab.contents.getOSProcessId();
    const sharing = taskTabs(w, s.windows()).filter((t) => t.contents.getOSProcessId() === pid).length;
    if (!await confirm(w, `End the process of "${tab.title.slice(0, 80)}"?`,
      `${sharing > 1 ? `${plural(sharing, 'tab')} share this process and all of them stop. ` : ''}Unsaved work in the page is lost. Reload the tab to start it again.`, 'End Process', 'warning')) return;
    if (!tab.contents.isDestroyed() && tab.contents.getOSProcessId() === pid) tab.contents.forcefullyCrashRenderer();
    s.listsChanged();
  });

  on('tools.user-agent', (w, { agent }) => {
    const wc = page(w);
    if (!wc) return;
    if (agent === undefined) {
      const now = agents.get(wc) ?? 'default';
      const items: MenuItemConstructorOptions[] = Object.entries(USER_AGENTS).map(([key, a]) => ({
        label: a.label, type: 'radio', checked: key === now, click: () => w.runCommand('tools.user-agent', { agent: key }),
      }));
      Menu.buildFromTemplate(items).popup({ window: w.win as unknown as Electron.BrowserWindow });
      return;
    }
    if (!isUserAgentId(agent)) return w.showNotice('That is not one of the browsers this tab can identify as.');
    const engine = wc.session.getUserAgent();
    wc.setUserAgent(userAgentString(agent, Number((process.versions.chrome ?? '').split('.')[0]), engine));
    if (agent === 'default') agents.delete(wc); else agents.set(wc, agent);
    if (/^https?:/i.test(wc.getURL())) wc.reload();
    w.showNotice(agent === 'default' ? 'This tab identifies itself as usual again.'
      : `This tab now identifies itself as ${USER_AGENTS[agent].label} until it closes. Sites can still tell the engine is Chromium from other signs.`);
  });

  on('tools.work-offline', (w) => {
    netState.offline = !netState.offline;
    for (const ses of webSessions(s.windows())) applyOffline(ses);
    w.showNotice(netState.offline ? 'Working offline: pages cannot use the network until you turn this off or close the browser.' : 'Working online again.');
  });

  on('tools.quick-preferences', (w) => {
    const host = siteOf(page(w)?.getURL());
    const display = s.settings.get().display;
    const sw = (label: string, which: Switch): MenuItemConstructorOptions => {
      const allowed = host !== undefined && s.site.allows(which, host);
      return {
        label, type: 'checkbox', checked: allowed, enabled: host !== undefined && !w.isPrivate,
        click: () => w.runCommand('privacy.site-preferences', { setting: which, value: allowed ? 'block' : 'allow' }),
      };
    };
    // Every item runs an existing command; this menu holds no settings of its own.
    const items: MenuItemConstructorOptions[] = [
      { label: host ? `Settings for ${host}` : 'This page is not a web site', enabled: false },
      sw('Allow scripts', 'javascript'),
      sw('Allow pop-ups', 'popups'),
      sw('Send referrer to other sites', 'referrer'),
      { type: 'separator' },
      { label: 'Delay images on every site', type: 'checkbox', checked: display.delayImages, enabled: !w.isPrivate, click: () => w.runCommand('view.delay-images') },
      { label: 'Load images on this page', click: () => w.runCommand('view.load-images') },
      { type: 'separator' },
      { label: 'More site settings…', click: () => w.runCommand('privacy.site-preferences') },
    ];
    Menu.buildFromTemplate(items).popup({ window: w.win as unknown as Electron.BrowserWindow });
  });

  on('tools.view-cache', async (w) => {
    const ses = session.fromPartition(w.partition);
    const bytes = await ses.getCacheSize();
    const size = bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
    const clear = await confirm(w, `The cache holds ${size}.`,
      'The engine does not let a browser list what is in its cache, so the entries cannot be shown or opened one by one.\n\n'
      + `Clear Cache removes every cached page and file${w.isPrivate ? ' of this private window' : ''}. Cookies, history and saved data are kept.`, 'Clear Cache');
    if (!clear) return;
    await ses.clearCache();
    w.showNotice('Cache cleared.');
  });

  // ---- reports ----
  const report = async (w: BrowserWindow, kind: 'broken' | 'deceptive') => {
    const r = reportFor(kind, page(w)?.getURL() ?? '');
    if (!r) return w.showNotice('Only web pages (http and https) can be reported.');
    const where = kind === 'broken' ? "the project's issue form on github.com" : "Google Safe Browsing's report form";
    const ok = await confirm(w, kind === 'broken' ? 'Report this page as broken?' : 'Report this site as deceptive?',
      `A new tab opens ${where}, with this filled in:\n\n${r.sent}\n\nNothing is sent until you submit the form yourself.`, 'Open Form');
    if (ok) w.newTab(r.form, 'user-command');
  };
  on('help.report-broken-site', (w) => report(w, 'broken'));
  on('privacy.report-deceptive-site', (w) => report(w, 'deceptive'));

  on('page.search-image', async (w, { url }) => {
    if (url === undefined) return w.showNotice('Right-click an image and choose Search for Image.');
    const image = webAddress(url);
    if (!image) return w.showNotice('Only images with a web address can be searched for. Images inside the page (data: or blob:) are not uploaded.');
    const current = engineOf(s.settings.get().searchTemplate);
    const engines = current && IMAGE_SEARCH_ENGINES.includes(current) ? [current] : IMAGE_SEARCH_ENGINES;
    const label = (e: string) => SEARCH_ENGINES[e]?.label ?? e;
    const { response } = await dialog.showMessageBox(w.win, {
      type: 'question', buttons: ['Cancel', ...engines.map((e) => `Search with ${label(e)}`)], defaultId: 0, cancelId: 0, noLink: true,
      message: engines.length === 1 ? `Search ${label(engines[0]!)} for this image?` : `${current ? label(current) : 'Your search engine'} cannot search by image. Search another engine?`,
      detail: `The image's address is sent to the search engine:\n${image.href.slice(0, 300)}\n\nOnly the address goes; the image is not uploaded, and nothing else from the page is sent.`
        + `${w.isPrivate ? '\n\nThis is a private window: the search engine learns the address of an image you saw privately.' : ''}`,
    });
    const engine = engines[response - 1];
    const target = engine ? imageSearchUrl(engine, image.href) : undefined;
    if (target) w.newTab(target, 'user-command');
  });
}

/** Tabs the task manager may show and end, for this window: its own, and every normal window's when it is normal itself. */
function taskTabs(w: BrowserWindow, all: BrowserWindow[]) {
  const shown = [w, ...all.filter((x) => x !== w && !x.isPrivate && !w.isPrivate && !x.win.isDestroyed())];
  return shown.flatMap((x) => x.loadedTabs().map((t) => ({ ...t, here: x === w })));
}

/** The task manager's rows: each tab with its process's memory and processor use, then the browser's own processes. */
export function taskList(w: BrowserWindow, all: BrowserWindow[], query: string): ListItem[] {
  const metrics = new Map(app.getAppMetrics().map((m) => [m.pid, m]));
  const mb = (kb: number) => `${(kb / 1024).toFixed(1)} MB`;
  const words = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const rows: ListItem[] = taskTabs(w, all).map((t) => {
    const pid = t.contents.getOSProcessId();
    const m = metrics.get(pid);
    const detail = [t.here ? 'This window' : 'Another window', m ? `Memory ${mb(m.memory.workingSetSize)}` : '', m ? `CPU ${m.cpu.percentCPUUsage.toFixed(1)}%` : '', `Process ${pid}`]
      .filter(Boolean).join(' · ');
    return { id: t.contents.id, title: t.title.slice(0, 200), url: t.url.slice(0, 500), detail, remove: 'tools.task-manager' };
  });
  const own = app.getAppMetrics().filter((m) => m.type === 'Browser' || m.type === 'GPU' || m.type === 'Utility');
  own.forEach((m, i) => rows.push({ id: -1 - i, title: m.type === 'Browser' ? 'Browser (main process)' : `${m.type}${m.serviceName ? `: ${m.serviceName}` : ''}`.slice(0, 200), url: '',
    detail: `Memory ${mb(m.memory.workingSetSize)} · CPU ${m.cpu.percentCPUUsage.toFixed(1)}% · Process ${m.pid}` }));
  return rows.filter((r) => words.every((x) => `${r.title}\n${r.url}`.toLowerCase().includes(x))).slice(0, 500);
}

/** The whole page as a PNG, through the engine's own screenshot command. Bounded to 16384 pixels each way. */
async function fullPage(wc: WebContents): Promise<Buffer> {
  const dbg = wc.debugger;
  if (dbg.isAttached()) throw new Error('the page is being inspected');
  dbg.attach('1.3');
  try {
    const m = await dbg.sendCommand('Page.getLayoutMetrics') as { cssContentSize?: { width: number; height: number } };
    const width = Math.min(16384, Math.ceil(m.cssContentSize?.width ?? 0));
    const height = Math.min(16384, Math.ceil(m.cssContentSize?.height ?? 0));
    if (!(width > 0 && height > 0)) throw new Error('no page size');
    const shot = await dbg.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } }) as { data?: string };
    if (typeof shot.data !== 'string') throw new Error('no image');
    return Buffer.from(shot.data, 'base64');
  } finally {
    if (dbg.isAttached()) dbg.detach();
  }
}

/** The list panels this module owns. */
export const EXTRA_LISTS = ['sessions', 'quickmarks', 'speeddial', 'tasks'] as const satisfies readonly ListKind[];
export type ExtraList = (typeof EXTRA_LISTS)[number];
export const isExtraList = (k: ListKind): k is ExtraList => (EXTRA_LISTS as readonly string[]).includes(k);

export function extraList(kind: ExtraList, w: BrowserWindow, s: Pick<ExtraServices, 'sessions' | 'quickmarks' | 'bookmarks' | 'settings' | 'windows'>, query: string): ListItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const match = (r: ListItem) => words.every((x) => `${r.title}\n${r.url}\n${r.detail}`.toLowerCase().includes(x));
  if (kind === 'tasks') return taskList(w, s.windows(), query);
  if (kind === 'sessions') {
    return s.sessions.list().map((x): ListItem => {
      const tabs = x.session.windows.reduce((n, y) => n + y.tabs.length, 0);
      return {
        id: x.id, title: x.name, url: x.session.windows[0]?.tabs.slice(0, 3).map((t) => displayUrl(t.url)).join('  ').slice(0, 500) ?? '',
        detail: `${plural(x.session.windows.length, 'window')}, ${plural(tabs, 'tab')}${x.time ? ` · saved ${new Date(x.time).toLocaleString()}` : ''}`,
        open: 'history.load-session', ...(!w.isPrivate && { remove: 'history.delete-session' }),
      };
    }).filter(match);
  }
  if (kind === 'quickmarks') {
    return s.quickmarks.list().map((q, i): ListItem => ({
      id: i + 1, title: q.name, url: displayUrl(q.url).slice(0, 500), detail: 'Quickmark', open: 'bookmark.quick-open', ...(!w.isPrivate && { remove: 'bookmark.quick-delete' }),
    })).filter(match);
  }
  const colour = s.settings.get().speedDialColor;
  const rows: ListItem[] = [{ id: 0, title: `Background colour: ${colour || 'none'}`, url: '', detail: 'Choose to change it', open: 'bookmark.speed-dial-edit' }];
  for (const n of s.bookmarks.dialNodes()) {
    rows.push(n.kind === 'folder'
      ? { id: n.id, title: `▸ ${n.title}`, url: '', detail: 'Folder tile', open: 'bookmark.show', ...(!w.isPrivate && { remove: 'bookmark.add-to-speed-dial' }) }
      : { id: n.id, title: n.title, url: displayUrl(n.url ?? '').slice(0, 500), detail: 'Bookmark tile', open: 'bookmark.open', ...(!w.isPrivate && { remove: 'bookmark.add-to-speed-dial' }) });
  }
  return rows.filter((r) => r.id === 0 || match(r));
}

/** What the internal Speed Dial page shows: the tiles, or a folder's bookmarks and folders as tiles. */
export function speedDialData(b: BookmarkStore, settings: SettingsStore, folder: number | undefined) {
  const background = settings.get().speedDialColor;
  const tile = (n: { id: number; kind: string; title: string; url?: string }) =>
    n.kind === 'folder' ? { title: n.title, folder: n.id, count: b.list(n.id).filter((c) => c.kind !== 'separator').length } : { title: n.title, url: n.url ?? '' };
  if (folder === undefined) return { tiles: b.dialNodes().map(tile), background };
  if (!b.isFolder(folder)) return undefined;
  return { tiles: b.list(folder).filter((n) => n.kind !== 'separator').slice(0, 200).map(tile), background, folder: { title: b.node(folder)?.title ?? 'Folder' } };
}
