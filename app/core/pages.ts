import type { CommandRecord, Lineage } from './catalog/types.ts';
import { escapeHtml } from './gopher/render.ts';
import type { HeadersReport, LinksReport } from './content.ts';
import { type ReaderDoc, readerSourceUrl } from './reader.ts';
import { isDialColor } from './data/settings.ts';

/**
 * Internal pages served at anne://pages/. They are static HTML with no
 * script, shown in ordinary tabs under a policy that forbids everything
 * except their own inline style.
 */

export const INTERNAL_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; sandbox";

const STYLE = `
body{font:15px/1.5 system-ui,sans-serif;max-width:46rem;margin:3rem auto;padding:0 1.25rem;color:#1c1b18;background:#fbfaf6}
h1{font-size:1.5rem;margin:0 0 .25rem}h2{font-size:1.05rem;margin:2rem 0 .5rem}p{margin:.6rem 0}
a{color:#0b4f9c}small,.m{color:#6d675a}code{font:13px ui-monospace,Menlo,Consolas,monospace}
table{border-collapse:collapse;width:100%;font-size:.9rem}td,th{text-align:left;padding:.35rem .6rem .35rem 0;border-bottom:1px solid #dedacd;vertical-align:top}
.tag{display:inline-block;font-size:.72rem;padding:.05rem .4rem;border:1px solid #b9b4a4;border-radius:3px;color:#6d675a}
@media (prefers-color-scheme:dark){body{color:#e8e5dc;background:#1b1a17}a{color:#8fc1ff}small,.m,.tag{color:#a39d8c}td,th{border-color:#3a382f}.tag{border-color:#57534a}}
`.trim();

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

/**
 * `owner/repo@commit:path#Lnn` as a GitHub address, or undefined if the text is not in that form.
 * Only github.com addresses are produced, so a malformed or hostile `ref` cannot become another link.
 */
export function refUrl(ref: string): string | undefined {
  // A scanned manual at the Internet Archive. Its text page has no line anchors, so the link opens the text.
  // Menus dumped from a program held by the Internet Archive: link to the item the program came from.
  const dump = /^dump\/([A-Za-z0-9][\w-]*(?:\.[\w-]+)*)\/[a-z0-9][a-z0-9.-]*\.txt#L\d+$/.exec(ref);
  if (dump) return `https://archive.org/details/${dump[1]}`;
  // A screenshot transcribed from Wikimedia Commons: link to the file's description page.
  const shot = /^commons\/([A-Za-z0-9][\w.(),-]*\.(?:png|jpe?g|gif|webp))#L\d+$/.exec(ref);
  if (shot) return `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(shot[1]!)}`;
  const scan = /^archive\.org\/([A-Za-z0-9][\w-]*(?:\.[\w-]+)*)\/([A-Za-z0-9][\w%-]*(?:\.[\w%-]+)*_djvu\.txt)#L\d+$/.exec(ref);
  if (scan) return `https://archive.org/stream/${scan[1]}/${scan[2]}`;
  const m = /^([\w.-]+\/[\w.-]+)@([0-9a-f]{7,40}):([\w./+~@ -]+)#L(\d+)$/.exec(ref);
  return m ? `https://github.com/${m[1]}/blob/${m[2]}/${m[3]!.split('/').map(encodeURIComponent).join('/')}#L${m[4]}` : undefined;
}

/** One line per browser: `Google Chrome 3.0.195.25 (2009), 10.0.648.204 (2011); Lynx 2.7.1 (1996)`. */
export function lineageSummary(lineage: readonly Lineage[]): string {
  const byBrowser = new Map<string, string[]>();
  for (const l of lineage) {
    const part = `${l.versions && l.versions !== 'development snapshot' ? `${l.versions} ` : 'now '}${l.year ? `(${l.year})` : ''}${l.source === 'recalled' ? ' unverified' : ''}`.trim();
    const list = byBrowser.get(l.browser) ?? [];
    if (!list.includes(part)) list.push(part);
    byBrowser.set(l.browser, list);
  }
  return [...byBrowser].map(([b, v]) => `${b} ${v.join(', ')}`).join('; ');
}

