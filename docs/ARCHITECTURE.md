# Architecture

Status: Phase 2 foundation and the first Phase 3 set (settings, find, bookmarks, history, downloads, private windows, permissions, context menus), built and tested. Desktop only (Electron 45, Chromium). This document describes what exists in the repository now.

## The one idea

Every user-visible action is a **command**: a data record in `catalog/`. Menus, the command palette, keyboard shortcuts, the lineage pages and (later) Android's command sheet are all generated from those records. Adding a command to the browser means adding a record and, if it does something, one handler function. Nothing else needs editing.

```
catalog/*.yaml ──build──▶ dist/catalog.json ──▶ CommandRegistry ──▶ handlers (app/main/commands.ts)
                                │                    ▲
                                ├──▶ menu builder ───┤  menu click
                                ├──▶ palette index ──┤  palette choice
                                └──▶ key dispatcher ─┘  key press
```

## Layout of the code

| Path | What it is | May import |
|---|---|---|
| `catalog/commands/*.yaml` | Command records | n/a |
| `catalog/layouts/*.yaml` | Menu layouts (one per era) | n/a |
| `catalog/keymaps/*.yaml` | Keyboard profiles | n/a |
| `schema/catalog.schema.json` | JSON Schema for the compiled catalog | n/a |
| `app/core/` | All logic. Plain TypeScript, no Electron | Node built-ins only |
| `app/main/` | Electron main process: windows, sessions, protocols | `app/core`, `electron` |
| `app/preload/` | The bridge exposed to the browser UI | `app/core` types, `electron` |
| `app/ui/` | The browser's own interface (tab strip, address bar, palette) | `app/core` types |
| `tools/` | Catalog compiler, bundler, end-to-end test | anything |
| `tests/` | Unit tests for `app/core` | `app/core` |

The rule that matters: **`app/core` never imports Electron.** That is what makes it unit-testable, and it is the part an Android port re-uses or re-implements against the same test vectors.

## Core modules

| Module | Responsibility |
|---|---|
| `catalog/types.ts`, `catalog/validate.ts` | Record types; cross-reference checks the schema cannot express |
| `when/when.ts` | Context expressions (`tab.canGoBack && !ui.paletteOpen`). Hand-written parser; no `eval` |
| `context.ts` | The closed list of context keys an expression may read |
| `registry.ts` | The single execution path for commands (see below) |
| `keys/chord.ts`, `keys/resolver.ts` | Chord parsing, keymap layering, multi-key sequences, conflict detection |
| `menu/build.ts` | Layout + registry + context → a plain menu tree; generates the "Everything" layout |
| `palette/search.ts` | Fuzzy search over labels, aliases, ids and lineage |
| `security/*.ts` | Navigation, network-destination, permission, download and startup policies |
| `gopher/*.ts` | Gopher URL parsing, menu parsing, HTML rendering, network client |
| `ipc.ts` | The UI ↔ main message contract and its validators |
| `data/storage.ts` | Atomic JSON file writes; corrupt files moved aside, never overwritten |
| `data/settings.ts` | Settings schema, defaults, validation and the settings store |
| `data/url-store.ts` | Capped, searchable page list: the model for both bookmarks and history |
| `menu/context.ts` | Which commands a right-click offers, given what was clicked |
| `content.ts` | Checks for what page scripts report (media, images, forms, links, headers), the form-sending decision, and the in-memory shelf for the links and headers pages |
| `display.ts` | Display settings and the one user style sheet put into pages (text size, font, colours, dark mode, underlines, background images, line wrap) |
| `pages.ts` | Script-free internal pages (home, about, stub explanations, archaeology, Speed Dial, most visited) |
| `tools.ts` | Clean addresses, text-fragment links, shortcut files, reload intervals, the user-agent list, report and image-search addresses |
| `data/saved-sessions.ts` | Named saved sessions and quickmarks |

## How a command runs

`CommandRegistry.execute(id, { source, host, args })` is the only way a command runs. In order, it checks:

1. The command exists and is not `omit`.
2. It is available on this platform.
3. The **source** is allowed every capability the command `requires`. Menu, key, palette and toolbar are direct user actions and may use everything. A `macro` may not use `credentials` or `external-app`. An `extension` may use nothing yet.
4. The arguments match the record's `args` specification exactly: no unknown names, correct types, bounded length.
5. `stub` commands stop here and show their explanation page.
6. The `when` expression is true in the window's current context.
7. A handler is registered; otherwise the user is told the command is not built yet.

Handlers therefore never validate "may this run?" themselves. They do validate anything that reaches the outside world, for example a URL argument goes through the navigation policy.

