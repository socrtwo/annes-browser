# Security Model

Status: implemented for the Phase 2 shell and the first Phase 3 features, and verified by `npm test` (127 unit tests) and `npm run smoke` (113 end-to-end checks in a real Electron process). Where a control is designed but not built, this document says so.

## What is being protected

1. The user's computer: files, other applications, local network services.
2. The user's browsing data: cookies, history, saved credentials (Phase 3), open pages.
3. The integrity of the browser's own interface: what the address bar and dialogs show.

## Who the attackers are

| Attacker | Controls | Examples |
|---|---|---|
| **Web page** | Any HTML, script, redirect, pop-up, download or header it serves | A malicious site; an ad frame on a good site |
| **Legacy server** | Every byte of a Gopher (later FTP, NNTP) response, and DNS for its own name | A hostile Gopher hole; a DNS name that resolves to `127.0.0.1` |
| **Imported data** | Macro files, keymap files, bookmark imports (Phase 3+) | A "productivity macro pack" from a forum |
| **Local launcher** | Command-line arguments of a packaged build | A shortcut that starts the browser with `--remote-debugging-port` |

Out of scope: an attacker who already runs code as the user, and vulnerabilities in Chromium itself (mitigated by sandboxing and by keeping Electron current).

## Trust boundaries

| Component | Trust | Why |
|---|---|---|
| Main process | Trusted | Holds all authority |
| Browser UI renderer | **Untrusted input, limited authority** | It displays attacker-controlled text (titles, URLs). If it were compromised, it could only ask for catalog commands |
| Tab renderers | Untrusted | Run arbitrary web content |
| Catalog | Trusted, validated at build | Shipped with the app |

## Controls, by threat

### A page tries to reach the browser's privileges

- Tabs have **no preload script and no bridge**. `window.anne`, `require` and `process` do not exist in pages. *(smoke: "web pages get no bridge and no Node access")*
- Every renderer is sandboxed with context isolation; Node integration is off everywhere.
- The UI lives in a separate session (`anne-ui`) whose protocol handler does not exist in the web session. `anne://chrome/…` requested from a tab returns "not found".
- The navigation policy refuses `anne://chrome` as a destination for every initiator, including the browser itself.

### A page tries to reach local files or internal pages

All navigations pass through `decideNavigation` (`app/core/security/url-policy.ts`), which is default-deny:

| Destination | User (typed/command) | Web content |
|---|---|---|
| `http`, `https`, `gopher` | allow | allow |
| `file` | allow | deny, unless the page is itself a local file |
| `anne://pages` | allow | deny, unless coming from another internal page |
| `anne://chrome` | deny | deny |
| `view-source:` of http/https/file/gopher | allow | deny |
| `data:`, `javascript:`, `vbscript:` | deny | deny |
| `mailto`, `tel`, `magnet`, … (11 schemes) | ask, then hand to the OS | ask, one prompt at a time |
| `ftp` | routed to the `legacy.ftp-open` command | same |
| anything else | deny | deny |

It is applied to main-frame navigations, sub-frame navigations (frames get web content only), server redirects, and `window.open` (pop-ups become tabs; the engine never creates a window). Removing the guard makes the smoke test fail, which was confirmed by deliberately removing it.

Subresource requests, which the navigation events do not see, are filtered in `session.webRequest`: internal pages and Gopher are never images, frames, scripts or fetch targets of a page.

### A page tries to reach the local network through a legacy protocol

The browser opens raw TCP connections for Gopher. Without controls a page could use `<img src="gopher://127.0.0.1:6379/_FLUSHALL">` to send commands to local services. Controls, in order:

1. **Top-level only.** Gopher requests that are not a visible page navigation are cancelled. *Confirmed load-bearing: with this rule removed, an image tag on a web page reached the test Gopher server.*
2. **No line smuggling.** A selector containing CR, LF, NUL (or a stray TAB) is rejected, so a URL can only ever send one line.
3. **Restricted ports.** Ports that carry other text protocols (SMTP, Redis, memcached, databases, and the usual browser bad-port list) are refused.
4. **Public addresses only.** The host is resolved once; *every* address returned must be globally routable (loopback, private, link-local, CGNAT, multicast, NAT64 and IPv4-mapped forms are rejected), and the connection goes to that exact address, so a second DNS answer cannot redirect it.
5. **Limits.** 64 MB per response (8 MB for menus and text), idle timeout, overall deadline.

