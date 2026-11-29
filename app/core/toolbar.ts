/**
 * The toolbar's buttons: a fixed set, each running one catalog command.
 * The user chooses which of them the toolbar shows and in what order; the
 * address field is one of the items so buttons can stand on either side of
 * it. Removing a button never removes the command: it stays in the menus,
 * the palette and the keymap.
 *
 * Glyphs are plain Unicode symbols, not pictures of any browser's buttons.
 */

export interface ToolbarButton {
  id: string;
  /** The command the button runs. */
  command: string;
  /** Tooltip and accessible name. */
  label: string;
  /** Text drawn on the button. */
  glyph: string;
}

export const TOOLBAR_BUTTONS: readonly ToolbarButton[] = [
  { id: 'back', command: 'nav.back', label: 'Back', glyph: '←' },
  { id: 'forward', command: 'nav.forward', label: 'Forward', glyph: '→' },
  { id: 'reload', command: 'nav.reload', label: 'Reload', glyph: '↻' },
  { id: 'home', command: 'nav.home', label: 'Home', glyph: '⌂' },
  { id: 'address', command: 'file.open-location', label: 'Address field', glyph: '' },
  { id: 'star', command: 'bookmark.toggle', label: 'Bookmark this page', glyph: '☆' },
  { id: 'reading-list', command: 'bookmark.add-to-reading-list', label: 'Add to reading list', glyph: '⊕' },
  { id: 'sidebar', command: 'view.toggle-sidebar', label: 'Sidebar', glyph: '◫' },
  { id: 'bookmarks', command: 'bookmark.show', label: 'Bookmarks', glyph: '≡' },
  { id: 'history', command: 'history.show', label: 'History', glyph: '⧖' },
  { id: 'downloads', command: 'tools.downloads', label: 'Downloads', glyph: '↧' },
  { id: 'new-tab', command: 'tab.new', label: 'New tab', glyph: '+' },
  { id: 'print', command: 'file.print', label: 'Print', glyph: '⎙' },
  { id: 'find', command: 'edit.find', label: 'Find in page', glyph: '⌕' },
  { id: 'zoom-out', command: 'view.zoom-out', label: 'Zoom out', glyph: '\u229f' },
  { id: 'zoom-in', command: 'view.zoom-in', label: 'Zoom in', glyph: '\u229e' },
  { id: 'text-size', command: 'view.text-size', label: 'Text size', glyph: 'Aa' },
  { id: 'commands', command: 'app.command-palette', label: 'Command palette', glyph: '⌘' },
  { id: 'menu', command: 'view.app-menu', label: 'Menu', glyph: '☰' },
];

export const TOOLBAR_BUTTON_IDS: readonly string[] = TOOLBAR_BUTTONS.map((b) => b.id);

/** The toolbar as installed. */
export const DEFAULT_TOOLBAR: readonly string[] = ['back', 'forward', 'reload', 'address', 'star', 'downloads', 'commands'];

/**
 * A valid arrangement: known buttons only, each at most once, and the
 * address field exactly once (it can be hidden with View > Address Bar,
 * not removed).
 */
export function isToolbarOrder(v: unknown): v is string[] {
  if (!Array.isArray(v) || v.length > TOOLBAR_BUTTONS.length) return false;
  if (!v.every((x) => typeof x === 'string' && TOOLBAR_BUTTON_IDS.includes(x))) return false;
  return new Set(v).size === v.length && v.includes('address');
}

/** Parse a comma-separated arrangement sent by the interface; undefined unless it is valid. */
export function parseToolbarOrder(text: unknown): string[] | undefined {
  if (typeof text !== 'string' || text.length > 400) return undefined;
  const ids = text.split(',').map((s) => s.trim()).filter(Boolean);
  return isToolbarOrder(ids) ? ids : undefined;
}

/** The buttons actually drawn: the arrangement, plus the menu button when the layout puts every menu behind it. */
export function shownButtons(order: readonly string[], menuButton: boolean): string[] {
  return menuButton && !order.includes('menu') ? [...order, 'menu'] : [...order];
}

/** Text sizes, smallest to largest, and how much each scales text whose size the page has not fixed. */
export const TEXT_SIZES = ['smallest', 'smaller', 'medium', 'larger', 'largest'] as const;
export type TextSize = (typeof TEXT_SIZES)[number];
export const TEXT_SIZE_LABELS: Record<TextSize, string> = { smallest: 'Smallest', smaller: 'Smaller', medium: 'Medium', larger: 'Larger', largest: 'Largest' };
const TEXT_SIZE_PERCENT: Record<TextSize, number> = { smallest: 70, smaller: 85, medium: 100, larger: 120, largest: 150 };

/**
 * The user style sheet for a text size, or undefined for Medium (nothing is injected).
 * It sets the root font size, so text the page sizes in relative units (em, rem, %,
 * keywords, or not at all) follows; text the page fixes in pixels, and every image,
 * keeps its size. It is a constant per size: nothing from a page goes into it.
 */
/** How much a text size scales text, in percent (100 for Medium). */
export function textSizePercent(size: TextSize): number {
  return TEXT_SIZE_PERCENT[size];
}

export function textSizeCss(size: TextSize): string | undefined {
  const p = TEXT_SIZE_PERCENT[size];
  return p === 100 ? undefined : `html { font-size: ${p}% !important; }`;
}

/** How the toolbar shows the security of the page: from its scheme only. */
export type Security = 'https' | 'http' | 'internal' | 'file';

export function securityOf(url: string): Security | undefined {
  const inner = url.startsWith('view-source:') ? url.slice('view-source:'.length) : url;
  let scheme: string;
  try { scheme = new URL(inner).protocol; } catch { return undefined; }
  if (scheme === 'https:') return 'https';
  if (scheme === 'http:' || scheme === 'gopher:' || scheme === 'ftp:') return 'http';
  if (scheme === 'anne:') return 'internal';
  if (scheme === 'file:') return 'file';
  return undefined;
}
