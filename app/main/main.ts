import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, dialog, ipcMain, Menu, safeStorage, session, type WebContents } from 'electron';
import type { Catalog } from '../core/catalog/types.ts';
import { proxyConfig, SEARCH_ENGINES, SettingsStore } from '../core/data/settings.ts';
import { UrlStore } from '../core/data/url-store.ts';
import { BookmarkStore, MENU_ROOT } from '../core/data/bookmark-store.ts';
import { NoteStore, ReadingList } from '../core/data/sidebar-stores.ts';
import { Quickmarks, SavedSessions } from '../core/data/saved-sessions.ts';
import { applyOffline, extraList, isExtraList, registerExtras, speedDialData } from './extras.ts';
import { SiteSettings } from '../core/security/site-settings.ts';
import { CredentialStore } from '../core/data/credential-store.ts';
import { randomUUID } from 'node:crypto';
import { ReaderShelf } from '../core/reader.ts';
import { isLanguageTag, type Locale, localizeCommands, localizeLayout, pickLocale } from '../core/locale.ts';
import { removePrintPreviews } from './reader.ts';
import { parseSession, type SavedSession, type SavedWindow } from '../core/data/session.ts';
import { readJson, writeJsonAtomic } from '../core/data/storage.ts';
import { IPC, type ListItem, parseExecuteRequest, parseListRequest, parsePaletteQuery } from '../core/ipc.ts';
import { buildMenu, everythingLayout, type MenuNode } from '../core/menu/build.ts';
import { contextMenuItems, type ContextTarget } from '../core/menu/context.ts';
import { ReportShelf } from '../core/content.ts';
import { PaletteIndex } from '../core/palette/search.ts';
import { CommandRegistry, type ExecuteResult, type InvocationSource } from '../core/registry.ts';
import { PermissionPolicy, permissionLabel } from '../core/security/permissions.ts';
import { hasUnsafeSwitches } from '../core/security/startup.ts';
import { displayUrl, PAGES_ORIGIN } from '../core/security/url-policy.ts';
import { clearCopiedPassword, hasCopiedPassword, registerHandlers } from './commands.ts';
import { Downloads } from './downloads.ts';
import { toElectronMenu } from './menu.ts';
import { registerSchemes, serveRuffle, serveUi, serveWeb } from './protocols.ts';
import {
  certificateFor, hardenUiSession, hardenWebSession, installGlobalGuards, netState, newPrivatePartition, UI_PARTITION, WEB_PARTITION,
} from './security.ts';
import { BrowserWindow } from './window.ts';
import { displayBinding, resolveKeymap } from '../core/keys/resolver.ts';

/** Versions and platform for bug reports. No paths, no account names. */
function troubleshooting(): Record<string, string> {
  return {
    "Anne's Browser": app.getVersion(),
    Electron: process.versions.electron ?? '',
    Chromium: process.versions.chrome ?? '',
    'Node.js': process.versions.node,
    Platform: `${process.platform} ${process.arch}`,
    'OS version': process.getSystemVersion(),
    Locale: app.getLocale(),
    Commands: `${catalog.commands.length} in the catalog, ${catalog.commands.filter((c) => registry.hasHandler(c.id)).length} working`,
  };
}

const dist = join(__dirname, '..');
const os = process.platform === 'darwin' ? 'mac' : 'other';
const dev = !app.isPackaged;

const unsafe = app.isPackaged ? hasUnsafeSwitches(process.argv) : undefined;
if (unsafe) {
  console.error(`Refusing to start with ${unsafe.split('=')[0]}.`);
  app.exit(2);
}