FTP, NNTP and Finger clients must reuse `app/core/security/net-policy.ts` and meet the same five points. See `INTEGRATIONS.md`.

### A legacy server tries to run script or forge UI

- Gopher menus are rendered by the browser into HTML with every server-supplied string escaped. A fuzz test checks that the only tags in the output are ones the renderer writes.
- Every generated page carries `Content-Security-Policy: default-src 'none'; … sandbox`, so even an escaping bug could not run script. HTML documents served over Gopher get the same treatment: displayed, inert. *(smoke: "script in gopher menu text is inert", "HTML served over gopher renders without running script")*
- Images are shown only when their leading bytes are GIF, PNG, JPEG or WebP. Everything else is offered as a download with a sanitized name.
- Links inside menus are followed only if they are `gopher`, `http` or `https`.

### A page tries to compromise the browser's own interface

- UI content policy: `default-src 'none'; script-src 'self'; … require-trusted-types-for 'script'; trusted-types 'none'`. No inline script, no `eval`, and any HTML-string assignment throws. *(smoke: three checks)*
- The UI session blocks every request that is not one of its own files, so a compromised UI cannot send data anywhere.
- Titles and URLs reach the DOM only through `textContent` and `value`.
- The address bar strips embedded credentials (`https://bank.example@evil.example`) and shows hostnames in ASCII form, so look-alike characters are visible as `xn--…`.

### The UI renderer is compromised anyway

It has five functions: run a command, search the palette, read the open list panel, close the overlay, receive state. The main process:

- accepts messages only from the top frame of that window's own UI view, or its docked sidebar view (the same page, `index.html#sidebar`), at the UI origin; the status-bar view is never a sender;
- validates the shape of every message (`app/core/ipc.ts`), rejecting unknown fields and inherited properties;
- lets the UI claim only the sources `toolbar` or `palette`, never `internal`;
- answers a list request only for the panel that is open in that window: the toolbar view may read the overlay panel that is open, the sidebar view only the list the docked sidebar shows (bookmarks, history, downloads, reading list or notes, never cookies or passwords); only the toolbar view may search the palette or close an overlay;
- then runs the request through the registry like any other invocation.

So the worst a compromised UI can do is what the user could do from the palette and panels. That includes reading bookmarks and history, which the user can also do; it still has no network access to send them anywhere. *(smoke: "a panel cannot be read while it is closed", "another panel cannot be read while this one is open")* *(smoke: "IPC rejects forged source, extra fields, unknown commands, bad argument types")*

### The sidebar and its web panel

The docked sidebar is a third view of the browser UI, with the same preload, session and content policy as the toolbar. Notes and reading-list titles are shown with `textContent` only; notes are stored as text with control and direction-override characters removed. The web panel is not part of the UI: it is an ordinary tab-like web page in the window's own web session (never `anne-ui`), with no preload, under the same navigation, redirect, pop-up and key rules as a tab, and it accepts only `http` and `https` addresses. *(smoke: "the web panel is in the web session, not the interface's, with no preload", "the web panel cannot navigate to local files, internal pages or the browser UI", "the sidebar reads only the list it shows, and cannot use the palette")*

### Keyboard browsing (link hints, numbered links, the link walk)

The page's part runs only on the user's command, in its own isolated world (1010): it reports the links in view as a bounded list of positions and addresses (`parseLinkTargets` checks types, ranges and length and drops `javascript:`, `vbscript:` and `data:` links), draws labels made by the main process (letters or digits only) in a closed shadow root, and removes them. Keys typed while labels show are read in the main process, in the window's key dispatcher, before the page sees them; the page never learns which label was typed. The chosen address is opened as a click on that link would be: through `decideNavigation` with initiator web content from the page's address, or through the existing Open Link in New Tab, Open Link in Private Window, Copy Link and Save Link commands, which apply the same policy and the download rules. The choice is dropped if the tab navigated meanwhile. Next Page, Previous Page, Fast Forward and Follow Link use the same path. Up and Site Root are computed from the page's own address (`app/core/keynav.ts`, http, https, ftp and gopher only, credentials dropped) and opened with the user's authority. A page can remove or cover the labels' container, which only hides them. *(smoke: "a hint on a local-file link opens nothing, as a click would not", "a hint cannot open an internal page from a web page", "the keys typed for a hint never reached the page", "the page cannot reach the labels through the DOM", "a local file cannot be downloaded by hint", "a next link to a local file or an internal page is not followed")*

Text Size inserts a constant user style sheet (`webContents.insertCSS`, user origin) chosen by size; nothing from a page is put into it.

