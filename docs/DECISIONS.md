# Decisions

Each entry: the decision, its status, and what it would cost to reverse.

**Status values.** *Adopted*: the code is built on it. *Proposed*: recommended, nothing depends on it yet. *Owner*: only the project owner can decide.

## Roadmap decisions (D1–D8)

| # | Decision | Status | Notes |
|---|---|---|---|
| D1 | Desktop first, Android second | **Adopted** | The Phase 2 shell is desktop. Reversal cost: none yet for Android; `app/core` is platform-neutral |
| D2 | Electron (Chromium) on desktop | **Adopted** | Everything in `app/main` is Electron-specific (about 1,000 lines). `app/core` (about 2,000 lines) would survive a change of engine |
| D3 | GeckoView on Android | Proposed | Nothing built |
| D4 | TypeScript on desktop; Kotlin on Android | **Adopted** (TypeScript) | Kotlin side is proposed |
| D5 | License | **Owner** | MIT placeholder in `LICENSE`. Ruffle is MIT or Apache-2.0, compatible with either MIT or MPL-2.0 |
| D6 | Name clearance for "Anne's Browser" | **Owner** | Not done. Needed before a public release |
| D7 | Distribution channels | Proposed | GitHub Releases first; decide at Phase 10 |
| D8 | Extension support | Proposed, narrowed | Electron's extension API is partial. See ARCHITECTURE.md, "Decisions still open" |

D2 and D4 were adopted by building on them, following the roadmap's recommendation. If either is wrong, say so before Phase 3 starts; after that the cost rises with every handler written.

## Architecture decisions made in Phase 2

| # | Decision | Why | Cost to reverse |
|---|---|---|---|
| A1 | One execution path for all commands (`CommandRegistry.execute`) | Checks cannot be skipped by a new entry point | High: everything assumes it |
| A2 | Menu layouts are separate files, not fields on each command | A layout needs order, separators and submenus; per-command `menu_path` cannot express them | Low |
| A3 | "Everything" layout is generated from categories | New commands appear in a menu with no layout edit | Low |
| A4 | Keys are handled in the main process, before the page | Pages cannot block or spy on shortcuts; one dispatcher for all views | Medium |
| A5 | Plain typing keys bind only in modal mode (build-time rule) | Typing must never trigger commands by accident | Low, but do not |
| A6 | Two sessions: UI and web, with separate protocol handlers | A page cannot address UI resources at all | High |
| A7 | Tabs have no preload script | No bridge to attack | Medium: features needing page access must go through `executeJavaScript` or the DevTools protocol from main, each reviewed |
| A8 | Internal pages are script-free HTML in ordinary tabs | They need no privileges, so they get none | Low. A page that needs interaction (settings) should be built in the UI view instead, not by adding script to `anne://pages` |
| A9 | Gopher (and later FTP, NNTP) are unregistered schemes | Chromium drops ports from custom standard schemes | Low |
| A10 | Legacy protocol clients live in `app/core` and return a plain response object | Testable without Electron; one shared network policy | Low |
| A11 | Flash emulation is per-tab opt-in, files gated by tab | Limits exposure and fingerprinting | Low |
| A12 | The catalog is compiled and validated at build time; the runtime trusts it | No YAML parser or schema validator in the shipped app | Low |
| A13 | Context keys are a closed list | A typo in a `when` expression is a build error, not a silently dead command | Low |
| A14 | Code uses only erasable TypeScript syntax | Tools and tests run on Node directly with no compile step | Low |

## Decisions made in Phase 3 (first session)

| # | Decision | Why | Cost to reverse |
|---|---|---|---|
| B1 | Settings, bookmarks and history are JSON files with atomic writes, not a database | Small data; easy to inspect and back up; no native module to package | Low: the stores hide the format |
| B2 | Bookmarks and history share one model (`UrlStore`) | Same shape and operations; one set of tests | Low |
| B3 | List panels (bookmarks, history, downloads) are overlays in the UI view | They need interaction; internal pages stay script-free (A8) | Medium |
| B4 | The UI may read only the list panel that is open | Limits what a compromised UI can read in one step | Low |
| B5 | Permission prompts, Page Info, Clear Browsing Data and download warnings use native dialogs | Drawn by the main process, so page content cannot imitate or overlay them | Low: a styled prompt in the UI view is possible later, under the same origin rule |
| B6 | Permission answers are kept for the session only | No settings UI to review or revoke saved answers yet | Low |
| B7 | Each private window gets its own in-memory partition | Private windows do not share state with each other either | Low |
| B8 | The download list is in memory only | Simpler; Chrome-style persistence can come later | Low |
| B9 | Menu items that need arguments are generated in code, never placed in layout files (build-time rule) | A layout cannot supply arguments; the palette also hides such commands | Low |
| B10 | Tabs that pages ask for (pop-ups, Open Link) are created only if the address is allowed | No empty tabs from refused requests; also prevented a Save Page hang | Low |

