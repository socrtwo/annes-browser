import { cleanName, isGroupColor, MAX_GROUP_NAME, MAX_GROUPS, MAX_WINDOW_NAME, type GroupColor } from '../tabs.ts';

/**
 * The open windows and tabs of normal (non-private) windows, saved so
 * Restore Previous Session can reopen them after the browser closes. Loaded
 * like settings: anything malformed is dropped rather than trusted.
 *
 * Version 2 keeps, besides each tab's address, whether it is pinned and its
 * group, the window's groups (name, colour, collapsed, stack), the window's
 * name and whether it is protected. Version 1 files (address lists) are read
 * as windows of plain tabs.
 */
export interface SavedTab {
  url: string;
  pinned?: true;
  /** Index into the window's `groups`. */
  group?: number;
}

export interface SavedGroup {
  name: string;
  color: GroupColor;
  collapsed?: true;
  stack?: true;
}

export interface SavedWindow {
  tabs: SavedTab[];
  groups: SavedGroup[];
  name?: string;
  protected?: true;
}

export interface SavedSession {
  version: 2;
  windows: SavedWindow[];
}

const MAX_WINDOWS = 50;
const MAX_TABS = 500;
const MAX_URL = 8192;

/** Addresses a restored tab may open: the same kinds a user can type, never script or data. */
const restorable = (u: unknown): u is string =>
  typeof u === 'string' && u.length <= MAX_URL && /^(https?|gopher|file|anne):/i.test(u) && URL.canParse(u);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function parseGroup(raw: unknown): SavedGroup {
  const g = isObject(raw) ? raw : {};
  return {
    name: cleanName(g['name'], MAX_GROUP_NAME),
    color: isGroupColor(g['color']) ? g['color'] : 'grey',
    ...(g['collapsed'] === true && { collapsed: true as const }),
    ...(g['stack'] === true && { stack: true as const }),
  };
}

function parseWindow(raw: unknown): SavedWindow {
  // Version 1: a list of addresses.
  if (Array.isArray(raw)) return { tabs: raw.filter(restorable).slice(0, MAX_TABS).map((url) => ({ url })), groups: [] };
  if (!isObject(raw)) return { tabs: [], groups: [] };
  const groups = (Array.isArray(raw['groups']) ? raw['groups'] : []).slice(0, MAX_GROUPS).map(parseGroup);
  const tabs: SavedTab[] = [];
  for (const t of Array.isArray(raw['tabs']) ? raw['tabs'] : []) {
    if (tabs.length >= MAX_TABS) break;
    if (!isObject(t) || !restorable(t['url'])) continue;
    const group = t['group'];
    const pinned = t['pinned'] === true;
    tabs.push({
      url: t['url'],
      ...(pinned && { pinned: true as const }),
      ...(!pinned && typeof group === 'number' && Number.isInteger(group) && group >= 0 && group < groups.length && { group }),
    });
  }
  const name = cleanName(raw['name'], MAX_WINDOW_NAME);
  return { tabs, groups, ...(name && { name }), ...(raw['protected'] === true && { protected: true as const }) };
}

export function parseSession(raw: unknown): SavedSession {
  const empty: SavedSession = { version: 2, windows: [] };
  if (!isObject(raw) || !Array.isArray(raw['windows'])) return empty;
  const windows = raw['windows'].slice(0, MAX_WINDOWS).map(parseWindow).filter((w) => w.tabs.length > 0);
  return { version: 2, windows };
}
