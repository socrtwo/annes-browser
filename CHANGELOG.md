# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versioning: [SemVer](https://semver.org/).

## [Unreleased]

### Added
- 2026-11-29: Phases 4 and 5: 173 commands built (184 to 357 working). Toolbars, text size, a one-button layout, a sidebar with reading list, notes and a web panel; keyboard browsing (link hints, numbered links, marks, caret browsing, scrolling, next page); tabs (pins, groups, stacks, split view, vertical tabs, suspend, peek) and window arrangement; page media, images, frames, forms, links list, headers, display options and themes; files, sessions, quickmarks, Speed Dial, scheduled reload, screenshots, task manager, user agent and work offline. 94 new unit tests and 275 new end-to-end checks. The end-to-end suite now runs on Windows in CI, and the real macOS Keychain is tested (the earlier macOS result had used a mock keychain).
- 2026-11-29: Phase 3 completed (180 to 184 working). Focus Menu Bar, Repair Text Encoding (with a small encoding detector), Ignore Spelling, and Switch Language with Spanish, French and German menu labels (machine translations, unreviewed). AutoFill now names what a page will receive and asks first, and skips covered fields. An independent review of the security pass found ten problems, all fixed: among them a service-worker bypass of script blocking, slow regular expressions on hostile files, and print previews written to the shared temporary folder. Saved passwords are now tested against real keychains by `tools/smoke-platform.ts`.
- 2026-11-29: Phase 3, security pass: 20 commands built (160 to 180 working), three of them new. Per-site switches for scripts, pop-ups, referrers and HTTPS-Only Mode; certificate information; a cookie list by site; proxy settings (confirmed in a native dialog; Gopher is off while a proxy is set); bookmark import from the HTML file any browser exports; saved passwords (encrypted by the system keychain, one exact origin each, never displayed; Save, Copy and Remove each ask first) with Fill Password; AutoFill Form for contact details; Print Preview (a PDF opened in the system viewer); Reader View (text only, in a script-free page). 22 new unit tests and 44 end-to-end checks. Not yet independently reviewed, and not tested on a real keychain.
- 2026-11-29: Phase 3, second set: 90 commands built (70 → 160 working). Windows (close, minimize, maximize, duplicate, close others/all, reopen closed window, restart); tabs (move, close others/to the right/all, background tabs, links and images in new or private windows, move to a new window, search tabs); clipboard and editing (paste and go, paste and match style, copy page/image/media address and link text, copy as plain text, spell checking); send link by e-mail; bars (tab bar, toolbar, address bar, a new bookmarks bar, a new status bar, menu bar, full or short addresses); a Preferences panel in the browser's own interface; a bookmark manager with folders, separators, sorting, editing and moving (bookmarks are now a tree; old files migrate); Bookmark All Tabs, Bookmark This Link, Export Bookmarks; Clear/Search/Sort History; Restore Previous Session; help pages (contents, introduction, questions, support, what's new, troubleshooting, keyboard shortcuts) and Diagnostic Report; tools (developer console, retry or trash downloads, set as default browser, reset settings, clear cache). About 40 new end-to-end checks and 11 unit tests.
- 2026-11-28: Every census item is decided. The queue of 4,115 unlinked items was worked through in six review batches (Opera 8/12, Chromium and Brave, Netscape, Internet Explorer, Vivaldi/Safari/KDE/others, text browsers): 5,211 items now link to a command and every other item carries a recorded reason (mostly commands of mail, news, HTML-editor, chat and address-book programs, internal or debug ids, OS-shell items and vendor services). 78 new commands (416 in all), among them tab groups and stacks, workspaces, profiles, picture-in-picture, casting, image search, fit-to-width, user style modes, site navigation, Speed Dial editing, web panels, bookmark-manager commands and cache viewing. Overrides can now live in `catalog/census/overrides/`, one file per batch. Era layouts regenerated.
- 2026-11-28: Era layouts generated from real menus (Phase 4). `tools/era-layout.ts` turns a dumped or transcribed menu bar into a layout, keeping the browser's order, submenus, separators and wording, and leaving out entries with no command. Nine layouts: Mosaic Netscape 0.91 (1994), Navigator 3 (1996), Communicator 4.7 (1999), Internet Explorer 5 (1999), 8 (2009) and 11 (2013), Vivaldi 6.9 (2024), Safari 27 and Edge (2026). Layout items can now carry a historic label (`{ command, label }`).
- 2026-11-28: Microsoft Edge 158 and Opera 140 macOS menu bars read on GitHub macOS runners (99 and 77 items, all but three linked); macOS rule table in `tools/census/macos-rules.py`; layouts for both.
- 2026-11-26: Safari's menu bar. Safari 27.2 read on GitHub's macOS runners by `tools/menu-dump/macos-menus.js` (workflow `safari-menus.yml`): 202 items, 166 linked. 10 new commands (338 in all), among them Reading List, Share, Export as PDF, Tab Groups, Hide Distracting Items, AutoFill and Privacy Report.
- 2026-11-26: Census from the browsers' own programs.
  - Installers from the Internet Archive are unpacked and their menus read without running anything: Mosaic Netscape 0.91, Navigator 2.02 and 3.0, Communicator 4.05 and 4.7, Internet Explorer 4, 5, 7, 8 and 11 (Windows menu resources), Opera 8.01 and 12.14 (menu file), Vivaldi 3.4 and 6.9 (menu files, labels from its command table).
  - New readers, all without dependencies: Windows PE resources (menus, MENUEX, accelerators, string tables), PKWARE DCL implode, InstallShield 3 archives.
  - Konqueror 4.0 and 4.14 from kde-baseapps (menu file, and the handbook through a new DocBook extractor).
  - Screenshots of Netscape 1.0N and 1.22 transcribed.
  - Scripts to read menus on a contributor's own computer (`tools/menu-dump/`, macOS for any app, Windows for classic menus) and a `machine` source kind; see docs/MENU-DUMPS.md. Not yet run on a real machine.
  - 23 new commands (328 in all). Linked items 1,374 → 3,030; rule table for dumped menus in `tools/census/dump-rules.py`.
  - 13 new unit tests.