## Decisions made in the Phase 3 security pass

| # | Decision | Why | Cost to change later |
|---|---|---|---|
| S1 | Security decisions live in pure modules under `app/core` with unit tests; the main process only enforces them | The rule can be read and tested without Electron | Low |
| S2 | Confirmations for anything that reveals, saves or deletes a secret, or reroutes traffic, are native dialogs | The browser's own interface is a web page; a native dialog cannot be answered by it or by a site | Low |
| S3 | Passwords are saved only when the system has a real keychain; Linux's fixed-key fallback counts as none | A file "encrypted" with a published key protects nothing, and saying otherwise would be false | Low |
| S4 | A saved login belongs to one exact origin, HTTPS only (or this computer) | Subdomain and scheme matching are how password managers leak; plain HTTP exposes the password on the way | Medium: users will ask for subdomain matching |
| S5 | Passwords are never shown, only filled or copied (copy clears the clipboard after 30 seconds) | Removes shoulder-surfing and screenshots; fewer ways out of the store | Low |
| S6 | Pages are read or filled only on the user's command, in an isolated world, top-level document only, visible fields only | Filling on page load is what lets a page harvest credentials unseen | Medium: autofill-on-load would need a new design |
| S7 | AutoFill holds contact details only, never payment cards | Card storage brings obligations (and risk) this project should not take on casually | Medium |
| S8 | Import reads only the exported bookmarks HTML file, as text | Other browsers' profile databases are large, changing, untrusted formats; their password stores should not be opened | Low |
| S9 | Print Preview is a PDF in the system viewer, not a tab | Showing a PDF in a tab means enabling the PDF plugin for web content | Low |
| S10 | Reader View carries text only; no images, links or styles from the page | Each of those is a way for the page to act inside an internal page | Low: images could be added behind a policy |
| S11 | Gopher is refused while a manual proxy is set | The Gopher client makes its own connections and would bypass the proxy, exposing the address the proxy was meant to hide | Low |

| S12 | AutoFill shows, in a native dialog, each detail the page will receive before filling | A page can hide a field in ways no test detects; it cannot hide a line of the dialog | Low |
| S13 | Saved contact details are never sent to the browser's own interface | The interface is a web page; what it does not hold it cannot leak | Low |
| S14 | An extension source may run no command at all until a grant model exists | "No capability declared" was being read as "harmless" | Medium: extensions need the grant model first |
| S15 | Translations cover command labels and the browser's own menu titles only; historic layouts keep their wording | A 1996 menu in translation would no longer be that menu | Low |
| S16 | Words ignored by the spell checker are written down before they are added, and removed at quit or next start | The engine only has a permanent dictionary; this keeps "ignore" from becoming "learn" after a crash | Low |

## Decisions made in Phases 4 and 5

| # | Decision | Why | Cost to change later |
|---|---|---|---|
| P1 | Keyboard and hint commands open a link's address; they never synthesize a click | Every choice then passes the navigation policy as a link click would; a page cannot make a hint do more than its link | Medium: single-page-app links that only run script do nothing |
| P2 | The sidebar and the vertical tab strip are further views of the browser's own page, each with an IPC role that limits what it may read | One page, one preload, one session; the roles keep a new view from reaching lists it does not show | Low |
| P3 | The web panel is an ordinary guarded tab view in the window's web session, never in the interface session | It shows web content, so it gets a tab's rules | Low |
| P4 | Display options are one user style sheet per tab (text size, fonts, colours, dark filter) | One place to compose and test; user-origin sheets cannot be overridden by pages | Low |
| P5 | Suspend closes a tab's web contents and recreates them on return | Electron has no discard API; this frees the memory, at the cost of history and form contents | Low |
| P6 | Selected text opened as an address gets the page's authority; clipboard text gets typed authority | A page cannot get a local file opened by having the user select its path; the clipboard is the user's own | Low |
| P7 | Reports and image search open a web form in a tab after a confirmation showing exactly what is sent; nothing is submitted by the browser | The user sees and sends it; the browser makes no request of its own to a third party | Low |
| P8 | Test launchers retry a stalled driver launch (30 s, three attempts) | Playwright's Electron launch races on Windows runners; the app itself starts | Low |

## Decisions made in Phase 1 (command census)

