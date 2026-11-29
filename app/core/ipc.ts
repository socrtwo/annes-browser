/**
 * The contract between the browser UI (a sandboxed renderer) and the main
 * process. The UI is treated as untrusted input: every message is checked
 * here before the main process acts on it. Keep this surface small. The UI
 * can ask for a command to run; it cannot reach files, sessions or tabs
 * directly.
 */

export const IPC = {
  /** UI -> main, request/response: run a catalog command. */
  execute: 'anne:execute',
  /** UI -> main, request/response: search the command palette. */
  paletteSearch: 'anne:palette-search',
  /** UI -> main: the UI has loaded and wants the current state. */
  ready: 'anne:ready',
  /** UI -> main, request/response: items for a list panel (bookmarks, history, downloads). */
  list: 'anne:list',
  /** UI -> main: the palette or panel was dismissed. */
  closeOverlay: 'anne:close-overlay',
  /** main -> UI: the current window state. */
  state: 'anne:state',
} as const;

/** Sources the UI may claim for an invocation. It can never claim `internal`. */
export type UiSource = 'toolbar' | 'palette';

export interface ExecuteRequest {
  id: string;
  source: UiSource;
  args?: Record<string, string | number | boolean>;
}

/** Full-window overlays drawn by the UI. */
export type Overlay = 'palette' | 'bookmarks' | 'history' | 'downloads' | 'tabs' | 'alltabs' | 'cookies' | 'passwords' | 'settings' | 'reading' | 'notes'
  | 'sessions' | 'quickmarks' | 'speeddial' | 'tasks';
export const LIST_KINDS = ['bookmarks', 'history', 'downloads', 'tabs', 'alltabs', 'cookies', 'passwords', 'reading', 'notes', 'sessions', 'quickmarks', 'speeddial', 'tasks'] as const;
export type ListKind = (typeof LIST_KINDS)[number];

/** What the sidebar can show: one of these lists, or the web panel. */
export const SIDEBAR_PANELS = ['bookmarks', 'history', 'downloads', 'reading', 'notes', 'web'] as const;
export type SidebarPanel = (typeof SIDEBAR_PANELS)[number];
export const isSidebarPanel = (v: unknown): v is SidebarPanel => (SIDEBAR_PANELS as readonly unknown[]).includes(v);

/** One row in a list panel. Every string is display text; the UI never parses it. */
export interface ListItem {
  id: number;
  title: string;
  /** Address shown under the title. */
  url: string;
  /** Extra text: visit date, download progress. */
  detail: string;
  /** Command run when the row is chosen, with `{ id }` as its argument. */
  open?: string;
  /** Command run by the row's remove button, with `{ id }`. */
  remove?: string;
  /** Command run by the row's secondary button, with `{ id }`, and its label. */
  secondary?: { command: string; label: string };
}

export interface FindState {
  /** Matches on the page; undefined until the first result arrives. */
  matches?: number;
  /** 1-based index of the highlighted match. */
  active?: number;
  /** Present (false) when the page is searched only on Enter, not as the text is typed. */
  incremental?: false;
  /** The text being searched for, so the field shows a search started elsewhere (Find Selected Text). */
  text?: string;
}

export interface TabState {
  id: number;
  title: string;
  active: boolean;
  loading: boolean;
  pinned?: true;
  muted?: true;
  /** Playing sound now. */
  audible?: true;
  /** The id of its group (see `WindowState.groups`). */
  group?: number;
  /** Its page was unloaded to free memory; it loads again when chosen. */
  suspended?: true;
  /** One half of the window's split view: 'a' is the left or upper half. */
  split?: 'a' | 'b';
}

/** A tab group in the tab strip. The name is the user's text, shown with `textContent` only. */
export interface GroupState {
  id: number;
  name: string;
  color: string;
  collapsed: boolean;
  /** Drawn as a stack: one slot in the strip. */
  stack: boolean;
  /** For a stack: the tab its slot shows. */
  current?: number;
}

/** A one-line text field the main process asks the toolbar to show (naming a group, editing the address). */
export interface PromptState {
  /** Changes each time a new prompt is opened, so the field is filled and focused once. */
  seq: number;
  label: string;
  value: string;
  /** The command run with the text (and `args`) when the field is submitted. */
  command: string;
  arg: string;
  args?: Record<string, number>;
}

