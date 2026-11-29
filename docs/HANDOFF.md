# Handoff: what to do next, and with which model

Written at the end of the Phase 2 foundation session (2026-11-25); last updated after Phases 4 and 5 (2026-11-29). The newest state is in the Phase 4 and 5 section below.

## Where things stand

Built and tested: the command registry, context expressions, keymaps and key dispatch, menu building, palette search, the navigation / network / permission / download policies, a hardened Electron shell with tabs, a Gopher client, and Flash emulation through Ruffle. 45 seed commands, 3 hand-made layouts plus the generated "Everything" layout, 2 keymaps.

Verification: `npm run check` (typecheck, catalog build, 127 unit tests) and `npm run smoke` (113 end-to-end checks) pass on Linux. Not run on Windows or macOS. See the limitations in `SECURITY-MODEL.md`.

## Why the work switches model here

The decisions that are expensive to get wrong are made and enforced by code: one execution path, the session split, the navigation policy, the network policy for protocol clients, and the rule that tabs get no bridge. What remains is mostly **wide** work that follows these patterns: many command handlers, the census data, UI for existing policies. That is cheaper on Opus 5.5 at medium effort (or Sonnet 5.5 for the census), and a mistake in one handler does not spread.

## Work for Opus 5.5 (medium)

In suggested order. Each item names the pattern to copy.

1. ~~Settings store~~ **Done** (2026-11-26).
2. ~~Phase 3 commands: find, save page, bookmarks, history, downloads list, page info, private window, clear data, context menus~~ **Done** (2026-11-26). Remaining Phase 3: HTTP authentication dialog, bookmark folders and import, history grouped by day, per-site zoom memory, print preview, spell-check language choice, "remember" for permission answers across restarts.
3. ~~Permission prompt UI and download warnings~~ **Done** (2026-11-26).
4. ~~Phase 1 census~~ **First pass done** (2026-11-26): 23 browser versions, 2,750 items, 294 canonical commands, 1,238 items linked. **Remaining:** the work queue in [CENSUS.md](CENSUS.md) (1,505 items in [census-unlinked.tsv](census-unlinked.tsv)), more sources, and release-year checks. See "Continuing the census" below.
5. **Era layouts** (Phase 4): more files in `catalog/layouts/`. No code needed.
6. **FTP client.** Fully specified in INTEGRATIONS.md, including the required tests. Copy the Gopher structure.
7. **Wayback "View as of…"**, **NNTP**, **Finger**: specified in INTEGRATIONS.md.
8. **Phase 5 features** that are pure UI over the registry: sessions, notes panel, speed dial, tab stacks.

Ground rules for that work (also in CONTRIBUTING.md):

- A command gets a catalog record before any code.
- `app/core` never imports Electron.
- No preload script for tabs; no script on `anne://pages`.
- Any new URL scheme, IPC channel, `executeJavaScript` call or network client is a security change: extend `tools/smoke.ts` to cover it.
- `npm run check` and `npm run smoke` must pass before a commit.

## Phase 3: the security pass (done 2026-11-29)

Phase 3 is built: 180 of 420 commands work. The security-sensitive group was built in a separate pass. What each one does, and the rule it keeps:

| Command | How it was built |
|---|---|
| `privacy.javascript`, `privacy.referrer`, `privacy.popups`, `privacy.force-https`, `privacy.site-preferences` | Decisions in `app/core/security/site-settings.ts` (defaults plus per-site exceptions), enforced in the web session's request hooks (`app/main/security.ts`). Scripts are blocked by an injected `script-src 'none'` policy. |
| `page.certificate-info` | Shown in a native dialog from the certificate the main process captured; a page cannot draw or alter it. |
| `privacy.cookies`, `privacy.cookie-remove` | Lists sites and counts only, never cookie contents; removal is per site. |
| `tools.proxy-settings` | Input validated (`isValidProxyServer`: no credentials, no path); a manual proxy is confirmed in a native dialog; Gopher is refused while one is set, because its client connects directly. |
| `tools.import-settings` | Reads only the bookmarks HTML file every browser can export. Scanned as text in linear time, bounded in size, never rendered; only addresses a bookmark may hold are kept. History and passwords are not imported. |
| `tools.save-password`, `edit.fill-password`, `tools.view-passwords`, `tools.password-copy`, `tools.password-remove` | `app/core/data/credential-store.ts`: passwords encrypted by the system keychain (`safeStorage`), one exact origin per login, HTTPS only (or this computer). With no real keychain nothing is saved (Linux `basic_text` counts as none). Save, copy and remove each ask in a native dialog. Passwords are never displayed; a copy is cleared from the clipboard after 30 seconds. |
| `privacy.clear-passwords` | Forgets the HTTP logins given this session (`clearAuthCache`), which is what the catalog entry means. Saved passwords are removed one by one in Saved Passwords. |
| `edit.autofill`, `tools.autofill-data` | Contact details only (no payment cards), kept in settings. Filled only into the form that has focus. |
| `file.print-preview` | `printToPDF` to a private temporary folder, opened by the system PDF viewer; plugins stay off in the browser. Files are deleted when the browser quits. |
| `view.reader-mode` | The page's text is extracted as plain data, validated in `app/core/reader.ts`, and rendered escaped into a script-free internal page. No markup, image or address from the page is carried across. |