- 2026-11-26: Census sources for closed-source browsers, indirectly.
  - Wine's re-creation of Internet Explorer's main menu (`ieframe.rc`, 13 items), read by a new Windows resource-script extractor.
  - Safari's page context menu from WebKit, Apple's open engine: the 2010 tag (Safari 5, 54 items) and current (61 items), read by a new extractor for WebKit's localized strings.
  - Two Wikimedia Commons screenshots (Netscape 0.92 and Communicator 4.8) transcribed by hand from the image into `catalog/census/transcriptions/`, each with the image address and hash, as a new lineage kind, "screenshot".
  - 11 new canonical commands (305 in all), e.g. What's Related, Look Up, Speak, Search the page, Copy link to highlight.
  - 5 new unit tests.
- 2026-11-26: Census from scanned manuals. Three Netscape manuals at the Internet Archive (Navigator 1.1, 3.0; Communicator 4.5) read by fixed phrasings, 58 items, each reviewed in context: 28 linked as "manual" history, 16 rejected with reasons (other programs' menus, OCR errors).
- 2026-11-26: Command census (Phase 1, first pass).
  - Menu definitions and command tables read from 23 versions of 16 open-source browsers (Mosaic, Lynx, w3m, ELinks, Dillo, Chrome and Chromium, Brave, SeaMonkey, Firefox, Falkon, Ladybird, Konqueror, Otter, Vimium, qutebrowser), each pinned to a commit with a hash, 2,750 items in all.
  - `npm run census:verify` re-reads every source and checks every cited line; CI runs it as a non-blocking job.
  - 220 new canonical commands (294 in all), with a history attached to each from the census: browser, version, menu path, and a link to the exact source line.
  - Hand-written history kept but marked "unverified".
  - Menu Archaeology shows per-browser histories; each command has its own page with source links.
  - The command palette ranks built commands first and marks unbuilt ones "planned".
  - Reports: `docs/CENSUS.md` and the work queue `docs/census-unlinked.tsv`.
  - 36 new unit tests and 8 new end-to-end checks.
- 2026-11-26: Phase 3, first set.
  - Settings store (layout, keymap, home page, search engine), saved atomically; invalid or corrupt files never break startup.
  - Find in page with match count, next and previous.
  - Bookmarks: star button, Bookmark This Page, searchable panel, entries listed in the Bookmarks menu.
  - History: recorded per visit, searchable panel, delete entries.
  - Downloads panel: progress, open, show in folder, cancel, clear; warning before saving files that can run programs.
  - Private windows with their own in-memory session each.
  - Permission prompts naming the requesting site; camera and microphone decided separately.
  - Page Info with connection, certificate, permissions and cookie count.
  - Clear Browsing Data (history only, or everything).
  - Context menus for pages, links, images, selections and text fields, including spelling suggestions.
  - Save Page As (complete HTML or single-file MHTML), Save Link As, Save Image As, Use Current Page as Home Page.
  - 29 new commands; 25 new unit tests; 59 new end-to-end checks.
- 2026-11-25: Phase 2 foundation.
  - Command catalog compiled from YAML, with schema and cross-reference validation.
  - Command registry: one execution path with platform, capability, argument and enablement checks.
  - Context expressions, layered keymaps, multi-key sequences, modal keyboard mode.
  - Menu layouts (Modern, 1994 Minimal, 1999 Suite, generated Everything) and command palette.
  - Electron shell: tabs, separate UI and web sessions, sandboxed renderers, validated IPC.
  - Navigation, network-destination, permission, download and startup policies.
  - Built-in Gopher client rendered as script-free pages.
  - Flash emulation through Ruffle, per-tab opt-in.
  - 66 unit tests, 46 end-to-end checks, CI workflow.
  - Architecture, security model, decisions, integrations and handoff documents.
- 2026-11-24: Project metadata: README, ROADMAP, COST-ESTIMATE, command-catalog schema, contributing guide, issue template. No application code yet.