function lineageRows(c: CommandRecord): string {
  return (c.lineage ?? [])
    .map((l) => {
      const href = l.ref ? refUrl(l.ref) : undefined;
      const line = l.source === 'manual' ? ` <small>manual, line ${escapeHtml(/#L(\d+)$/.exec(l.ref ?? '')?.[1] ?? '?')}</small>`
        : l.source === 'screenshot' ? ' <small>screenshot</small>' : '';
      const evidence = href ? `<a href="${escapeHtml(href)}">${escapeHtml(l.key ?? 'source')}</a>${line}` : l.source === 'recalled' ? '<span class="tag">unverified</span>' : '';
      return `<tr><td>${escapeHtml(l.browser)}${l.versions ? ` ${escapeHtml(l.versions)}` : ''}</td><td>${escapeHtml(l.menu ?? '')}</td><td>${l.year ?? ''}</td><td>${evidence}</td></tr>`;
    })
    .join('');
}

export function homePage(): string {
  return page("Anne's Browser", `<h1>Anne's Browser</h1><p class="m">Every menu command from 35 years of web browsers.</p>
<p>Type an address or a search above. Press <code>F2</code> to search all commands.</p>
<h2>Places to start</h2>
<p><a href="anne://pages/archaeology">Menu archaeology</a>: every command and where it came from.<br>
<a href="anne://pages/speed-dial">Speed Dial</a>: the bookmarks you chose as tiles.<br>
<a href="gopher://gopher.floodgap.com/">Gopher</a>: the pre-web internet, through the built-in client.<br>
<a href="anne://pages/about">About</a></p>`);
}

export function aboutPage(version: string, engine: string): string {
  return page("About Anne's Browser", `<h1>Anne's Browser</h1><p class="m">Version ${escapeHtml(version)}</p>
<p>Engine: ${escapeHtml(engine)}</p><p>MIT License. No telemetry.</p><p><a href="anne://pages/home">Home</a></p>`);
}

export function stubPage(c: CommandRecord | undefined): string {
  if (!c) return page('Unknown command', '<h1>Unknown command</h1><p><a href="anne://pages/home">Home</a></p>');
  const lineage = lineageRows(c);
  return page(c.label, `<h1>${escapeHtml(c.label)}</h1><p class="m">${escapeHtml(c.description)}</p>
<h2>Why this is not available</h2><p>${escapeHtml(c.status_reason ?? 'This feature has been retired.')}</p>
${lineage ? `<h2>Where it came from</h2><table><tr><th>Browser</th><th>Menu</th><th>Year</th><th>Source</th></tr>${lineage}</table>` : ''}
<p><a href="anne://pages/archaeology">All commands</a></p>`);
}