Rules for anything that reads or fills a page (`app/main/forms.ts`, `app/main/reader.ts`): only on a user's command; in an isolated JavaScript world; top-level document only, never a frame; visible fields only; for passwords, the origin is checked again inside the page in the same step that writes the value. All password and autofill commands are marked `requires: [credentials]`, which macros and extensions are not granted.

### After the first pass: limits fixed, and an independent review (2026-11-29)

A second model instance, given the code and the threat model but not the author's conclusions, reviewed the security pass. It reported ten findings; all were fixed, and the one it could not verify by reading (script blocking bypassed by a service worker) was confirmed by a new end-to-end test before the fix.

| Finding | Fix |
|---|---|
| AutoFill could fill fields the user cannot see (clipped, covered, stacked opacity) | `forms.ts`: `checkVisibility`, cumulative opacity, and a hit test at fifteen points of each field; AutoFill names what the page will receive in a native dialog and fills only what was approved. |
| Script blocking bypassed by a service worker | Worker scripts are not fetched where scripts are off; workers are removed when the switch is turned and at startup; a page found under a worker is purged and reloaded (`window.ts`). |
| A compromised interface could read contact details, or paste a copied password into itself | Saved contact details are no longer sent to the interface; a copied password cannot be pasted into the interface or used as an address, and is cleared on quit. |
| Quadratic regular expressions (bookmark import, Reader View) | Linear scans; 20 MB hostile files take under 0.3 s. |
| A redirect met while a tab shows an internal page | Judged as coming from a web page; Reader View's way back is validated. |
| Commands with no capability were open to macros and extensions | Extensions may run nothing; a `settings` capability covers privacy switches, proxy, cookies, data clearing and language. |
| Print preview files in the shared temporary folder | A fresh private folder per preview inside the profile, swept at start and quit; refused in private windows. |
| Copied password outliving the browser | Cleared on quit. |
| Proxy applied without waiting | Requests wait until the setting is in force; old connections are closed; local names no longer bypass a manual proxy. |
| Smaller items | User names cleaned before display; load problems reported; plain-text copy in an isolated world; a private window's reader text dropped with it. |

The four commands earlier listed as impossible are built, each with a stated compromise:

- `input.focus-menubar`: Electron cannot activate the native menu bar, so the menus open as one menu at the window's top-left corner.
- `view.repair-text-encoding`: the page's bytes are fetched again and the encoding detected (`app/core/encoding.ts`: UTF-8, Japanese, Chinese, Korean, Cyrillic, Western); the tab is reloaded with that charset in the Content-Type header. If detection changes nothing, a list is offered. The detector is small; rarer encodings must be chosen by name.
- `edit.spelling-ignore`: the word is accepted until the browser closes (the engine has no per-document list). It is added to the dictionary, noted in `ignored-words.json`, and removed at quit or at the next start. Not available in private windows.
- `app.switch-language`: menu labels in Spanish, French and German (`catalog/locales/`), and the language asked of web sites. The translations are machine-made and unreviewed. Notices, dialogs and the toolbar stay in English. Applies at restart; macOS ignores the engine-language switch.

Keychains: `tools/smoke-platform.ts` saves a password, restarts the browser and fills it again. See "Keychain test results" below for where it has run.

What remains true:

- The reviewer was a model, not a person, and did not run the browser. Nobody has reviewed the fixes themselves. A human review of `credential-store.ts`, `forms.ts` and the password handlers is still worth having before real passwords are trusted to it.
- A cover that ignores the mouse (`pointer-events: none`) is invisible to hit testing. For contact details the confirmation dialog is the defence; for a password it does not matter who can see the field, since the value only ever goes to the origin it was saved for.
- While a service worker installed on a non-standard port is being purged, the page it served has already run once.
- The interface necessarily sees contact details while the user types them in.
- There is no master password and no prompt to save on form submission; saving is a command the user chooses. These are choices, not oversights (DECISIONS S5, S6).
- `edit.suggest-password` (Phase 5) is not built.