### Page content and drawing (media, images, frames, forms, links, headers, display)

- Page scripts for these commands run only on the user's command, in isolated world 1012, and return plain data checked in `app/core/content.ts` (types, sizes, schemes). Form properties are read through the isolated world's own `HTMLFormElement.prototype`, so a field named `action` cannot change what is checked. *(smoke: "a field named \"action\" cannot redirect the check")*
- **Copy Video Frame** draws the frame to a canvas in the isolated world. A video from another site without its permission taints the canvas and the command refuses; it is not worked around. *(smoke: "a video from another site is refused, not worked around")*
- **Submit Form** sends only to `http`/`https` addresses, asks in a native dialog before an encrypted page's form goes out unencrypted, submits with `requestSubmit` (the page's own checks run) only if the form still goes where it was checked to go, and the navigation passes the tab's guard like any other. *(smoke: "a form that sends to a local file is not sent")*
- Background images, Reload Image and Print Image accept only `http`/`https` (and, for background images, `data:image/...`) addresses; saving goes through the ordinary download path. Copy Background Image fetches in the tab's session and sends cookies only to the page's own site. *(smoke: "a background image naming a local file is refused", "Print Image opens no local file")*
- Frame commands act only on the frame of the last right-click, and only while it is still inside the active tab showing the same page. View Frame Source opens only what the page itself could have opened.
- **List of Links** and **Show HTTP Headers** are script-free internal pages with every page string escaped. Only `http`, `https` and `gopher` links are links there (a local file or internal page is shown as text). Header values whose names look like cookies or credentials are replaced by "(hidden)" when the headers arrive, so they are never kept; request headers are never shown. Both lists live in memory only and a private window's are dropped when it closes. *(smoke: "local files, internal pages and scripts are listed as text, not links", "cookies and tokens are shown as (hidden)")*
- Display switches (dark mode, page colours, font, underlines, background images, line wrap, text-only zoom) are one user style sheet built in `app/core/display.ts` from settings and per-tab switches; nothing from a page goes into it, and a font name must be plain text. Stored display settings cannot be changed from a private window. *(unit tests; smoke: "a font name that is not plain text is refused", "a private window cannot change the display settings")*
- **Toggle UI** hides every bar, but Escape (from the page or the interface) and opening the palette always bring them back. *(smoke: "Escape in the page brings it back")*

### Tabs, groups and windows

- Group and window names are typed by the user but treated as text: `cleanName` (app/core/tabs.ts) removes control, direction-override and invisible characters and bounds the length (40 and 60 characters); the interface shows them with `textContent`, and the window title is set by the main process. The session file is re-validated on load like every other profile file.
- The vertical tab strip is the interface page in a fourth view. It may run commands (as the toolbar can) but reads no lists and cannot search the palette or close overlays. *(smoke: "the vertical tab strip reads no lists and cannot use the palette")*
- Split view: each half is an ordinary tab with its own guard. With the halves linked (or a half locked), a link followed in one half is opened in the other through `decideNavigation` with the page's own authority, so a link the policy refuses opens in neither. *(smoke: "in a linked split, a link to a local file opens in neither half")*
- Open Copied Address treats the clipboard as typed text (the typed-address policy, never a copied password); Open Selection as Link treats selected text as the page's, so it opens only what a link on that page could. *(smoke: "a script address on the clipboard is not run", "selected text naming a local file is not opened from a web page")*
- A protected window never receives links handed over by other programs (`second-instance`). *(smoke: "a link from another program does not load in a protected window")*
- Merge All Windows never mixes sessions: private windows are neither merged nor merged into.

### Files, sessions, tools and reports (Phase 5)