/** The page for one command: what it does, its status, and every source that offered it. */
export function commandPage(c: CommandRecord | undefined): string {
  if (!c) return notFoundPage();
  const lineage = lineageRows(c);
  const status = c.status === 'implement' ? '' : ` <span class="tag">${escapeHtml(c.status)}</span>`;
  return page(c.label, `<h1>${escapeHtml(c.label)}${status}</h1><p class="m"><code>${escapeHtml(c.id)}</code></p>
<p>${escapeHtml(c.description)}</p>
${c.status_reason ? `<p><small>${escapeHtml(c.status_reason)}</small></p>` : ''}
${c.aliases?.length ? `<p><small>Also known as: ${c.aliases.map(escapeHtml).join(', ')}</small></p>` : ''}
${lineage ? `<h2>Where it came from</h2><table><tr><th>Browser</th><th>Menu</th><th>Year</th><th>Source</th></tr>${lineage}</table>
<p><small>"Source" links to the line in the browser's own source code, to the scanned text of a manual (read by OCR, so spelling may be imperfect), or to a screenshot the entry was transcribed from. Entries marked unverified were written from memory.</small></p>` : '<p><small>No history recorded yet.</small></p>'}
<p><a href="anne://pages/archaeology">All commands</a></p>`);
}

export function archaeologyPage(commands: readonly CommandRecord[]): string {
  const sourced = commands.filter((c) => (c.lineage ?? []).some((l) => l.source === 'census' || l.source === 'manual' || l.source === 'screenshot')).length;
  const rows = [...commands]
    .sort((a, b) => a.category.localeCompare(b.category) || a.label.localeCompare(b.label))
    .map((c) => {
      const origins = escapeHtml(lineageSummary(c.lineage ?? []));
      const tag = c.status === 'implement' ? '' : ` <span class="tag">${c.status}</span>`;
      return `<tr><td><a href="anne://pages/command?id=${encodeURIComponent(c.id)}">${escapeHtml(c.label)}</a>${tag}<br><small><code>${escapeHtml(c.id)}</code></small></td><td>${escapeHtml(c.description)}</td><td><small>${origins}</small></td></tr>`;
    })
    .join('');
  return page('Menu archaeology', `<h1>Menu archaeology</h1><p class="m">${commands.length} commands; ${sourced} have a history read from browser source code or manuals. Choose a command to see the exact lines. "Unverified" entries were written from memory.</p>
<table><tr><th>Command</th><th>What it does</th><th>Seen in</th></tr>${rows}</table>`);
}

export function blockedPage(url: string, reason: string): string {
  return page('Page not opened', `<h1>Page not opened</h1><p>${escapeHtml(reason)}</p><p><code>${escapeHtml(url.slice(0, 500))}</code></p>`);
}

const READER_STYLE = 'body{max-width:38rem;font:19px/1.65 Georgia,"Iowan Old Style",serif}h1{font-size:1.7rem;line-height:1.25}h2,h3,h4,h5,h6{font-size:1.15rem;margin:1.8rem 0 .4rem}'
  + 'pre{font:14px/1.45 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}blockquote{margin:1rem 0;padding-left:1rem;border-left:3px solid #b9b4a4}.src{font:13px system-ui,sans-serif}';

/** Reader View of a page: text only, every character escaped. `doc` has been validated by `validateReaderDoc`. */
export function readerPage(doc: ReaderDoc): string {
  const out: string[] = [];
  let inList = false;
  for (const b of doc.blocks) {
    if (inList && b.kind !== 'li') { out.push('</ul>'); inList = false; }
    const t = escapeHtml(b.text);
    if (b.kind === 'h') { const n = Math.min(6, Math.max(2, (b.level ?? 2) + 1)); out.push(`<h${n}>${t}</h${n}>`); }
    else if (b.kind === 'li') { if (!inList) { out.push('<ul>'); inList = true; } out.push(`<li>${t}</li>`); }
    else if (b.kind === 'pre') out.push(`<pre>${t}</pre>`);
    else if (b.kind === 'quote') out.push(`<blockquote><p>${t}</p></blockquote>`);
    else out.push(`<p>${t}</p>`);
  }
  if (inList) out.push('</ul>');
  const src = escapeHtml(doc.url);
  return page(doc.title, `<style>${READER_STYLE}</style><p class="m src">Reader View of <a href="${src}">${escapeHtml(doc.url.slice(0, 120))}</a>. Text only; choose Reader View again to go back.</p><h1>${escapeHtml(doc.title)}</h1>${out.join('')}`);
}

/** Shown when a Reader View is no longer in memory (after a restart, or when many were opened). */
export function readerExpiredPage(original: string | null): string {
  const url = readerSourceUrl(original);
  return page('Reader View', `<h1>Reader View</h1><p>This reader view is no longer kept.</p>${url ? `<p><a href="${escapeHtml(url)}">Open the original page</a> and choose Reader View again.</p>` : ''}`);
}

/**
 * List of Links: every link the page had, with its text. Only web and Gopher addresses are links
 * here (followed from this page, under the navigation policy); others are shown as text only.
 */
export function linksPage(r: LinksReport): string {
  const rows = r.links.map((l, i) => `<tr><td class="m">${i + 1}</td><td>${escapeHtml(l.text || '(no text)')}</td><td>${
    l.openable ? `<a href="${escapeHtml(l.href)}">${escapeHtml(l.href.slice(0, 300))}</a>` : `<code>${escapeHtml(l.href)}</code> <span class="tag">not opened from here</span>`}</td></tr>`);
  return page(`Links: ${r.title}`, `<h1>Links</h1><p class="m">${r.links.length} link${r.links.length === 1 ? '' : 's'} on <code>${escapeHtml(r.url.slice(0, 300))}</code>`
    + `${r.truncated ? ' (the first ones only)' : ''}. Only web addresses can be opened from this list.</p>`
    + (rows.length ? `<table><tr><th>#</th><th>Text</th><th>Address</th></tr>${rows.join('')}</table>` : '<p>This page has no links.</p>'));
}

/** Show HTTP Headers: the response headers of the page's document. Secret values were removed before they were kept. */
export function headersPage(r: HeadersReport): string {
  const rows = r.headers.map(([k, v]) => `<tr><th><code>${escapeHtml(k)}</code></th><td><code>${escapeHtml(v)}</code></td></tr>`);
  return page(`Headers: ${r.title}`, `<h1>HTTP headers</h1><p class="m">Sent by the server with <code>${escapeHtml(r.url.slice(0, 300))}</code>.`
    + ' Cookies and credentials are shown as (hidden). Headers your browser sent are not shown.</p>'
    + `<p><code>${escapeHtml(r.status)}</code></p><table>${rows.join('')}</table>`);
}

/** Shown when a list of links or headers is no longer kept. */
export function reportExpiredPage(): string {
  return page('No longer available', '<h1>No longer available</h1><p>This list is no longer kept. Choose the command again on the page.</p>');
}

export function notFoundPage(): string {
  return page('Not found', '<h1>Not found</h1><p><a href="anne://pages/home">Home</a></p>');
}

// ---------------------------------------------------------------- help pages

const CATEGORY_NAMES: Record<string, string> = {
  app: 'Application', file: 'File', edit: 'Edit', view: 'View', nav: 'Navigate', tab: 'Tabs', bookmark: 'Bookmarks',
  history: 'History', page: 'Page', tools: 'Tools', privacy: 'Privacy', input: 'Keyboard and input', extract: 'Extract',
  legacy: 'Legacy', module: 'Modules', help: 'Help',
};

export interface HelpCommand { command: CommandRecord; built: boolean; keys?: string }

/** Help Contents: every command, grouped, with its shortcut and whether it works yet. Generated from the catalog. */
export function helpPage(items: readonly HelpCommand[]): string {
  const built = items.filter((i) => i.built).length;
  const groups = new Map<string, HelpCommand[]>();
  for (const i of items) groups.set(i.command.category, [...(groups.get(i.command.category) ?? []), i]);
  const sections = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([cat, list]) => {
    const rows = [...list].sort((a, b) => a.command.label.localeCompare(b.command.label)).map((i) => {
      const tag = i.built ? '' : ' <span class="tag">planned</span>';
      return `<tr><td><a href="anne://pages/command?id=${encodeURIComponent(i.command.id)}">${escapeHtml(i.command.label)}</a>${tag}</td><td>${i.keys ? `<code>${escapeHtml(i.keys)}</code>` : ''}</td><td>${escapeHtml(i.command.description)}</td></tr>`;
    }).join('');
    return `<h2 id="${escapeHtml(cat)}">${escapeHtml(CATEGORY_NAMES[cat] ?? cat)}</h2><table>${rows}</table>`;
  }).join('');
  return page('Help', `<h1>Help</h1><p class="m">${items.length} commands, ${built} of them working today. Every one can be run from the command palette (<code>F2</code>); menus show them by the layout you choose.</p>
<p><a href="anne://pages/introduction">Introduction</a> · <a href="anne://pages/shortcuts">Keyboard shortcuts</a> · <a href="anne://pages/faq">Questions</a> · <a href="anne://pages/whats-new">What's new</a> · <a href="anne://pages/support">Support</a></p>${sections}`);
}