### Keychain test results (CI run 43, 2026-11-29)

| System | Keychain | Test | Result |
|---|---|---|---|
| macOS (GitHub runner, arm64) | Keychain | `tools/smoke-platform.ts`: save through the interface, restart, fill | Passed |
| Linux (Ubuntu 24.04) | libsecret through gnome-keyring | the same | Passed |
| Windows (GitHub runner) | DPAPI | `tools/ci/keychain-selftest.ts`: the store saves in one start and recovers the password in the next | Passed |
| Linux with no keychain | none | `tools/smoke-platform.ts`: saving is refused, nothing is written | Passed (part of `npm run smoke`) |

Two things learned on Windows:

- The Playwright driver's `electron.launch` does not complete on the Windows runner, although the browser starts (no startup error; the window's views are created). So the end-to-end tests (`tools/smoke.ts`, `tools/smoke-platform.ts`) have never run on Windows; only the driver-free keychain self-test has. Not diagnosed.
- On Windows the encryption key lives in the profile's `Local State` file, which the engine writes a little after startup or on a clean exit. A process killed within about a second of the very first start loses that key. No password can have been saved by then, so nothing is lost, but a test that hard-exits will see "cannot decrypt"; the self-test quits cleanly for that reason.

KDE's KWallet is untested.

## Phases 4 and 5 (built 2026-11-29)

357 of 424 commands now work. Phase 4 is complete (6 of 6) and Phase 5 has 169 of 183. Phases 6 and 7 are not started (2 of 32 and 0 of 21). The work was done in five batches, one at a time on this branch, each with the gate and the full end-to-end run before its commit:

| Commit | Batch |
|---|---|
| `251a2c9` | Toolbars (customize, lock, reset), text size, a one-button "Hamburger" layout, throbber and security indicator, the sidebar (docked or floating), reading list, notes, web panel |
| `b4ffcc9` | Keyboard browsing: link hints (all variants), numbered links, link walk, marks, caret browsing, pass-next-key, all scroll commands, next/previous page, up, rewind, fast forward, find selection, find as you type |
| `71e970a` | Tabs and windows: pins, mute, groups, stacks, split view, vertical tabs, suspend, peek, show all, sort, close variants; always on top, cascade, tile, merge, name and protect windows |
| `95eaba7` | Page content and drawing: media controls, picture-in-picture, video frames, image properties, background images, frames, forms, links list, response headers, view source, force dark, page colours, fonts, image loading and animation, page styles, hide UI, themes |
| `22aa144` | Files and tools: export PDF, print link, share, open in default browser, desktop shortcuts, clean links, links to highlights, named sessions, most visited, quickmarks, Speed Dial, scheduled reload, screenshots, task manager, user agent, work offline, quick preferences, cache size, reports, image search |

Tests: 299 unit tests; 492 end-to-end checks plus the platform test. CI runs the end-to-end suite on Linux and Windows and the keychain tests on Linux, macOS and Windows.

Windows: the driver's launch stalls intermittently on the Windows runner while the browser itself starts (a race in Playwright's Electron launch: it passed with protocol logging on and stalled with it off). Both test launchers now use a 30-second timeout and up to three attempts. The full suite passes on Windows.

macOS keychain correction: Playwright's Electron loader appends `--use-mock-keychain`. The earlier "macOS Keychain passed" result therefore came from a mock keychain. The real Keychain is now tested by `tools/ci/keychain-selftest.ts`, which runs without the driver; it passes.

Compromises stated in the batches (details in each commit message and in `SECURITY-MODEL.md`):

- **No events in pages.** Hints and Follow Link open the link's address instead of clicking, so a link that only runs page script does nothing.
- **Text-size and font-family limits.** Text Size and Zoom Text Only cannot change text a page sets in pixels. Font family excludes `code` and `pre`.
- **Force Dark is a filter.** It inverts the page, because Electron has no switch for Chromium's automatic dark mode. Pages that are already dark become light.
- **Suspend loses state.** A suspended tab loses its back and forward history, scroll position and form contents, because Electron has no discard API.
- **Moving tabs reloads them.** Merged windows and groups moved to a new window reload their pages.
- **Cache viewer shows size only.** Electron cannot list cache entries, so the viewer shows the size and offers Clear Cache.
- **User agent is per tab.** Client Hints still report Chromium.
- **Share falls back to copying.** Outside macOS it copies the address.
- **Not proven on a desktop.** Print Link prints from a view never shown on screen. Neither that nor Picture in Picture has been confirmed on a real desktop.
- **Not run.** The macOS Share menu and the `.url`/`.webloc` shortcut files have not been run.

