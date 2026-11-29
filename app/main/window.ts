import { BaseWindow, dialog, type Input, shell, type WebContents, WebContentsView } from 'electron';
import type { Catalog } from '../core/catalog/types.ts';
import type { SettingsStore } from '../core/data/settings.ts';
import type { UrlStore } from '../core/data/url-store.ts';
import { BAR_ROOT, type BookmarkStore, MENU_ROOT } from '../core/data/bookmark-store.ts';
import { IPC, type FindState, type Overlay, type WindowState, type ListItem, type BookmarkForm, type BookmarkPanel, type ListKind, type SidebarPanel } from '../core/ipc.ts';
import { securityOf, shownButtons, textSizeCss } from '../core/toolbar.ts';
import { chordFromInput, isTypingChord, type OS } from '../core/keys/chord.ts';
import { displayBinding, KeyDispatcher, type KeyResult, resolveKeymap, type ResolvedBinding } from '../core/keys/resolver.ts';
import type { ContextTarget } from '../core/menu/context.ts';
import { permissionLabel } from '../core/security/permissions.ts';
import {
  CHROME_ORIGIN, decideFrameNavigation, decideNavigation, displayUrl, type Initiator, interpretAddressInput,
  type NavigationDecision, PAGES_ORIGIN, RUFFLE_BASE, searchUrl,
} from '../core/security/url-policy.ts';
import type { Context } from '../core/when/when.ts';
import { adopt, flashTabs, uiPreferences, webPreferences } from './security.ts';
import { SEARCH_ENGINES } from '../core/data/settings.ts';
import { type SiteSettings, siteOf, SWITCHES } from '../core/security/site-settings.ts';

/** Heights in the UI view; they must match app/ui/chrome.css. */
const TABS_HEIGHT = 34;
const BAR_HEIGHT = 42;
const BOOKMARKS_HEIGHT = 28;
const STATUS_HEIGHT = 22;
const FIND_HEIGHT = 36;
const NOTICE_HEIGHT = 28;
/** The docked sidebar's width, and the height of its header row (the web panel starts below it). */
const SIDEBAR_WIDTH = 300;
const SIDEBAR_HEAD = 36;
/** A floating web panel's margin from the window's edges. */
const FLOAT_MARGIN = 12;
const SEQUENCE_TIMEOUT_MS = 1000;
const MAX_CLOSED = 25;
const MAX_FIND_TEXT = 1000;
export const HOME_URL = `${PAGES_ORIGIN}/home`;

interface Tab {
  id: number;
  view: WebContentsView;
}

export interface WindowHost {
  catalog: Catalog;
  os: OS;
  preload: string;
  settings: SettingsStore;
  bookmarks: BookmarkStore;
  site: SiteSettings;
  history: UrlStore;
  /** Counter that changes whenever bookmarks, history or downloads change. */
  listVersion(): number;
  downloadCount(): number;
  /** Run a catalog command for this window. */
  execute(win: BrowserWindow, id: string, source: 'key' | 'internal', args?: Record<string, unknown>): void;
  /** Show the context menu for a click in this window. */
  contextMenu(win: BrowserWindow, target: ContextTarget): void;
  /** The window's context changed: menus and UI state need refreshing. */
  changed(win: BrowserWindow): void;
  closed(win: BrowserWindow): void;
}

/**
 * A key mode that reads the keyboard itself for a while: link hints, a mark's letter. Keys reach it
 * here in the main process, before the page sees them.
 */
export interface KeyCapture {
  /** Shown in the toolbar's mode badge. */
  label: string;
  /** The tab it belongs to. It ends when that tab stops being shown, navigates or closes. */
  contents: WebContents;
  /** A key press in that tab. True if the key was used; it then reaches neither the page nor the key dispatcher. */
  key(input: Input): boolean;
  /** Called once when the mode ends, for whatever reason. */
  end(): void;
}

export interface WindowOptions {
  partition: string;
  isPrivate: boolean;
}

let nextTabId = 1;