`onDidExecute` fires after every successful run. The macro recorder (Phase 7) and any local activity log attach there.

## Catalog rules enforced at build time

`npm run catalog` fails if any of these is violated, so the runtime may assume them:

- Ids are unique and start with their category (`tab.reopen-closed` is in `tab`).
- `emulate`, `stub` and `omit` records carry a `status_reason`.
- Every `when` and `checked` expression parses and reads only known context keys.
- Layouts and keymaps reference existing, non-omitted commands.
- A binding supplies every required argument of its command, with the right types.
- **A binding that starts with an ordinary typing key must be scoped with `input.modal`.** Typing in a page can never trigger a command unless the user has switched modal mode on.
- No duplicate bindings inside one keymap.

## The census

The command catalog is not written from memory. `tools/census/` reads menu definitions and command tables from open-source browsers' own code, each at an exact commit, and records what it found:

```
sources.yaml ──pin──▶ commit SHAs ──fetch (cached, throttled)──▶ extractors ──▶ catalog/census/<id>.yaml
                                                                                         │
catalog/census/names/*.yaml + overrides.yaml ──match──▶ items linked to commands ────────┤
                                                                                         ▼
                                       npm run catalog: lineage attached to each command in dist/catalog.json
```

- **Extractors** (`tools/census/extractors.ts`) are small pure functions, one per source format (Motif C macros, XUL, Fluent, Qt, `#define` tables, AsciiDoc and others). Each is tested against a sample of the real format.
- **Verification** (`npm run census:verify`) re-reads every source at its commit and checks the file hash and that each cited line contains the recorded text. CI runs it as a non-blocking job.
- **Linking** is curated. Name matching proposes, a human decides, the build enforces that no name has two owners. Sources that describe their own commands (Lynx, w3m, ELinks, Vimium, qutebrowser) are reviewed against those descriptions; that review caught wrong matches before they were attached (see the `why` fields in `overrides.yaml`).
- Nothing from the census reaches the running app except lineage text and links: the app never reads census files.

## Process model

```
┌────────────────────────── main process (trusted) ──────────────────────────┐
│ registry · policies · window/tab controller · protocol handlers · Gopher   │
└───────▲──────────────────────────────────────────────▲─────────────────────┘
        │ 5-function bridge, validated                 │ no bridge at all
┌───────┴─────────────┐                      ┌─────────┴──────────────────────┐
│ UI renderer          │                      │ tab renderers (one per site)   │
│ session "anne-ui"    │                      │ normal windows: "persist:web"  │
│ anne://chrome/…      │                      │ each private window: its own   │
│ sandboxed, no network│                      │   in-memory "anne-private-N"   │
└──────────────────────┘                      └────────────────────────────────┘
```

