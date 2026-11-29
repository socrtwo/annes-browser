import { BaseWindow, dialog, type Input, shell, type WebContents, WebContentsView } from 'electron';
import type { Catalog } from '../core/catalog/types.ts';
import type { SettingsStore } from '../core/data/settings.ts';
import type { UrlStore } from '../core/data/url-store.ts';
import { BAR_ROOT, type BookmarkStore, MENU_ROOT } from '../core/data/bookmark-store.ts';
import { IPC, type FindState, type GroupState, type Overlay, type PromptState, type WindowState, type ListItem, type BookmarkForm, type BookmarkPanel, type ListKind, type SidebarPanel } from '../core/ipc.ts';
import type { SavedWindow } from '../core/data/session.ts';
import { cleanName, duplicateIndexes, type GroupColor, MAX_GROUP_NAME, MAX_GROUPS, MAX_WINDOW_NAME, moveInOrder, nextGroup, nextGroupColor, normalizeOrder, sortOrder, tabSite } from '../core/tabs.ts';
import { securityOf, shownButtons, textSizePercent } from '../core/toolbar.ts';
import { pageCss, type TabDisplay } from '../core/display.ts';
import { chordFromInput, isTypingChord, type OS } from '../core/keys/chord.ts';
import { displayBinding, KeyDispatcher, type KeyResult, resolveKeymap, type ResolvedBinding } from '../core/keys/resolver.ts';
import type { ContextTarget } from '../core/menu/context.ts';
import { permissionLabel } from '../core/security/permissions.ts';
import {
  CHROME_ORIGIN, decideFrameNavigation, decideNavigation, displayUrl, type Initiator, interpretAddressInput,
  type NavigationDecision, PAGES_ORIGIN, RUFFLE_BASE, searchUrl,
} from '../core/security/url-policy.ts';
import type { Context } from '../core/when/when.ts';
import { adopt, flashTabs, heldImageTabs, netState, uiPreferences, webPreferences } from './security.ts';
import { SEARCH_ENGINES } from '../core/data/settings.ts';
import { type SiteSettings, siteOf, SWITCHES } from '../core/security/site-settings.ts';

/** Heights in the UI view; they must match app/ui/chrome.css. */
const TABS_HEIGHT = 34;
const BAR_HEIGHT = 42;
const BOOKMARKS_HEIGHT = 28;
const STATUS_HEIGHT = 22;
const FIND_HEIGHT = 36;
const NOTICE_HEIGHT = 28;
const PROMPT_HEIGHT = 36;
/** The vertical tab strip's width, and its width narrowed to icons. */
const VTABS_WIDTH = 220;
const VTABS_COLLAPSED = 48;
/** The gap between the two halves of a split view. */
const SPLIT_GAP = 4;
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
  /** The page. While the tab is suspended this view's contents are closed and must not be used. */
  view: WebContentsView;
  pinned: boolean;
  /** Its tab group (or stack), if any. A pinned tab is in no group. */
  group?: number | undefined;
  /** Set while the tab is suspended: its page was unloaded, and is loaded again from here when chosen. */
  suspended?: { url: string; title: string; muted: boolean } | undefined;
}

/** A tab group. A stack is a group drawn as one slot in the tab strip. */
interface Group {
  id: number;
  name: string;
  color: GroupColor;
  collapsed: boolean;
  stack: boolean;
}

