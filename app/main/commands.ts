import { createHash } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { bookmarksToHtml } from '../core/data/bookmarks-html.ts';
import { MAX_IMPORT_BYTES, parseBookmarksHtml } from '../core/data/bookmarks-import.ts';
import { app, clipboard, dialog, shell, webContents } from 'electron';
import { type BarName, DEFAULT_HOME_PAGE, DEFAULT_SETTINGS, isValidHomePage, isValidProxyServer, isValidWebPanel, SEARCH_ENGINES, type SettingsStore, SIDEBAR_POSITIONS, type SidebarPosition } from '../core/data/settings.ts';
import type { NoteStore, ReadingList } from '../core/data/sidebar-stores.ts';
import { isSidebarPanel } from '../core/ipc.ts';
import { DEFAULT_TOOLBAR, parseToolbarOrder, TEXT_SIZE_LABELS, TEXT_SIZES, type TextSize } from '../core/toolbar.ts';
import { troubleshootingInfo } from '../core/pages.ts';
import { type SiteSettings, siteOf, type Switch, SWITCHES } from '../core/security/site-settings.ts';
import type { UrlStore } from '../core/data/url-store.ts';
import type { ReportShelf } from '../core/content.ts';
import { cleanUsername, type CredentialStore, loginOrigin } from '../core/data/credential-store.ts';
import { canonicalEncoding, detectEncoding, ENCODING_CHOICES, MAX_DETECT_BYTES } from '../core/encoding.ts';
import { CONTACT_FIELDS, fillContact, fillLogin, planContact, readLogin } from './forms.ts';
import { type ReaderShelf, readerSourceUrl, validateReaderDoc } from '../core/reader.ts';
import { encodingOverrides } from './security.ts';
import { extractReaderText, writePrintPreview } from './reader.ts';
import { BAR_ROOT, type BookmarkStore, MENU_ROOT, type SortKey } from '../core/data/bookmark-store.ts';
import type { CommandRegistry } from '../core/registry.ts';
import { sanitizeFilename } from '../core/security/downloads.ts';
import { decideNavigation, displayUrl, PAGES_ORIGIN, searchUrl } from '../core/security/url-policy.ts';
import type { Downloads } from './downloads.ts';
import { registerContent, setZoom, stepZoom } from './content.ts';
import { registerKeyNav } from './keynav.ts';
import { registerTabs } from './tabs.ts';
import type { SavedWindow } from '../core/data/session.ts';
import type { BrowserWindow } from './window.ts';

export interface Services {
  settings: SettingsStore;
  site: SiteSettings;
  certificateInfo(w: BrowserWindow): Promise<void>;
  removeSiteCookies(w: BrowserWindow, row: number): Promise<void>;
  logins: CredentialStore;
  readerShelf: ReaderShelf;
  /** Lists of links and headers waiting to be shown in an internal page. */
  reports: ReportShelf;
  /** Folder (inside the profile) that print previews are written to. */
  previewDir(): string;
  /** Show the window's menus as one menu, at its top-left corner or at a point in the window. */
  showMenuBar(w: BrowserWindow, at?: { x: number; y: number }): void;
  /** Accept a word as spelled correctly until the browser closes. */
  ignoreWord(w: BrowserWindow, word: string): Promise<'ignored' | 'known' | 'unavailable'>;
  /** Interface languages there are translations for. */
  languages(): { code: string; name: string }[];
  bookmarks: BookmarkStore;
  history: UrlStore;
  downloads: Downloads;
  readingList: ReadingList;
  notes: NoteStore;
  newWindow(options?: { isPrivate?: boolean; url?: string; urls?: string[]; saved?: SavedWindow }): void;
  /** Every open window. */
  windows(): BrowserWindow[];
  /** Reopen the most recently closed normal window; false if there is none. */
  reopenWindow(): boolean;
  restart(): void;
  /** Reopen the previous run's windows; returns how many. Works once per run. */
  restoreSession(): number;
  /** Versions and platform, for bug reports. */
  troubleshooting(): Record<string, string>;
  layoutIds(): string[];
  keymapIds(): string[];
  clearData(w: BrowserWindow): Promise<void>;
  pageInfo(w: BrowserWindow): Promise<void>;
}

/** True if page content at `from` may open this address: exactly the policy a link click gets. */
function decideAllowed(url: string, from: string | undefined): boolean {
  return decideNavigation({ url, initiator: 'web-content', ...(from !== undefined && { from }) }).action === 'allow';
}

/** Downloads may only be started for web addresses: never local files or internal pages. */
function downloadable(url: unknown): string {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || !URL.canParse(url)) throw new Error('only web addresses can be saved');
  return url;
}

/** A password put on the clipboard by Copy Password: only its hash is kept, until it is cleared. */
let copiedPassword: { mark: string; timer: NodeJS.Timeout } | undefined;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
async function clipboardHoldsPassword(): Promise<boolean> {
  if (!copiedPassword) return false;
  const now = await Promise.resolve(clipboard.readText()).catch(() => '');
  return sha256(now) === copiedPassword.mark;
}
/** Clear a copied password from the clipboard now, if it is still there. Also called when the browser quits. */
export async function clearCopiedPassword(): Promise<void> {
  const pending = copiedPassword;
  if (!pending) return;
  clearTimeout(pending.timer);
  if (await clipboardHoldsPassword()) clipboard.clear();
  if (copiedPassword === pending) copiedPassword = undefined;
}
export const hasCopiedPassword = (): boolean => copiedPassword !== undefined;