- A window is a `BaseWindow` holding one `WebContentsView` for the UI and one per tab. Only the tabs being shown are attached: the active tab, both halves of a split view when the active tab is one of them, and a tab being peeked at (floating over the page). A suspended tab has no view contents at all: Electron 45 has no discard API, so its web contents are closed and a new one is made when it is chosen again.
- Tab-strip order is decided in `app/core/tabs.ts`: pinned tabs first, each group's tabs together; a stack is a group drawn as one slot. Groups, pins, the window's name and protection are saved in `session.json` (version 2; version 1 files still load).
- The **vertical tab strip** is a fourth view of the UI page (`index.html#vtabs`), at the left edge; a sidebar docked on the left sits between it and the page.
- The **docked sidebar** is a third view of the UI page (`index.html#sidebar`, like the status bar's `#status`), created when first shown; the tab view is narrowed to make room. Its **web panel** is a separate web view in the window's web session, guarded like a tab and never listed among the tabs. Floating, the sidebar's lists are the ordinary overlay panels and the web panel floats over the right of the page.
- The UI view is the toolbar strip, plus the find bar and a notice line when they are showing. When an **overlay** opens (the command palette, or the bookmarks, history or downloads panel), the UI view grows to cover the window and is raised above the page; when it closes, it shrinks back. Panels are drawn in the UI view, not as internal pages, because they need interaction (decision A8).
- **Private windows** each get a fresh in-memory partition. Each web session (the persistent one and every private one) is prepared once with the same hardening, protocol handlers, Ruffle server, download handling and its own permission policy. When a private window closes, its storage, cache, permission answers and download entries are erased.
- **Keys are handled in the main process** (`before-input-event`), before the page sees them. A page cannot block or observe browser shortcuts. Menu accelerators are display-only on Windows and Linux so a key is never acted on twice.
- Window state flows one way: main → UI (`anne:state`). The UI holds no authority; it renders state and sends requests.

## Profile data

| File (under `userData/profile/`) | Holds | Written |
|---|---|---|
| `settings.json` | Layout, keymap, home page, search template, display (font, colours, dark mode, delayed images, interface theme) | Immediately on change |
| `bookmarks.json` | Bookmarks (flat list, up to 10,000) | 200 ms after a change |
| `history.json` | Visited pages (up to 5,000, oldest dropped) | 1 s after a change, and on quit |
| `reading-list.json` | Pages kept to read later, with read/unread (up to 2,000) | 200 ms after a change |
| `notes.json` | Notes (text only, up to 2,000 characters each, up to 1,000) and the page each came from | 200 ms after a change |
| `saved-sessions.json` | Named sessions (up to 50), each in the `session.json` version 2 form | Immediately on change |
| `quickmarks.json` | Short names for addresses (up to 500) | Immediately on change |

All writes are atomic. On load, unknown keys are dropped, invalid values fall back to defaults, and a file that cannot be parsed is renamed to `<name>.corrupt-<time>` rather than overwritten. Problems are printed at startup.

- Layout and keymap chosen in a window apply to that window and become the default for new windows. Private windows never write settings.
- History records main-frame loads with a status below 400, for `http`, `https`, `gopher` and `file` pages only, never in private windows. Embedded credentials are never stored.
- The download list is kept in memory for the session only. The files themselves stay where they were saved.
- Permission answers last until the browser quits (or the private window closes). Remembering them across restarts is not built.

## Custom URL schemes

| Scheme | Where it exists | Registered as | Serves |
|---|---|---|---|
| `anne://chrome/` | UI session only | standard, secure | The browser's interface files |
| `anne://pages/` | Web session only | standard, secure | Script-free internal pages |
| `anne-ruffle://app/` | Web session only | standard, secure, fetch, CORS, CSP-exempt | Ruffle's script and WebAssembly, to tabs with Flash turned on |
| `gopher://` | Web session only | **not registered** | Pages generated by the Gopher client |

Gopher is deliberately left unregistered. Chromium gives custom "standard" schemes no port, and silently rewrote `gopher://host:7070/` to `gopher://host/` when it was registered. Unregistered, the URL is kept as written and each page has an opaque origin. Any future scheme that needs ports (FTP, NNTP, Finger) must follow the same rule.

## Decisions still open in the architecture

These are designed but not built. Each is small enough to specify here and hand off.

**Several profiles.** There is one profile today, at `userData/profile/`. Adding more means a profile picker and passing the profile directory to the three stores; nothing inside them changes.

**User keybindings.** Planned as an ordinary keymap file in the profile with `extends` pointing at the chosen keymap, so the existing resolver needs no change. Imported keymaps must be validated with `validateCatalog` before use.

**Bookmark folders and import.** Bookmarks are a flat list. Folders need a parent field and a tree view in the panel; import from other browsers (HTML bookmark files) is Phase 3 follow-up work and must treat the file as untrusted data.

**Extensions.** Electron loads unpacked Chrome extensions with a partial API (no `chrome.tabs` beyond basics, no Web Store install flow, incomplete Manifest V3 service-worker support). Full extension support is therefore not a Phase 3 item. Plan: support a vetted list first (content blockers), each requested capability mapped to a registry `extension` grant, and revisit after Phase 5.

**Android.** `dist/catalog.json` is the shared artifact. The Kotlin app re-implements three small pieces (context expressions, registry checks, key resolution) and must pass the same test vectors as `tests/when.test.ts`, `tests/keys.test.ts` and `tests/registry.test.ts`, exported as JSON. The policies in `app/core/security` port the same way. Everything in `app/main` is desktop-only and is rewritten on GeckoView.

**macOS.** Menu accelerators cannot be made display-only on macOS, so a shortcut shown in the menu would fire both from the menu and from the key dispatcher. Before a macOS release, the menu adapter must omit accelerators there and show shortcuts another way, or the dispatcher must skip chords the application menu owns. Untested: no macOS machine was available.

## Build and test

| Command | Does |
|---|---|
| `npm run catalog` | Validate and compile the catalog to `dist/catalog.json` |
| `npm run typecheck` | Strict TypeScript check of everything |
| `npm test` | Unit tests for `app/core` |
| `npm run build` | Catalog + bundle main, preload, UI; copy Ruffle |
| `npm start` | Build and run |
| `npm run smoke` | Build, launch the real app, and assert the security boundaries end to end |
| `npm run check` | typecheck + catalog + unit tests |

Tools and tests run TypeScript directly on Node 22 (type stripping), so the code avoids syntax that needs transformation (`enum`, constructor parameter properties). `tsconfig.json` enforces this with `erasableSyntaxOnly`.