/** One browser window: the UI view on top, one view per tab below it. */
/** Address as modern browsers show it at rest: no scheme for web pages, no `www.`, no lone trailing slash. */
function shortUrl(full: string): string {
  return full.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/^([^/?#]+)\/$/, '$1');
}

/** The last address each tab was asked to load, for tabs whose navigation has not committed yet. */
const requested = new WeakMap<WebContents, string>();

/** The text-size style sheet inserted into each page, so it can be taken out again. */
const textSheets = new WeakMap<WebContents, { css: string; key: Promise<string> }>();

export class BrowserWindow {
  readonly win: BaseWindow;
  readonly ui: WebContentsView;
  /** The status bar: a second, tiny view of the browser UI at the bottom of the window. */
  private readonly statusView: WebContentsView;
  /** The docked sidebar: a third view of the browser UI, created when first shown. */
  private sidebarView: WebContentsView | undefined;
  private sidebarAttached = false;
  /** The web panel: an ordinary web page (the window's web session, no bridge) guarded like a tab. Never in `tabs`. */
  private webPanel: Tab | undefined;
  private webPanelAttached = false;
  /** The sidebar is showing, and which panel it shows. */
  sidebarOpen = false;
  sidebarPanel: SidebarPanel = 'bookmarks';
  /** The sidebar position this window last laid itself out for. */
  private sidebarPositionShown: 'left' | 'right' | 'floating';
  /** Address of the link under the pointer in the active tab. */
  private hover = '';
  /** The folder the bookmarks panel shows, and its open form. */
  bookmarkFolder = MENU_ROOT;
  private bookmarkForm: BookmarkForm | undefined;
  /** Sites shown in the cookie list, by row id (the list is rebuilt each time it is read). */
  cookieSites: string[] = [];
  /** Order of the history list. */
  historySort: 'date' | 'title' | 'address' | 'visits' = 'date';
  readonly partition: string;
  readonly isPrivate: boolean;
  private readonly tabs: Tab[] = [];
  private active: Tab | undefined;
  private readonly closed: string[] = [];
  private readonly keys: KeyDispatcher;
  private bindings: ResolvedBinding[];
  private sequenceTimer: NodeJS.Timeout | undefined;
  private noticeTimer: NodeJS.Timeout | undefined;
  private notice: string | undefined;
  private focusAddress = 0;
  private focusBookmarksBar = 0;
  private focusFind = 0;
  private externalPromptOpen = false;
  /** Permission prompts are shown one at a time. */
  private promptQueue: Promise<unknown> = Promise.resolve();
  private findOpen = false;
  private findText = '';
  private findResult: FindState = {};
  /** The tab the current find session belongs to. */
  private findTab: Tab | undefined;
  overlay: Overlay | undefined;
  modal = false;
  /** A key mode reading the keyboard (hints, a mark's letter), if one is active. */
  private capture: KeyCapture | undefined;
  /** The next key pressed in the page goes to the page, not to the key dispatcher. */
  private passNext = false;
  /** The find bar searches as the text is typed (otherwise when Enter is pressed). Per window, not stored. */
  private findIncremental = true;
  layout: string;
  keymap: string;

  private readonly host: WindowHost;

  constructor(host: WindowHost, options: WindowOptions) {
    this.host = host;
    this.partition = options.partition;
    this.isPrivate = options.isPrivate;
    const settings = host.settings.get();
    this.layout = settings.layout;
    this.keymap = settings.keymap;
    this.sidebarPositionShown = settings.sidebar.position;
    this.win = new BaseWindow({
      width: 1200, height: 800, minWidth: 480, minHeight: 320, show: false,
      title: this.isPrivate ? "Anne's Browser (Private)" : "Anne's Browser",
    });
    this.ui = new WebContentsView({ webPreferences: uiPreferences(host.preload) });
    this.ui.setBackgroundColor('#00000000');
    adopt(this.ui.webContents);
    this.win.contentView.addChildView(this.ui);

    this.bindings = resolveKeymap(host.catalog.keymaps, this.keymap, host.os);
    this.keys = new KeyDispatcher(this.bindings);

    // The UI never navigates and never opens windows.
    this.ui.webContents.on('will-navigate', (e) => e.preventDefault());
    this.ui.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.ui.webContents.on('before-input-event', (event, input) => this.onKey(event, input, false));
    this.ui.webContents.on('context-menu', (_e, params) => host.contextMenu(this, toTarget(params, true)));
    void this.ui.webContents.loadURL(`${CHROME_ORIGIN}/index.html`);

    this.statusView = new WebContentsView({ webPreferences: uiPreferences(host.preload) });
    adopt(this.statusView.webContents);
    this.statusView.webContents.on('will-navigate', (e) => e.preventDefault());
    this.statusView.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    this.win.contentView.addChildView(this.statusView);
    void this.statusView.webContents.loadURL(`${CHROME_ORIGIN}/index.html#status`);
    this.statusView.webContents.on('did-finish-load', () => this.sendState());

    this.win.on('resize', () => this.relayout());
    this.win.on('enter-full-screen', () => this.changed());
    this.win.on('leave-full-screen', () => this.changed());
    // Detach every view before the window is destroyed: a native window torn down with web views
    // still attached can bring the whole process down.
    this.win.on('close', () => {
      for (const child of [...this.win.contentView.children]) this.win.contentView.removeChildView(child);
      for (const wc of this.allContents()) {
        if (!wc.isDestroyed()) wc.close();
      }
    });
    this.win.on('closed', () => {
      clearTimeout(this.sequenceTimer);
      clearTimeout(this.noticeTimer);
      for (const wc of this.allContents()) {
        if (!wc.isDestroyed()) wc.close();
      }
      host.closed(this);
    });
    this.relayout();
    this.win.show();
  }

  // ---- state ----

  get activeContents(): WebContents | undefined {
    return this.active?.view.webContents;
  }

  get paletteOpen(): boolean {
    return this.overlay === 'palette';
  }

  /** Every web contents of this window: tabs, the web panel and the three views of the UI. */
  private allContents(): WebContents[] {
    return [...this.tabs.map((t) => t.view.webContents), ...(this.webPanel ? [this.webPanel.view.webContents] : []),
      this.ui.webContents, this.statusView.webContents, ...(this.sidebarView ? [this.sidebarView.webContents] : [])];
  }

  /** True if `wc` is one of this window's tabs, its web panel, its UI or its sidebar. */
  owns(wc: WebContents): boolean {
    return wc === this.ui.webContents || wc === this.sidebarView?.webContents || this.isWebPanel(wc) || this.tabs.some((t) => t.view.webContents === wc);
  }

  /** True if `wc` is the browser's own interface in this window (toolbar or sidebar), not a page. */
  isUiContents(wc: WebContents | null | undefined): boolean {
    return !!wc && (wc === this.ui.webContents || wc === this.sidebarView?.webContents);
  }

  isWebPanel(wc: WebContents | null | undefined): boolean {
    return !!wc && wc === this.webPanel?.view.webContents;
  }

  /**
   * Which of this window's interface views sent a message, if the sender is its top frame at the UI
   * origin: the toolbar view or the docked sidebar. The status bar is never a sender.
   */
  uiRole(wc: WebContents, frameUrl: string | undefined, isMainFrame: boolean): 'toolbar' | 'sidebar' | undefined {
    if (!isMainFrame || frameUrl === undefined || !frameUrl.startsWith(`${CHROME_ORIGIN}/`)) return undefined;
    if (wc === this.ui.webContents) return 'toolbar';
    if (this.sidebarView && wc === this.sidebarView.webContents) return 'sidebar';
    return undefined;
  }

  isUiSender(wc: WebContents, frameUrl: string | undefined, isMainFrame: boolean): boolean {
    return this.uiRole(wc, frameUrl, isMainFrame) !== undefined;
  }

  private pageUrl(): string {
    return this.activeContents?.getURL() ?? '';
  }

  context(): Context {
    const settings = this.host.settings.get();
    const { bars } = settings;
    const site = this.host.site.defaults();
    const wc = this.activeContents;
    let scheme = '';
    try { scheme = wc ? new URL(wc.getURL()).protocol.slice(0, -1) : ''; } catch { /* no page yet */ }
    return {
      'tab.count': this.tabs.length,
      'tab.canGoBack': wc?.navigationHistory.canGoBack() ?? false,
      'tab.canGoForward': wc?.navigationHistory.canGoForward() ?? false,
      'tab.isLoading': wc?.isLoadingMainFrame() ?? false,
      'tab.hasClosed': this.closed.length > 0,
      'page.scheme': scheme,
      'page.zoom': wc?.getZoomFactor() ?? 1,
      'page.isBookmarked': wc ? this.host.bookmarks.has(wc.getURL()) : false,
      'window.isFullScreen': this.win.isFullScreen(),
      'window.isPrivate': this.isPrivate,
      'input.modal': this.modal,
      'tab.caretBrowsing': wc?.isCaretBrowsingEnabled() ?? false,
      'ui.findIncremental': this.findIncremental,
      'ui.paletteOpen': this.paletteOpen,
      'ui.overlay': this.overlay ?? '',
      'ui.findOpen': this.findOpen,
      'ui.layout': this.layout,
      'ui.keymap': this.keymap,
      'downloads.count': this.host.downloadCount(),
      'bar.tabs': bars.tabs,
      'bar.toolbar': bars.toolbar,
      'bar.address': bars.address,
      'bar.bookmarks': bars.bookmarks,
      'bar.status': bars.status,
      'bar.menu': bars.menu,
      'ui.fullUrls': settings.fullUrls,
      'ui.sidebar': this.sidebarOpen,
      'ui.sidebarPosition': settings.sidebar.position,
      'ui.toolbarLocked': settings.toolbar.locked,
      'ui.textSize': settings.textSize,
      'privacy.javascript': site.javascript,
      'privacy.referrer': site.referrer,
      'privacy.popupsBlocked': !site.popups,
      'privacy.httpsOnly': site.httpsOnly,
    };
  }

  state(): WindowState {
    const wc = this.activeContents;
    const url = wc?.getURL() ?? '';
    const settings = this.host.settings.get();
    const { bars } = settings;
    const address = wc && url !== HOME_URL ? displayUrl(url) : '';
    return {
      bars: { tabs: bars.tabs, toolbar: bars.toolbar, address: bars.address, bookmarks: bars.bookmarks, status: bars.status },
      ...(!settings.fullUrls && address && { addressShort: shortUrl(address) }),
      ...(bars.bookmarks && { bookmarksBar: this.host.bookmarks.list(BAR_ROOT).filter((n) => n.kind !== 'separator').slice(0, 60)
        .map((n) => ({ id: n.id, title: (n.title || displayUrl(n.url ?? '')).slice(0, 60), ...(n.kind === 'folder' && { folder: true }) })) }),
      ...(this.bookmarksShown() && { bookmarks: this.bookmarkPanel() }),
      toolbar: { buttons: shownButtons(settings.toolbar.buttons, this.hasMenuButton()), locked: settings.toolbar.locked },
      ...(wc && securityOf(url) !== undefined && { security: securityOf(url)! }),
      ...(this.sidebarOpen && { sidebar: {
        panel: this.sidebarPanel, docked: settings.sidebar.position !== 'floating', position: settings.sidebar.position,
        ...(this.webPanel && { webPanel: displayUrl(this.webPanel.view.webContents.getURL() || requested.get(this.webPanel.view.webContents) || '').slice(0, 500) }),
      } }),
      ...(bars.status && this.hover && { status: this.hover }),
      ...(this.overlay === 'settings' && { prefs: {
        layout: this.layout,
        layouts: [...this.host.catalog.layouts.map((l) => ({ id: l.id, label: l.label })), { id: 'everything', label: 'Everything' }],
        keymap: this.keymap,
        keymaps: this.host.catalog.keymaps.map((k) => ({ id: k.id, label: k.label ?? k.id })),
        engine: Object.entries(SEARCH_ENGINES).find(([, e]) => e.template === settings.searchTemplate)?.[0] ?? '',
        engines: Object.entries(SEARCH_ENGINES).map(([id, e]) => ({ id, label: e.label })),
        homePage: displayUrl(settings.homePage),
        bars: { ...bars },
        fullUrls: settings.fullUrls,
        readOnly: this.isPrivate,
        toolbar: { buttons: [...settings.toolbar.buttons], locked: settings.toolbar.locked },
        textSize: settings.textSize,
        sidebarPosition: settings.sidebar.position,
        proxy: { ...settings.proxy },
        contactSet: Object.fromEntries(Object.entries(settings.contact).map(([k, v]) => [k, v !== ''])) as never,
        privacy: this.host.site.defaults(),
        ...(siteOf(url) !== undefined && { site: {
          host: siteOf(url)!,
          rules: Object.fromEntries(SWITCHES.map((k) => { const v = this.host.site.rule(siteOf(url)!)[k]; return [k, v === undefined ? 'default' : v ? 'allow' : 'block']; })) as Record<typeof SWITCHES[number], 'default' | 'allow' | 'block'>,
        } }),
      } }),
      tabs: this.tabs.map((t) => ({
        id: t.id,
        title: (t.view.webContents.getTitle() || 'New Tab').slice(0, 200),
        active: t === this.active,
        loading: t.view.webContents.isLoadingMainFrame(),
      })),
      address: wc && url !== HOME_URL ? displayUrl(url) : '',
      canGoBack: wc?.navigationHistory.canGoBack() ?? false,
      canGoForward: wc?.navigationHistory.canGoForward() ?? false,
      loading: wc?.isLoadingMainFrame() ?? false,
      ...(this.overlay !== undefined && { overlay: this.overlay }),
      ...(this.findOpen && { find: { ...this.findResult, text: this.findText, ...(!this.findIncremental && { incremental: false as const }) } }),
      focusFind: this.focusFind,
      listVersion: this.host.listVersion(),
      listView: `${this.bookmarkFolder}:${this.historySort}`,
      isPrivate: this.isPrivate,
      isBookmarked: wc ? this.host.bookmarks.has(url) : false,
      modal: this.modal,
      ...(this.keyMode() !== undefined && { keyMode: this.keyMode()! }),
      focusAddress: this.focusAddress,
      focusBookmarks: this.focusBookmarksBar,
      ...(this.notice !== undefined && { notice: this.notice }),
    };
  }

  sendState(): void {
    const s = this.state();
    if (!this.ui.webContents.isDestroyed()) this.ui.webContents.send(IPC.state, s);
    if (!this.statusView.webContents.isDestroyed()) this.statusView.webContents.send(IPC.state, s);
    if (this.sidebarView && !this.sidebarView.webContents.isDestroyed()) this.sidebarView.webContents.send(IPC.state, s);
  }

  /** The window's layout puts every menu behind one toolbar button, with no menu bar. */
  hasMenuButton(): boolean {
    return this.host.catalog.layouts.find((l) => l.id === this.layout)?.menuButton === true;
  }

  /**
   * Apply the profile's presentation settings: menu bar visibility, the space each bar takes, the
   * sidebar's position and the text size. Called after every change, so each step is cheap when
   * nothing changed.
   */
  applyBars(): void {
    if (this.win.isDestroyed()) return;
    const settings = this.host.settings.get();
    this.win.setMenuBarVisibility(settings.bars.menu && !this.hasMenuButton());
    // The position was changed from another window: this one's sidebar closes rather than jump.
    if (settings.sidebar.position !== this.sidebarPositionShown) {
      this.sidebarPositionShown = settings.sidebar.position;
      if (this.sidebarOpen) { this.sidebarOpen = false; this.changed(); }
    }
    for (const t of [...this.tabs, ...(this.webPanel ? [this.webPanel] : [])]) this.applyTextSize(t.view.webContents, false);
    this.relayout();
  }

  /** The sidebar is about to move: lay out for the new position without treating it as a change made elsewhere. */
  sidebarPositionChanged(position: 'left' | 'right' | 'floating'): void {
    this.sidebarPositionShown = position;
  }

  /**
   * Put the text-size style sheet into a page, or take it out. It is a user style sheet: it wins over
   * the page's own rules for the root font size, and it is a constant chosen by size, never page text.
   * A new document starts without it, so it is inserted again each time a page is ready.
   */
  private applyTextSize(wc: WebContents, newDocument: boolean): void {
    if (wc.isDestroyed()) return;
    const css = textSizeCss(this.host.settings.get().textSize);
    const previous = textSheets.get(wc);
    if (!newDocument && previous?.css === css) return;
    textSheets.delete(wc);
    if (previous && !newDocument) void previous.key.then((k) => (k && !wc.isDestroyed() ? wc.removeInsertedCSS(k) : undefined)).catch(() => {});
    if (css) textSheets.set(wc, { css, key: wc.insertCSS(css, { cssOrigin: 'user' }).catch(() => '') });
  }

  private changed(): void {
    this.host.changed(this);
  }

  keysFor(command: string): string[] | undefined {
    return displayBinding(this.bindings, command);
  }

  setKeymap(id: string): void {
    this.bindings = resolveKeymap(this.host.catalog.keymaps, id, this.host.os);
    this.keys.setBindings(this.bindings);
    this.keymap = id;
    if (!this.bindings.some((b) => b.when?.includes('input.modal'))) this.modal = false;
    this.changed();
  }

  setLayout(id: string): void {
    this.layout = id;
    this.changed();
  }

  /** What the mode badge shows besides MODAL: an active key mode, a pending pass-through key, caret browsing. */
  private keyMode(): string | undefined {
    if (this.capture) return this.capture.label.slice(0, 40);
    if (this.passNext) return 'PASS NEXT KEY';
    return this.activeContents?.isCaretBrowsingEnabled() ? 'CARET' : undefined;
  }

  /** Start a key mode, ending any other. Keyboard focus goes to its tab. */
  setKeyCapture(capture: KeyCapture): void {
    this.endKeyCapture();
    this.passNext = false;
    this.capture = capture;
    this.keys.reset();
    capture.contents.focus();
    this.changed();
  }

  /** End the active key mode (only `which`, if given). */
  endKeyCapture(which?: KeyCapture): void {
    const c = this.capture;
    if (!c || (which && which !== c)) return;
    this.capture = undefined;
    try { c.end(); } catch { /* the page may be gone */ }
    if (!this.win.isDestroyed()) this.changed();
  }

  /** Send the next key typed in the page to the page, whatever the keymap binds it to. */
  passNextKey(): void {
    this.endKeyCapture();
    this.passNext = true;
    this.keys.reset();
    this.activeContents?.focus();
    this.changed();
  }

  /** Run another catalog command for this window, as the browser itself (its own checks still apply). */
  runCommand(id: string, args?: Record<string, unknown>): void {
    this.host.execute(this, id, 'internal', args);
  }

  /** Send the window's state again (after a change the window cannot see, such as caret browsing). */
  refreshState(): void {
    this.changed();
  }

  /** Switch find-as-you-type on or off for this window; turning it on opens the find bar. */
  toggleFindIncremental(): void {
    this.findIncremental = !this.findIncremental;
    this.showNotice(this.findIncremental ? 'Find as you type: the page is searched while you type.' : 'Find as you type is off: press Enter in the find bar to search.');
    this.openFind();
  }

  setModal(on: boolean): void {
    this.modal = on;
    this.keys.reset();
    if (on) this.activeContents?.focus();
    this.changed();
  }

  showNotice(text: string): void {
    this.notice = text.slice(0, 300);
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => { this.notice = undefined; this.relayout(); this.sendState(); }, 6000);
    this.relayout();
    this.sendState();
  }

  clearClosedTabs(): void {
    this.closed.length = 0;
    this.changed();
  }

  // ---- layout ----

  private relayout(): void {
    if (this.win.isDestroyed()) return;
    const { width, height } = this.win.getContentBounds();
    const { bars, sidebar } = this.host.settings.get();
    const top = (bars.tabs ? TABS_HEIGHT : 0) + (bars.toolbar || bars.address ? BAR_HEIGHT : 0) + (bars.bookmarks ? BOOKMARKS_HEIGHT : 0)
      + (this.findOpen ? FIND_HEIGHT : 0) + (this.notice ? NOTICE_HEIGHT : 0);
    const bottom = bars.status ? STATUS_HEIGHT : 0;
    const pageHeight = Math.max(0, height - top - bottom);
    // A docked sidebar takes a strip beside the page, which is narrowed to make room.
    const docked = this.sidebarOpen && sidebar.position !== 'floating';
    const sideWidth = docked ? Math.min(SIDEBAR_WIDTH, Math.max(0, width - 200)) : 0;
    const sideX = sidebar.position === 'left' ? 0 : width - sideWidth;
    // While an overlay is open the UI covers the page; otherwise it is only the toolbar strip.
    this.ui.setBounds({ x: 0, y: 0, width, height: this.overlay ? height : top });
    this.statusView.setBounds({ x: 0, y: height - bottom, width, height: bottom });
    this.active?.view.setBounds({ x: docked && sidebar.position === 'left' ? sideWidth : 0, y: top, width: width - sideWidth, height: pageHeight });
    if (docked) {
      const view = this.ensureSidebarView();
      this.attachBelowUi(view, this.sidebarAttached);
      this.sidebarAttached = true;
      view.setBounds({ x: sideX, y: top, width: sideWidth, height: pageHeight });
    } else if (this.sidebarView && this.sidebarAttached) {
      this.win.contentView.removeChildView(this.sidebarView);
      this.sidebarAttached = false;
    }
    const web = this.sidebarOpen && this.sidebarPanel === 'web' ? this.webPanel?.view : undefined;
    if (web) {
      this.attachBelowUi(web, this.webPanelAttached);
      this.webPanelAttached = true;
      if (docked) web.setBounds({ x: sideX, y: top + SIDEBAR_HEAD, width: sideWidth, height: Math.max(0, pageHeight - SIDEBAR_HEAD) });
      else {
        // Floating: over the right-hand part of the page, which keeps its full size underneath.
        const w = Math.min(SIDEBAR_WIDTH + 60, Math.round(width * 0.45));
        web.setBounds({ x: width - w - FLOAT_MARGIN, y: top + FLOAT_MARGIN, width: w, height: Math.max(0, pageHeight - 2 * FLOAT_MARGIN) });
      }
    } else if (this.webPanel && this.webPanelAttached) {
      this.win.contentView.removeChildView(this.webPanel.view);
      this.webPanelAttached = false;
    }
  }

  /** Attach a view above the page but below the UI view, so an open overlay still covers it. */
  private attachBelowUi(view: WebContentsView, attached: boolean): void {
    if (attached) return;
    const index = this.win.contentView.children.indexOf(this.ui);
    this.win.contentView.addChildView(view, index < 0 ? undefined : index);
  }

  private ensureSidebarView(): WebContentsView {
    if (this.sidebarView) return this.sidebarView;
    const view = new WebContentsView({ webPreferences: uiPreferences(this.host.preload) });
    const wc = view.webContents;
    adopt(wc);
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('before-input-event', (event, input) => this.onKey(event, input, false));
    wc.on('context-menu', (_e, params) => this.host.contextMenu(this, toTarget(params, true)));
    wc.on('did-finish-load', () => this.sendState());
    void wc.loadURL(`${CHROME_ORIGIN}/index.html#sidebar`);
    this.sidebarView = view;
    return view;
  }

  // ---- sidebar ----

  /** The list the docked sidebar shows, if any: the only list a request from the sidebar view may read. */
  sidebarList(): ListKind | undefined {
    return this.sidebarOpen && this.sidebarPositionShown !== 'floating' && this.sidebarPanel !== 'web' ? this.sidebarPanel : undefined;
  }

  private bookmarksShown(): boolean {
    return this.overlay === 'bookmarks' || this.sidebarList() === 'bookmarks';
  }

  /**
   * Show the sidebar on a panel (the last one shown if none is given). With `toggle`, a sidebar
   * already showing that panel is hidden instead. Floating, a list is the ordinary overlay panel and
   * the web panel floats over the right of the page.
   */
  showSidebar(panel?: SidebarPanel, toggle = true): void {
    const p = panel ?? this.sidebarPanel;
    const floating = this.host.settings.get().sidebar.position === 'floating';
    const showing = this.sidebarOpen && this.sidebarPanel === p && (!floating || p === 'web' || this.overlay === p);
    if (toggle && showing) return this.closeSidebar();
    if (p === 'web' && !this.webPanel) {
      const saved = this.host.settings.get().sidebar.webPanel;
      if (saved) this.loadWebPanel(saved);
      else if (floating) return this.showNotice('There is no web panel yet. Open a page, then choose Add Web Panel.');
    }
    this.sidebarPanel = p;
    this.sidebarOpen = true;
    if (floating && p !== 'web') { this.setOverlay(p); this.changed(); return; }
    this.relayout();
    this.changed();
  }

  closeSidebar(): void {
    if (!this.sidebarOpen) return;
    const floatingList = this.host.settings.get().sidebar.position === 'floating' && this.sidebarPanel !== 'web';
    this.sidebarOpen = false;
    if (floatingList && this.overlay === this.sidebarPanel) return this.setOverlay(undefined);
    this.activeContents?.focus();
    this.relayout();
    this.changed();
  }

  /** Keep a web page in the web panel and show it. Only http and https pages, under the same policy as a typed address. */
  openWebPanel(url: string): void {
    this.loadWebPanel(url);
    this.showSidebar('web', false);
  }

  private loadWebPanel(url: string): void {
    const decision = decideNavigation({ url, initiator: 'user-command' });
    if (decision.action !== 'allow' || !/^https?:\/\//i.test(decision.url)) throw new Error('only web pages can be kept in a web panel');
    if (!this.webPanel) {
      // An ordinary web page: the window's own web session, no preload, the tab rules.
      const view = new WebContentsView({ webPreferences: webPreferences(this.partition) });
      const panel: Tab = { id: 0, view };
      adopt(view.webContents);
      this.guard(view.webContents, panel);
      this.webPanel = panel;
    }
    const wc = this.webPanel.view.webContents;
    requested.set(wc, decision.url);
    wc.loadURL(decision.url).catch(() => { /* failures are reported by did-fail-load */ });
  }

  removeWebPanel(): void {
    const panel = this.webPanel;
    if (panel) {
      if (this.webPanelAttached) this.win.contentView.removeChildView(panel.view);
      this.webPanelAttached = false;
      this.webPanel = undefined;
      if (!panel.view.webContents.isDestroyed()) panel.view.webContents.close();
    }
    if (this.sidebarOpen && this.sidebarPanel === 'web' && this.host.settings.get().sidebar.position === 'floating') this.sidebarOpen = false;
    this.relayout();
    this.changed();
  }

  /** Open an overlay (palette or a list panel), or close it with `undefined`. */
  setOverlay(overlay: Overlay | undefined): void {
    if (this.overlay === overlay) return;
    this.overlay = overlay;
    // A floating sidebar list is that overlay: it closes with it.
    if (this.sidebarOpen && this.sidebarPanel !== 'web' && this.sidebarPositionShown === 'floating' && overlay !== this.sidebarPanel) this.sidebarOpen = false;
    if (overlay) {
      this.endKeyCapture();
      this.win.contentView.addChildView(this.ui); // re-adding raises it above the tab
      this.ui.webContents.focus();
    } else {
      this.activeContents?.focus();
    }
    this.relayout();
    this.changed();
  }

  /** Open the overlay, or close it if it is already the one showing. */
  toggleOverlay(overlay: Overlay): void {
    this.setOverlay(this.overlay === overlay ? undefined : overlay);
  }

  /** Keyboard focus to the bookmarks bar, or the bookmarks panel when the bar is hidden. */
  focusBookmarks(): void {
    if (!this.host.settings.get().bars.bookmarks) return this.showBookmarks();
    this.focusBookmarksBar++;
    this.ui.webContents.focus();
    this.changed();
  }

  focusAddressBar(): void {
    this.focusAddress++;
    this.ui.webContents.focus();
    this.sendState();
  }

  // ---- find in page ----

  openFind(): void {
    this.findOpen = true;
    this.focusFind++;
    this.ui.webContents.focus();
    this.relayout();
    this.changed();
  }

  /** Search the active tab. With no text, repeat the last search, or open the find bar if there is none. */
  find(text: string | undefined, forward: boolean): void {
    const wc = this.activeContents;
    if (!wc) return;
    const query = (text ?? this.findText).slice(0, MAX_FIND_TEXT);
    if (text === undefined && query === '') return this.openFind();
    if (!this.findOpen) { this.findOpen = true; this.relayout(); }
    if (query === '') {
      wc.stopFindInPage('clearSelection');
      this.findText = '';
      this.findResult = {};
      this.changed();
      return;
    }
    // Electron's `findNext: true` starts a new search session; follow-up requests step through matches.
    const newSession = query !== this.findText || this.findTab !== this.active;
    this.findText = query;
    this.findTab = this.active;
    wc.findInPage(query, { forward, findNext: newSession, matchCase: false });
    this.changed();
  }

  closeFind(): void {
    if (!this.findOpen) return;
    this.findTab?.view.webContents.stopFindInPage('keepSelection');
    this.findOpen = false;
    this.findResult = {};
    this.findTab = undefined;
    this.activeContents?.focus();
    this.relayout();
    this.changed();
  }

  // ---- tabs ----

  newTab(url: string = this.host.settings.get().homePage, initiator: Initiator = 'internal', from?: string, options: { background?: boolean; afterActive?: boolean } = {}): void {
    // A tab requested by page content is created only if its address is allowed; otherwise the
    // refusal (notice, external-app prompt or command) happens without leaving an empty tab behind.
    if (initiator === 'web-content') {
      const decision = decideNavigation({ url, initiator, ...(from !== undefined && { from }) });
      if (decision.action !== 'allow') return this.handleRefused(decision, url, initiator);
    }
    const view = new WebContentsView({ webPreferences: webPreferences(this.partition) });
    const tab: Tab = { id: nextTabId++, view };
    const wc = view.webContents;
    adopt(wc);
    this.guard(wc, tab);
    const at = options.afterActive && this.active ? this.tabs.indexOf(this.active) + 1 : this.tabs.length;
    this.tabs.splice(at, 0, tab);
    // A background tab loads without taking the window from the page being read.
    if (options.background && this.active) this.changed();
    else this.select(tab);
    this.navigate(url, initiator, from, wc);
  }

  private bookmarkPanel(): BookmarkPanel {
    const b = this.host.bookmarks;
    if (!b.isFolder(this.bookmarkFolder)) this.bookmarkFolder = MENU_ROOT;
    const folders: { id: number; path: string }[] = [];
    const walk = (f: number) => {
      folders.push({ id: f, path: b.path(f).join(' › ') });
      for (const n of b.list(f)) if (n.kind === 'folder' && folders.length < 500) walk(n.id);
    };
    walk(MENU_ROOT);
    walk(BAR_ROOT);
    return { folder: this.bookmarkFolder, path: b.path(this.bookmarkFolder), folders, ...(this.bookmarkForm && { form: { ...this.bookmarkForm } }) };
  }

  /** Open the bookmarks panel at a folder (and close any form). */
  showBookmarks(folder?: number): void {
    if (folder !== undefined) {
      if (!this.host.bookmarks.isFolder(folder)) throw new Error('not a bookmark folder');
      this.bookmarkFolder = folder;
    }
    this.bookmarkForm = undefined;
    if (this.bookmarksShown()) this.changed();
    else this.setOverlay('bookmarks');
  }

  /** Open the bookmarks panel with a form to fill in. */
  openBookmarkForm(form: BookmarkForm): void {
    this.bookmarkForm = form;
    if (this.bookmarksShown()) this.changed();
    else this.setOverlay('bookmarks');
  }

  closeBookmarkForm(): void {
    this.bookmarkForm = undefined;
    this.changed();
  }

  /** The bookmarks panel's rows: the open folder's contents, or every bookmark matching a search. */
  bookmarkList(query: string): ListItem[] {
    const b = this.host.bookmarks;
    const when = (t: number) => (t ? `Added ${new Date(t).toLocaleString()}` : '');
    const bookmarkRow = (n: { id: number; title: string; url?: string; time: number; read?: boolean }): ListItem => ({
      id: n.id, title: n.title, url: displayUrl(n.url ?? '').slice(0, 500), detail: `${when(n.time)}${n.read ? ' · read' : ''}`,
      open: 'bookmark.open', remove: 'bookmark.remove', secondary: { command: 'bookmark.properties', label: 'Edit' },
    });
    if (query.trim()) return b.search(query, 500).map((e) => bookmarkRow({ ...e, ...(b.node(e.id)?.read && { read: true }) }));
    const rows: ListItem[] = [];
    const up = b.parentOf(this.bookmarkFolder);
    if (up !== undefined) rows.push({ id: up, title: `↑ ${b.node(up)?.title ?? 'Up'}`, url: '', detail: 'Up one folder', open: 'bookmark.show' });
    for (const n of b.list(this.bookmarkFolder)) {
      if (n.kind === 'folder') rows.push({ id: n.id, title: `▸ ${n.title}`, url: '', detail: `Folder · ${b.list(n.id).length} items`, open: 'bookmark.show', remove: 'bookmark.remove', secondary: { command: 'bookmark.properties', label: 'Rename' } });
      else if (n.kind === 'separator') rows.push({ id: n.id, title: '────────', url: '', detail: 'Separator', remove: 'bookmark.remove' });
      else rows.push(bookmarkRow(n));
    }
    return rows;
  }

  /** This window's tabs for the tab list, filtered by every word of `query`. */
  tabList(query: string): ListItem[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    return this.tabs
      .map((t) => ({ t, title: t.view.webContents.getTitle() || 'New Tab', url: displayUrl(t.view.webContents.getURL() || requested.get(t.view.webContents) || '') }))
      .filter(({ title, url }) => words.every((w) => `${title}\n${url}`.toLowerCase().includes(w)))
      .map(({ t, title, url }): ListItem => ({ id: t.id, title: title.slice(0, 200), url: url.slice(0, 500), detail: t === this.active ? 'Current tab' : '', open: 'tab.select' }));
  }

  selectById(id: number): void {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab) throw new Error('that tab is closed');
    this.setOverlay(undefined);
    this.select(tab);
  }

  /** Addresses of this window's tabs, in order (blank tabs left out). */
  tabUrls(): string[] {
    // A tab still loading reports no address yet; fall back to the one it was asked to load.
    return this.tabs.map((t) => t.view.webContents.getURL() || requested.get(t.view.webContents) || '').filter((u) => u && u !== HOME_URL);
  }

  /** Move the active tab `delta` places along the tab strip, wrapping at the ends. */
  moveActive(delta: number): void {
    if (!this.active || this.tabs.length < 2) return;
    const from = this.tabs.indexOf(this.active);
    const to = (from + delta + this.tabs.length) % this.tabs.length;
    this.tabs.splice(from, 1);
    this.tabs.splice(to, 0, this.active);
    this.changed();
  }

  /** Close every tab but the active one. */
  closeOthers(): void {
    if (!this.active) return;
    for (let i = this.tabs.length - 1; i >= 0; i--) if (this.tabs[i] !== this.active) this.closeTab(i);
  }

  /** Close the tabs after the active one. */
  closeToEnd(): void {
    if (!this.active) return;
    const keep = this.tabs.indexOf(this.active);
    for (let i = this.tabs.length - 1; i > keep; i--) this.closeTab(i);
  }

  /** Close every tab and the window with them. */
  closeAll(): void {
    for (let i = this.tabs.length - 1; i >= 0; i--) this.closeTab(i);
  }

  private select(tab: Tab): void {
    const previous = this.active;
    if (previous && previous !== tab) {
      if (this.capture?.contents === previous.view.webContents) this.endKeyCapture();
      this.passNext = false;
      this.win.contentView.removeChildView(previous.view);
      if (this.findTab === previous) previous.view.webContents.stopFindInPage('keepSelection');
    }
    this.active = tab;
    this.win.contentView.addChildView(tab.view, 0);
    this.relayout();
    if (!this.overlay) tab.view.webContents.focus();
    // An open find bar follows the user to the new tab.
    if (this.findOpen && this.findText && previous !== tab) {
      this.findResult = {};
      this.find(this.findText, true);
    }
    this.changed();
  }

  selectIndex(index: number): void {
    const tab = this.tabs[index];
    if (tab) this.select(tab);
  }

  cycle(delta: number): void {
    if (!this.active || this.tabs.length < 2) return;
    const i = (this.tabs.indexOf(this.active) + delta + this.tabs.length) % this.tabs.length;
    this.select(this.tabs[i]!);
  }

  closeTab(index = this.active ? this.tabs.indexOf(this.active) : -1): void {
    const tab = this.tabs[index];
    if (!tab) return;
    const url = tab.view.webContents.getURL();
    if (url && url !== HOME_URL) {
      this.closed.push(url);
      if (this.closed.length > MAX_CLOSED) this.closed.shift();
    }
    if (this.findTab === tab) this.findTab = undefined;
    if (this.capture?.contents === tab.view.webContents) this.endKeyCapture();
    this.tabs.splice(index, 1);
    this.win.contentView.removeChildView(tab.view);
    tab.view.webContents.close();
    if (this.tabs.length === 0) { this.active = undefined; this.win.close(); return; }
    if (tab === this.active) this.select(this.tabs[Math.min(index, this.tabs.length - 1)]!);
    else this.changed();
  }

  reopenClosed(): void {
    const url = this.closed.pop();
    // The address was reached by the user earlier; it still passes through the policy.
    if (url) this.newTab(url, 'user-command');
  }

  // ---- navigation ----

  /** Interpret address-bar or command text and load it in the active tab. */
  go(text: string): void {
    const input = interpretAddressInput(text);
    if (input.kind === 'empty') return;
    const url = input.kind === 'url' ? input.url : searchUrl(this.host.settings.get().searchTemplate, input.query);
    this.navigate(url, 'user-typed');
    this.activeContents?.focus();
  }

  /** The only way a URL chosen by this process gets loaded. Applies the navigation policy. */
  navigate(url: string, initiator: Initiator, from?: string, target: WebContents | undefined = this.activeContents): void {
    if (!target) return this.newTab(url, initiator, from);
    const decision = decideNavigation({ url, initiator, ...(from !== undefined && { from }) });
    if (decision.action === 'allow') {
      requested.set(target, decision.url);
      target.loadURL(decision.url).catch(() => { /* failures are reported by did-fail-load */ });
      return;
    }
    this.handleRefused(decision, url, initiator, target);
  }

  /** What happens to a navigation the policy did not simply allow. */
  private handleRefused(decision: NavigationDecision, url: string, initiator: Initiator, target?: WebContents): void {
    switch (decision.action) {
      case 'allow':
        return;
      case 'command':
        this.host.execute(this, decision.command, 'internal', { url: decision.url });
        break;
      case 'external':
        void this.openExternal(decision.url, decision.scheme);
        break;
      case 'deny':
        if (initiator === 'web-content' || !target) this.showNotice(`Blocked: ${decision.reason}`);
        else void target.loadURL(`${PAGES_ORIGIN}/blocked?${new URLSearchParams({ url: url.slice(0, 500), reason: decision.reason })}`);
    }
  }

  private async openExternal(url: string, scheme: string): Promise<void> {
    // One prompt at a time, so a page cannot bury the user in dialogs.
    if (this.externalPromptOpen) return;
    this.externalPromptOpen = true;
    try {
      const { response } = await dialog.showMessageBox(this.win, {
        type: 'question',
        buttons: ['Cancel', 'Open'],
        defaultId: 0,
        cancelId: 0,
        message: `Open this ${scheme} link in another application?`,
        detail: url.slice(0, 300),
      });
      if (response === 1) await shell.openExternal(url);
    } finally {
      this.externalPromptOpen = false;
    }
  }

  // ---- permissions ----

  /**
   * Ask the user about a site permission. The origin shown is the one the
   * main process computed, never text supplied by the page. Prompts queue,
   * so a page cannot stack dialogs.
   */
  askPermission(origin: string, permission: string): Promise<boolean> {
    const ask = this.promptQueue.then(async () => {
      if (this.win.isDestroyed()) return false;
      const { response } = await dialog.showMessageBox(this.win, {
        type: 'question',
        buttons: ['Block', 'Allow'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        title: 'Permission request',
        message: `${origin} wants to ${permissionLabel(permission)}.`,
        detail: this.isPrivate
          ? 'Your answer applies until this private window closes.'
          : 'Your answer applies to this site until you quit the browser or clear browsing data.',
      });
      return response === 1;
    });
    this.promptQueue = ask.catch(() => false);
    return ask;
  }

  // ---- Flash emulation ----

  /**
   * Turn the Ruffle emulator on for the active tab. It stays on for that tab
   * until the tab closes. The emulator runs inside the page, with the page's
   * own privileges and nothing more: it gets no bridge to the browser.
   */
  enableFlash(): void {
    const wc = this.activeContents;
    if (!wc) return;
    if (!/^https?:/.test(wc.getURL())) return this.showNotice('Flash emulation works on web pages only.');
    if (!flashTabs.has(wc.id)) {
      const id = wc.id;
      flashTabs.add(id);
      wc.once('destroyed', () => flashTabs.delete(id));
      wc.on('dom-ready', () => this.injectRuffle(wc));
    }
    this.injectRuffle(wc);
    this.showNotice('Flash emulation (Ruffle) is on for this tab.');
  }

  private injectRuffle(wc: WebContents): void {
    if (wc.isDestroyed() || !flashTabs.has(wc.id) || !/^https?:/.test(wc.getURL())) return;
    // A constant script: nothing from the page or the user is interpolated into it.
    const script = `(() => {
      if (window.__anneRuffle) return 'present';
      window.__anneRuffle = true;
      window.RufflePlayer = window.RufflePlayer || {};
      window.RufflePlayer.config = Object.assign({ publicPath: ${JSON.stringify(RUFFLE_BASE)}, polyfills: true, autoplay: 'auto', openUrlMode: 'confirm', allowNetworking: 'all' }, window.RufflePlayer.config || {});
      const s = document.createElement('script');
      s.src = ${JSON.stringify(`${RUFFLE_BASE}ruffle.js`)};
      (document.head || document.documentElement).append(s);
      return 'injected';
    })()`;
    wc.executeJavaScript(script).catch(() => this.showNotice('This page does not allow the Flash emulator to load.'));
  }

  // ---- page events ----

  /** Attach the navigation, window-open, history and key rules to a tab. */
  private guard(wc: WebContents, tab: Tab): void {
    const check = (event: { preventDefault(): void }, url: string, isMainFrame: boolean, redirect = false) => {
      if (!isMainFrame) {
        if (decideFrameNavigation(url, wc.getURL()).action !== 'allow') event.preventDefault();
        return;
      }
      // A redirect is the web server speaking, whatever page the tab still shows. While a tab shows an
      // internal page (the home page), its address must not lend a redirect the rights of that page.
      const shown = wc.getURL();
      const from = redirect && !/^https?:/i.test(shown) ? 'http://redirect.invalid/' : shown;
      const decision = decideNavigation({ url, initiator: 'web-content', from });
      if (decision.action === 'allow') return;
      event.preventDefault();
      // Route the refused navigation through the same path as everything else (prompt, command or notice).
      this.navigate(url, 'web-content', from, wc);
    };
    wc.on('will-frame-navigate', (details) => check(details, details.url, details.isMainFrame));
    // A key mode belongs to the document it was started on.
    wc.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument && this.capture?.contents === wc) this.endKeyCapture();
    });
    // The status bar shows where the link under the pointer leads.
    wc.on('update-target-url', (_e, target) => {
      if (tab !== this.active) return;
      this.hover = target ? displayUrl(target).slice(0, 500) : '';
      this.changed();
    });
    wc.on('will-redirect', (details) => check(details, details.url, details.isMainFrame, true));
    // When the user last clicked or typed in this page: a window opened right after is one they asked for.
    let lastInput: number | undefined;
    wc.on('input-event', (_e, input) => {
      if (input.type === 'mouseDown' || input.type === 'keyDown' || input.type === 'touchEnd' || input.type === 'gestureTap') lastInput = Date.now();
    });
    // Key presses are also seen here, before the page gets them.
    wc.on('before-input-event', (_e, input) => { if (input.type === 'keyDown') lastInput = Date.now(); });
    wc.setWindowOpenHandler(({ url }) => {
      // Pop-ups become tabs, subject to the same policy; the engine never creates a window itself.
      const from = wc.getURL();
      if (!this.host.site.allowsPopup(from, lastInput === undefined ? undefined : Date.now() - lastInput)) {
        this.showNotice(`Pop-up blocked from ${siteOf(from) ?? 'this page'}. To allow them, open Preferences and change "This site".`);
        return { action: 'deny' };
      }
      if (decideNavigation({ url, initiator: 'web-content', from }).action === 'allow') {
        setImmediate(() => { if (!this.win.isDestroyed()) this.newTab(url, 'web-content', from); });
      }
      return { action: 'deny' };
    });
    wc.on('before-input-event', (event, input) => this.onKey(event, input, true, wc));
    wc.on('context-menu', (_e, params) => {
      if (tab === this.active) this.host.contextMenu(this, toTarget(params, false));
    });

    // History: main-frame loads only, never in private windows.
    // Backstop for the JavaScript switch. A service worker installed while scripts were allowed can
    // answer for a page without the response passing the check that adds the no-script policy. So a
    // page of a site with scripts off that turns out to be under a worker has that origin's workers
    // removed and is loaded again (from the network this time). Twice at most, so it cannot loop.
    let workerPurges = 0;
    wc.on('dom-ready', () => this.applyTextSize(wc, true));
    wc.on('dom-ready', () => {
      const url = wc.getURL();
      if (!/^https?:/i.test(url) || !this.host.site.blocksScripts(url) || workerPurges >= 2) return;
      void (async () => {
        const controlled = await wc.executeJavaScriptInIsolatedWorld(1005, [{ code: '!!(navigator.serviceWorker && navigator.serviceWorker.controller)' }], false).catch(() => false);
        if (controlled !== true || wc.isDestroyed() || wc.getURL() !== url) return;
        workerPurges++;
        await wc.session.clearStorageData({ origin: new URL(url).origin, storages: ['serviceworkers', 'cachestorage'] });
        if (!wc.isDestroyed() && wc.getURL() === url) wc.reloadIgnoringCache();
      })();
    });
    wc.on('did-navigate', (_e, url, httpResponseCode) => {
      if (!/^https?:/i.test(url) || !this.host.site.blocksScripts(url)) workerPurges = 0;
      if (!this.isPrivate && httpResponseCode < 400) this.host.history.visit(url, wc.getTitle(), Date.now());
    });
    wc.on('page-title-updated', (_e, title) => {
      if (!this.isPrivate) this.host.history.setTitle(wc.getURL(), title);
    });

    wc.on('found-in-page', (_e, result) => {
      if (tab !== this.findTab) return;
      this.findResult = { matches: result.matches, active: result.activeMatchOrdinal };
      this.changed();
    });
    for (const ev of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated'] as const) {
      wc.on(ev as 'did-stop-loading', () => this.changed());
    }
    wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
      // -3 is a cancelled load (including ones this policy cancelled).
      if (!isMainFrame || code === -3) return;
      const httpsOnly = url.startsWith('https:') && this.host.site.allows('httpsOnly', siteOf(url));
      this.showNotice(`Could not load ${displayUrl(url).slice(0, 120)}: ${description}${httpsOnly ? '. HTTPS-Only Mode is on; if this site has no HTTPS, make an exception for it in Preferences.' : ''}`);
    });
    wc.on('render-process-gone', (_e, details) => this.showNotice(`A page stopped working (${details.reason}).`));
  }

  // ---- keys ----

  private onKey(event: { preventDefault(): void }, input: Input, fromPage: boolean, from?: WebContents): void {
    if (input.type !== 'keyDown') return;
    // A key mode (hints, a mark's letter) reads keys typed in its own tab; a key anywhere else ends it.
    if (this.capture) {
      if (from === this.capture.contents) {
        if (this.capture.key(input)) { event.preventDefault(); return; }
      } else if (!['Shift', 'Control', 'Alt', 'Meta'].includes(input.key)) {
        this.endKeyCapture();
      }
    }
    // Pass Next Key: one key from the active page goes to the page untouched.
    if (this.passNext && fromPage && from === this.activeContents && !['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock'].includes(input.key)) {
      this.passNext = false;
      this.keys.reset();
      this.changed();
      return;
    }
    const chord = chordFromInput(input);
    if (!chord) return;
    // Modal single-key commands apply to the page, never to typing in the browser's own fields.
    const ctx = fromPage ? this.context() : { ...this.context(), 'input.modal': false };
    clearTimeout(this.sequenceTimer);
    const result = this.keys.press(chord, ctx);
    if (result.kind === 'pending') {
      event.preventDefault();
      this.sequenceTimer = setTimeout(() => this.run(this.keys.timeout(this.context())), SEQUENCE_TIMEOUT_MS);
    } else if (result.kind === 'execute') {
      event.preventDefault();
      this.run(result);
    } else if (fromPage && this.modal && isTypingChord(chord)) {
      event.preventDefault(); // in modal mode, typing never reaches the page
    }
  }

  private run(result: KeyResult): void {
    if (result.kind === 'execute') this.host.execute(this, result.command, 'key', result.args);
  }
}

/** Copy the fields the context menu needs out of Electron's event parameters. */
function toTarget(p: Electron.ContextMenuParams, inBrowserUi: boolean): ContextTarget {
  return {
    x: p.x, y: p.y, linkURL: p.linkURL, linkText: p.linkText, srcURL: p.srcURL, mediaType: p.mediaType, hasImageContents: p.hasImageContents,
    selectionText: p.selectionText, isEditable: p.isEditable, misspelledWord: p.misspelledWord,
    dictionarySuggestions: p.dictionarySuggestions, inBrowserUi,
    editFlags: {
      canUndo: p.editFlags.canUndo, canRedo: p.editFlags.canRedo, canCut: p.editFlags.canCut,
      canCopy: p.editFlags.canCopy, canPaste: p.editFlags.canPaste, canSelectAll: p.editFlags.canSelectAll,
    },
  };
}