/** Handlers for the shell commands. Each receives the window it was invoked in. */
export function registerHandlers(registry: CommandRegistry<BrowserWindow>, s: Services): void {
  const on = registry.register.bind(registry);
  // Keyboard browsing: hints, link walk, marks, scrolling, page-structure navigation.
  registerKeyNav(registry);
  // Tabs and windows: pins, groups, stacks, split view, vertical tabs, window arrangement.
  registerTabs(registry, { settings: s.settings, windows: () => s.windows(), newWindow: (o) => s.newWindow(o), clipboardHoldsPassword });
  /** The view that has focus in this window: the UI or the active tab. */
  const focused = (w: BrowserWindow) => {
    const f = webContents.getFocusedWebContents();
    return f && (w.isUiContents(f) || w.isWebPanel(f)) ? f : w.activeContents;
  };
  // Page content and drawing: media, images, frames, forms, links, headers, display switches.
  registerContent(registry, { settings: s.settings, reports: s.reports });
  /** Zoom steps; with Zoom Text Only on in the tab, they scale its text instead (content.ts). */
  const zoom = (w: BrowserWindow, direction: 1 | -1) => stepZoom(w, direction);
  const remember = (w: BrowserWindow, patch: Parameters<SettingsStore['update']>[0]) => {
    // Private windows never write to the profile.
    if (!w.isPrivate) s.settings.update(patch);
  };

  // ---- app ----
  on('app.new-window', () => s.newWindow());
  on('app.new-private-window', () => s.newWindow({ isPrivate: true }));
  on('app.quit', () => app.quit());
  on('app.command-palette', (w) => w.toggleOverlay('palette'));

  // ---- file ----
  on('file.open-location', (w) => w.focusAddressBar());
  on('file.open-file', async (w) => {
    const { filePaths } = await dialog.showOpenDialog(w.win, { properties: ['openFile'] });
    // The user picked this file in a system dialog: that is the authorization.
    if (filePaths[0]) w.navigate(pathToFileURL(filePaths[0]).href, 'user-command');
  });
  on('file.save-page-as', async (w) => {
    const wc = w.activeContents;
    if (!wc) return;
    // Only real documents can be saved; a blank or failed tab would never finish saving.
    if (!/^(https?|file|gopher):/.test(wc.getURL()) || wc.isCrashed()) throw new Error('this page cannot be saved');
    const { canceled, filePath } = await dialog.showSaveDialog(w.win, {
      defaultPath: `${sanitizeFilename(wc.getTitle() || 'page', 'page')}.html`,
      filters: [
        { name: 'Web page, complete', extensions: ['html', 'htm'] },
        { name: 'Web archive, single file', extensions: ['mhtml'] },
      ],
    });
    if (canceled || !filePath) return;
    await wc.savePage(filePath, /\.mhtml$/i.test(filePath) ? 'MHTML' : 'HTMLComplete');
    w.showNotice(`Saved ${sanitizeFilename(filePath)}.`);
  });
  on('file.save-link', (w, { url }) => w.activeContents?.downloadURL(downloadable(url)));
  on('file.save-image', (w, { url }) => w.activeContents?.downloadURL(downloadable(url)));
  on('file.print', (w) => w.activeContents?.print());
  on('file.print-preview', async (w) => {
    const wc = w.activeContents;
    if (!wc) return;
    // A preview is a file on disk, which a private window never leaves behind.
    if (w.isPrivate) return w.showNotice('Print Preview is not available in a private window, because it writes the page to a file. Print works.');
    // Rendered to a PDF and handed to the system's PDF viewer: the browser itself keeps plugins off.
    const file = await writePrintPreview(wc, s.previewDir());
    const problem = await shell.openPath(file);
    if (problem) return w.showNotice(`The preview was written to ${file}, but no PDF viewer opened it.`);
    w.showNotice('The print preview opened in your PDF viewer. The preview file is deleted when the browser closes.');
  });
  on('input.focus-menubar', (w) => s.showMenuBar(w));
  on('edit.spelling-ignore', async (w, { text }) => {
    const word = String(text).trim();
    if (!word || word.length > 100 || /\s/.test(word)) throw new Error('not a single word');
    const r = await s.ignoreWord(w, word);
    w.showNotice(r === 'ignored' ? `"${word}" is accepted until the browser is closed.` : r === 'known' ? `"${word}" is already in the dictionary.` : 'Words cannot be ignored in a private window.');
  });
  on('view.reader-mode', async (w) => {
    const wc = w.activeContents;
    if (!wc) return;
    const here = wc.getURL();
    if (here.startsWith(`${PAGES_ORIGIN}/reader?`)) {
      // Already in Reader View: go back to the page it was made from.
      if (wc.navigationHistory.canGoBack()) return wc.navigationHistory.goBack();
      const original = readerSourceUrl(new URL(here).searchParams.get('url'));
      return original ? w.navigate(original, 'user-command') : undefined;
    }
    // The page's text comes back as plain data and is checked before anything is shown.
    const doc = validateReaderDoc(await extractReaderText(wc), here);
    if (wc.getURL() !== here) return;
    if (!doc) return w.showNotice('Reader View found no article text on this page.');
    w.navigate(`${PAGES_ORIGIN}/reader?id=${s.readerShelf.add(doc, w.isPrivate ? w.partition : '')}&url=${encodeURIComponent(doc.url)}`, 'internal');
  });

  // ---- edit ----
  on('edit.undo', (w) => focused(w)?.undo());
  on('edit.redo', (w) => focused(w)?.redo());
  on('edit.cut', (w) => focused(w)?.cut());
  on('edit.copy', (w) => focused(w)?.copy());
  // A password copied from Saved Passwords may be pasted into pages, not into the browser's own
  // interface: that is a web page too, and must not be able to collect the password by asking for a paste.
  const pasteInto = async (w: BrowserWindow, paste: (wc: Electron.WebContents) => void) => {
    const wc = focused(w);
    if (!wc) return;
    if (w.isUiContents(wc) && await clipboardHoldsPassword()) return w.showNotice('The clipboard holds a copied password. It can be pasted into a page, not into the address bar.');
    paste(wc);
  };
  on('edit.paste', (w) => pasteInto(w, (wc) => wc.paste()));
  on('edit.select-all', (w) => focused(w)?.selectAll());
  on('edit.find', (w) => w.openFind());
  on('edit.find-next', (w, { text }) => w.find(typeof text === 'string' ? text : undefined, true));
  on('edit.find-previous', (w, { text }) => w.find(typeof text === 'string' ? text : undefined, false));
  on('edit.find-close', (w) => w.closeFind());
  on('edit.copy-link', (_w, { url }) => clipboard.writeText(String(url)));
  on('edit.copy-image', (w, { x, y }) => w.activeContents?.copyImageAt(Math.round(Number(x)), Math.round(Number(y))));
  on('edit.replace-misspelling', (w, { text }) => { if (text) focused(w)?.replaceMisspelling(String(text)); });

  // ---- view ----
  on('view.zoom-in', (w) => zoom(w, 1));
  on('view.zoom-out', (w) => zoom(w, -1));
  on('view.zoom-reset', (w) => setZoom(w, 1));
  on('view.full-screen', (w) => w.win.setFullScreen(!w.win.isFullScreen()));
  on('view.page-source', (w) => {
    const url = w.activeContents?.getURL();
    if (url) w.newTab(`view-source:${url}`, 'user-command');
  });
  on('view.menu-layout', (w, { layout }) => {
    if (!s.layoutIds().includes(String(layout))) throw new Error(`unknown layout ${String(layout)}`);
    w.setLayout(String(layout));
    remember(w, { layout: String(layout) });
  });
  on('view.keymap', (w, { keymap }) => {
    if (!s.keymapIds().includes(String(keymap))) throw new Error(`unknown keymap ${String(keymap)}`);
    w.setKeymap(String(keymap));
    remember(w, { keymap: String(keymap) });
  });

  // ---- nav ----
  on('nav.back', (w) => w.activeContents?.navigationHistory.goBack());
  on('nav.forward', (w) => w.activeContents?.navigationHistory.goForward());
  on('nav.reload', (w) => w.activeContents?.reload());
  on('nav.reload-hard', (w) => w.activeContents?.reloadIgnoringCache());
  on('nav.stop', (w) => w.activeContents?.stop());
  on('nav.home', (w) => w.navigate(s.settings.get().homePage, 'internal'));
  on('nav.go', (w, { text }) => w.go(String(text)));
  on('nav.set-home-page', (w) => {
    const url = displayUrl(w.activeContents?.getURL() ?? '');
    if (!isValidHomePage(url)) throw new Error('this page cannot be a home page');
    if (w.isPrivate) return w.showNotice('Settings cannot be changed from a private window.');
    s.settings.update({ homePage: url });
    w.showNotice('Home page set to this page.');
  });

  // ---- tab ----
  on('tab.new', (w) => { w.newTab(); w.focusAddressBar(); });
  on('tab.close', (w, { index }) => (typeof index === 'number' ? w.closeTab(Math.trunc(index) - 1) : w.closeTab()));
  on('tab.next', (w) => w.cycle(1));
  on('tab.previous', (w) => w.cycle(-1));
  on('tab.select', (w, { index, id }) => {
    if (typeof id === 'number') return w.selectById(id);
    if (typeof index === 'number') return w.selectIndex(Math.trunc(index) - 1);
    w.setOverlay('tabs');
  });
  on('tab.search', (w) => w.setOverlay('tabs'));
  on('tools.preferences', (w) => w.setOverlay('settings'));
  on('tools.search-engines', (w) => w.setOverlay('settings'));
  on('view.start-page', (w) => w.navigate(DEFAULT_HOME_PAGE, 'internal'));
  on('tab.duplicate', (w) => {
    const url = w.activeContents?.getURL();
    if (url) w.newTab(url, 'user-command');
  });
  on('tab.reopen-closed', (w) => w.reopenClosed());
  // Link and image addresses come from the page, so they are opened with the page's (lower) authority.
  on('tab.open-link', (w, { url }) => w.newTab(String(url), 'web-content', w.activeContents?.getURL()));
  on('tab.open-image', (w, { url }) => w.newTab(String(url), 'web-content', w.activeContents?.getURL()));

  // ---- bookmarks ----
  on('bookmark.toggle', (w) => {
    const wc = w.activeContents;
    if (!wc) return;
    const url = wc.getURL();
    if (s.bookmarks.removeUrl(url)) return w.showNotice('Bookmark removed.');
    if (!s.bookmarks.add(url, wc.getTitle(), Date.now())) throw new Error('this page cannot be bookmarked');
    w.showNotice('Page bookmarked.');
  });
  on('bookmark.show', (w, { id }) => (typeof id === 'number' ? w.showBookmarks(id) : w.toggleOverlay('bookmarks')));
  on('bookmark.open', (w, { id }) => {
    const entry = s.bookmarks.get(Number(id));
    if (!entry) throw new Error('no such bookmark');
    w.setOverlay(undefined);
    w.navigate(entry.url, 'user-command');
  });
  on('bookmark.remove', (_w, { id }) => { s.bookmarks.remove(Number(id)); });

  // ---- history ----
  on('history.show', (w) => w.toggleOverlay('history'));
  on('history.open', (w, { id }) => {
    const entry = s.history.get(Number(id));
    if (!entry) throw new Error('no such history entry');
    w.setOverlay(undefined);
    w.navigate(entry.url, 'user-command');
  });
  on('history.remove', (_w, { id }) => { s.history.remove(Number(id)); });

  // ---- page ----
  on('page.info', (w) => s.pageInfo(w));
  on('page.search-selection', (w, { text }) => {
    const query = String(text).trim();
    if (query) w.newTab(searchUrl(s.settings.get().searchTemplate, query), 'user-command');
  });

  // ---- tools ----
  on('tools.dev-tools', (w) => w.activeContents?.openDevTools({ mode: 'detach' }));
  on('tools.inspect-element', (w, { x, y }) => w.activeContents?.inspectElement(Math.round(Number(x)), Math.round(Number(y))));
  on('tools.downloads', (w) => w.toggleOverlay('downloads'));
  on('tools.download-open', (w, { id }) => s.downloads.open(Number(id), w.win));
  on('tools.download-show', (_w, { id }) => s.downloads.show(Number(id)));
  on('tools.download-dismiss', (_w, { id }) => s.downloads.dismiss(Number(id)));
  on('tools.downloads-clear', () => s.downloads.clearFinished());
  on('tools.search-engine', (w, { engine }) => {
    const choice = Object.hasOwn(SEARCH_ENGINES, String(engine)) ? SEARCH_ENGINES[String(engine)] : undefined;
    if (!choice) throw new Error(`unknown search engine ${String(engine)}`);
    if (w.isPrivate) return w.showNotice('Settings cannot be changed from a private window.');
    s.settings.update({ searchTemplate: choice.template });
    w.showNotice(`Searches now use ${choice.label}.`);
  });
  on('input.modal-mode', (w) => w.setModal(!w.modal));

  // ---- privacy ----
  on('privacy.clear-data', (w) => s.clearData(w));

  // ---- help ----
  on('help.menu-archaeology', (w) => w.newTab(`${PAGES_ORIGIN}/archaeology`, 'internal'));
  on('help.about', (w) => w.newTab(`${PAGES_ORIGIN}/about`, 'internal'));

  // ---- windows (Phase 3) ----
  const others = (w: BrowserWindow) => s.windows().filter((x) => x !== w);
  on('app.close-window', (w) => w.win.close());
  on('app.minimize-window', (w) => w.win.minimize());
  on('app.maximize-window', (w) => (w.win.isMaximized() ? w.win.unmaximize() : w.win.maximize()));
  on('app.hide', (w) => (process.platform === 'darwin' ? app.hide() : w.win.minimize()));
  on('app.duplicate-window', (w) => {
    const urls = w.tabUrls();
    s.newWindow({ isPrivate: w.isPrivate, ...(urls.length && { urls }) });
  });
  on('app.close-other-windows', (w) => { for (const x of others(w)) x.win.close(); });
  on('app.close-all-windows', () => { for (const x of s.windows()) x.win.close(); });
  on('app.reopen-window', (w) => { if (!s.reopenWindow()) w.showNotice('No closed window to reopen.'); });
  on('app.restart', () => s.restart());

  // ---- tabs (Phase 3) ----
  /** An address that came from the page (a link, an image, a video): opened with the page's authority. */
  const fromPage = (w: BrowserWindow, url: unknown) => {
    if (typeof url !== 'string' || !url) throw new Error('no address given');
    return { url, from: w.activeContents?.getURL() };
  };
  on('tab.move-left', (w) => w.moveActive(-1));
  on('tab.move-right', (w) => w.moveActive(1));
  on('tab.select-last', (w) => w.selectIndex(w.state().tabs.length - 1));
  on('tab.close-others', (w) => w.closeOthers());
  on('tab.close-to-end', (w) => w.closeToEnd());
  on('tab.close-all', (w) => w.closeAll());
  on('tab.new-right', (w) => { w.newTab(undefined, 'internal', undefined, { afterActive: true }); w.focusAddressBar(); });
  // A private tab needs its own session; this browser keeps private browsing to private windows.
  on('tab.new-private', () => s.newWindow({ isPrivate: true }));
  on('tab.clear-closed', (w) => { w.clearClosedTabs(); w.showNotice('Recently closed tabs cleared.'); });
  on('tab.move-to-new-window', (w) => {
    const url = w.activeContents?.getURL();
    if (!url) return;
    // The page is reloaded in the new window; its back/forward history stays behind.
    s.newWindow({ isPrivate: w.isPrivate, url });
    w.closeTab();
  });
  on('tab.open-link-background', (w, { url }) => { const l = fromPage(w, url); w.newTab(l.url, 'web-content', l.from, { background: true, afterActive: true }); });
  on('tab.open-link-in-window', (w, { url }) => { const l = fromPage(w, url); if (!decideAllowed(l.url, l.from)) return w.showNotice('This address cannot be opened in a new window.'); s.newWindow({ isPrivate: w.isPrivate, url: l.url }); });
  on('tab.open-link-private-window', (w, { url }) => { const l = fromPage(w, url); if (!decideAllowed(l.url, l.from)) return w.showNotice('This address cannot be opened in a new window.'); s.newWindow({ isPrivate: true, url: l.url }); });
  on('tab.open-link-private-tab', (w, { url }) => { const l = fromPage(w, url); if (!decideAllowed(l.url, l.from)) return w.showNotice('This address cannot be opened in a new window.'); s.newWindow({ isPrivate: true, url: l.url }); });
  on('tab.open-image-in-window', (w, { url }) => { const l = fromPage(w, url); if (!decideAllowed(l.url, l.from)) return w.showNotice('This address cannot be opened in a new window.'); s.newWindow({ isPrivate: w.isPrivate, url: l.url }); });
  on('tab.open-media', (w, { url }) => { const l = fromPage(w, url); w.newTab(l.url, 'web-content', l.from); });

  // ---- clipboard and editing (Phase 3) ----
  on('edit.delete', (w) => focused(w)?.delete());
  on('edit.unselect', (w) => focused(w)?.unselect());
  on('edit.paste-match-style', (w) => pasteInto(w, (wc) => wc.pasteAndMatchStyle()));
  on('edit.paste-and-go', async (w) => {
    if (await clipboardHoldsPassword()) return w.showNotice('The clipboard holds a copied password; it was not used as an address.');
    const text = (await clipboard.readText()).trim().slice(0, 8192);
    if (!text) return w.showNotice('The clipboard holds no text.');
    w.go(text);
  });
  on('edit.copy-page-url', (w) => {
    const url = w.activeContents?.getURL();
    if (url) clipboard.writeText(displayUrl(url));
  });
  on('edit.copy-image-location', (_w, { url }) => clipboard.writeText(String(url)));
  on('edit.copy-media-url', (_w, { url }) => clipboard.writeText(String(url)));
  on('edit.copy-link-text', (_w, { text }) => clipboard.writeText(String(text)));
  on('edit.copy-plain-text', async (w) => {
    const wc = focused(w);
    if (!wc) return;
    // In an isolated world: the page cannot swap getSelection or String for its own.
    const text = await wc.executeJavaScriptInIsolatedWorld(1004, [{ code: 'String(getSelection()).slice(0, 2000000)' }], false).catch(() => '');
    if (typeof text === 'string' && text) clipboard.writeText(text);
  });
  on('edit.spell-check', (w) => {
    const ses = w.activeContents?.session;
    if (!ses) return;
    ses.setSpellCheckerEnabled(!ses.isSpellCheckerEnabled());
    w.showNotice(`Spelling is ${ses.isSpellCheckerEnabled() ? 'checked' : 'not checked'} as you type.`);
  });
  on('edit.spelling-learn', (w, { text }) => {
    const word = String(text).trim();
    if (!word || word.length > 100 || /\s/.test(word)) throw new Error('not a single word');
    w.activeContents?.session.addWordToSpellCheckerDictionary(word);
  });

  // ---- file (Phase 3) ----
  on('file.save-media', (w, { url }) => w.activeContents?.downloadURL(downloadable(url)));
  on('file.print-system', (w) => w.activeContents?.print({ silent: false }));
  on('file.page-setup', (w) => w.activeContents?.print({ silent: false }));
  on('file.send-link', async (w) => {
    const wc = w.activeContents;
    const url = wc?.getURL();
    if (!wc || !url || !/^(https?|gopher):/.test(url)) throw new Error('this page has no address to send');
    const subject = encodeURIComponent((wc.getTitle() || url).slice(0, 200));
    await shell.openExternal(`mailto:?subject=${subject}&body=${encodeURIComponent(displayUrl(url))}`);
  });

  // ---- bars (Phase 3) ----
  const toggleBar = (w: BrowserWindow, bar: BarName) => {
    if (w.isPrivate) return w.showNotice('Settings cannot be changed from a private window.');
    const { bars } = s.settings.get();
    s.settings.update({ bars: { ...bars, [bar]: !bars[bar] } });
  };
  on('view.tab-bar', (w) => toggleBar(w, 'tabs'));
  on('view.toolbar', (w) => toggleBar(w, 'toolbar'));
  on('view.address-bar', (w) => toggleBar(w, 'address'));
  on('view.toggle-bookmarks-bar', (w) => toggleBar(w, 'bookmarks'));
  on('view.status-bar', (w) => toggleBar(w, 'status'));
  on('view.menu-bar', (w) => {
    if (process.platform === 'darwin') return w.showNotice('On macOS the menu bar is part of the system and is always shown.');
    toggleBar(w, 'menu');
  });
  on('view.show-full-urls', (w) => {
    if (w.isPrivate) return w.showNotice('Settings cannot be changed from a private window.');
    s.settings.update({ fullUrls: !s.settings.get().fullUrls });
  });

  // ---- bookmarks and history (Phase 3) ----
  on('history.clear', (w) => { s.history.clear(); w.showNotice('History cleared.'); });
  on('history.search', (w) => w.setOverlay('history'));
  on('bookmark.search', (w) => w.setOverlay('bookmarks'));
  on('history.restore-session', (w) => {
    const n = s.restoreSession();
    if (n === 0) w.showNotice('There is no previous session to restore.');
  });
  on('bookmark.add-all-tabs', (w) => {
    if (w.isPrivate) return w.showNotice('Bookmarks cannot be added from a private window.');
    let added = 0;
    for (const url of w.tabUrls()) if (!s.bookmarks.has(url) && s.bookmarks.add(url, '', Date.now())) added++;
    w.showNotice(added ? `${added} tab${added === 1 ? '' : 's'} bookmarked.` : 'Every tab is already bookmarked.');
  });
  on('bookmark.link', (w, { url }) => {
    if (w.isPrivate) return w.showNotice('Bookmarks cannot be added from a private window.');
    if (typeof url !== 'string' || !s.bookmarks.add(url, '', Date.now())) throw new Error('this link cannot be bookmarked');
    w.showNotice('Link bookmarked.');
  });
  on('bookmark.export', async (w) => {
    const { canceled, filePath } = await dialog.showSaveDialog(w.win, { defaultPath: 'bookmarks.html', filters: [{ name: 'Bookmarks file', extensions: ['html', 'htm'] }] });
    if (canceled || !filePath) return;
    await writeFile(filePath, bookmarksToHtml(s.bookmarks.search('', 100_000)), 'utf8');
    w.showNotice('Bookmarks exported.');
  });

  // ---- bookmark manager (Phase 3) ----
  const folderArg = (w: BrowserWindow, v: unknown) => {
    const f = typeof v === 'number' ? v : w.bookmarkFolder;
    if (!s.bookmarks.isFolder(f)) throw new Error('not a bookmark folder');
    return f;
  };
  /** The current page's bookmark, for commands given no id. */
  const currentBookmark = (w: BrowserWindow) => {
    const url = w.activeContents?.getURL() ?? '';
    return s.bookmarks.search('', 100_000).find((e) => e.url === url)?.id;
  };
  on('bookmark.new-folder', (w, { name, parent }) => {
    const folder = folderArg(w, parent);
    if (typeof name !== 'string' || !name.trim()) return w.openBookmarkForm({ kind: 'folder', title: '', folder });
    s.bookmarks.newFolder(name, folder, Date.now());
    w.showBookmarks(folder);
  });
  on('bookmark.new-bookmark', (w, { name, url, parent }) => {
    const folder = folderArg(w, parent);
    if (typeof url !== 'string' || !url.trim()) {
      const page = w.activeContents;
      return w.openBookmarkForm({ kind: 'bookmark', title: page?.getTitle() ?? '', url: page ? displayUrl(page.getURL()) : '', folder });
    }
    s.bookmarks.newBookmark(typeof name === 'string' ? name : '', url.trim(), folder, Date.now());
    w.showBookmarks(folder);
  });
  on('bookmark.new-separator', (w, { parent }) => { s.bookmarks.newSeparator(folderArg(w, parent), Date.now()); });
  on('bookmark.sort', (w, { parent, by }) => {
    const key: SortKey = by === 'address' || by === 'added' ? by : 'name';
    s.bookmarks.sort(folderArg(w, parent), key);
  });
  on('bookmark.properties', (w, { id, title, url, folder }) => {
    const target = typeof id === 'number' ? id : currentBookmark(w);
    const node = target === undefined ? undefined : s.bookmarks.node(target);
    if (target === undefined || !node || node.kind === 'separator') throw new Error('no bookmark to edit');
    if (title === undefined && url === undefined && folder === undefined) {
      return w.openBookmarkForm({ kind: 'edit', id: target, title: node.title, ...(node.url !== undefined && { url: displayUrl(node.url) }), folder: s.bookmarks.parentOf(target) ?? w.bookmarkFolder });
    }
    s.bookmarks.edit(target, { ...(typeof title === 'string' && { title }), ...(typeof url === 'string' && node.kind === 'bookmark' && { url: url.trim() }) });
    if (typeof folder === 'number' && folder !== s.bookmarks.parentOf(target)) s.bookmarks.move(target, folder);
    w.closeBookmarkForm();
  });
  on('bookmark.add-to-toolbar', (w, { id }) => {
    if (typeof id === 'number') return s.bookmarks.move(id, BAR_ROOT);
    const page = w.activeContents;
    if (!page) return;
    const existing = currentBookmark(w);
    if (existing !== undefined) s.bookmarks.move(existing, BAR_ROOT);
    else if (!s.bookmarks.add(page.getURL(), page.getTitle(), Date.now(), BAR_ROOT)) throw new Error('this page cannot be bookmarked');
    w.showNotice('Added to the bookmarks bar.');
  });
  on('bookmark.open-all', async (w, { id }) => {
    const entries = s.bookmarks.bookmarksIn(folderArg(w, id));
    if (entries.length === 0) return w.showNotice('This folder has no bookmarks.');
    if (entries.length > 15) {
      const { response } = await dialog.showMessageBox(w.win, {
        type: 'question', buttons: ['Cancel', `Open ${entries.length} tabs`], defaultId: 0, cancelId: 0, noLink: true,
        message: `Open all ${entries.length} bookmarks in this folder?`,
      });
      if (response !== 1) return;
    }
    w.setOverlay(undefined);
    for (const e of entries.slice(0, 200)) w.newTab(e.url, 'user-command');
  });
  on('bookmark.mark-read', (w, { id }) => {
    const target = typeof id === 'number' ? id : currentBookmark(w);
    const node = target === undefined ? undefined : s.bookmarks.node(target);
    if (target === undefined || node?.kind !== 'bookmark') throw new Error('this page is not bookmarked');
    s.bookmarks.setRead(target, !node.read);
  });
  on('history.sort', (w, { by }) => {
    const order = ['date', 'title', 'address', 'visits'] as const;
    w.historySort = order.includes(by as never) ? (by as typeof order[number]) : order[(order.indexOf(w.historySort) + 1) % order.length]!;
    if (w.overlay !== 'history') w.setOverlay('history');
    else w.sendState();
    w.showNotice(`History sorted by ${w.historySort}.`);
  });

  // ---- import (Phase 3) ----
  on('tools.import-settings', async (w) => {
    if (w.isPrivate) return w.showNotice('Bookmarks cannot be imported from a private window.');
    const { canceled, filePaths } = await dialog.showOpenDialog(w.win, {
      title: 'Import Bookmarks', properties: ['openFile'],
      filters: [{ name: 'Bookmarks file exported by a browser', extensions: ['html', 'htm'] }],
    });
    const file = filePaths[0];
    if (canceled || !file) return;
    // The file comes from another program: bounded in size, read as text, scanned for data only, never rendered.
    if ((await stat(file)).size > MAX_IMPORT_BYTES) throw new Error('that file is too large to be a bookmarks file');
    const { nodes, truncated } = parseBookmarksHtml(await readFile(file, 'utf8'));
    if (nodes.length === 0) return w.showNotice('No bookmarks were found in that file. Export bookmarks from the other browser as an HTML file.');
    const folder = s.bookmarks.newFolder(`Imported ${new Date().toISOString().slice(0, 10)}`, MENU_ROOT, Date.now());
    const r = s.bookmarks.importInto(folder, nodes);
    if (r.bookmarks === 0) s.bookmarks.remove(folder);
    w.showNotice(`Imported ${r.bookmarks} bookmark${r.bookmarks === 1 ? '' : 's'} in ${r.folders} folder${r.folders === 1 ? '' : 's'}`
      + `${r.dropped ? `; ${r.dropped} left out (scripts and addresses a bookmark cannot hold)` : ''}${truncated ? '; the file had more than could be read' : ''}.`);
    if (r.bookmarks > 0) w.showBookmarks(folder);
  });

  // ---- privacy switches (Phase 3) ----
  /** Scripts were just turned off: remove installed service workers, which could go on answering for pages. */
  const dropWorkers = async (host?: string, pageOrigin?: string) => {
    const sessions = new Set(s.windows().flatMap((x) => (x.activeContents ? [x.activeContents.session] : [])));
    // Workers are stored per origin (scheme, host and port). The page's own origin and the standard
    // ports are cleared here; one on another port is caught when a page of it is next opened (window.ts).
    const origins = host === undefined ? [undefined] : [...new Set([pageOrigin, `https://${host}`, `http://${host}`])].filter((o) => o !== undefined);
    for (const ses of sessions) {
      for (const origin of origins) await ses.clearStorageData({ ...(origin !== undefined && { origin }), storages: ['serviceworkers', 'cachestorage'] });
    }
  };
  const toggleSwitch = (w: BrowserWindow, sw: Switch, on: string, off: string) => {
    if (w.isPrivate) return w.showNotice('Settings cannot be changed from a private window.');
    const next = !s.site.defaults()[sw];
    s.site.setDefault(sw, next);
    if (sw === 'javascript' && !next) void dropWorkers();
    w.showNotice(next ? on : off);
  };
  on('privacy.javascript', (w) => toggleSwitch(w, 'javascript', 'Scripts are allowed. Reload a page for this to apply to it.', 'Scripts are blocked on every site without an exception. Reload a page for this to apply to it.'));
  on('privacy.referrer', (w) => toggleSwitch(w, 'referrer', 'Sites are told which page you came from.', 'Other sites are no longer told which page you came from.'));
  on('privacy.popups', (w) => toggleSwitch(w, 'popups', 'Pages may open pop-up windows by themselves.', 'Pop-ups you did not ask for are blocked.'));
  on('privacy.force-https', (w) => toggleSwitch(w, 'httpsOnly', 'HTTPS-Only Mode is on: pages load over encrypted connections only.', 'HTTPS-Only Mode is off.'));
  on('privacy.site-preferences', async (w, { setting, value }) => {
    if (setting === undefined && value === undefined) return w.setOverlay('settings');
    if (w.isPrivate) return w.showNotice('Settings cannot be changed from a private window.');
    const host = siteOf(w.activeContents?.getURL());
    if (!host) throw new Error('this page is not a web site');
    if (!SWITCHES.includes(setting as Switch) || !['default', 'allow', 'block'].includes(String(value))) throw new Error('unknown site setting');
    s.site.setSite(host, setting as Switch, value === 'default' ? undefined : value === 'allow');
    if (setting === 'javascript' && s.site.blocksScripts(`https://${host}/`)) await dropWorkers(host, new URL(w.activeContents!.getURL()).origin);
  });
  // ---- saved passwords and autofill (Phase 3) ----
  // Every one of these is marked `credentials` in the catalog, so macros and extensions cannot run them.
  // Anything that reveals, saves or deletes a password is confirmed in a native dialog, which no page
  // and not even the browser's own interface can answer.
  const NO_KEYCHAIN = 'Passwords cannot be saved on this computer: it has no system keychain to encrypt them with.';
  const siteName = (origin: string) => origin.replace(/^https:\/\//, '');
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  on('tools.save-password', async (w) => {
    if (w.isPrivate) return w.showNotice('Passwords are not saved from a private window.');
    if (!s.logins.available) return w.showNotice(NO_KEYCHAIN);
    const wc = w.activeContents;
    const origin = loginOrigin(wc?.getURL());
    if (!wc || origin === undefined) return w.showNotice('Passwords are saved only for HTTPS sites.');
    const login = await readLogin(wc);
    if (!login) return w.showNotice('Type the password into the page first, then choose Save Password.');
    // The page's own report of where it is must agree with the address bar.
    if (login.origin !== origin || loginOrigin(wc.getURL()) !== origin) throw new Error('the page changed while its form was being read');
    // The user name comes from the page: store and show it only in its cleaned form.
    login.username = cleanUsername(login.username);
    const replacing = s.logins.forUrl(origin).some((c) => c.username === login.username);
    const { response } = await dialog.showMessageBox(w.win, {
      type: 'question', buttons: ['Cancel', replacing ? 'Replace Password' : 'Save Password'], defaultId: 1, cancelId: 0, noLink: true,
      message: `${replacing ? 'Replace the saved password' : 'Save this password'} for ${siteName(origin)}?`,
      detail: `User name: ${login.username || '(none)'}\nThe password is encrypted by the system keychain and offered only on ${siteName(origin)}.`,
    });
    if (response !== 1) return;
    s.logins.put(origin, login.username, login.password);
    w.showNotice(`Password ${replacing ? 'replaced' : 'saved'} for ${siteName(origin)}.`);
  });
  on('edit.fill-password', async (w) => {
    if (!s.logins.available) return w.showNotice(NO_KEYCHAIN);
    const wc = w.activeContents;
    const origin = loginOrigin(wc?.getURL());
    const saved = origin === undefined ? [] : s.logins.forUrl(origin);
    if (!wc || origin === undefined || saved.length === 0) return w.showNotice('No password is saved for this site.');
    let pick = saved[0]!;
    if (saved.length > 1) {
      const shown = saved.slice(0, 6);
      const { response } = await dialog.showMessageBox(w.win, {
        type: 'question', buttons: ['Cancel', ...shown.map((c) => c.username || '(no user name)')], defaultId: 0, cancelId: 0, noLink: true,
        message: `Which login for ${siteName(origin)}?`,
        ...(saved.length > shown.length && { detail: `${saved.length - shown.length} more are in Saved Passwords.` }),
      });
      if (response < 1) return;
      pick = shown[response - 1]!;
    }
    // The origin is checked again inside the page in the same step that writes the password.
    const r = await fillLogin(wc, origin, pick.username, s.logins.reveal(pick.id));
    w.showNotice(r === 'filled' ? `Filled the login for ${siteName(origin)}.`
      : r === 'no-field' ? 'This page has no visible password field to fill.'
        : r === 'origin' ? 'The page changed, so nothing was filled.' : 'The login could not be filled.');
  });
  on('tools.view-passwords', (w) => {
    if (!s.logins.available && s.logins.size === 0) w.showNotice(NO_KEYCHAIN);
    w.setOverlay('passwords');
  });
  on('tools.password-copy', async (w, { id }) => {
    const c = s.logins.get(Number(id));
    if (!c) throw new Error('that login is no longer saved');
    if (!s.logins.available) return w.showNotice(NO_KEYCHAIN);
    const { response } = await dialog.showMessageBox(w.win, {
      type: 'warning', buttons: ['Cancel', 'Copy Password'], defaultId: 0, cancelId: 0, noLink: true,
      message: `Copy the password for ${siteName(c.origin)} to the clipboard?`,
      detail: `User name: ${c.username || '(none)'}\nAny program on this computer can read the clipboard. It is cleared again after 30 seconds.`,
    });
    if (response !== 1) return;
    const password = s.logins.reveal(c.id);
    await clipboard.writeText(password);
    // Clear it afterwards (or when the browser quits), but only if it still holds this password.
    // Only a hash is kept meanwhile.
    if (copiedPassword) clearTimeout(copiedPassword.timer);
    copiedPassword = { mark: sha(password), timer: setTimeout(() => void clearCopiedPassword(), 30_000) };
    w.showNotice('Password copied. The clipboard is cleared in 30 seconds.');
  });
  on('tools.password-remove', async (w, { id }) => {
    const c = s.logins.get(Number(id));
    if (!c) throw new Error('that login is no longer saved');
    const { response } = await dialog.showMessageBox(w.win, {
      type: 'question', buttons: ['Cancel', 'Remove'], defaultId: 0, cancelId: 0, noLink: true,
      message: `Remove the saved password for ${siteName(c.origin)}?`, detail: `User name: ${c.username || '(none)'}`,
    });
    if (response !== 1) return;
    s.logins.remove(c.id);
    w.sendState();
  });
  on('privacy.clear-passwords', async (w) => {
    // The catalog's meaning: the logins typed into "this site needs a password" prompts this session.
    const wc = w.activeContents ?? w.ui.webContents;
    for (const ses of new Set([wc.session, ...s.windows().map((x) => x.activeContents?.session).filter((x) => x !== undefined)])) await ses.clearAuthCache();
    w.showNotice('Logins given to sites this session were forgotten. Saved passwords are kept; remove those in Saved Passwords.');
  });
  on('tools.autofill-data', (w, args) => {
    const given = CONTACT_FIELDS.filter((k) => args[k] !== undefined);
    if (given.length === 0 && args['clear'] !== true) return w.setOverlay('settings');
    if (w.isPrivate) return w.showNotice('Settings cannot be changed from a private window.');
    if (args['clear'] === true) {
      s.settings.update({ contact: { ...DEFAULT_SETTINGS.contact } });
      return w.showNotice('AutoFill details forgotten.');
    }
    const contact = { ...s.settings.get().contact };
    for (const k of given) {
      const v = String(args[k]).trim();
      // eslint-disable-next-line no-control-regex
      if (v.length > 200 || /[\u0000-\u001f\u007f]/.test(v)) throw new Error(`that ${k} cannot be saved`);
      contact[k] = v;
    }
    s.settings.update({ contact });
    w.showNotice('AutoFill details saved.');
  });
  on('edit.autofill', async (w) => {
    const wc = w.activeContents;
    if (!wc || !/^https?:\/\//i.test(wc.getURL())) return w.showNotice('AutoFill works on web pages only.');
    const contact = s.settings.get().contact;
    if (CONTACT_FIELDS.every((k) => !contact[k])) { w.showNotice('Enter your details under Preferences first.'); return w.setOverlay('settings'); }
    const here = wc.getURL();
    const plan = await planContact(wc, CONTACT_FIELDS.filter((k) => contact[k]));
    if (plan === 'no-form') return w.showNotice('Click in the form you want filled, then choose AutoFill Form.');
    if (plan.length === 0) return w.showNotice('No empty fields in this form match your details.');
    // Name exactly what the page will receive. A page can hide a field from the eye in ways that
    // cannot all be detected; it cannot hide a line of this dialog.
    const site = (() => { try { return new URL(here).host; } catch { return 'this page'; } })();
    const { response } = await dialog.showMessageBox(w.win, {
      type: 'question', buttons: ['Cancel', 'Fill'], defaultId: 1, cancelId: 0, noLink: true,
      message: `Give ${site} these details?`,
      detail: plan.map((k) => `${k}: ${contact[k]}`).join('\n') + (here.startsWith('http://') ? '\n\nThis page is not encrypted (http): others on the network can read what you send.' : ''),
    });
    if (response !== 1 || wc.isDestroyed() || wc.getURL() !== here) return;
    const r = await fillContact(wc, contact, plan);
    if (r === 'no-form') return w.showNotice('The form changed, so nothing was filled.');
    w.showNotice(r.length === 0 ? 'The form changed, so nothing was filled.' : `Filled: ${r.join(', ')}.`);
  });
  // ---- text encoding and language (Phase 3) ----
  on('view.repair-text-encoding', async (w, { encoding }) => {
    const wc = w.activeContents;
    const url = wc?.getURL();
    if (!wc || !url || !/^https?:\/\//i.test(url)) return w.showNotice('Text encoding can be changed on web pages only.');
    const current = canonicalEncoding(await wc.executeJavaScriptInIsolatedWorld(1003, [{ code: 'document.characterSet' }], false).catch(() => undefined));
    let charset: string | undefined;
    if (encoding !== undefined) {
      charset = canonicalEncoding(encoding);
      if (!charset) throw new Error('unknown text encoding');
    } else {
      // Read the start of the page again (from the cache when it is there) and look at the bytes.
      // Only the encoding's name is taken from them; nothing in the page is run or shown from here.
      const bytes = await (async () => {
        const res = await wc.session.fetch(url, { cache: 'force-cache', signal: AbortSignal.timeout(15_000) });
        const reader = res.body?.getReader();
        const parts: Uint8Array[] = [];
        let size = 0;
        while (reader && size < MAX_DETECT_BYTES) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(value); size += value.length;
        }
        void reader?.cancel().catch(() => undefined);
        return Buffer.concat(parts);
      })().catch(() => undefined);
      if (!bytes) return w.showNotice('The page could not be read again to work out its encoding.');
      if (wc.isDestroyed() || wc.getURL() !== url) return;
      charset = detectEncoding(bytes);
      if (charset === undefined || charset === current) {
        // Nothing to repair automatically: let the user name the encoding.
        const choices = ENCODING_CHOICES.filter((c) => c.charset !== current);
        const { response } = await dialog.showMessageBox(w.win, {
          type: 'question', buttons: ['Cancel', ...choices.map((c) => c.label)], defaultId: 0, cancelId: 0, noLink: true,
          message: 'Show this page in which text encoding?',
          detail: `It is being read as ${current ?? 'an unknown encoding'}${charset === current ? ', which is also what its text looks like' : ''}.`,
        });
        if (response < 1) return;
        charset = choices[response - 1]!.charset;
      }
    }
    if (wc.isDestroyed() || wc.getURL() !== url) return;
    const id = wc.id;
    if (!encodingOverrides.has(id)) wc.once('destroyed', () => encodingOverrides.delete(id));
    encodingOverrides.set(id, { url, charset });
    wc.reloadIgnoringCache();
    w.showNotice(`Showing this page as ${charset}.`);
  });
  on('app.switch-language', async (w, { language }) => {
    if (w.isPrivate) return w.showNotice('Settings cannot be changed from a private window.');
    const languages = [{ code: '', name: 'English' }, ...s.languages()];
    let code: string;
    if (language === undefined) {
      const shown = languages.slice(0, 8);
      const { response } = await dialog.showMessageBox(w.win, {
        type: 'question', buttons: ['Cancel', ...shown.map((l) => l.name)], defaultId: 0, cancelId: 0, noLink: true,
        message: 'Language of the menus', detail: 'Also the language web sites are asked for. Messages and dialogs stay in English. Translations are machine-made and have not been reviewed.',
      });
      if (response < 1) return;
      code = shown[response - 1]!.code;
    } else {
      code = language === 'en' ? '' : String(language);
      if (!languages.some((l) => l.code === code)) throw new Error('there is no translation for that language');
    }
    if (code === s.settings.get().locale) return w.showNotice('That is already the language.');
    s.settings.update({ locale: code });
    const { response } = await dialog.showMessageBox(w.win, {
      type: 'question', buttons: ['Later', 'Restart Now'], defaultId: 1, cancelId: 0, noLink: true,
      message: 'The language changes when the browser restarts.',
    });
    if (response === 1) s.restart();
  });
  on('page.certificate-info', (w) => s.certificateInfo(w));
  on('privacy.cookies', (w) => w.setOverlay('cookies'));
  on('privacy.cookie-remove', (w, { id }) => s.removeSiteCookies(w, Number(id)));
  on('tools.proxy-settings', async (w, { mode, server }) => {
    if (mode === undefined) return w.setOverlay('settings');
    if (w.isPrivate) return w.showNotice('Settings cannot be changed from a private window.');
    if (mode !== 'system' && mode !== 'direct' && mode !== 'manual') throw new Error('unknown proxy mode');
    if (mode === 'manual') {
      if (!isValidProxyServer(server)) throw new Error('a proxy is written scheme://host:port, with http, https, socks4 or socks5');
      // Everything browsed would pass through this server: ask in a native dialog the interface cannot answer for the user.
      const { response } = await dialog.showMessageBox(w.win, {
        type: 'warning', buttons: ['Cancel', 'Use This Proxy'], defaultId: 0, cancelId: 0, noLink: true,
        message: `Send all browsing through ${server}?`,
        detail: 'The proxy can see which sites you visit, and the contents of pages that are not HTTPS. If it stops working, pages will not load. Gopher is turned off while a proxy is set.'
          + (String(server).startsWith('socks4:') ? '\n\nWith SOCKS4, this computer still looks up site names itself, so your network can see which sites you ask for. SOCKS5 avoids that.' : ''),
      });
      if (response !== 1) return;
    }
    s.settings.update({ proxy: { mode, server: mode === 'manual' ? String(server) : '' } });
    w.showNotice(mode === 'manual' ? `Browsing now goes through ${String(server)}.` : mode === 'direct' ? 'No proxy is used.' : "The system's proxy setting is used.");
  });

  // ---- help (Phase 3) ----
  const page = (w: BrowserWindow, path: string) => w.newTab(`${PAGES_ORIGIN}/${path}`, 'internal');
  on('help.contents', (w) => page(w, 'help'));
  on('help.introduction', (w) => page(w, 'introduction'));
  on('help.faq', (w) => page(w, 'faq'));
  on('help.support', (w) => page(w, 'support'));
  on('help.feedback', (w) => page(w, 'support'));
  on('help.whats-new', (w) => page(w, 'whats-new'));
  on('help.troubleshooting-info', (w) => page(w, 'troubleshooting'));
  on('tools.keyboard-shortcuts', (w) => page(w, 'shortcuts'));
  on('help.diagnostic-report', (w) => {
    clipboard.writeText(troubleshootingInfo(s.troubleshooting()));
    w.showNotice('Troubleshooting details copied. They contain versions only, no paths or names.');
  });
  on('help.check-for-updates', (w) => w.showNotice(`This is version ${app.getVersion()}. Automatic updates arrive with the first release builds; until then, updates come from the project's repository.`));

  // ---- tools (Phase 3) ----
  on('tools.dev-tools-console', (w) => {
    const wc = w.activeContents;
    if (!wc) return;
    wc.openDevTools({ mode: 'detach' });
    // Ask the tools to show their Console panel once they are ready; harmless if the call fails.
    wc.once('devtools-opened', () => { void wc.devToolsWebContents?.executeJavaScript("globalThis.UI?.InspectorView?.instance?.()?.showPanel?.('console')").catch(() => {}); });
  });
  on('tools.download-retry', (_w, { id }) => s.downloads.retry(Number(id)));
  on('tools.download-delete', async (w, { id }) => {
    const { response } = await dialog.showMessageBox(w.win, {
      type: 'question', buttons: ['Cancel', 'Move to Trash'], defaultId: 0, cancelId: 0, noLink: true,
      message: 'Move the downloaded file to the trash?', detail: 'It can be restored from the trash.',
    });
    if (response === 1) await s.downloads.trash(Number(id));
  });
  on('tools.set-default-browser', (w) => {
    const ok = ['http', 'https'].every((p) => app.setAsDefaultProtocolClient(p));
    w.showNotice(ok ? "Anne's Browser asked the system to open web links. Your system may ask you to confirm." : 'The system did not allow it; choose the default browser in the system settings.');
  });
  on('tools.reset-settings', async (w) => {
    if (w.isPrivate) return w.showNotice('Settings cannot be changed from a private window.');
    const { response } = await dialog.showMessageBox(w.win, {
      type: 'question', buttons: ['Cancel', 'Reset'], defaultId: 0, cancelId: 0, noLink: true,
      message: 'Reset all settings to their defaults?', detail: 'Layout, keymap, home page, search engine and bars go back to how they were at first start. Bookmarks and history are kept.',
    });
    if (response !== 1) return;
    const { version: _v, ...defaults } = DEFAULT_SETTINGS;
    s.settings.update({ ...defaults, bars: { ...defaults.bars } });
    w.showNotice('Settings reset.');
  });
  on('privacy.clear-cache', async (w) => {
    await w.activeContents?.session.clearCache();
    w.showNotice('Cached pages and images cleared.');
  });
  on('nav.search-page', (w) => w.navigate(new URL(s.settings.get().searchTemplate.replace('%s', '')).origin, 'user-command'));

  // ---- keyboard focus (Phase 3) ----
  on('input.focus-search', (w) => w.focusAddressBar());
  on('input.focus-content', (w) => { w.setOverlay(undefined); w.activeContents?.focus(); });
  on('input.focus-toolbar', (w) => w.focusAddressBar());
  on('input.focus-bookmarks', (w) => w.focusBookmarks());
  on('input.focus-next-pane', (w) => (w.ui.webContents.isFocused() ? w.activeContents?.focus() : w.focusAddressBar()));
  on('input.focus-previous-pane', (w) => (w.ui.webContents.isFocused() ? w.activeContents?.focus() : w.focusAddressBar()));

  // ---- toolbars and presentation (Phase 4) ----
  // Each of these changes how the window looks, never what can be done: a button taken off the
  // toolbar leaves its command in the menus, the palette and the keymap.
  const PRIVATE_SETTINGS = 'Settings cannot be changed from a private window.';
  const LOCKED = 'The toolbars are locked. Choose Lock Toolbars again to unlock them.';
  on('view.customize-toolbar', (w, { buttons }) => {
    if (buttons === undefined) return w.setOverlay('settings');
    if (w.isPrivate) return w.showNotice(PRIVATE_SETTINGS);
    if (s.settings.get().toolbar.locked) return w.showNotice(LOCKED);
    const order = parseToolbarOrder(buttons);
    if (!order) throw new Error('not a toolbar arrangement');
    s.settings.update({ toolbar: { buttons: order, locked: false } });
  });
  on('view.lock-toolbars', (w) => {
    if (w.isPrivate) return w.showNotice(PRIVATE_SETTINGS);
    const { toolbar } = s.settings.get();
    s.settings.update({ toolbar: { ...toolbar, locked: !toolbar.locked } });
    w.showNotice(toolbar.locked ? 'The toolbars can be customized again.' : 'The toolbars are locked.');
  });
  on('view.reset-toolbars', async (w) => {
    if (w.isPrivate) return w.showNotice(PRIVATE_SETTINGS);
    if (s.settings.get().toolbar.locked) return w.showNotice(LOCKED);
    const { response } = await dialog.showMessageBox(w.win, {
      type: 'question', buttons: ['Cancel', 'Reset'], defaultId: 0, cancelId: 0, noLink: true,
      message: 'Put the toolbars back as they were at first start?', detail: 'The toolbar buttons and which bars are shown go back to their defaults. Nothing else changes.',
    });
    if (response !== 1) return;
    s.settings.update({ toolbar: { buttons: [...DEFAULT_TOOLBAR], locked: false }, bars: { ...DEFAULT_SETTINGS.bars } });
    w.showNotice('Toolbars reset.');
  });
  on('view.app-menu', (w, { x, y }) => s.showMenuBar(w, typeof x === 'number' && typeof y === 'number' ? { x, y } : undefined));
  on('view.text-size', async (w, { size }) => {
    let pick: TextSize;
    if (size === undefined) {
      const current = s.settings.get().textSize;
      const { response } = await dialog.showMessageBox(w.win, {
        type: 'question', buttons: ['Cancel', ...TEXT_SIZES.map((t) => `${TEXT_SIZE_LABELS[t]}${t === current ? ' (now)' : ''}`)],
        defaultId: TEXT_SIZES.indexOf(current) + 1, cancelId: 0, noLink: true,
        message: 'Text size for every page',
        detail: 'Images keep their size. Text that a page fixes in pixels keeps its size too; Zoom enlarges those pages.',
      });
      if (response < 1) return;
      pick = TEXT_SIZES[response - 1]!;
    } else {
      if (!(TEXT_SIZES as readonly unknown[]).includes(size)) throw new Error('unknown text size');
      pick = size as TextSize;
    }
    if (w.isPrivate) return w.showNotice(PRIVATE_SETTINGS);
    s.settings.update({ textSize: pick });
    w.showNotice(`Text size: ${TEXT_SIZE_LABELS[pick]}.`);
  });

  // ---- sidebar (Phase 5) ----
  on('view.toggle-sidebar', (w, { panel }) => {
    if (panel !== undefined && !isSidebarPanel(panel)) throw new Error('unknown sidebar panel');
    w.showSidebar(panel);
  });
  on('view.sidebar-position', (w, { position }) => {
    if (w.isPrivate) return w.showNotice(PRIVATE_SETTINGS);
    const { sidebar } = s.settings.get();
    const next = position === undefined ? SIDEBAR_POSITIONS[(SIDEBAR_POSITIONS.indexOf(sidebar.position) + 1) % SIDEBAR_POSITIONS.length]! : position;
    if (!(SIDEBAR_POSITIONS as readonly unknown[]).includes(next)) throw new Error('unknown sidebar position');
    const wasOpen = w.sidebarOpen;
    w.closeSidebar();
    s.settings.update({ sidebar: { ...sidebar, position: next as SidebarPosition } });
    w.sidebarPositionChanged(next as SidebarPosition);
    if (wasOpen) w.showSidebar(undefined, false);
    w.showNotice(next === 'floating' ? 'The sidebar now floats over the page.' : `The sidebar is now on the ${String(next)}.`);
  });
  on('view.reading-list', (w) => w.showSidebar('reading'));
  on('bookmark.add-to-reading-list', (w, { url }) => {
    if (w.isPrivate) return w.showNotice('Pages are not added to the reading list from a private window.');
    let target: string;
    let title = '';
    if (typeof url === 'string') {
      // A link from the page: only web and Gopher addresses, never local files.
      if (!/^(https?|gopher):\/\//i.test(url)) throw new Error('only web links can be kept on the reading list');
      target = url;
    } else {
      const wc = w.activeContents;
      if (!wc) return;
      target = wc.getURL();
      title = wc.getTitle();
    }
    const r = s.readingList.add(target, title, Date.now());
    if (r === 'refused') throw new Error('this page cannot be kept on the reading list');
    w.showNotice(r === 'added' ? 'Added to the reading list.' : 'That page is already on the reading list.');
  });
  on('bookmark.reading-list-open', (w, { id }) => {
    const entry = s.readingList.get(Number(id));
    if (!entry) throw new Error('that page is no longer on the reading list');
    if (!w.isPrivate) s.readingList.setRead(entry.id, true);
    w.setOverlay(undefined);
    w.navigate(entry.url, 'user-command');
  });
  on('bookmark.reading-list-toggle-read', (w, { id }) => {
    const entry = s.readingList.get(Number(id));
    if (!entry) throw new Error('that page is no longer on the reading list');
    if (w.isPrivate) return w.showNotice('The reading list cannot be changed from a private window.');
    s.readingList.setRead(entry.id, !entry.read);
  });
  on('bookmark.reading-list-remove', (w, { id }) => {
    if (w.isPrivate) return w.showNotice('The reading list cannot be changed from a private window.');
    if (!s.readingList.remove(Number(id))) throw new Error('that page is no longer on the reading list');
  });
  on('module.notes', (w, { text }) => {
    if (text === undefined) return w.showSidebar('notes');
    if (w.isPrivate) return w.showNotice('Notes are not saved from a private window.');
    const wc = w.activeContents;
    const id = s.notes.add(String(text), wc ? { url: wc.getURL(), title: wc.getTitle() } : undefined, Date.now());
    if (id === undefined) throw new Error('a note needs some text');
    w.showNotice('Note added.');
  });
  on('module.notes-open', (w, { id }) => {
    const note = s.notes.get(Number(id));
    if (!note?.url) throw new Error('this note has no page');
    w.setOverlay(undefined);
    w.navigate(note.url, 'user-command');
  });
  on('module.notes-remove', (w, { id }) => {
    if (w.isPrivate) return w.showNotice('Notes cannot be changed from a private window.');
    if (!s.notes.remove(Number(id))) throw new Error('that note no longer exists');
  });
  on('view.web-panel', (w, { url, remove }) => {
    const { sidebar } = s.settings.get();
    if (remove === true) {
      w.removeWebPanel();
      if (!w.isPrivate && sidebar.webPanel) s.settings.update({ sidebar: { ...sidebar, webPanel: '' } });
      return w.showNotice('Web panel removed.');
    }
    const target = typeof url === 'string' ? url.trim() : w.activeContents?.getURL() ?? '';
    if (!/^https?:\/\//i.test(target) || !isValidWebPanel(target)) return w.showNotice('Only a web page (http or https) can be kept in a web panel.');
    w.openWebPanel(target);
    if (!w.isPrivate && sidebar.webPanel !== target) s.settings.update({ sidebar: { ...sidebar, webPanel: target } });
  });

  // ---- legacy ----
  on('legacy.flash', (w) => w.enableFlash());
  on('legacy.gopher-open', (w, { url }) => {
    if (typeof url === 'string') {
      if (!/^gopher:\/\//i.test(url)) throw new Error('not a gopher URL');
      w.navigate(url, 'user-command');
    } else {
      w.newTab('gopher://gopher.floodgap.com/', 'user-command');
    }
  });
}
