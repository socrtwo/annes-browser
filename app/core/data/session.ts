/**
 * The open windows and tabs of normal (non-private) windows, saved so
 * Restore Previous Session can reopen them after the browser closes. Loaded
 * like settings: anything malformed is dropped rather than trusted.
 */
export interface SavedSession {
  version: 1;
  /** One entry per window: its tab addresses in order. */
  windows: string[][];
}

const MAX_WINDOWS = 50;
const MAX_TABS = 500;
const MAX_URL = 8192;

/** Addresses a restored tab may open: the same kinds a user can type, never script or data. */
const restorable = (u: unknown): u is string =>
  typeof u === 'string' && u.length <= MAX_URL && /^(https?|gopher|file|anne):/i.test(u) && URL.canParse(u);

export function parseSession(raw: unknown): SavedSession {
  const empty: SavedSession = { version: 1, windows: [] };
  if (typeof raw !== 'object' || raw === null || !Array.isArray((raw as { windows?: unknown }).windows)) return empty;
  const windows = ((raw as { windows: unknown[] }).windows)
    .filter(Array.isArray)
    .slice(0, MAX_WINDOWS)
    .map((w) => (w as unknown[]).filter(restorable).slice(0, MAX_TABS))
    .filter((w) => w.length > 0);
  return { version: 1, windows };
}