- **Print Linked Page** opens the link only if a click on it could have (`decideNavigation` with the page's authority) and only for `http`/`https`. It loads in a hidden view of the tab's own web session, muted, with no preload; it may not open windows, its frames follow the frame rule, a redirect may go only where a page redirect could, and once loaded it may not navigate anywhere. The view is closed after printing or after 30 seconds. *(smoke: "the hidden page could not open a window or move on, and was closed", "a local file, an internal page, a script or a redirect to a file is never printed")*
- **Open in Another Program**, **Create Shortcut**, **Report Broken Site**, **Report Deceptive Site** and **Search for Image** accept only `http`/`https` addresses, with embedded credentials removed. Each that hands an address to another program or site asks first in a native dialog that names the address (and, for reports, exactly the text put into the form). Report forms open in a tab for the user to submit; nothing is sent by itself. Search for Image sends only the image's address, never `data:` or `blob:` images, regions or video frames, and says so; a private window's dialog says the engine will see the address. *(smoke: "Open in Another Program refuses a local file and asks before opening a page", "Report Broken Site names what goes into the form, and opens nothing on Cancel", "Search for Image refuses an image without a web address, asking nothing")*
- **Shortcut files** (`.url`, `.desktop`, `.webloc`) are built in `app/core/tools.ts`: the address is the URL parser's serialization (printable ASCII, no spaces), the title is one line of plain text and backslash-escaped in `.desktop` files, and `.webloc` values are XML-escaped, so neither can add a line or a key. *(unit tests)*
- **Saved sessions** and **quickmarks** are profile files read with the same validation as `session.json` and bookmarks (restorable or storable addresses only; names text only). Speed Dial tiles are a mark on bookmarks. A private window writes none of them. *(smoke: "a private window saves no session, quickmark or Speed Dial tile, and deletes no session")*
- The **Speed Dial** and **Most Often Visited** pages are script-free internal pages: titles escaped, only `http`, `https` and Gopher addresses are links, no images are fetched, and the background is a `#rrggbb` colour checked twice (settings and page). Tiles are changed by commands only. A web page cannot open them. *(smoke: "the Speed Dial page shows the tile as a link, its title as text, on the chosen colour, with no images or script", "a web page cannot open the Speed Dial page")*
- **Compatibility Mode** sets a tab's user agent only from a fixed list of real browser strings (`USER_AGENTS`); an argument outside it is refused, so no text can become a header. Client Hints still report Chromium. *(smoke: "and nothing outside its list")*
- **Work Offline** turns on the engine's offline emulation in every web session and also cancels every `http`, `https`, `ws` and `wss` request in the session's request filter, and the Gopher client refuses to connect. It lasts for the run. *(smoke: "Work Offline keeps pages off the network", "including the Gopher client")*
- **Task Manager** lists only tabs the window may see (its own; every normal window's from a normal window) and ends a tab's process only after a native confirmation that says how many tabs share it.
- **Copy Link to Highlight** reads the selection in isolated world 1013. **Copy Clean Address** only removes parameters.

### A page asks for device or data permissions

`app/core/security/permissions.ts` is default-deny. Fullscreen and sanitized clipboard writes are allowed. Camera, microphone, location, notifications and similar are `ask`, only for HTTPS origins (or HTTP on this machine), only for the top-level page. USB, serial, HID and MIDI system-exclusive are always denied.

The prompt is a native dialog owned by the main process:

- It names the origin the main process computed from the requesting page, never text the page supplied: "`<origin>` wants to show notifications."
- Default and Escape both mean **Block**.
- Prompts in a window queue, so a page cannot stack dialogs; two requests for the same thing while a prompt is open share one answer.
- Camera and microphone are separate decisions (`media:audio`, `media:video`), so allowing one does not allow the other.
- Embedded frames from other sites are refused without a prompt.
- Answers last until the browser quits; private windows have their own policy, erased when they close; Clear Browsing Data forgets them. Page Info lists what a site was allowed.

*(smoke: six checks, including "an embedded frame from another site cannot ask" and "choosing Block refuses the permission")*

### Downloads

Every download shows a save dialog starting from a sanitized name (no path components, control characters, bidirectional overrides, reserved Windows names or leading dots). Nothing is saved or opened silently.

Files that can run code (`isDangerousFile`: executables, scripts, installers, disk images, macro-enabled Office files and similar) get a warning **before anything is written**. It names the file and the site, says when the connection is unencrypted, and defaults to Cancel. Opening such a file later from the downloads panel asks again. The panel marks these entries. *(smoke: "a program file triggers a warning naming it", "declining the warning saves nothing")*

Save Link As and Save Image As accept only `http` and `https` addresses, so a page cannot use them to copy local files.

### Flash emulation (Ruffle)

Ruffle must run inside the page, because it replaces the page's `<embed>` and `<object>` elements. That is the only place the browser injects code into untrusted pages, so it is constrained:

- Off by default. The user turns it on per tab with **Run Flash Content**; it lasts until the tab closes.
- The injected script is a constant: nothing from the page or user is interpolated into it.
- Ruffle gets the page's privileges and nothing more. It has no bridge to the browser. *(smoke: "the emulator gives the page no route to the browser")*
- Ruffle's files are served from `anne-ruffle://`, which only tabs with Flash turned on may request, so other pages cannot detect the browser by probing for them. *(smoke: two checks)*
- Flash content runs in Ruffle's WebAssembly interpreter, not natively. Its network requests go through the page's own `fetch`, under the page's origin.

Residual risk: a bug in Ruffle is exposed to pages in tabs where the user enabled it. Keep the pinned version current.

### Internal pages that link outward

The Menu Archaeology and command pages (`anne://pages/command`) contain links to `github.com`, built from the `ref` of each census entry. `refUrl` accepts only the exact form `owner/repo@commit:path#Lnn` and can produce nothing but a `github.com/.../blob/...` address; every other string yields no link. Catalog text is escaped like all other generated pages. Following such a link is an ordinary navigation by the user from an internal page. *(unit tests: refUrl rejects `javascript:`, other hosts, path traversal and quotes; smoke: a command page links to the exact source line)*

### Private windows

Each private window has its own in-memory session: no cookies, storage or cache are shared with normal windows or with other private windows, and nothing is written to the profile. History is not recorded and settings cannot be changed from a private window. On close, the session's storage, cache and authentication cache are cleared, its permission answers forgotten and its downloads cancelled and removed from the list. Downloaded files themselves are kept. *(smoke: seven checks)*

Not covered: a private window does not hide traffic from the network, and the operating system may still page memory to disk.

### Context menus

Link, image and selection data in a right-click come from the page, so they are only ever passed as command arguments. The registry checks their type and length, and the handlers apply the navigation policy: **Open Link in New Tab** opens with the page's authority (`web-content`), so a link to `file:` or an internal page is refused, and no empty tab is left behind. `javascript:` and `data:` links get no link commands. *(smoke: "Open Link cannot be used to reach local files", "a refused link leaves no empty tab behind")*

### Certificates

Page Info shows certificate details recorded by a hook on Chromium's certificate check. The hook only observes: it always returns Chromium's own verdict and can never accept a certificate Chromium rejected. *(smoke: "a self-signed certificate is still rejected")*

### Clearing data

**Clear Browsing Data** offers History Only or Everything. Everything also clears cookies, cache, site storage, the HTTP-auth and host-resolver caches, permission answers and the download list. Bookmarks, settings and downloaded files are kept, and the dialog says so.

### Imported macros and keymaps (Phase 7)

The registry already treats `macro` as a restricted source: no `credentials`, no `external-app`. Keymaps cannot bind plain typing keys outside modal mode. When import is built, imported files must be parsed as data only and re-validated with the build-time validator.

### Startup

A packaged build refuses to start with switches that open a debugging port, disable the sandbox or web security, ignore certificate errors, or redirect traffic (`app/core/security/startup.ts`). Development builds accept `--no-sandbox`, because Chromium requires it when run as root in containers.

## Not built yet, and required before any public release

| Item | Phase | Requirement |
|---|---|---|
| HTTP authentication and client-certificate dialogs | 3 | Prompt must name the origin from the main process, as the permission prompt does |
| Password storage | 3 | Encrypt with the OS keystore through Electron `safeStorage`; never fall back to plain text; registry capability `credentials` already reserved. **Review by a senior model or a person before merge** |
| HTTPS-first for typed addresses with HTTP fallback warning | 3 | Typed names already default to `https://` |
| Packaging hardening | 10 | Electron fuses: disable `runAsNode`, `nodeOptions`, CLI inspect; enable ASAR integrity and `onlyLoadAppFromAsar`. Code signing on Windows and macOS |
| Auto-update | 10 | Signed updates verified against a pinned key; no update over plain HTTP |
| Security review of each new protocol client | 6 | Against the five points above |
| Engine currency | ongoing | Track Electron stable releases; Chromium fixes arrive only through them |

## Known limitations

- On the development machine the end-to-end test runs with Chromium's sandbox disabled, because that machine runs as root. The CI workflow runs the same test as an ordinary user with the sandbox on, and its first run (2026-11-25, Ubuntu 24.04) passed all 46 checks of that version; the run with the Phase 3 additions (2026-11-26) passed all 105. The census additions (2026-11-26) passed all 113 checks there as well, and the census verifier job re-fetched all 23 sources from GitHub and confirmed every citation.
- Not tested on Windows or macOS.
- `decideNavigation` cannot see navigations Chromium performs entirely inside a renderer without consulting the browser process. None are known for the cases tested.
- No certificate-error override: a bad certificate simply fails to load. That is the safe default, and a Phase 3 design decision whether to ever allow an override.