export function shortcutsPage(keymap: string, rows: readonly { keys: string; label: string; id: string }[]): string {
  const body = [...rows].sort((a, b) => a.label.localeCompare(b.label))
    .map((r) => `<tr><td><code>${escapeHtml(r.keys)}</code></td><td><a href="anne://pages/command?id=${encodeURIComponent(r.id)}">${escapeHtml(r.label)}</a></td></tr>`).join('');
  return page('Keyboard shortcuts', `<h1>Keyboard shortcuts</h1><p class="m">Keymap: ${escapeHtml(keymap)}. Choose another from the Layout menu or the palette.</p><table><tr><th>Keys</th><th>Command</th></tr>${body}</table>`);
}

export function introductionPage(): string {
  return page('Introduction', `<h1>Welcome to Anne's Browser</h1>
<p>Anne's Browser gathers the menu commands of browsers from 1994 to today in one place.</p>
<h2>Three ways to reach a command</h2>
<p><b>Menus.</b> Choose a layout from the Layout menu: a modern one, or the real menu bar of Netscape, Internet Explorer, Opera, Safari, Vivaldi or Edge, in its own order and wording.</p>
<p><b>The command palette.</b> Press <code>F2</code> and type: a name, an old name ("Mail Document"), or a browser ("Netscape").</p>
<p><b>Keys.</b> Shortcuts follow the keymap you choose; see <a href="anne://pages/shortcuts">Keyboard shortcuts</a>.</p>
<h2>Where commands came from</h2><p><a href="anne://pages/archaeology">Menu archaeology</a> shows each command's history, with links to the source it was read from.</p>
<p><a href="anne://pages/help">Help contents</a></p>`);
}