## Security pass for Fable after Phases 4 and 5

**Not built: needs the security pass.**

| Command | Why |
|---|---|
| `app.new-profile`, `app.manage-profiles`, `app.open-as-profile`, `app.guest-window`, `app.new-session`, `tab.new-in-container` | Separate cookie jars and storage; a mistake mixes identities between profiles or containers |
| `edit.suggest-password` | Generates and saves a password; builds on the password store |
| `tools.manage-extensions`, `tools.safe-mode` | Extensions are a new trust boundary; there is no grant model yet (extensions may run no command) |
| `privacy.content-blocking` | Filter lists are large untrusted input applied to every request |
| `tools.sync`, `history.other-devices` | Need a server and an account design; send bookmarks, history and passwords off the machine |
| `page.translate` | Sends page content or addresses to a third-party service; needs a decision on which, and when |

`page.cast` is also unbuilt; Electron has no casting API.

**Built, but worth a security review (new boundaries these batches added):**

- **More views can send commands.** IPC now accepts commands from two more views of the browser's own page: the docked sidebar (`#sidebar`) and the vertical tab strip (`#vtabs`). Each has a role in `main.ts`/`window.ts` limiting what it may read (the sidebar only the list it shows; the strip no lists). The rules are in `uiRole()` and the IPC handlers.
- **Requests the browser makes for a page.** Reload Image and Copy Background Image fetch an address the page chose, in the tab's session, sending cookies only to the page's own origin (`app/main/content.ts`).
- **Header display redaction.** Response headers are hidden by name pattern (cookie, authorization, token, key, secret, session, password). Anything named otherwise is shown.
- **Hidden view for Print Link.** It loads the link in a hidden view in the window's session (`app/main/extras.ts`), with the frame and redirect rules of a tab.
- **Work Offline blocks requests itself.** `enableNetworkEmulation` alone did not stop requests, so `security.ts` also cancels http/https/ws/wss while offline.
- **Desktop shortcut files.** Their content is built in `app/core/tools.ts`; it is escaped and unit-tested, and needs a second read for each format's injection rules.
- **Older, noticed during batch 2.** The Flash emulator (Ruffle) is injected with `executeJavaScript` in the page's main world (`window.ts`). It predates these batches.

## Work to bring back to Fable 5.2 (or a human reviewer)

| Item | Why |
|---|---|
| Independent review of the password manager, and a test on a real keychain | Built and tested in one session (see above); mistakes leak passwords |
| Extension support | New trust boundary; maps extension permissions to registry grants |
| Macro import format | Imported files drive commands; must stay data-only |
| Security review of each protocol client after Opus writes it | Check against the five network rules |
| Packaging: fuses, signing, auto-update verification | Supply-chain boundary |
| GeckoView bridge design (Phase 9) | Second engine, second process model |
| macOS key handling | See ARCHITECTURE.md; needs a decision, then testing on a Mac |

## Things a newcomer would trip over

- **Gopher URLs lose their port if the scheme is registered as standard.** Do not "fix" the missing registration.
- **Keys sent through the DevTools protocol skip the key dispatcher.** The smoke test uses `webContents.sendInputEvent` for that reason. Playwright's `keyboard.press` will appear to do nothing.
- **Code evaluated through the DevTools protocol is exempt from the page's `eval` ban.** Tests of the content policy must run from a timer or event inside the page.
- **`app.enableSandbox()` is skipped when a development build is started with `--no-sandbox`**, because Chromium child processes otherwise refuse to start as root. Packaged builds reject that flag.
- **The address field tracks the page unless the user has typed.** It does not rely on focus events, which are unreliable across views.
- Development-only environment variables, all ignored by packaged builds: `ANNE_DEV_GOPHER_PRIVATE=1` lets the build reach a Gopher server on this machine; `ANNE_DEV_USER_DATA=<dir>` puts the profile somewhere else; `ANNE_DEV_DOWNLOAD_DIR=<dir>` saves downloads there without a dialog. The smoke test uses all three.
- **Electron's `findInPage` option `findNext: true` starts a new search**, the opposite of what the name suggests. `BrowserWindow.find` handles this.
- **The download warning must be answered synchronously** inside `will-download`: Electron shows its save dialog as soon as the handler returns. That is why it uses `showMessageBoxSync`.
- **A tab that never loaded a page can make `savePage` wait forever.** Save Page As refuses anything that is not an http, https, file or gopher page.
- The smoke test replaces `dialog.showMessageBox`, `showMessageBoxSync`, `showSaveDialog` and `Menu.prototype.popup` in the main process to script native dialogs and capture context menus.

