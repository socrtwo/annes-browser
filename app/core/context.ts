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
} as const;

export type ContextKey = keyof typeof CONTEXT_KEYS;