| # | Decision | Why | Cost to reverse |
|---|---|---|---|
| C1 | The census is read from browsers' own source code, never from memory or third-party summaries | Only GitHub's raw file host and `git ls-remote` are reachable from the build environment; and a citation anyone can re-check is worth more than a recollection | Low |
| C2 | Every source is pinned to a full commit SHA, and the census file records each file's SHA-256 | Branches move; a citation must stay checkable | Low |
| C3 | Census files are generated and never edited by hand; curation lives in `names/` and `overrides.yaml` | Re-extraction (new extractor, new source) cannot destroy judgement | Low |
| C4 | Items are linked to commands by normalized name, with unique ownership enforced at build time, plus explicit per-item overrides | Name matching proposes cheaply; a human decides; two commands can never silently share a history | Medium: the name lists are the main curated asset |
| C5 | An item can be reviewed and deliberately not linked (`command: none`, with a reason) | Records that a look-alike was examined and rejected (w3m `UNDO`, qutebrowser `save`), so it is not re-proposed | Low |
| C6 | Hand-written lineage is kept but marked `recalled` and shown as "unverified" | Discarding true history would lose information; leaving it unmarked would present memory as evidence | Low |
| C7 | Release years are entered by hand and documented as not derived from the source | The source cannot say when a version shipped; pretending it can would be false precision | Low |
| C8 | Census files keep identifiers, labels and descriptions of at most 100 characters, never code | Facts for citation; no source code is copied into the repository | Low |
| C9 | Closed-source browsers get no census lineage; they are listed in CENSUS.md as not covered | They cannot be read here, and Otter Browser (an Opera 12 style clone) is not Opera | n/a |
| C10 | Menu items in compile-time conditions (`#ifdef VMS`) are included; rows under `#ifdef NOT_USED` are not | The first were commands on some builds; the second were never compiled | Low |
| C12 | Scanned manuals are a second, weaker source kind (`manual`), read only through fixed phrasings and reviewed line by line | Closed-source browsers have no code to read; a manual's "From the File menu, choose X" is a checkable citation, but it is a third party's words, OCR'd, and may describe other programs | Low |
| C13 | Screenshots are a third source kind (`screenshot`): a hand transcription kept in the repository with the image's address and hash, verified like any other source | The image is the evidence; the transcription is what the build can check line by line. Only visible text is recorded, so closed menus are not guessed | Low |
| C14 | Re-implementations and engines count only as what they are: Wine's IE menu is lineage for "Wine (IE re-creation)", WebKit strings for Safari's context menu only | Wine copied IE's menu but is not IE; WebKit is Apple's code but not Safari's menu bar | Low |
| C15 | Historic browsers' own programs are a source (`host: dump`): installers are unpacked and only read, never run; the text dump records the download, the unpacking steps and each file's SHA-256 | A closed-source browser's menus are in its binary; reading resources is exact and repeatable, and nothing untrusted executes | Low |
| C16 | Status-bar text is kept only for programs whose string table is keyed by command id (MFC, e.g. Netscape) | Internet Explorer's string ids do not match its command ids; using them would attach wrong descriptions | Low |
| C17 | Encrypted or access-controlled material is not opened (the password-protected IE collection), and uploads presented as cracks are not used | The project cites only what it may read | n/a |
| C18 | Dumps from a contributor's machine (`host: machine`) write items from history, bookmark and window menus commented out for review | Those menus list the contributor's own pages; nothing personal should reach the repository by default | Low |
| C19 | Generic labels (Close, Open, Refresh, Properties) in dumped menus are linked per item by a rule that names the source and menu, never by a global name | The same word is a different command in different windows (IE's Refresh reloads; Netscape 0.91's redraws) | Low |
| C20 | Era layouts are generated from census sources, never written from memory; entries without a command are dropped rather than invented | A layout claims to be how a browser looked; that claim needs the same evidence as lineage | Low |
| C21 | Internet Explorer 7+ menu bars are assembled from the per-menu resources (#333–#338) in the order of the skeleton resource #267 | IE fills its menu bar at run time; the skeleton gives the order, the resources the contents. An inference from the program's structure, stated in each layout's description | Low |
| C22 | Every census item gets a decision: a link, or `none` with a reason; nothing is left undecided | An undecided item is indistinguishable from an overlooked one. Commands of programs the browser does not include (mail, news, HTML-editor formatting, chat) are recorded and rejected, not dropped, so the census still shows what those suites offered | Low |
| C11 | Unbuilt commands are marked "planned" in the palette and rank below built ones | 294 commands exist and 70 have handlers; hiding the rest would hide the project's purpose, ranking them equally would bury working commands | Low |

## Deviations from the Phase 0 documents

- `docs/COMMAND-CATALOG.md` originally put `shortcuts`, `layouts` and `menu_path` on each command record. They moved to keymap and layout files (A2). The document has been updated.
- The roadmap listed Ruffle and Gopher under Phase 6. Both were built now, because they set the security pattern every other legacy integration follows.