// Tests ask for startup errors on the console: on Windows an uncaught error otherwise opens a
// message box and waits for a click that never comes.
if (dev && process.env['ANNE_DEV_REPORT_ERRORS'] === '1') {
  const report = (kind: string) => (error: unknown) => {
    console.error(`ANNE-ERROR ${kind}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    app.exit(3);
  };
  process.on('uncaughtException', report('uncaught exception'));
  process.on('unhandledRejection', report('unhandled rejection'));
  console.error(`ANNE-START ${process.platform} electron ${process.versions.electron}`);
}

// Development builds may keep their profile elsewhere, so tests never touch a real one.
if (dev && process.env['ANNE_DEV_USER_DATA']) app.setPath('userData', process.env['ANNE_DEV_USER_DATA']);

// Every renderer is sandboxed, including any created by mistake without explicit settings.
// The one exception is a development run started with --no-sandbox, which Chromium requires
// when running as root (CI containers). Packaged builds refuse that flag above.
if (!process.argv.includes('--no-sandbox')) app.enableSandbox();
registerSchemes();
installGlobalGuards();

const catalog = JSON.parse(readFileSync(join(dist, 'catalog.json'), 'utf8')) as Catalog;

// ---- interface language ----
// Chosen in settings and applied here, before the app is ready, because the engine takes its
// language only at startup. The settings file is read directly for this one value.
const locales: Locale[] = (() => { try { return JSON.parse(readFileSync(join(dist, 'locales.json'), 'utf8')) as Locale[]; } catch { return []; } })();
const localeTag = (() => {
  try {
    const v = (JSON.parse(readFileSync(join(app.getPath('userData'), 'profile', 'settings.json'), 'utf8')) as { locale?: unknown }).locale;
    return isLanguageTag(v) ? v : '';
  } catch { return ''; }
})();
const locale = localeTag ? pickLocale(locales, localeTag) : undefined;
if (locale) {
  // Also the language asked of web sites and used by the engine's own texts. (macOS ignores this switch and follows the system.)
  app.commandLine.appendSwitch('lang', locale.language);
  catalog.commands = localizeCommands(catalog.commands, locale);
  // Only the browser's own arrangement is translated; layouts of historic browsers keep their wording.
  catalog.layouts = catalog.layouts.map((l) => (l.id === 'modern' ? localizeLayout(l, locale) : l));
}
const windows = new Set<BrowserWindow>();
/** Windows and tabs saved by the previous run, offered by Restore Previous Session. */
let previousSession: SavedSession = { version: 2, windows: [] };
let sessionPath = '';
let sessionTimer: NodeJS.Timeout | undefined;
/** Save the normal windows' tabs. Never writes an empty session: closing the last window keeps it restorable. */
function saveSession(): void {
  clearTimeout(sessionTimer);
  if (!sessionPath) return;
  const open = [...windows].filter((w) => !w.isPrivate && !w.win.isDestroyed()).map((w) => w.exportTabs()).filter((w) => w.tabs.length > 0);
  if (open.length === 0) return;
  try { writeJsonAtomic(sessionPath, { version: 2, windows: open } satisfies SavedSession); } catch { /* the next change tries again */ }
}
/** Tabs of recently closed normal windows, newest last. */
const closedWindows: SavedWindow[] = [];
const menuCache = new WeakMap<BrowserWindow, string>();
const pending = new Set<BrowserWindow>();
let listVersion = 0;

const registry = new CommandRegistry<BrowserWindow>(catalog, {
  platform: 'desktop',
  getContext: (w) => w.context(),
  onStub: (record, w) => w.newTab(`${PAGES_ORIGIN}/stub?id=${encodeURIComponent(record.id)}`, 'internal'),
  onUnimplemented: (record, w) => w.showNotice(`${record.label} is not built yet (planned for phase ${record.phase}).`),
  onError: (record, error) => console.error(`command ${record.id} failed:`, error),
});

const layouts = [...catalog.layouts, locale ? localizeLayout(everythingLayout(registry.visible()), locale) : everythingLayout(registry.visible())];
// The palette lists only commands that can run without arguments. Built after the handlers are
// registered, so it can tell which commands exist yet.
let palette!: PaletteIndex;

// ---- profile data (created once the app is ready and the user-data path is final) ----
let settings!: SettingsStore;
let bookmarks!: BookmarkStore;
let siteSettings!: SiteSettings;
let logins!: CredentialStore;
const readerShelf = new ReaderShelf(randomUUID);
/** Lists of links and of headers waiting to be shown in an internal page. */
const reportShelf = new ReportShelf(randomUUID);
let history!: UrlStore;
let downloads!: Downloads;
let readingList!: ReadingList;
let notes!: NoteStore;
let savedSessions!: SavedSessions;
let quickmarks!: Quickmarks;

function windowFor(wc: WebContents): BrowserWindow | undefined {
  return [...windows].find((w) => w.owns(wc));
}

function dataChanged(): void {
  listVersion++;
  for (const w of windows) refresh(w);
}

// ---- web sessions: one persistent, plus one in-memory session per private window ----
const policies = new Map<string, PermissionPolicy<WebContents>>();

function prepareWebSession(partition: string): void {
  if (policies.has(partition)) return;
  const ses = session.fromPartition(partition);
  const policy = new PermissionPolicy<WebContents>(async (origin, permission, wc) => {
    const w = windowFor(wc);
    return w ? w.askPermission(origin, permission) : false;
  });
  policies.set(partition, policy);
  hardenWebSession(ses, policy, siteSettings, () => (proxyApplied.get(partition) ?? Promise.resolve(true)).then((ok) => ok || settings.get().proxy.mode !== 'manual'));
  applyProxy(partition);
  serveWeb(ses, {
    visibleCommands: () => registry.visible(),
    command: (id) => registry.get(id),
    built: (id) => registry.hasHandler(id),
    keysFor: (id) => displayBinding(resolveKeymap(catalog.keymaps, settings.get().keymap, os), id)?.join(' '),
    keymapLabel: () => catalog.keymaps.find((k) => k.id === settings.get().keymap)?.label ?? settings.get().keymap,
    directConnectionsAllowed: () => settings.get().proxy.mode !== 'manual',
    changelog: () => { try { return readFileSync(join(app.getAppPath(), 'CHANGELOG.md'), 'utf8'); } catch { return 'The change log is not included in this build.'; } },
    troubleshooting,
    reader: (id) => readerShelf.get(id),
    report: (id, kind) => reportShelf.get(id, kind),
    offline: () => netState.offline,
    mostVisited: () => history.search('', 5_000).filter((e) => e.count > 0).sort((a, b) => b.count - a.count || b.time - a.time).slice(0, 50)
      .map((e) => ({ title: e.title, url: displayUrl(e.url), count: e.count })),
    speedDial: (folder) => speedDialData(bookmarks, settings, folder),
  });
  serveRuffle(ses, join(dist, 'ruffle'));
  // Work Offline applies to sessions made while it is on, too.
  if (netState.offline) applyOffline(ses);
  downloads.attach(ses, partition);
}

// ---- commands ----

async function execute(w: BrowserWindow, id: string, source: InvocationSource, args?: Record<string, unknown>): Promise<ExecuteResult> {
  const result = await registry.execute(id, { source, host: w, ...(args && { args }) });
  // Keys that do nothing right now stay quiet; deliberate choices get an explanation.
  if (!result.ok && source !== 'key' && ['disabled', 'forbidden', 'invalid-args', 'failed'].includes(result.reason)) {
    w.showNotice(result.message);
  }
  refresh(w);
  return result;
}

/** The Bookmarks menu: the menu folder as it is arranged, folders as submenus (to a sensible depth and length). */
function bookmarkEntries(folder = MENU_ROOT, depth = 0): MenuNode[] {
  const short = (t: string) => (t.length > 60 ? `${t.slice(0, 57)}...` : t);
  return bookmarks.list(folder).slice(0, 40).flatMap((n): MenuNode[] => {
    if (n.kind === 'separator') return [{ type: 'separator' }];
    if (n.kind === 'folder') return depth < 4 ? [{ type: 'submenu', label: short(n.title), items: bookmarkEntries(n.id, depth + 1) }] : [];
    return [{ type: 'command', id: 'bookmark.open', args: { id: n.id }, enabled: true, stub: false, label: short(n.title) }];
  });
}

function menuFor(w: BrowserWindow): MenuNode[] {
  const visible = new Map(registry.visible().map((c) => [c.id, c]));
  const layout = layouts.find((l) => l.id === w.layout) ?? layouts[0]!;
  const ctx = w.context();
  const nodes = buildMenu(layout, {
    command: (id) => visible.get(id),
    isEnabled: (id, c) => registry.isEnabled(id, c),
    isChecked: (id, c) => registry.isChecked(id, c),
    keysFor: (id) => w.keysFor(id),
  }, ctx);
  // Classic browsers list bookmarks in the menu itself, under the commands.
  const entries = bookmarkEntries();
  for (const top of nodes) {
    if (top.type === 'submenu' && entries.length > 0 && top.items.some((i) => i.type === 'command' && i.id === 'bookmark.show')) {
      top.items.push({ type: 'separator' }, ...entries);
    }
  }
  const template = settings.get().searchTemplate;
  // Layout, keyboard profile and search engine are offered in every layout.
  nodes.push({
    type: 'submenu',
    label: 'Layout',
    items: [
      ...layouts.map((l): MenuNode => ({ type: 'command', id: 'view.menu-layout', args: { layout: l.id }, label: l.label, enabled: true, checked: l.id === w.layout, stub: false })),
      { type: 'separator' },
      ...catalog.keymaps.map((k): MenuNode => ({ type: 'command', id: 'view.keymap', args: { keymap: k.id }, label: `Keys: ${k.label}`, enabled: true, checked: k.id === w.keymap, stub: false })),
      { type: 'separator' },
      {
        type: 'submenu',
        label: 'Search Engine',
        items: Object.entries(SEARCH_ENGINES).map(([id, e]): MenuNode => ({
          type: 'command', id: 'tools.search-engine', args: { engine: id }, label: e.label, enabled: !w.isPrivate, checked: e.template === template, stub: false,
        })),
      },
    ],
  });
  return nodes;
}

const menus = new WeakMap<BrowserWindow, Menu>();
let previewDir = '';
let ignoredPath = '';
let ignoredWords: string[] = [];
/** Take the words accepted "until the browser closes" back out of the spelling dictionary. */
function forgetIgnoredWords(fromFile: boolean): void {
  if (!ignoredPath) return;
  if (fromFile) {
    const read = readJson(ignoredPath);
    const list = read.kind === 'ok' ? (read.value as { words?: unknown }).words : undefined;
    ignoredWords = Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 100 && !/\s/.test(x)).slice(0, 5000) : [];
  }
  if (ignoredWords.length === 0) return;
  const ses = session.fromPartition(WEB_PARTITION);
  for (const word of ignoredWords) ses.removeWordFromSpellCheckerDictionary(word);
  ignoredWords = [];
  try { writeJsonAtomic(ignoredPath, { version: 1, words: [] }); } catch { /* tried again at the next start */ }
}

function applyMenu(w: BrowserWindow): void {
  const nodes = menuFor(w);
  const key = JSON.stringify(nodes);
  if (menuCache.get(w) === key) return;
  menuCache.set(w, key);
  const menu = toElectronMenu(nodes, os, (id, args) => void execute(w, id, 'menu', args));
  menus.set(w, menu);
  if (os === 'mac') Menu.setApplicationMenu(menu);
  else w.win.setMenu(menu);
}

function showContextMenu(w: BrowserWindow, target: ContextTarget): void {
  const ctx = w.context();
  const nodes = contextMenuItems(target).flatMap((item): MenuNode[] => {
    if ('separator' in item) return [{ type: 'separator' }];
    const record = registry.get(item.id);
    if (!record || record.status === 'omit') return [];
    const checked = registry.isChecked(item.id, ctx);
    return [{
      type: 'command', id: item.id, label: item.label ?? record.label, stub: false,
      enabled: item.enabled ?? registry.isEnabled(item.id, ctx),
      ...(item.args && { args: item.args }),
      ...(checked !== undefined && { checked }),
    }];
  });
  if (nodes.length === 0) return;
  toElectronMenu(nodes, os, (id, args) => void execute(w, id, 'menu', args)).popup({ window: w.win as Electron.BrowserWindow });
}

/** Coalesce bursts of state changes into one menu rebuild and one UI update. */
function refresh(w: BrowserWindow): void {
  if (pending.has(w)) return;
  pending.add(w);
  setTimeout(() => {
    pending.delete(w);
    if (!windows.has(w) || w.win.isDestroyed()) return;
    applyMenu(w);
    w.applyBars();
    w.sendState();
    if (!w.isPrivate) { clearTimeout(sessionTimer); sessionTimer = setTimeout(saveSession, 1500); }
  }, 30);
}

function newWindow(options: { url?: string; urls?: string[]; saved?: SavedWindow; isPrivate?: boolean } = {}): BrowserWindow {
  const isPrivate = options.isPrivate === true;
  const partition = isPrivate ? newPrivatePartition() : WEB_PARTITION;
  prepareWebSession(partition);
  const w = new BrowserWindow({
    catalog, os, settings, bookmarks, history, site: siteSettings,
    preload: join(dist, 'preload', 'chrome.cjs'),
    listVersion: () => listVersion,
    downloadCount: () => downloads.count,
    execute: (win, id, source, args) => void execute(win, id, source, args),
    contextMenu: showContextMenu,
    changed: refresh,
    closed: (win) => {
      windows.delete(win);
      if (win.isPrivate) { readerShelf.dropOwner(win.partition); reportShelf.dropOwner(win.partition); void forgetPrivateSession(win.partition); }
    },
  }, { partition, isPrivate });
  windows.add(w);
  // Remember a normal window's tabs as it closes, for Reopen Closed Window. Private windows leave nothing behind.
  if (!isPrivate) w.win.on('close', () => {
    const saved = w.exportTabs();
    if (saved.tabs.length) { closedWindows.push(saved); if (closedWindows.length > 10) closedWindows.shift(); }
  });
  const urls = options.urls ?? (options.url ? [options.url] : []);
  if (options.saved?.tabs.length) w.importTabs(options.saved);
  else if (urls.length) for (const u of urls) w.newTab(u, 'user-command');
  else w.newTab();
  refresh(w);
  return w;
}

/** A private window closed: erase everything its session held. */
async function forgetPrivateSession(partition: string): Promise<void> {
  downloads.forgetPartition(partition);
  policies.get(partition)?.forget();
  const ses = session.fromPartition(partition);
  await ses.clearStorageData();
  await ses.clearCache();
  await ses.clearAuthCache();
}

// ---- Page Info and Clear Browsing Data ----

async function pageInfo(w: BrowserWindow): Promise<void> {
  const wc = w.activeContents;
  if (!wc) return;
  const url = wc.getURL();
  let u: URL | undefined;
  try { u = new URL(url); } catch { /* blank tab */ }
  const lines = [`Address: ${displayUrl(url).slice(0, 500)}`];
  const scheme = u?.protocol ?? '';
  if (scheme === 'https:') {
    const cert = certificateFor(u!.hostname);
    lines.push('Connection: encrypted (HTTPS).');
    if (cert) {
      const day = (t: number) => new Date(t).toISOString().slice(0, 10);
      lines.push(
        `Certificate issued to: ${cert.subject}`,
        `Issued by: ${cert.issuer}`,
        `Valid: ${day(cert.validFrom)} to ${day(cert.validTo)}`,
        `Fingerprint: ${cert.fingerprint}`,
        `Verification: ${cert.verification === 'net::OK' ? 'passed' : cert.verification}`,
      );
    }
  } else if (scheme === 'http:') {
    lines.push('Connection: NOT encrypted (HTTP). Anyone on the network path can read or change this page.');
  } else if (scheme === 'gopher:') {
    lines.push('Connection: not encrypted (Gopher).');
  } else if (scheme === 'file:') {
    lines.push('This is a file on your computer.');
  } else if (scheme === 'anne:') {
    lines.push("This is a page built into Anne's Browser.");
  }
  if (u && /^https?:$/.test(scheme)) {
    const granted = policies.get(w.partition)?.granted(u.origin) ?? [];
    lines.push(`Permissions allowed this session: ${granted.length ? granted.map(permissionLabel).join('; ') : 'none'}`);
    const cookies = await session.fromPartition(w.partition).cookies.get({ url });
    lines.push(`Cookies this page can read: ${cookies.length}`);
  }
  if (w.win.isDestroyed()) return;
  await dialog.showMessageBox(w.win, {
    type: 'info', title: 'Page Info', buttons: ['OK'], noLink: true,
    message: (wc.getTitle() || displayUrl(url)).slice(0, 200),
    detail: lines.join('\n'),
  });
}

/** Certificate details in a native dialog: the facts come from Chromium's own verification, and a page cannot draw over or imitate the dialog's frame. */
async function certificateInfo(w: BrowserWindow): Promise<void> {
  const url = w.activeContents?.getURL() ?? '';
  let u: URL | undefined;
  try { u = new URL(url); } catch { /* blank tab */ }
  const day = (t: number) => new Date(t).toISOString().slice(0, 10);
  const cert = u?.protocol === 'https:' ? certificateFor(u.hostname) : undefined;
  const detail = u?.protocol !== 'https:'
    ? 'This page was not loaded over HTTPS, so there is no certificate. Nothing proves who sent it, and it was not encrypted.'
    : !cert
      ? 'No certificate was recorded for this site in this run of the browser (the page may have come from the cache). Reload the page and try again.'
      : [
        `Site: ${u.hostname}`,
        `Issued to: ${cert.subject}`,
        `Issued by: ${cert.issuer}`,
        `Valid from ${day(cert.validFrom)} to ${day(cert.validTo)}${cert.validTo < Date.now() ? '  (EXPIRED)' : ''}`,
        `SHA-256 fingerprint: ${cert.fingerprint}`,
        `Chromium's verification: ${cert.verification === 'net::OK' ? 'passed' : `FAILED (${cert.verification})`}`,
      ].join('\n');
  await dialog.showMessageBox(w.win, { type: 'info', title: 'Certificate Information', buttons: ['OK'], noLink: true, message: u?.hostname || 'No site', detail });
}

async function clearData(w: BrowserWindow): Promise<void> {
  const { response } = await dialog.showMessageBox(w.win, {
    type: 'warning',
    title: 'Clear Browsing Data',
    buttons: ['Cancel', 'History Only', 'Everything'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    message: 'Clear browsing data?',
    detail: [
      'History Only: the list of pages you visited, and recently closed tabs.',
      'Everything: also cookies (you will be signed out of sites), cached files, site storage, site permissions and the download list.',
      'Bookmarks, the reading list, notes, settings, saved passwords and downloaded files are kept.',
      w.isPrivate ? 'This clears your normal browsing data. This private window is erased when it closes.' : '',
    ].filter(Boolean).join('\n\n'),
  });
  if (response === 0) return;
  history.clear();
  history.flush();
  readerShelf.clear();
  reportShelf.clear();
  for (const win of windows) win.clearClosedTabs();
  if (response === 2) {
    const ses = session.fromPartition(WEB_PARTITION);
    await ses.clearStorageData();
    await ses.clearCache();
    await ses.clearAuthCache();
    await ses.clearHostResolverCache();
    policies.get(WEB_PARTITION)?.forget();
    siteSettings.forgetSites();
    downloads.clearFinished();
  }
  if (!w.win.isDestroyed()) w.showNotice(response === 2 ? 'Browsing data cleared.' : 'History cleared.');
}

// ---- IPC from the browser UI ----

/** Find the window whose UI (toolbar or sidebar view) sent an IPC message, and which view; anything else is ignored. */
function sender(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): { w: BrowserWindow; role: 'toolbar' | 'sidebar' | 'tabs' } | undefined {
  const frame = event.senderFrame;
  if (!frame) return undefined;
  const isMain = frame === event.sender.mainFrame;
  for (const w of windows) {
    const role = w.uiRole(event.sender, frame.url, isMain);
    if (role) return { w, role };
  }
  return undefined;
}
function senderWindow(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): BrowserWindow | undefined {
  return sender(event)?.w;
}
/** The toolbar view only: the palette and overlays belong to it. */
function toolbarSender(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): BrowserWindow | undefined {
  const s = sender(event);
  return s?.role === 'toolbar' ? s.w : undefined;
}

function listItems(w: BrowserWindow, kind: 'bookmarks' | 'history' | 'downloads' | 'tabs' | 'alltabs' | 'reading' | 'notes', query: string): ListItem[] {
  if (kind === 'downloads') return downloads.list(query);
  if (kind === 'alltabs') {
    // Every window's tabs, this window first. A private window's tabs are listed only in that window.
    const all = [w, ...[...windows].filter((x) => x !== w && !x.isPrivate && !w.isPrivate)];
    return all.flatMap((x, i) => x.tabList(query, 'tab.show-all', `${i === 0 ? 'This window' : 'Window'}: ${x.displayName().slice(0, 60)}`)).slice(0, 1000);
  }
  const day = (t: number) => (t ? new Date(t).toLocaleDateString() : '');
  if (kind === 'reading') {
    return readingList.search(query, 500).map((e): ListItem => ({
      id: e.id, title: e.title, url: displayUrl(e.url).slice(0, 500), detail: `${e.read ? 'Read' : 'Unread'}${e.time ? ` · added ${day(e.time)}` : ''}`,
      open: 'bookmark.reading-list-open', remove: 'bookmark.reading-list-remove',
      secondary: { command: 'bookmark.reading-list-toggle-read', label: e.read ? 'Mark unread' : 'Mark read' },
    }));
  }
  if (kind === 'notes') {
    // The note's text and its page's title are shown as text only; the UI never parses them.
    return notes.search(query, 500).map((n): ListItem => ({
      id: n.id, title: n.text, url: n.url ? displayUrl(n.url).slice(0, 500) : '', detail: [day(n.time), n.title].filter(Boolean).join(' · ').slice(0, 300),
      ...(n.url && { open: 'module.notes-open' }), remove: 'module.notes-remove',
    }));
  }
  if (kind === 'tabs') return w.tabList(query);
  if (kind === 'bookmarks') return w.bookmarkList(query);
  const when = (t: number) => new Date(t).toLocaleString();
  const entries = history.search(query, 500);
  const by = w.historySort;
  if (by === 'title') entries.sort((a, b) => a.title.localeCompare(b.title));
  else if (by === 'address') entries.sort((a, b) => a.url.localeCompare(b.url));
  else if (by === 'visits') entries.sort((a, b) => b.count - a.count || b.time - a.time);
  return entries.map((e): ListItem => ({
    id: e.id,
    title: e.title,
    url: displayUrl(e.url).slice(0, 500),
    detail: `${when(e.time)}${e.count > 1 ? ` · ${e.count} visits` : ''}`,
    open: 'history.open',
    remove: 'history.remove',
  }));
}

/** Sites with cookies in this window's session, most cookies first. Names and values are never sent to the UI. */
async function cookieList(w: BrowserWindow, query: string): Promise<ListItem[]> {
  const counts = new Map<string, number>();
  for (const c of await session.fromPartition(w.partition).cookies.get({})) {
    const site = (c.domain ?? '').replace(/^\./, '').toLowerCase();
    if (site) counts.set(site, (counts.get(site) ?? 0) + 1);
  }
  const q = query.trim().toLowerCase();
  const sites = [...counts.entries()].filter(([s]) => !q || s.includes(q)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 500);
  w.cookieSites = sites.map(([s]) => s);
  return sites.map(([site, n], i): ListItem => ({ id: i + 1, title: site, url: '', detail: `${n} cookie${n === 1 ? '' : 's'}`, remove: 'privacy.cookie-remove' }));
}

/** Delete every cookie stored for a site (the domain itself and its dotted form) in this window's session. */
async function removeSiteCookies(w: BrowserWindow, row: number): Promise<void> {
  const site = w.cookieSites[row - 1];
  if (!site) throw new Error('that row is no longer in the list');
  const jar = session.fromPartition(w.partition).cookies;
  for (const c of await jar.get({})) {
    if ((c.domain ?? '').replace(/^\./, '').toLowerCase() !== site) continue;
    await jar.remove(`http${c.secure ? 's' : ''}://${site}${c.path ?? '/'}`, c.name);
  }
  dataChanged();
}

/** Send a session's traffic the way the proxy setting says. */
const proxyApplied = new Map<string, Promise<boolean>>();
const proxyInForce = new Map<string, string>();
/**
 * Send a session's traffic the way the proxy setting says. Requests in that session wait for this
 * to finish (see `hardenWebSession`), and connections opened under the old setting are closed, so
 * nothing keeps going the old way. If a manual proxy cannot be applied, requests are refused.
 */
function applyProxy(partition: string): void {
  const config = proxyConfig(settings.get().proxy);
  const key = JSON.stringify(config);
  if (proxyInForce.get(partition) === key) return;
  const first = !proxyInForce.has(partition);
  proxyInForce.set(partition, key);
  const ses = session.fromPartition(partition);
  proxyApplied.set(partition, ses.setProxy(config).then(async () => { if (!first) await ses.closeAllConnections(); return true; }, () => false));
}

function installIpc(): void {
  ipcMain.handle(IPC.execute, async (event, raw: unknown) => {
    const w = senderWindow(event);
    const req = parseExecuteRequest(raw);
    if (!w || !req) return { ok: false, reason: 'invalid-args', message: 'rejected' } satisfies ExecuteResult;
    if (req.source === 'palette') w.setOverlay(undefined);
    return execute(w, req.id, req.source, req.args);
  });
  ipcMain.handle(IPC.paletteSearch, (event, raw: unknown) => {
    const query = parsePaletteQuery(raw);
    if (!toolbarSender(event) || query === undefined) return [];
    return palette.search(query, 30);
  });
  ipcMain.handle(IPC.list, (event, raw: unknown) => {
    const req = parseListRequest(raw);
    const from = sender(event);
    // A panel can only be read while it is open: the toolbar view's overlay, or the list the docked sidebar shows.
    // The vertical tab strip reads no lists.
    if (!from || !req || from.role === 'tabs' || (from.role === 'toolbar' ? from.w.overlay : from.w.sidebarList()) !== req.kind) return [];
    const w = from.w;
    if (req.kind === 'passwords') {
      // Site and user name only. A password leaves the store through Copy or Fill, each after its own check.
      return logins.list(req.query).slice(0, 500).map((c): ListItem => ({
        id: c.id, title: c.origin.replace(/^https?:\/\//, ''), url: c.origin, detail: c.username ? `User: ${c.username}` : 'No user name',
        secondary: { command: 'tools.password-copy', label: 'Copy password' }, remove: 'tools.password-remove',
      }));
    }
    if (isExtraList(req.kind)) return extraList(req.kind, w, { sessions: savedSessions, quickmarks, bookmarks, settings, windows: () => [...windows] }, req.query);
    return req.kind === 'cookies' ? cookieList(w, req.query) : listItems(w, req.kind, req.query);
  });
  ipcMain.on(IPC.ready, (event) => senderWindow(event)?.sendState());
  ipcMain.on(IPC.closeOverlay, (event) => toolbarSender(event)?.dismiss());
}

/** URLs handed over by the operating system (default-browser launches, second instances). */
function urlsFromArgv(argv: readonly string[]): string[] {
  return argv.slice(1).filter((a) => /^(https?|file|gopher):\/\//i.test(a));
}

function reportLoadProblems(problems: string[]): void {
  for (const p of problems) console.warn(`profile: ${p}`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    // Links from other programs open in a normal window that is not protected, or a new one.
    const w = [...windows].find((x) => !x.isPrivate && !x.protected && !x.win.isDestroyed());
    const urls = urlsFromArgv(argv);
    if (!w) { newWindow(urls[0] ? { url: urls[0] } : {}); return; }
    for (const url of urls) w.newTab(url, 'user-command');
    w.win.focus();
  });
  app.on('will-quit', () => removePrintPreviews());
  // A password copied from Saved Passwords does not stay on the clipboard after the browser is gone.
  app.on('before-quit', (event) => {
    if (!hasCopiedPassword()) return;
    event.preventDefault();
    void clearCopiedPassword().finally(() => app.quit());
  });
  app.on('window-all-closed', () => { if (os !== 'mac') app.quit(); });
  app.on('activate', () => { if (windows.size === 0) newWindow(); });
  app.on('before-quit', () => {
    history?.flush();
    bookmarks?.flush();
    readingList?.flush();
    notes?.flush();
  });

  void app.whenReady().then(() => {
    const profile = join(app.getPath('userData'), 'profile');
    settings = new SettingsStore(join(profile, 'settings.json'), {
      layouts: layouts.map((l) => l.id),
      keymaps: catalog.keymaps.map((k) => k.id),
    });
    bookmarks = new BookmarkStore({ path: join(profile, 'bookmarks.json'), writeDelayMs: 200 });
    readingList = new ReadingList({ path: join(profile, 'reading-list.json'), writeDelayMs: 200 });
    notes = new NoteStore({ path: join(profile, 'notes.json'), writeDelayMs: 200 });
    savedSessions = new SavedSessions(join(profile, 'saved-sessions.json'));
    quickmarks = new Quickmarks(join(profile, 'quickmarks.json'));
    siteSettings = new SiteSettings(join(profile, 'site-settings.json'));
    // Development and tests only: a machine with no keychain may use Electron's fixed-key fallback.
    const weakKeychain = dev && process.platform === 'linux' && process.env['ANNE_DEV_WEAK_KEYCHAIN'] === '1';
    if (weakKeychain) safeStorage.setUsePlainTextEncryption(true);
    logins = new CredentialStore({
      // Only a real keychain counts. On Linux without one, Electron falls back to a fixed key
      // ("basic_text"), which protects nothing; passwords are then not saved at all.
      available: () => safeStorage.isEncryptionAvailable()
        && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text' || weakKeychain),
      encrypt: (plain) => safeStorage.encryptString(plain),
      decrypt: (data) => safeStorage.decryptString(data),
    }, join(profile, 'logins.json'));
    logins.onDidChange(dataChanged);
    // Development only: exercise the saved-password store against this system's keychain without
    // any window or test driver, and report through the exit code. See tools/ci/keychain-selftest.ts.
    const selftest = dev ? process.env['ANNE_DEV_KEYCHAIN_SELFTEST'] : undefined;
    if (selftest) {
      const secret = 'selftest-pa55word';
      let code = 4;
      try {
        if (selftest === 'save') { if (logins.available) { logins.put('https://selftest.example/', 'anne', secret); code = 0; } else code = 5; }
        else { const c = logins.forUrl('https://selftest.example/')[0]; code = c && logins.reveal(c.id) === secret ? 0 : 6; }
      } catch (e) { console.error(`ANNE-SELFTEST ${String(e)}`); }
      console.error(`ANNE-SELFTEST ${selftest} result ${code}`);
      // The result goes to a file and the app quits the ordinary way. (A hard exit a moment after the
      // first start can lose the key Windows keeps in the profile's "Local State", which is only
      // written a little later or on a clean shutdown; that would be the test's fault, not the store's.)
      writeFileSync(join(app.getPath('userData'), `selftest-${selftest}.txt`), String(code));
      setTimeout(() => app.quit(), selftest === 'save' ? 3000 : 0);
      return;
    }
    siteSettings.onDidChange(() => { for (const w of windows) refresh(w); });
    history = new UrlStore({ cap: 5_000, path: join(profile, 'history.json') });
    sessionPath = join(profile, 'session.json');
    const saved = readJson(sessionPath);
    previousSession = parseSession(saved.kind === 'ok' ? saved.value : undefined);
    app.on('before-quit', saveSession);
    reportLoadProblems([...settings.loadProblems, ...bookmarks.loadProblems, ...history.loadProblems, ...readingList.loadProblems, ...notes.loadProblems, ...savedSessions.loadProblems, ...quickmarks.loadProblems, ...siteSettings.loadProblems, ...logins.loadProblems]);
    previewDir = join(app.getPath('userData'), 'print-previews');
    removePrintPreviews(previewDir);
    // Words ignored last time were to last only until the browser closed. If it did not close cleanly, take them out now.
    ignoredPath = join(profile, 'ignored-words.json');
    forgetIgnoredWords(true);
    app.on('before-quit', () => forgetIgnoredWords(false));
    // Where scripts are off for every site, no service worker installed earlier may go on answering for pages.
    if (!siteSettings.defaults().javascript) void session.fromPartition(WEB_PARTITION).clearStorageData({ storages: ['serviceworkers', 'cachestorage'] });
    bookmarks.onDidChange(dataChanged);
    readingList.onDidChange(dataChanged);
    notes.onDidChange(dataChanged);
    savedSessions.onDidChange(dataChanged);
    quickmarks.onDidChange(dataChanged);
    history.onDidChange(dataChanged);
    settings.onDidChange(() => { for (const p of policies.keys()) applyProxy(p); for (const w of windows) refresh(w); });
    downloads = new Downloads(
      { windowFor: (wc) => windowFor(wc)?.win, changed: dataChanged },
      dev ? process.env['ANNE_DEV_DOWNLOAD_DIR'] || undefined : undefined,
    );

    hardenUiSession(session.fromPartition(UI_PARTITION));
    serveUi(session.fromPartition(UI_PARTITION), join(dist, 'ui'));
    registerHandlers(registry, {
      settings, bookmarks, history, downloads, site: siteSettings, readingList, notes,
      certificateInfo,
      removeSiteCookies,
      logins,
      readerShelf,
      reports: reportShelf,
      previewDir: () => previewDir,
      showMenuBar: (w, at) => {
        menuCache.delete(w);
        applyMenu(w);
        // Kept inside the window, whatever position the interface asked for.
        const { width, height } = w.win.getContentBounds();
        const x = at ? Math.max(0, Math.min(Math.round(at.x), width - 1)) : 0;
        const y = at ? Math.max(0, Math.min(Math.round(at.y), height - 1)) : 0;
        (os === 'mac' ? Menu.getApplicationMenu() : menus.get(w))?.popup({ window: w.win as Electron.BrowserWindow, x, y });
      },
      ignoreWord: async (w, word) => {
        const ses = w.activeContents?.session;
        // The engine keeps its word list only for sessions that are stored, which a private window's is not.
        if (!ses || !ses.isPersistent()) return 'unavailable';
        if ((await ses.listWordsInSpellCheckerDictionary()).includes(word)) return 'known';
        // Written down before it is added, so a crash cannot leave the word in the dictionary for good.
        ignoredWords.push(word);
        writeJsonAtomic(ignoredPath, { version: 1, words: ignoredWords });
        ses.addWordToSpellCheckerDictionary(word);
        return 'ignored';
      },
      languages: () => locales.map((l) => ({ code: l.language, name: l.name })),
      newWindow: (o) => void newWindow(o ?? {}),
      windows: () => [...windows],
      reopenWindow: () => {
        const saved = closedWindows.pop();
        if (!saved) return false;
        newWindow({ saved });
        return true;
      },
      restart: () => { app.relaunch(); app.quit(); },
      troubleshooting,
      restoreSession: () => {
        const { windows: saved } = previousSession;
        previousSession = { version: 2, windows: [] };
        for (const w of saved) newWindow({ saved: w });
        return saved.length;
      },
      layoutIds: () => layouts.map((l) => l.id),
      keymapIds: () => catalog.keymaps.map((k) => k.id),
      clearData,
      pageInfo,
    });
    // Files, copy helpers, sessions, quickmarks, Speed Dial, reloading, tools and reports.
    registerExtras(registry, {
      settings, bookmarks, site: siteSettings, sessions: savedSessions, quickmarks,
      windows: () => [...windows],
      newWindow: (o) => void newWindow(o),
      listsChanged: dataChanged,
    });
    palette = new PaletteIndex(
      registry.visible().filter((c) => (c.args ?? []).every((a) => a.optional)),
      (id) => !registry.hasHandler(id) && registry.get(id)?.status !== 'stub',
    );
    installIpc();
    const first = urlsFromArgv(process.argv)[0];
    newWindow(first ? { url: first } : {});
  });
}