export interface WindowState {
  tabs: TabState[];
  /** Address-bar text for the active tab. */
  address: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
  overlay?: Overlay;
  /** Present while the find bar is open. */
  find?: FindState;
  /** Incremented each time the find field should take focus. */
  focusFind: number;
  /** Incremented whenever list data (bookmarks, history, downloads) changes. */
  listVersion: number;
  /** Changes when the open list shows something else (another bookmark folder, another history order). */
  listView: string;
  isPrivate: boolean;
  isBookmarked: boolean;
  modal: boolean;
  /** A keyboard mode to show in the mode badge (link hints, caret browsing, pass next key), if one is active. */
  keyMode?: string;
  /** Incremented each time the address bar should take focus. */
  focusAddress: number;
  /** Incremented each time the bookmarks bar should take focus. */
  focusBookmarks: number;
  /** A one-line message for the user, if any. */
  notice?: string;
  /** Which bars to show. */
  bars: { tabs: boolean; toolbar: boolean; address: boolean; bookmarks: boolean; status: boolean };
  /** Shortened address shown while the address field is not being edited (only when full addresses are off). */
  addressShort?: string;
  /** Bookmarks bar entries, when it is shown. */
  bookmarksBar?: { id: number; title: string; folder?: boolean }[];
  /** Address of the link under the pointer, for the status bar. */
  status?: string;
  /** The Preferences panel's contents, while it is open. */
  prefs?: Prefs;
  /** The bookmarks panel: which folder it shows, and the form being filled in, if any. */
  bookmarks?: BookmarkPanel;
  /** Toolbar buttons to draw, in order ('address' is the address field), and whether they are locked. */
  toolbar: { buttons: string[]; locked: boolean };
  /** The page's security, from its scheme, for the indicator beside the address. */
  security?: 'https' | 'http' | 'internal' | 'file';
  /** Present while the sidebar is showing. `docked`: in its own strip beside the page; otherwise floating. */
  sidebar?: { panel: SidebarPanel; docked: boolean; position: 'left' | 'right' | 'floating'; webPanel?: string };
  /** Tab groups and stacks of this window, in strip order. */
  groups?: GroupState[];
  /** Present when the tab strip runs down the side of the window (in its own view); `collapsed`: icons only. */
  verticalTabs?: { collapsed: boolean };
  /** Present while the prompt field is showing. */
  prompt?: PromptState;
  /** Split view: 'horizontal' is side by side, 'vertical' one above the other; `linked`: links open in the other half. */
  split?: { orientation: 'horizontal' | 'vertical'; linked: boolean; locked: boolean };
  /** The interface's colour scheme, when it is not the system's. */
  theme?: 'light' | 'dark' | 'sepia' | 'contrast';
  /** Every bar and panel is hidden (Toggle UI). */
  uiHidden?: true;
}

export interface BookmarkPanel {
  folder: number;
  /** Folder titles from the root, for the heading. */
  path: string[];
  /** Every folder, for moving a bookmark: id and its path as one line. */
  folders: { id: number; path: string }[];
  form?: BookmarkForm;
}

/** An inline form in the bookmarks panel: a new folder, a new bookmark, or editing an item. */
export interface BookmarkForm {
  kind: 'folder' | 'bookmark' | 'edit';
  /** The item being edited. */
  id?: number;
  title: string;
  /** Present for bookmarks. */
  url?: string;
  /** The item's folder (edit) or where a new one goes. */
  folder: number;
}

export interface Prefs {
  layout: string;
  layouts: { id: string; label: string }[];
  keymap: string;
  keymaps: { id: string; label: string }[];
  /** Id of the current search engine, or '' for a custom one. */
  engine: string;
  engines: { id: string; label: string }[];
  homePage: string;
  bars: { tabs: boolean; toolbar: boolean; address: boolean; bookmarks: boolean; status: boolean; menu: boolean };
  fullUrls: boolean;
  /** Settings cannot be changed from a private window. */
  readOnly: boolean;
  proxy: { mode: 'system' | 'direct' | 'manual'; server: string };
  /** Which contact details are saved for AutoFill Form. The details themselves are not sent to the interface. */
  contactSet: Record<'name' | 'email' | 'phone' | 'address' | 'city' | 'postcode' | 'country', boolean>;
  /** Defaults of the privacy switches. */
  privacy: { javascript: boolean; popups: boolean; referrer: boolean; httpsOnly: boolean };
  /** Toolbar arrangement and lock. */
  toolbar: { buttons: string[]; locked: boolean };
  textSize: string;
  /** How pages are drawn, and the interface's colour scheme. */
  display: { forceDark: boolean; pageColors: boolean; linkUnderline: 'normal' | 'none' | 'heavy'; fontFamily: string; fontSize: number; delayImages: boolean; theme: 'system' | 'light' | 'dark' | 'sepia' | 'contrast' };
  sidebarPosition: 'left' | 'right' | 'floating';
  /** The current page's site and its exceptions, when the page is a web page. */
  site?: { host: string; rules: Record<'javascript' | 'popups' | 'referrer' | 'httpsOnly', 'default' | 'allow' | 'block'> };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

const COMMAND_ID = /^[a-z]+(\.[a-z0-9]+(-[a-z0-9]+)*)+$/;

/** Validate an execute request from the UI. Returns undefined if it is malformed. */
export function parseExecuteRequest(raw: unknown): ExecuteRequest | undefined {
  if (!isRecord(raw)) return undefined;
  const { id, source, args, ...rest } = raw;
  if (Object.keys(rest).length > 0) return undefined;
  if (typeof id !== 'string' || id.length > 80 || !COMMAND_ID.test(id)) return undefined;
  if (source !== 'toolbar' && source !== 'palette') return undefined;
  if (args === undefined) return { id, source };
  if (!isRecord(args) || Object.keys(args).length > 8) return undefined;
  const clean: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(args)) {
    if (!/^[a-z][A-Za-z0-9]{0,31}$/.test(k)) return undefined;
    if (typeof v === 'string' ? v.length > 8192 : typeof v === 'number' ? !Number.isFinite(v) : typeof v !== 'boolean') return undefined;
    clean[k] = v as string | number | boolean;
  }
  return { id, source, args: clean };
}

export function parseListRequest(raw: unknown): { kind: ListKind; query: string } | undefined {
  if (!isRecord(raw)) return undefined;
  const { kind, query, ...rest } = raw;
  if (Object.keys(rest).length > 0) return undefined;
  if (typeof kind !== 'string' || !(LIST_KINDS as readonly string[]).includes(kind)) return undefined;
  if (typeof query !== 'string' || query.length > 200) return undefined;
  return { kind: kind as ListKind, query };
}

export function parsePaletteQuery(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.length <= 200 ? raw : undefined;
}