export function faqPage(): string {
  const qa: [string, string][] = [
    ['Why are some commands marked "planned"?', 'The catalog lists every command found in the browsers studied. Each is built in turn; planned ones explain what they will do.'],
    ['Why are some commands marked "stub"?', 'Some features are gone for good reasons, such as Java applets and ActiveX controls, which gave web pages full access to the computer. Choosing one explains why it is unavailable.'],
    ['Does the browser send data anywhere?', 'No. There is no telemetry. Pages you visit are fetched as in any browser; nothing about your use is reported.'],
    ['What does a private window keep?', 'Nothing. Its cookies, cache and history are erased when it closes, and it never writes to your profile.'],
    ['Where do the era layouts come from?', "They are generated from menus read out of the browsers' own programs and menu files, not drawn from memory. Entries with no working equivalent are left out rather than invented."],
  ];
  return page('Questions', `<h1>Questions</h1>${qa.map(([q, a]) => `<h2>${escapeHtml(q)}</h2><p>${escapeHtml(a)}</p>`).join('')}<p><a href="anne://pages/help">Help contents</a></p>`);
}

export function supportPage(): string {
  return page('Support', `<h1>Support</h1><p>Report a problem or suggest a command on the project's issue tracker:</p>
<p><a href="https://github.com/socrtwo/annes-browser/issues">github.com/socrtwo/annes-browser/issues</a></p>
<p>Include what you did, what happened, and the details from <a href="anne://pages/troubleshooting">Troubleshooting information</a> (Help menu, or copy them with Diagnostic Report).</p>`);
}

export function whatsNewPage(version: string, changelog: string): string {
  return page("What's new", `<h1>What's new</h1><p class="m">Version ${escapeHtml(version)}</p><pre style="white-space:pre-wrap;font:13px/1.5 ui-monospace,Menlo,Consolas,monospace">${escapeHtml(changelog.slice(0, 60_000))}</pre>`);
}

/** Versions only: no file paths or account names, since this text is meant to be pasted into bug reports. */
export function troubleshootingInfo(info: Readonly<Record<string, string>>): string {
  return Object.entries(info).map(([k, v]) => `${k}: ${v}`).join('\n');
}