## Continuing the census

Suitable for Sonnet 5.5: it is bulk, rule-bound data entry, and the build rejects mistakes of structure. It still needs care about meaning; read each item's own description before linking.

Working loop:

1. `npm run census -- docs` prints the current state to `docs/CENSUS.md`; `docs/census-unlinked.tsv` is the queue (`git grep` or open it in a spreadsheet).
2. For a group of unlinked items, decide the canonical command (find it in `catalog/commands/`, or add a record to `catalog/commands/census.yaml`).
3. Add the items' normalized names to a file in `catalog/census/names/`. Print what a name looks like with `itemNames` in `tools/census/names.ts`, or just lower-case the key and delete punctuation.
4. If a word is ambiguous (the same name means different things in two browsers), add an entry to `overrides.yaml` instead, with a `why` for any `command: none`.
5. `npm run check`. A name used by two commands, an unknown command or a stale override fails the build.

Adding a browser version:

1. Add an entry to `catalog/census/sources.yaml` (repo, ref, extractor, files). If no extractor fits the format, write one in `tools/census/extractors.ts` and test it against a real sample.
2. `npm run census -- pin`, then `npm run census -- extract <id>`, then `npm run census:verify <id>`.
3. Link its items as above.

Menus from programs (`host: dump`):

1. Find the installer at the Internet Archive (`archive.org/advancedsearch.php`, then `archive.org/metadata/<item>`). Skip uploads named as cracks or with spam titles.
2. Unpack: `7z`, `cabextract` (multi-volume cabinets), `innoextract`, `tar --zstd`; InstallShield 3 `.z` archives with `tools/census/is3.ts` (see tests/binaries.test.ts for use). Find the files with menus by scanning with `readResources` from `tools/census/pe.ts`.
3. `node tools/pe-dump.ts [--no-status-text] <out.txt> <archive download URL> "<how it was unpacked>" <program>...`. Use `--no-status-text` unless the program is MFC-style (Netscape is; Internet Explorer is not: its string table ids do not match its command ids). Opera 7–12: `tools/opera-dump.ts`; Vivaldi: `tools/vivaldi-dump.ts`.
4. Add the source (`host: dump`, `repo:` the Archive item, `extractor: rc-menu`), extract, verify, then `python3 tools/census/dump-rules.py` to propose overrides; review before appending.

Not possible here: 16-bit programs (Netscape 1.x, Opera 2–3, IE 1–3 builds at the Archive), InstallShield 5+ "stream" installers (Opera 9–10), and the password-encrypted IE collection (deliberately not opened).

Era layouts (Phase 4):

- `node tools/era-layout.ts <source-id> <layout-id> "<label>" "<description>" [<menu resource>[,<menu resource>...]]` writes `catalog/layouts/<layout-id>.yaml` from a dumped or transcribed source. Regenerate after linking more items: a newly linked item appears in the layout in its original place.
- Menu resources: Netscape `menu #2`; IE 5 `browselc menu #267`; IE 7+ `menu #333,menu #334,menu #335,menu #336,menu #337,menu #338`; Vivaldi `VIVALDI_MAIN`. Transcriptions need none.
- Communicator 4.x and Opera 8/12 make poor layouts: Communicator filled its Navigator menus at run time, and the Opera dumps do not follow `Submenu`/`Include` lines. `minimal-1994`, `suite-1999` and `modern` are hand-made composites, not any one browser.
- Menu items in a layout may carry the historic label: `{ command: file.open-location, label: "Open Location..." }`.

Menus on macOS: `.github/workflows/safari-menus.yml` installs a browser with Homebrew on a GitHub macOS runner and prints its menu bar (add a matrix line: app name, cask, bundle name). Review the dump as described in docs/MENU-DUMPS.md, then `python3 tools/census/macos-rules.py` proposes overrides.