interface Split {
  /** The left or upper half, and the other one. */
  a: Tab;
  b: Tab;
  orientation: 'horizontal' | 'vertical';
  /** Links followed in either half open in the other. */
  linked: boolean;
  /** This half stays on its page: links followed in it open in the other half. */
  locked?: Tab | undefined;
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
let nextGroupId = 1;

/** One browser window: the UI view on top, one view per tab below it. */
/** Address as modern browsers show it at rest: no scheme for web pages, no `www.`, no lone trailing slash. */
function shortUrl(full: string): string {
  return full.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/^([^/?#]+)\/$/, '$1');
}

/** The last address each tab was asked to load, for tabs whose navigation has not committed yet. */
const requested = new WeakMap<WebContents, string>();

/** The user style sheet inserted into each page (text size, font, colours...), so it can be taken out again. */
const textSheets = new WeakMap<WebContents, { css: string; key: Promise<string> }>();

/** Per-tab drawing switches (background images, line wrap, text-only zoom). Not stored; a suspended tab forgets them. */
export const tabDisplays = new WeakMap<WebContents, TabDisplay>();

/** The frame of the last right-click in a tab, for the frame commands. Kept while the tab shows the same page. */
interface ContextFrame { contents: WebContents; frame: Electron.WebFrameMain; pageUrl: string }

const NO_BARS = { tabs: false, toolbar: false, address: false, bookmarks: false, status: false, menu: false };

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
  /** The vertical tab strip: a fourth view of the browser UI, created when first shown. */
  private tabsView: WebContentsView | undefined;
  private tabsViewAttached = false;
  /** The tab strip runs down the side, and is narrowed to icons. Follow the setting, except in private windows. */
  verticalTabs: boolean;
  verticalCollapsed: boolean;
  private tabStripSeen: string;
  private readonly groups = new Map<number, Group>();
  /** Tabs most recently used first, for Last Visited Tab and for where to go when a tab is closed or suspended. */
  private mru: Tab[] = [];
  /** The tab views attached to the window now: the active tab, both halves of a split, a peeked tab. */
  private readonly shown = new Set<Tab>();
  private split: Split | undefined;
  /** A tab shown floating over the page without switching to it. */
  private peekTab: Tab | undefined;
  private prompt: PromptState | undefined;
  private promptSeq = 0;
  /** The window's own name (text only), shown in its title and in window lists. */
  name = '';
  /** Links handed over by other programs never open in this window. */
  protected = false;
  /** Every bar and panel is hidden, leaving only the page (Toggle UI). Escape brings them back. */
  uiHidden = false;
  private contextFrame: ContextFrame | undefined;

  private readonly host: WindowHost;

  constructor(host: WindowHost, options: WindowOptions) {
    this.host = host;
    this.partition = options.partition;
    this.isPrivate = options.isPrivate;
    const settings = host.settings.get();
    this.layout = settings.layout;
    this.keymap = settings.keymap;
    this.sidebarPositionShown = settings.sidebar.position;
    this.verticalTabs = settings.tabStrip.vertical;
    this.verticalCollapsed = settings.tabStrip.collapsed;
    this.tabStripSeen = JSON.stringify(settings.tabStrip);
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

  /** Every web contents of this window: tabs (not suspended ones), the web panel and the views of the UI. */
  private allContents(): WebContents[] {
    return [...this.tabs.filter((t) => !t.suspended).map((t) => t.view.webContents), ...(this.webPanel ? [this.webPanel.view.webContents] : []),
      this.ui.webContents, this.statusView.webContents, ...(this.sidebarView ? [this.sidebarView.webContents] : []), ...(this.tabsView ? [this.tabsView.webContents] : [])];
  }

  /** True if `wc` is one of this window's tabs, its web panel, its UI, its sidebar or its vertical tab strip. */
  owns(wc: WebContents): boolean {
    return this.isUiContents(wc) || this.isWebPanel(wc) || this.tabs.some((t) => !t.suspended && t.view.webContents === wc);
  }

  /** True if `wc` is the browser's own interface in this window (toolbar, sidebar or vertical tab strip), not a page. */
  isUiContents(wc: WebContents | null | undefined): boolean {
    return !!wc && (wc === this.ui.webContents || wc === this.sidebarView?.webContents || wc === this.tabsView?.webContents);
  }

  /** A tab's address: the loaded page, the one it was asked to load, or the one it will load when woken. */
  private urlOf(t: Tab): string {
    if (t.suspended) return t.suspended.url;
    return t.view.webContents.getURL() || requested.get(t.view.webContents) || '';
  }

  private titleOf(t: Tab): string {
    return t.suspended ? t.suspended.title : t.view.webContents.getTitle();
  }

  isWebPanel(wc: WebContents | null | undefined): boolean {
    return !!wc && wc === this.webPanel?.view.webContents;
  }

  /**
   * Which of this window's interface views sent a message, if the sender is its top frame at the UI
   * origin: the toolbar view, the docked sidebar or the vertical tab strip. The status bar is never a sender.
   */
  uiRole(wc: WebContents, frameUrl: string | undefined, isMainFrame: boolean): 'toolbar' | 'sidebar' | 'tabs' | undefined {
    if (!isMainFrame || frameUrl === undefined || !frameUrl.startsWith(`${CHROME_ORIGIN}/`)) return undefined;
    if (wc === this.ui.webContents) return 'toolbar';
    if (this.sidebarView && wc === this.sidebarView.webContents) return 'sidebar';
    if (this.tabsView && wc === this.tabsView.webContents) return 'tabs';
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
      'tab.pinned': this.active?.pinned ?? false,
      'tab.muted': wc?.isAudioMuted() ?? false,
      'tab.inGroup': this.active?.group !== undefined,
      'tab.groupCount': this.groups.size,
      'tab.split': this.split !== undefined,
      'tab.splitLinked': this.split?.linked ?? false,
      'tab.splitLocked': !!this.split && this.split.locked === this.active,
      'ui.verticalTabs': this.verticalTabs,
      'ui.verticalTabsCollapsed': this.verticalCollapsed,
      'window.alwaysOnTop': this.win.isAlwaysOnTop(),
      'window.protected': this.protected,
      'ui.hidden': this.uiHidden,
      'view.forceDark': settings.display.forceDark,
      'view.pageColors': settings.display.pageColors,
      'view.delayImages': settings.display.delayImages,
      'view.backgroundImages': (wc && tabDisplays.get(wc)?.backgroundImages) !== false,
      'view.zoomTextOnly': (wc && tabDisplays.get(wc)?.zoomTextOnly) === true,
      'net.offline': netState.offline,
    };
  }

  /** The window's groups in tab-strip order. */
  private groupsInOrder(): Group[] {
    const out: Group[] = [];
    for (const t of this.tabs) {
      const g = t.group === undefined ? undefined : this.groups.get(t.group);
      if (g && !out.includes(g)) out.push(g);
    }
    return out;
  }

  private groupState(g: Group): GroupState {
    // A stack's slot shows the member used most recently.
    const current = g.stack ? (this.mru.find((t) => t.group === g.id) ?? this.tabs.find((t) => t.group === g.id)) : undefined;
    return { id: g.id, name: g.name, color: g.color, collapsed: g.collapsed, stack: g.stack, ...(current && { current: current.id }) };
  }

  state(): WindowState {
    const wc = this.activeContents;
    const url = wc?.getURL() ?? '';
    const settings = this.host.settings.get();
    const bars = this.shownBars();
    const address = wc && url !== HOME_URL ? displayUrl(url) : '';
    return {
      bars: { tabs: bars.tabs, toolbar: bars.toolbar, address: bars.address, bookmarks: bars.bookmarks, status: bars.status },
      ...(!settings.fullUrls && address && { addressShort: shortUrl(address) }),
      ...(bars.bookmarks && { bookmarksBar: this.host.bookmarks.list(BAR_ROOT).filter((n) => n.kind !== 'separator').slice(0, 60)
        .map((n) => ({ id: n.id, title: (n.title || displayUrl(n.url ?? '')).slice(0, 60), ...(n.kind === 'folder' && { folder: true }) })) }),
      ...(this.bookmarksShown() && { bookmarks: this.bookmarkPanel() }),
      toolbar: { buttons: shownButtons(settings.toolbar.buttons, this.hasMenuButton()), locked: settings.toolbar.locked },
      ...(wc && securityOf(url) !== undefined && { security: securityOf(url)! }),
      ...(this.sidebarOpen && !this.uiHidden && { sidebar: {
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
        bars: { ...settings.bars },
        fullUrls: settings.fullUrls,
        display: { ...settings.display },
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
      tabs: this.tabs.map((t) => {
        const live = t.suspended ? undefined : t.view.webContents;
        const split = this.split?.a === t ? 'a' : this.split?.b === t ? 'b' : undefined;
        return {
          id: t.id,
          title: (this.titleOf(t) || 'New Tab').slice(0, 200),
          active: t === this.active,
          loading: live?.isLoadingMainFrame() ?? false,
          ...(t.pinned && { pinned: true as const }),
          ...((live ? live.isAudioMuted() : t.suspended?.muted) && { muted: true as const }),
          ...(live?.isCurrentlyAudible() && { audible: true as const }),
          ...(t.group !== undefined && { group: t.group }),
          ...(t.suspended && { suspended: true as const }),
          ...(split && { split }),
        };
      }),
      ...(this.groups.size > 0 && { groups: this.groupsInOrder().map((g) => this.groupState(g)) }),
      ...(this.verticalTabs && !this.uiHidden && { verticalTabs: { collapsed: this.verticalCollapsed } }),
      ...(settings.display.theme !== 'system' && { theme: settings.display.theme }),
      ...(this.uiHidden && { uiHidden: true as const }),
      ...(this.prompt && { prompt: { ...this.prompt, ...(this.prompt.args && { args: { ...this.prompt.args } }) } }),
      ...(this.split && { split: { orientation: this.split.orientation, linked: this.split.linked, locked: this.split.locked === this.active } }),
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
    if (this.tabsView && !this.tabsView.webContents.isDestroyed()) this.tabsView.webContents.send(IPC.state, s);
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
    this.win.setMenuBarVisibility(this.shownBars().menu && !this.hasMenuButton());
    // The position was changed from another window: this one's sidebar closes rather than jump.
    if (settings.sidebar.position !== this.sidebarPositionShown) {
      this.sidebarPositionShown = settings.sidebar.position;
      if (this.sidebarOpen) { this.sidebarOpen = false; this.changed(); }
    }
    // The tab strip's arrangement was changed in another window: this one follows (a private window keeps its own).
    const strip = JSON.stringify(settings.tabStrip);
    if (strip !== this.tabStripSeen) {
      this.tabStripSeen = strip;
      if (!this.isPrivate) { this.verticalTabs = settings.tabStrip.vertical; this.verticalCollapsed = settings.tabStrip.collapsed; }
    }
    for (const t of [...this.tabs.filter((x) => !x.suspended), ...(this.webPanel ? [this.webPanel] : [])]) this.applyTextSize(t.view.webContents, false);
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
    const settings = this.host.settings.get();
    const css = pageCss(textSizePercent(settings.textSize), settings.display, tabDisplays.get(wc));
    const previous = textSheets.get(wc);
    if (!newDocument && previous?.css === css) return;
    textSheets.delete(wc);
    if (previous && !newDocument) void previous.key.then((k) => (k && !wc.isDestroyed() ? wc.removeInsertedCSS(k) : undefined)).catch(() => {});
    if (css) textSheets.set(wc, { css, key: wc.insertCSS(css, { cssOrigin: 'user' }).catch(() => '') });
  }

  private changed(): void {
    this.host.changed(this);
  }

  /** Put a tab's user style sheet in again after its drawing switches changed. */
  refreshPageStyle(wc: WebContents | undefined = this.activeContents): void {
    if (wc && this.owns(wc) && !this.isUiContents(wc)) this.applyTextSize(wc, false);
  }

  /** The bars shown now: the settings, or none while the interface is hidden. */
  private shownBars(): typeof NO_BARS {
    return this.uiHidden ? { ...NO_BARS } : this.host.settings.get().bars;
  }

  /** Hide every bar and panel, leaving only the page, or bring them back. */
  setUiHidden(hidden: boolean): void {
    if (this.uiHidden === hidden) return;
    this.uiHidden = hidden;
    if (hidden) {
      this.endPeek();
      this.activeContents?.focus();
    }
    this.relayout();
    this.changed();
  }

  /**
   * The frame of the last right-click in the active tab, if the tab still shows the page it was in
   * and the frame still exists. Only frames inside that tab are ever returned.
   */
  contextFrameOf(): Electron.WebFrameMain | undefined {
    const c = this.contextFrame;
    const wc = this.activeContents;
    if (!c || !wc || c.contents !== wc || wc.isDestroyed() || wc.getURL() !== c.pageUrl) return undefined;
    try {
      if (c.frame.isDestroyed() || c.frame.detached) return undefined;
      return wc.mainFrame.framesInSubtree.some((f) => f.frameToken === c.frame.frameToken && f.processId === c.frame.processId) ? c.frame : undefined;
    } catch { return undefined; }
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
    const { sidebar } = this.host.settings.get();
    const bars = this.shownBars();
    const vertical = this.verticalTabs && bars.tabs;
    const top = (bars.tabs && !vertical ? TABS_HEIGHT : 0) + (bars.toolbar || bars.address ? BAR_HEIGHT : 0) + (bars.bookmarks ? BOOKMARKS_HEIGHT : 0)
      + (this.findOpen ? FIND_HEIGHT : 0) + (this.prompt ? PROMPT_HEIGHT : 0) + (this.notice ? NOTICE_HEIGHT : 0);
    const bottom = bars.status ? STATUS_HEIGHT : 0;
    const pageHeight = Math.max(0, height - top - bottom);
    // From the left: the vertical tab strip, a sidebar docked on the left, the page, a sidebar docked on the right.
    const tabsWidth = vertical ? Math.min(this.verticalCollapsed ? VTABS_COLLAPSED : VTABS_WIDTH, Math.max(0, width - 200)) : 0;
    const docked = this.sidebarOpen && !this.uiHidden && sidebar.position !== 'floating';
    const sideWidth = docked ? Math.min(SIDEBAR_WIDTH, Math.max(0, width - 200 - tabsWidth)) : 0;
    const sideX = sidebar.position === 'left' ? tabsWidth : width - sideWidth;
    const pageX = tabsWidth + (docked && sidebar.position === 'left' ? sideWidth : 0);
    const page = { x: pageX, y: top, width: Math.max(0, width - tabsWidth - sideWidth), height: pageHeight };
    // While an overlay is open the UI covers the page; otherwise it is only the toolbar strip.
    this.ui.setBounds({ x: 0, y: 0, width, height: this.overlay ? height : top });
    this.statusView.setBounds({ x: 0, y: height - bottom, width, height: bottom });
    this.layoutTabs(page);
    if (vertical) {
      const view = this.ensureTabsView();
      this.attachBelowUi(view, this.tabsViewAttached);
      this.tabsViewAttached = true;
      view.setBounds({ x: 0, y: top, width: tabsWidth, height: pageHeight });
    } else if (this.tabsView && this.tabsViewAttached) {
      this.win.contentView.removeChildView(this.tabsView);
      this.tabsViewAttached = false;
    }
    if (docked) {
      const view = this.ensureSidebarView();
      this.attachBelowUi(view, this.sidebarAttached);
      this.sidebarAttached = true;
      view.setBounds({ x: sideX, y: top, width: sideWidth, height: pageHeight });
    } else if (this.sidebarView && this.sidebarAttached) {
      this.win.contentView.removeChildView(this.sidebarView);
      this.sidebarAttached = false;
    }
    const web = this.sidebarOpen && !this.uiHidden && this.sidebarPanel === 'web' ? this.webPanel?.view : undefined;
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

  /**
   * Attach the tab views that should show and detach the rest: the active tab, or both halves of the
   * split view when the active tab is one of them, and a peeked tab floating over the page.
   */
  private layoutTabs(page: { x: number; y: number; width: number; height: number }): void {
    const s = this.split;
    const halves = s && (this.active === s.a || this.active === s.b) ? [s.a, s.b] : this.active ? [this.active] : [];
    const peek = this.peekTab && !halves.includes(this.peekTab) && !this.peekTab.suspended ? this.peekTab : undefined;
    const wanted = new Set([...halves.filter((t) => !t.suspended), ...(peek ? [peek] : [])]);
    for (const t of [...this.shown]) {
      if (wanted.has(t)) continue;
      this.shown.delete(t);
      this.win.contentView.removeChildView(t.view);
    }
    halves.forEach((t, i) => {
      if (t.suspended) return;
      if (!this.shown.has(t)) { this.win.contentView.addChildView(t.view, 0); this.shown.add(t); }
      if (halves.length === 1) return t.view.setBounds(page);
      if (s!.orientation === 'horizontal') {
        const w = Math.max(0, Math.floor((page.width - SPLIT_GAP) / 2));
        t.view.setBounds({ x: page.x + (i === 0 ? 0 : page.width - w), y: page.y, width: w, height: page.height });
      } else {
        const h = Math.max(0, Math.floor((page.height - SPLIT_GAP) / 2));
        t.view.setBounds({ x: page.x, y: page.y + (i === 0 ? 0 : page.height - h), width: page.width, height: h });
      }
    });
    if (peek) {
      // A smaller copy of nothing: the peeked page itself, live, in a box over the lower right of the page.
      if (!this.shown.has(peek)) { this.attachBelowUi(peek.view, false); this.shown.add(peek); }
      const w = Math.max(0, Math.round(page.width * 0.5));
      const h = Math.max(0, Math.round(page.height * 0.55));
      peek.view.setBounds({ x: page.x + page.width - w - FLOAT_MARGIN, y: page.y + page.height - h - FLOAT_MARGIN, width: w, height: h });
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

  /** The vertical tab strip: the browser UI page once more (`index.html#vtabs`), with the same bridge. It may run commands; it reads no lists. */
  private ensureTabsView(): WebContentsView {
    if (this.tabsView) return this.tabsView;
    const view = new WebContentsView({ webPreferences: uiPreferences(this.host.preload) });
    const wc = view.webContents;
    adopt(wc);
    wc.on('will-navigate', (e) => e.preventDefault());
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('before-input-event', (event, input) => this.onKey(event, input, false));
    wc.on('did-finish-load', () => this.sendState());
    void wc.loadURL(`${CHROME_ORIGIN}/index.html#vtabs`);
    this.tabsView = view;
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
      const panel: Tab = { id: 0, view, pinned: false };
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
    // The palette and panels are part of the interface: opening one brings the rest back too.
    if (overlay !== undefined && this.uiHidden) { this.uiHidden = false; this.changed(); }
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

  newTab(url?: string, initiator: Initiator = 'internal', from?: string, options: { background?: boolean; afterActive?: boolean } = {}): void {
    this.openTab(url, initiator, from, options);
  }

  /** Open a tab (see `newTab`), optionally in a group or pinned. Returns its id, or undefined if the address was refused. */
  openTab(url: string = this.host.settings.get().homePage, initiator: Initiator = 'internal', from?: string,
    options: { background?: boolean; afterActive?: boolean; group?: number; pinned?: boolean } = {}): number | undefined {
    // A tab requested by page content is created only if its address is allowed; otherwise the
    // refusal (notice, external-app prompt or command) happens without leaving an empty tab behind.
    if (initiator === 'web-content') {
      const decision = decideNavigation({ url, initiator, ...(from !== undefined && { from }) });
      if (decision.action !== 'allow') { this.handleRefused(decision, url, initiator); return undefined; }
    }
    const group = options.group !== undefined && this.groups.has(options.group) && !options.pinned ? options.group : undefined;
    const view = new WebContentsView({ webPreferences: webPreferences(this.partition) });
    const tab: Tab = { id: nextTabId++, view, pinned: options.pinned === true, group };
    const wc = view.webContents;
    adopt(wc);
    this.guard(wc, tab);
    const lastOfGroup = group === undefined ? -1 : this.tabs.findLastIndex((t) => t.group === group);
    const at = lastOfGroup >= 0 ? lastOfGroup + 1 : options.afterActive && this.active ? this.tabs.indexOf(this.active) + 1 : this.tabs.length;
    this.tabs.splice(at, 0, tab);
    this.normalize();
    // A background tab loads without taking the window from the page being read.
    if (options.background && this.active) this.changed();
    else this.select(tab);
    this.navigate(url, initiator, from, wc);
    return tab.id;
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
  tabList(query: string, open = 'tab.select', where = ''): ListItem[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    return this.tabs
      .map((t) => ({ t, title: this.titleOf(t) || 'New Tab', url: displayUrl(this.urlOf(t)) }))
      .filter(({ title, url }) => words.every((w) => `${title}\n${url}`.toLowerCase().includes(w)))
      .map(({ t, title, url }): ListItem => {
        const g = t.group === undefined ? undefined : this.groups.get(t.group);
        const detail = [where, t === this.active ? 'Current tab' : '', t.pinned ? 'Pinned' : '', g ? `${g.stack ? 'Stack' : 'Group'}${g.name ? `: ${g.name}` : ''}` : '', t.suspended ? 'Suspended' : '']
          .filter(Boolean).join(' · ');
        return { id: t.id, title: title.slice(0, 200), url: url.slice(0, 500), detail: detail.slice(0, 300), open };
      });
  }

  /** This window's tabs whose pages are loaded (not suspended ones), for the task manager. */
  loadedTabs(): { id: number; title: string; url: string; contents: WebContents }[] {
    return this.tabs.filter((t) => !t.suspended && !t.view.webContents.isDestroyed())
      .map((t) => ({ id: t.id, title: this.titleOf(t) || 'New Tab', url: displayUrl(this.urlOf(t)), contents: t.view.webContents }));
  }

  /** The window's name for window lists: its own name, or its first tab's title. */
  displayName(): string {
    return this.name || (this.active ? this.titleOf(this.active) : '') || 'Window';
  }

  /** True if one of this window's tabs has this id. */
  hasTab(id: number): boolean {
    return this.tabs.some((t) => t.id === id);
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
    return this.tabs.map((t) => this.urlOf(t)).filter((u) => u && u !== HOME_URL);
  }

  /**
   * Move the active tab one place along the tab strip, wrapping at the ends of its run: pinned tabs
   * among the pinned, a grouped tab inside its group, other tabs stepping over whole groups.
   */
  moveActive(delta: 1 | -1): void {
    if (!this.active || this.tabs.length < 2) return;
    this.reorder(moveInOrder(this.tabs, this.tabs.indexOf(this.active), delta));
    this.changed();
  }

  /** Put the tabs into the order given as indexes into the current order. */
  private reorder(order: number[]): void {
    if (order.length !== this.tabs.length) return;
    const next = order.map((i) => this.tabs[i]!);
    this.tabs.splice(0, this.tabs.length, ...next);
  }

  /** Pinned tabs first, each group's tabs together. Called after every change of pinning or grouping. */
  private normalize(): void {
    this.reorder(normalizeOrder(this.tabs));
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
    if (tab.suspended) this.wake(tab);
    if (previous && previous !== tab) {
      if (this.capture?.contents === previous.view.webContents) this.endKeyCapture();
      this.passNext = false;
      if (this.findTab === previous && !previous.suspended) previous.view.webContents.stopFindInPage('keepSelection');
    }
    // Choosing a tab ends a peek; a collapsed group opens when one of its tabs is chosen.
    this.peekTab = undefined;
    const g = tab.group === undefined ? undefined : this.groups.get(tab.group);
    if (g && g.collapsed && !g.stack) g.collapsed = false;
    this.active = tab;
    this.mru = [tab, ...this.mru.filter((t) => t !== tab)];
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
    const url = this.urlOf(tab);
    if (url && url !== HOME_URL) {
      this.closed.push(url);
      if (this.closed.length > MAX_CLOSED) this.closed.shift();
    }
    if (this.findTab === tab) this.findTab = undefined;
    if (!tab.suspended && this.capture?.contents === tab.view.webContents) this.endKeyCapture();
    if (this.peekTab === tab) this.peekTab = undefined;
    if (this.split && (this.split.a === tab || this.split.b === tab)) this.split = undefined;
    this.tabs.splice(index, 1);
    this.mru = this.mru.filter((t) => t !== tab);
    if (this.shown.delete(tab)) this.win.contentView.removeChildView(tab.view);
    if (!tab.suspended) tab.view.webContents.close();
    this.dropEmptyGroups();
    if (this.tabs.length === 0) { this.active = undefined; this.win.close(); return; }
    if (tab === this.active) this.select(this.tabs[Math.min(index, this.tabs.length - 1)]!);
    else { this.relayout(); this.changed(); }
  }

  /** Close the tabs for which `test` is true (by position, from the right, so positions stay valid). */
  private closeWhere(test: (t: Tab, i: number) => boolean): number {
    let n = 0;
    for (let i = this.tabs.length - 1; i >= 0; i--) {
      if (this.tabs[i] && test(this.tabs[i]!, i)) { this.closeTab(i); n++; }
    }
    return n;
  }

  // ---- pinned, muted, suspended ----

  /** Pin or unpin a tab (the active one by default). A pinned tab leaves its group and moves to the pinned run at the left. */
  togglePin(index = this.active ? this.tabs.indexOf(this.active) : -1): void {
    const tab = this.tabs[index];
    if (!tab) return;
    tab.pinned = !tab.pinned;
    tab.group = undefined;
    this.tabs.splice(index, 1);
    // Pinning puts it at the end of the pinned run; unpinning just after it.
    const pinnedEnd = this.tabs.findIndex((t) => !t.pinned);
    this.tabs.splice(pinnedEnd < 0 ? this.tabs.length : pinnedEnd, 0, tab);
    this.dropEmptyGroups();
    this.normalize();
    this.changed();
  }

  toggleMute(index = this.active ? this.tabs.indexOf(this.active) : -1): void {
    const tab = this.tabs[index];
    if (!tab) return;
    if (tab.suspended) tab.suspended.muted = !tab.suspended.muted;
    else tab.view.webContents.setAudioMuted(!tab.view.webContents.isAudioMuted());
    this.changed();
  }

  /** Mute every tab (or every other tab); if they are all muted already, unmute them. */
  muteAll(others: boolean): boolean {
    const targets = this.tabs.filter((t) => !others || t !== this.active);
    const muted = (t: Tab) => (t.suspended ? t.suspended.muted : t.view.webContents.isAudioMuted());
    const mute = targets.some((t) => !muted(t));
    for (const t of targets) {
      if (t.suspended) t.suspended.muted = mute;
      else t.view.webContents.setAudioMuted(mute);
    }
    this.changed();
    return mute;
  }

  reloadAll(): void {
    for (const t of this.tabs) if (!t.suspended) t.view.webContents.reload();
  }

  /** Forget the active tab's back and forward history. */
  clearTabHistory(): void {
    this.activeContents?.navigationHistory.clear();
    this.changed();
  }

  /**
   * Suspend a tab (the active one by default): its page is unloaded and its renderer freed, keeping
   * its title and address; it loads again when chosen. Electron has no discard API, so the tab's web
   * contents are closed and a new one is made when it is woken. Back/forward history, scroll position
   * and form contents are lost.
   */
  suspend(index = this.active ? this.tabs.indexOf(this.active) : -1): void {
    const tab = this.tabs[index];
    if (!tab || tab.suspended) return;
    const url = this.urlOf(tab);
    if (!url) throw new Error('a tab with no page cannot be suspended');
    if (tab === this.active) {
      const next = this.mru.find((t) => t !== tab) ?? this.tabs.find((t) => t !== tab);
      if (!next) throw new Error('the only tab cannot be suspended');
      this.select(next);
    }
    const wc = tab.view.webContents;
    if (this.split && (this.split.a === tab || this.split.b === tab)) this.split = undefined;
    if (this.peekTab === tab) this.peekTab = undefined;
    if (this.findTab === tab) this.findTab = undefined;
    if (this.capture?.contents === wc) this.endKeyCapture();
    if (this.shown.delete(tab)) this.win.contentView.removeChildView(tab.view);
    tab.suspended = { url, title: wc.getTitle() || displayUrl(url), muted: wc.isAudioMuted() };
    wc.close();
    this.relayout();
    this.changed();
  }

  /** Give a suspended tab a new page view and load its address again. */
  private wake(tab: Tab): void {
    const saved = tab.suspended;
    if (!saved) return;
    const view = new WebContentsView({ webPreferences: webPreferences(this.partition) });
    const wc = view.webContents;
    adopt(wc);
    tab.view = view;
    tab.suspended = undefined;
    this.guard(wc, tab);
    if (saved.muted) wc.setAudioMuted(true);
    // The address is one this tab showed before; it passes through the navigation policy again.
    this.navigate(saved.url, saved.url.startsWith(`${PAGES_ORIGIN}/`) ? 'internal' : 'user-command', undefined, wc);
  }

  /** The tab used before the active one. */
  visitPrevious(): void {
    const previous = this.mru.find((t) => t !== this.active);
    if (previous) this.select(previous);
  }

  /** Close every tab to the left of the active one, except pinned tabs. */
  closeLeft(): number {
    if (!this.active) return 0;
    const at = this.tabs.indexOf(this.active);
    return this.closeWhere((t, i) => i < at && !t.pinned);
  }

  /** Close every tab that is not pinned. Refused when no tab is pinned (it would close the window). */
  closeUnpinned(): number {
    if (!this.tabs.some((t) => t.pinned)) throw new Error('no tab is pinned, so this would close every tab');
    return this.closeWhere((t) => !t.pinned);
  }

  /** Close tabs showing the same address as another tab; the active tab is kept. */
  closeDuplicates(): number {
    const urls = this.tabs.map((t) => this.urlOf(t));
    const drop = new Set(duplicateIndexes(urls, this.active ? this.tabs.indexOf(this.active) : undefined).map((i) => this.tabs[i]!));
    return this.closeWhere((t) => drop.has(t));
  }

  sortTabs(by: 'title' | 'site'): void {
    this.reorder(sortOrder(this.tabs.map((t) => ({ pinned: t.pinned, group: t.group, title: this.titleOf(t) || '', url: this.urlOf(t) })), by));
    this.changed();
  }

  /** Show a tab floating over the page without switching to it (the last used tab by default). Again to hide it. */
  peek(id?: number): void {
    const tab = id === undefined ? this.mru.find((t) => t !== this.active) : this.tabs.find((t) => t.id === id);
    if (!tab || tab === this.active) throw new Error('there is no other tab to peek at');
    if (this.peekTab === tab) { this.peekTab = undefined; this.relayout(); this.changed(); return; }
    if (tab.suspended) this.wake(tab);
    this.peekTab = tab;
    this.relayout();
    this.showNotice('Peeking at a tab. Click it to switch to it, click the page to hide it, or choose Peek at Tab again.');
  }

  private endPeek(): void {
    if (!this.peekTab) return;
    this.peekTab = undefined;
    this.relayout();
    this.changed();
  }

  // ---- tab groups and stacks ----

  /** The group a command acts on: the one named, else the active tab's. */
  private groupFor(id?: number): Group {
    const g = this.groups.get(id ?? this.active?.group ?? -1);
    if (!g) throw new Error(id === undefined ? 'this tab is not in a tab group' : 'there is no such tab group');
    return g;
  }

  private dropEmptyGroups(): void {
    for (const id of this.groups.keys()) if (!this.tabs.some((t) => t.group === id)) this.groups.delete(id);
  }

  /** Put tabs into a new group (or stack). Pinned tabs are left out. Returns the group's id. */
  private makeGroup(members: Tab[], options: { name?: string; stack?: boolean; color?: GroupColor; collapsed?: boolean } = {}): number {
    const tabs = members.filter((t) => !t.pinned);
    if (tabs.length === 0) throw new Error('there are no tabs to group (pinned tabs stay out of groups)');
    if (this.groups.size >= MAX_GROUPS) throw new Error('this window has too many tab groups');
    const id = nextGroupId++;
    this.groups.set(id, {
      id, name: cleanName(options.name ?? '', MAX_GROUP_NAME), stack: options.stack === true, collapsed: options.collapsed === true,
      color: options.color ?? nextGroupColor([...this.groups.values()].map((g) => g.color)),
    });
    // The group forms where its first member is.
    const first = this.tabs.indexOf(tabs[0]!);
    for (const t of tabs) t.group = id;
    const rest = this.tabs.filter((t) => !tabs.includes(t));
    const at = rest.filter((t) => this.tabs.indexOf(t) < first).length;
    rest.splice(at, 0, ...tabs.sort((a, b) => this.tabs.indexOf(a) - this.tabs.indexOf(b)));
    this.tabs.splice(0, this.tabs.length, ...rest);
    this.dropEmptyGroups();
    this.normalize();
    this.changed();
    return id;
  }

  /** New Tab Group: the active tab in a group of its own. */
  newGroup(name?: string): number {
    if (!this.active) throw new Error('no tab');
    return this.makeGroup([this.active], { ...(name !== undefined && { name }) });
  }

  /** New Tab in Group: a new tab at the end of the active tab's group. */
  newTabInGroup(): void {
    const g = this.groupFor();
    this.openTab(undefined, 'internal', undefined, { group: g.id });
    this.focusAddressBar();
  }

  /** Group Tabs: the ungrouped tabs, every tab, or the tabs of the active tab's site, into one new group. */
  groupTabs(which: 'ungrouped' | 'all' | 'site'): number {
    const site = this.active ? tabSite(this.urlOf(this.active)) : '';
    if (which === 'site' && !site) throw new Error('this page belongs to no site');
    const members = this.tabs.filter((t) => !t.pinned && (which === 'all' || (which === 'ungrouped' ? t.group === undefined : tabSite(this.urlOf(t)) === site)));
    return this.makeGroup(members);
  }

  /** Take the active tab out of its group, or every tab out of a group. */
  ungroup(id?: number, all = false): void {
    const g = this.groupFor(id);
    for (const t of this.tabs) if (t.group === g.id && (all || id !== undefined || t === this.active)) t.group = undefined;
    // A tab leaving a group goes just after it.
    this.normalize();
    this.dropEmptyGroups();
    this.changed();
  }

  renameGroup(id: number | undefined, name: string): void {
    const g = this.groupFor(id);
    g.name = cleanName(name, MAX_GROUP_NAME);
    this.closePrompt();
    this.changed();
  }

  groupName(id?: number): { id: number; name: string } {
    const g = this.groupFor(id);
    return { id: g.id, name: g.name };
  }

  /** Fold a group into its label, or unfold it. Folding the active tab's group moves to a tab outside it. */
  toggleCollapse(id?: number): void {
    const g = this.groupFor(id);
    if (g.stack) throw new Error('a stack always takes one place; use Unstack Tabs to spread it out');
    g.collapsed = !g.collapsed;
    if (g.collapsed && this.active?.group === g.id) {
      const outside = this.mru.find((t) => t.group !== g.id) ?? this.tabs.find((t) => t.group !== g.id);
      if (outside) this.select(outside);
      else { this.newTab(); }
    }
    this.changed();
  }

  closeGroup(id?: number): number {
    const g = this.groupFor(id);
    return this.closeWhere((t) => t.group === g.id);
  }

  /** Close every tab outside the active tab's group; with the active tab in no group, every tab in a group. Pinned tabs stay. */
  closeOutsideGroup(): number {
    const g = this.active?.group;
    if (g === undefined && !this.tabs.some((t) => t.group !== undefined)) throw new Error('there are no tab groups');
    return this.closeWhere((t) => !t.pinned && (g === undefined ? t.group !== undefined : t.group !== g));
  }

  /** Go to the first tab of the next (or previous) group in the strip. */
  nextGroup(delta: 1 | -1): void {
    const ids = this.groupsInOrder().map((g) => g.id);
    const id = nextGroup(ids, this.active?.group, delta);
    if (id === undefined) throw new Error('there are no tab groups');
    const g = this.groups.get(id)!;
    const tab = (g.stack ? this.mru.find((t) => t.group === id) : undefined) ?? this.tabs.find((t) => t.group === id);
    if (tab) this.select(tab);
  }

  /** A link (page authority) opened in a new tab of a group: the one named, else the active tab's, else a new one. */
  openLinkInGroup(url: string, from: string | undefined, id?: number): void {
    const group = id ?? this.active?.group;
    if (group !== undefined && !this.groups.has(group)) throw new Error('there is no such tab group');
    const tab = this.openTab(url, 'web-content', from, { background: true, afterActive: true, ...(group !== undefined && { group }) });
    if (tab !== undefined && group === undefined) this.makeGroup(this.tabs.filter((t) => t.id === tab));
  }

  /** Stack Tabs: the tabs of the active tab's site, or the active tab's group, become a stack. */
  stack(by: 'site' | 'group'): void {
    if (by === 'group') {
      const g = this.groupFor();
      g.stack = true;
      g.collapsed = false;
      return this.changed();
    }
    const site = this.active ? tabSite(this.urlOf(this.active)) : '';
    if (!site) throw new Error('this page belongs to no site');
    this.makeGroup(this.tabs.filter((t) => tabSite(this.urlOf(t)) === site), { stack: true });
  }

  /** Unstack Tabs: break the active tab's stack into ordinary tabs, or take only the active tab out. */
  unstack(onlyThis: boolean): void {
    const g = this.groupFor();
    if (!g.stack) throw new Error('this tab is not in a stack');
    if (onlyThis) return this.ungroup(undefined, false);
    for (const t of this.tabs) if (t.group === g.id) t.group = undefined;
    this.dropEmptyGroups();
    this.changed();
  }

  /** The tabs of one group, for moving to another window. */
  groupTabIds(id?: number): number[] {
    const g = this.groupFor(id);
    return this.tabs.filter((t) => t.group === g.id).map((t) => t.id);
  }

  closeTabsById(ids: readonly number[]): void {
    this.closeWhere((t) => ids.includes(t.id));
  }

  // ---- split view ----

  /** Show the active tab and the next tab (or a new one) side by side or one above the other. */
  splitView(orientation: 'horizontal' | 'vertical'): void {
    const tab = this.active;
    if (!tab) return;
    if (this.split && (this.split.a === tab || this.split.b === tab)) {
      this.split.orientation = orientation;
    } else {
      const at = this.tabs.indexOf(tab);
      let other = this.tabs[at + 1] ?? (at > 0 ? this.tabs[at - 1] : undefined);
      if (!other) {
        const id = this.openTab(undefined, 'internal', undefined, { background: true, afterActive: true });
        other = this.tabs.find((t) => t.id === id);
      }
      if (!other) return;
      if (other.suspended) this.wake(other);
      this.split = { a: tab, b: other, orientation, linked: false };
    }
    this.relayout();
    this.changed();
  }

  swapSplit(): void {
    const s = this.requireSplit();
    [s.a, s.b] = [s.b, s.a];
    this.relayout();
    this.changed();
  }

  /** End the split view; both tabs stay open. */
  untile(): void {
    this.requireSplit();
    this.split = undefined;
    this.relayout();
    this.changed();
  }

  /** Close the focused half of the split view. */
  closeSplitHalf(): void {
    const s = this.requireSplit();
    const half = this.active === s.a || this.active === s.b ? this.active! : s.b;
    this.closeTab(this.tabs.indexOf(half));
  }

  /** 'link': links followed in either half open in the other. 'lock': the focused half keeps its page; its links open in the other half. */
  linkSplit(mode: 'link' | 'lock'): boolean {
    const s = this.requireSplit();
    if (mode === 'link') { s.linked = !s.linked; this.changed(); return s.linked; }
    const half = this.active === s.a || this.active === s.b ? this.active : undefined;
    if (!half) throw new Error('the split view is not showing');
    s.locked = s.locked === half ? undefined : half;
    this.changed();
    return s.locked === half;
  }

  private requireSplit(): Split {
    if (!this.split) throw new Error('there is no split view in this window');
    return this.split;
  }

  /** Where a link followed in this tab goes instead: the other half of a linked split view, or of a locked half. */
  private linkTarget(tab: Tab): WebContents | undefined {
    const s = this.split;
    if (!s || (tab !== s.a && tab !== s.b)) return undefined;
    const other = tab === s.a ? s.b : s.a;
    if (other.suspended || !(s.linked || s.locked === tab)) return undefined;
    return other.view.webContents;
  }

  // ---- vertical tabs, prompt, window name ----

  setVerticalTabs(vertical: boolean, collapsed: boolean): void {
    this.verticalTabs = vertical;
    this.verticalCollapsed = collapsed;
    this.relayout();
    this.changed();
  }

  /** Show the one-line text field. Its text goes to `command` as argument `arg` (with `args`) when submitted. */
  openPrompt(p: Omit<PromptState, 'seq'>): void {
    this.endKeyCapture();
    this.prompt = { ...p, value: p.value.slice(0, 8192), seq: ++this.promptSeq };
    this.ui.webContents.focus();
    this.relayout();
    this.changed();
  }

  closePrompt(): void {
    if (!this.prompt) return;
    this.prompt = undefined;
    this.activeContents?.focus();
    this.relayout();
    this.changed();
  }

  /** The toolbar's Escape: close the prompt and any overlay. */
  dismiss(): void {
    this.closePrompt();
    this.setOverlay(undefined);
  }

  setName(raw: string): void {
    this.name = cleanName(raw, MAX_WINDOW_NAME);
    this.closePrompt();
    this.updateTitle();
    this.changed();
  }

  private updateTitle(): void {
    if (this.win.isDestroyed()) return;
    const base = this.isPrivate ? "Anne's Browser (Private)" : "Anne's Browser";
    this.win.setTitle(this.name ? `${this.name} - ${base}` : base);
  }

  setProtected(on: boolean): void {
    this.protected = on;
    this.changed();
  }

  // ---- saving and restoring ----

  /** This window's tabs (all, or those `only` keeps) with their pins and groups, for the session file or another window. */
  exportTabs(only?: (id: number) => boolean): SavedWindow {
    const tabs = this.tabs.filter((t) => (!only || only(t.id)) && this.urlOf(t) && this.urlOf(t) !== HOME_URL);
    const groups = [...new Set(tabs.map((t) => t.group).filter((g): g is number => g !== undefined))].map((id) => this.groups.get(id)!).filter(Boolean);
    return {
      tabs: tabs.map((t) => ({
        url: this.urlOf(t),
        ...(t.pinned && { pinned: true as const }),
        ...(t.group !== undefined && groups.some((g) => g.id === t.group) && { group: groups.findIndex((g) => g.id === t.group) }),
      })),
      groups: groups.map((g) => ({ name: g.name, color: g.color, ...(g.collapsed && { collapsed: true as const }), ...(g.stack && { stack: true as const }) })),
      ...(this.name && { name: this.name }),
      ...(this.protected && { protected: true as const }),
    };
  }

  /** Open saved tabs in this window, with their pins and groups (and the window's name, unless `keepName`). */
  importTabs(saved: SavedWindow, keepName = false): void {
    const ids = saved.groups.map(() => -1);
    for (const t of saved.tabs) {
      const id = this.openTab(t.url, 'user-command', undefined, { background: true });
      const tab = this.tabs.find((x) => x.id === id);
      if (!tab) continue;
      if (t.pinned) { tab.pinned = true; continue; }
      if (t.group === undefined || !saved.groups[t.group]) continue;
      if (ids[t.group] === -1) {
        const g = saved.groups[t.group]!;
        ids[t.group] = this.makeGroup([tab], { name: g.name, color: g.color, ...(g.stack && { stack: true }), ...(g.collapsed && { collapsed: true }) });
      } else tab.group = ids[t.group]!;
    }
    this.normalize();
    if (!keepName) {
      if (saved.name) this.name = cleanName(saved.name, MAX_WINDOW_NAME);
      if (saved.protected) this.protected = true;
      this.updateTitle();
    }
    // The last tab restored is shown, unless it is in a folded group: then the last one outside such a group.
    const shown = [...this.tabs].reverse().find((t) => t.group === undefined || !this.groups.get(t.group)?.collapsed);
    if (shown) this.select(shown);
    this.changed();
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
    const check = (event: { preventDefault(): void }, url: string, isMainFrame: boolean, redirect = false, sameDocument = false) => {
      if (!isMainFrame) {
        if (decideFrameNavigation(url, wc.getURL()).action !== 'allow') event.preventDefault();
        return;
      }
      // A redirect is the web server speaking, whatever page the tab still shows. While a tab shows an
      // internal page (the home page), its address must not lend a redirect the rights of that page.
      const shown = wc.getURL();
      const from = redirect && !/^https?:/i.test(shown) ? 'http://redirect.invalid/' : shown;
      const decision = decideNavigation({ url, initiator: 'web-content', from });
      if (decision.action === 'allow') {
        // A linked (or locked) split-view half: the link opens in the other half, under the same policy.
        const other = redirect || sameDocument ? undefined : this.linkTarget(tab);
        if (other) { event.preventDefault(); this.navigate(url, 'web-content', from, other); }
        return;
      }
      event.preventDefault();
      // Route the refused navigation through the same path as everything else (prompt, command or notice).
      this.navigate(url, 'web-content', from, wc);
    };
    wc.on('will-frame-navigate', (details) => check(details, details.url, details.isMainFrame, false, details.isSameDocument));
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
      if (input.type !== 'mouseDown') return;
      // Focus follows the clicked half of a split view; clicking a peeked tab switches to it, clicking the page hides it.
      if (tab === this.peekTab) this.select(tab);
      else if (this.peekTab && tab === this.active) this.endPeek();
      else if (tab !== this.active && this.split && (this.split.a === tab || this.split.b === tab) && this.shown.has(tab)) this.select(tab);
    });
    wc.on('audio-state-changed', () => this.changed());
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
      if (tab !== this.active) return;
      this.contextFrame = params.frame ? { contents: wc, frame: params.frame, pageUrl: wc.getURL() } : undefined;
      this.host.contextMenu(this, toTarget(params, false));
    });
    // Delay Image Loading: each new page in this tab starts with its images held back.
    const holdImages = () => {
      if (this.host.settings.get().display.delayImages) heldImageTabs.add(wc.id);
      else heldImageTabs.delete(wc.id);
    };
    holdImages();
    const wcId = wc.id;
    wc.once('destroyed', () => heldImageTabs.delete(wcId));
    wc.on('did-start-navigation', (details) => { if (details.isMainFrame && !details.isSameDocument) holdImages(); });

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
    // While the interface is hidden, Escape always brings it back: the user is never left without a way out.
    if (this.uiHidden && input.key === 'Escape' && !input.control && !input.alt && !input.meta && !input.shift) {
      event.preventDefault();
      this.setUiHidden(false);
      return;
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
    inFrame: !!p.frame && p.frame.parent !== null, formControl: p.formControlType !== 'none' && p.formControlType !== undefined,
    dictionarySuggestions: p.dictionarySuggestions, inBrowserUi,
    editFlags: {
      canUndo: p.editFlags.canUndo, canRedo: p.editFlags.canRedo, canCut: p.editFlags.canCut,
      canCopy: p.editFlags.canCopy, canPaste: p.editFlags.canPaste, canSelectAll: p.editFlags.canSelectAll,
    },
  };
}