export function troubleshootingPage(info: Readonly<Record<string, string>>): string {
  const rows = Object.entries(info).map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td><code>${escapeHtml(v)}</code></td></tr>`).join('');
  return page('Troubleshooting information', `<h1>Troubleshooting information</h1><p class="m">Nothing here identifies you: no file paths, no account names. Diagnostic Report copies it to the clipboard.</p><table>${rows}</table>`);
}

// ---------------------------------------------------------------- start pages

/** One Speed Dial tile: a bookmark (its address) or a folder (its id, for the folder's own page). */
export interface DialTile { title: string; url?: string; folder?: number; count?: number }

/** Addresses a start page may link to: what a link on a web page could open. Anything else is text. */
const linkable = (url: string) => /^(https?|gopher):\/\//i.test(url) && url.length <= 4096 && URL.canParse(url);

const DIAL_STYLE = '.dial{display:grid;grid-template-columns:repeat(auto-fill,minmax(10rem,1fr));gap:.8rem;margin:1.5rem 0;padding:0;list-style:none}'
  + '.dial li{border:1px solid #b9b4a4;border-radius:6px;background:#fff;min-height:5rem}.dial a,.dial span{display:block;padding:.8rem;color:inherit;text-decoration:none;overflow-wrap:anywhere}'
  + '.dial a:hover,.dial a:focus{background:#eef3fb}.dial b{display:block;margin-bottom:.3rem}'
  + '@media (prefers-color-scheme:dark){.dial li{background:#25241f;border-color:#57534a}.dial a:hover,.dial a:focus{background:#2e3440}}';

/**
 * The Speed Dial start page: tiles that are plain links to bookmarks, and to folders (which open a
 * page of their own tiles). No script, no images: the page fetches nothing. The background is a
 * `#rrggbb` colour or none; tiles are changed with commands, never from the page.
 */
export function speedDialPage(tiles: readonly DialTile[], background: string, folder?: { title: string }): string {
  const bg = isDialColor(background) && background ? `<style>body{background:${background}}</style>` : '';
  const items = tiles.map((t) => {
    const title = `<b>${escapeHtml(t.title)}</b>`;
    if (t.folder !== undefined) return `<li><a href="anne://pages/speed-dial?folder=${t.folder}">${title}<small>Folder · ${t.count ?? 0} item${t.count === 1 ? '' : 's'}</small></a></li>`;
    const url = t.url ?? '';
    const shown = `<small>${escapeHtml(url.replace(/^https?:\/\//i, '').slice(0, 80))}</small>`;
    return linkable(url) ? `<li><a href="${escapeHtml(url)}">${title}${shown}</a></li>` : `<li><span>${title}${shown}</span></li>`;
  });
  const heading = folder ? `<h1>${escapeHtml(folder.title)}</h1><p class="m"><a href="anne://pages/speed-dial">Speed Dial</a></p>` : '<h1>Speed Dial</h1>';
  const empty = '<p>There are no tiles yet. Bookmark a page and choose <b>Add to Speed Dial</b>; choose <b>Edit Speed Dial</b> to change the tiles or the background.</p>';
  return page(folder ? `Speed Dial: ${folder.title}` : 'Speed Dial', `<style>${DIAL_STYLE}</style>${bg}${heading}${items.length ? `<ul class="dial">${items.join('')}</ul>` : empty}`);
}

/** Most Often Visited: history's pages with the most visits. Titles and addresses are escaped; only web and Gopher pages are links. */
export function mostVisitedPage(entries: readonly { title: string; url: string; count: number }[]): string {
  const rows = entries.map((e, i) => `<tr><td class="m">${i + 1}</td><td>${linkable(e.url) ? `<a href="${escapeHtml(e.url)}">${escapeHtml(e.title || e.url)}</a>` : escapeHtml(e.title || e.url)}`
    + `<br><small>${escapeHtml(e.url.slice(0, 200))}</small></td><td>${e.count}</td></tr>`);
  return page('Most often visited', `<h1>Most often visited</h1><p class="m">From your history in this profile. Private windows add nothing to it.</p>`
    + (rows.length ? `<table><tr><th>#</th><th>Page</th><th>Visits</th></tr>${rows.join('')}</table>` : '<p>History is empty.</p>'));
}