Review batches: every item in the census now has a decision. New sources add new items to `docs/census-unlinked.tsv`; settle them in a new file in `catalog/census/overrides/` (read after `overrides.yaml`, in file-name order). New commands from a batch live in `catalog/commands/new-<batch>.yaml`. Before adding a command, search all of `catalog/commands/` by label and alias: six batches run in parallel invented the same commands up to three times (bookmark folder, separator, sort; show only this frame; merge windows) and were merged by hand.

Known approximations, worth revisiting when the commands are built: Opera's 96 "Set encoding" items all link to Repair Text Encoding (there is no command for choosing a specific encoding); Opera's "Hotclick search" translate entries link to page translation though they translate the selection; IE 4's Manage Subscriptions links to updating offline pages.

Things that need a decision, not just effort:

- **Closed-source browsers.** Netscape 0.91–4.7, IE 4–11 (not 6, 9, 10), Opera 8 and 12 and Vivaldi 3.4 and 6.9 are now read from their programs. Safari's menu bar and current Opera and Edge need a machine (docs/MENU-DUMPS.md). Partly covered now: scanned Netscape manuals (archive.org), Wine's IE menu re-creation, WebKit's context-menu strings for Safari, and screenshot transcriptions (`host: local`, files in `catalog/census/transcriptions/`, one `<where> | <label>` per line, header with the Commons address and image sha256). Transcribe only what is legible; menu titles and toolbar captions go to overrides as `none`. Do not enter them from memory: that is what `recalled` is for, and it is not evidence.
- **Release years** in `sources.yaml` are from memory. Check them against release notes.
- **Which decisions to revisit.** Items set to `none` with "no matching command yet" (Safari's Copy Search Terms, Vivaldi's Optimize fullscreen videos, Firefox's Hidden Tabs, a few more) could become commands.

Gotchas:

- Smoke tests must not call `BaseWindow.getAllWindows()` (or close windows through it) while a window may be tearing down: Electron 45 can crash (SIGTRAP/SIGSEGV) under that outside polling. It was reproduced on code from before Phase 3 too, and never when windows are closed through the browser's own commands (`app.close-window`) and counted by their toolbar pages. New window tests should do the same.
- The status bar is a second view of the browser UI (`index.html#status`). Tests that look for the UI page by URL must skip it (`isToolbarUi` in tools/smoke.ts). It cannot run commands: the main process only accepts them from the toolbar view.

- Wikimedia Commons: category pages load; full-size images and the API return 429. Standard thumbnails (`upload.wikimedia.org/.../thumb/<a>/<ab>/<File>/960px-<File>`, `<a><ab>` from the MD5 of the file name) work, slowly. GUIdebook returns 429 for nearly everything. Toastytech is plain HTTP and cannot pass the proxy. The Wayback Machine resets connections.
- WebKit tags are annotated: `git ls-remote` gives the tag object, not the commit. Use the peeled `^{}` line.
- GitHub's raw host rate-limits (HTTP 429). The fetcher spaces requests and retries; do not run several extractions in parallel.
- Only `raw.githubusercontent.com` and `git ls-remote` are reachable in the cloud environment. Documentation sites are blocked.
- ELinks has several keymaps (`main:`, `menu:`, `edit:`). Only `main:` is stripped to a bare name; `menu:home` and `edit:home` must not match "Home".
- Vimium's `scrollPageDown` is half a page; Lynx's `HOME` scrolls to the top of the document; w3m's `UNDO` undoes a cursor movement. The overrides file has the rest.
- A source file's text is decoded as UTF-8, falling back to Latin-1, so line numbers are stable for old files.
- **Scanned manuals** (`host: archive.org` in `sources.yaml`) are read from `https://archive.org/stream/<item>/<file>_djvu.txt`. Only that page is reachable; the archive's download servers (`ia*.us.archive.org`, `dn*.ca.archive.org`) and the Wayback Machine are not, so installers and page images cannot be fetched. Lending-library books return a page with no text block and are rejected.
- **Review every manual item in context.** Books describe helper programs too (Acrobat Reader's View > Full Screen appeared in a Netscape book), and OCR merges table columns into fake command names. Reject those in `overrides.yaml` with `command: none` and a reason.
- Other sites tried on 2026-11-26: Toastytech serves plain HTTP only, which the proxy does not carry; GUIdebook Gallery and the Wikimedia Commons API answered "too many requests" from this shared address even at one request every 12 seconds.
- `tools/census.ts` restarts itself with `NODE_USE_ENV_PROXY=1` when a proxy is configured, because Node's built-in fetch otherwise ignores it.
