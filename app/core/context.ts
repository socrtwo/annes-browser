/**
 * Context keys that `when` and `checked` expressions may read. The catalog
 * build rejects any other key, so a typo cannot silently disable a command.
 */
export const CONTEXT_KEYS = {
  'tab.count': 'number',
  'tab.canGoBack': 'boolean',
  'tab.canGoForward': 'boolean',
  'tab.isLoading': 'boolean',
  'tab.hasClosed': 'boolean',
  'page.scheme': 'string',
  'page.zoom': 'number',
  'window.isFullScreen': 'boolean',
  'input.modal': 'boolean',
  /** Caret browsing is on in the active tab. */
  'tab.caretBrowsing': 'boolean',
  /** The find bar searches as the text is typed. */
  'ui.findIncremental': 'boolean',
  'ui.paletteOpen': 'boolean',
  'ui.layout': 'string',
  'ui.keymap': 'string',
  /** Which overlay covers the window: '', 'palette', 'bookmarks', 'history' or 'downloads'. */
  'ui.overlay': 'string',
  'ui.findOpen': 'boolean',
  'page.isBookmarked': 'boolean',
  'window.isPrivate': 'boolean',
  'downloads.count': 'number',
  /** Which bars the window shows (settings). */
  'bar.tabs': 'boolean',
  'bar.toolbar': 'boolean',
  'bar.address': 'boolean',
  'bar.bookmarks': 'boolean',
  'bar.status': 'boolean',
  'bar.menu': 'boolean',
  'ui.fullUrls': 'boolean',
  /** The sidebar is showing (docked, or floating over the page). */
  'ui.sidebar': 'boolean',
  /** 'left', 'right' or 'floating'. */
  'ui.sidebarPosition': 'string',
  /** The toolbar's buttons are locked against change. */
  'ui.toolbarLocked': 'boolean',
  /** 'smallest', 'smaller', 'medium', 'larger' or 'largest'. */
  'ui.textSize': 'string',
  /** The privacy switches' defaults (site-settings). */
  'privacy.javascript': 'boolean',
  'privacy.referrer': 'boolean',
  'privacy.popupsBlocked': 'boolean',
  'privacy.httpsOnly': 'boolean',
  /** The active tab is pinned / muted / in a tab group (a stack counts). */
  'tab.pinned': 'boolean',
  'tab.muted': 'boolean',
  'tab.inGroup': 'boolean',
  /** The window has tab groups (stacks included). */
  'tab.groupCount': 'number',
  /** The window shows a split view; its halves follow each other's links; the focused half is locked. */
  'tab.split': 'boolean',
  'tab.splitLinked': 'boolean',
  'tab.splitLocked': 'boolean',
  /** The tab strip runs down the side; and is narrowed to icons. */
  'ui.verticalTabs': 'boolean',
  'ui.verticalTabsCollapsed': 'boolean',
  'window.alwaysOnTop': 'boolean',
  /** Links from other programs never open in this window. */
  'window.protected': 'boolean',
  /** Every bar and panel is hidden (Toggle UI). */
  'ui.hidden': 'boolean',
  /** Display settings: pages drawn dark, in their own colours, loaded without images. */
  'view.forceDark': 'boolean',
  'view.pageColors': 'boolean',
  'view.delayImages': 'boolean',
  /** The active tab shows background images; zoom there changes text only. */
  'view.backgroundImages': 'boolean',
  'view.zoomTextOnly': 'boolean',
  /** Work Offline is on: pages may not use the network. */
  'net.offline': 'boolean',
} as const;

export type ContextKey = keyof typeof CONTEXT_KEYS;
