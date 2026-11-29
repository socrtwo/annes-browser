import type { ExecuteRequest, ListItem, ListKind, SidebarPanel, WindowState } from '../core/ipc.ts';
import { TEXT_SIZE_LABELS, TEXT_SIZES, TOOLBAR_BUTTONS } from '../core/toolbar.ts';
import { FONT_SIZES, GENERIC_FONT_LABELS, GENERIC_FONTS, LINK_UNDERLINE_LABELS, LINK_UNDERLINES, THEME_LABELS, THEMES } from '../core/display.ts';
import type { PaletteHit } from '../core/palette/search.ts';
import type { AnneApi } from '../preload/chrome.ts';

/**
 * Browser UI. Runs sandboxed with no privileges of its own: everything it
 * does is a request to the main process through `window.anne`.
 *
 * Page titles, URLs, bookmark and history entries and download names are
 * attacker-controlled text. They are only ever assigned through
 * `textContent` and `value`; the page's content policy (Trusted Types)
 * makes any HTML-string assignment throw.
 */
declare global {
  interface Window { anne: AnneApi }
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const tabsEl = $('tabs');
const address = $<HTMLInputElement>('address');
const notice = $('notice');
const mode = $('mode');
const privateBadge = $('private-badge');
const star = $<HTMLButtonElement>('star');
const back = $<HTMLButtonElement>('back');
const forward = $<HTMLButtonElement>('forward');
const reload = $<HTMLButtonElement>('reload');
const findBar = $('find');
const findInput = $<HTMLInputElement>('find-input');
const findCount = $('find-count');
const paletteEl = $('palette');
const paletteInput = $<HTMLInputElement>('palette-input');
const paletteList = $('palette-list');
const panelEl = $('panel');
const panelTitle = $('panel-title');
const panelInput = $<HTMLInputElement>('panel-input');
const panelList = $('panel-list');
const panelEmpty = $('panel-empty');
const panelClear = $<HTMLButtonElement>('panel-clear');
const prefsEl = $('prefs');
const prefsBody = $('prefs-body');
const prefsReadOnly = $('prefs-readonly');
const barEl = $('bar');
const bookmarksBar = $('bookmarks-bar');
const statusEl = $('status');
/** This page is the window's status bar, not its toolbar: it only shows the status line. */
const statusMode = location.hash === '#status';
if (statusMode) document.body.classList.add('status-mode');
/** This page is the window's docked sidebar: it shows one list panel, or the header above the web panel. */
const sidebarMode = location.hash === '#sidebar';
if (sidebarMode) document.body.classList.add('sidebar-mode');
const sidebarHead = $('sidebar-head');
/** This page is the window's vertical tab strip: it shows only the tabs, as a column. */
const vtabsMode = location.hash === '#vtabs';
if (vtabsMode) document.body.classList.add('vtabs-mode');
const promptEl = $<HTMLFormElement>('prompt');
const promptLabel = $('prompt-label');
const promptInput = $<HTMLInputElement>('prompt-input');
let shownPrompt = 0;
const webEmpty = $('web-empty');
const security = $('security');
const throbber = $('throbber');
const noteForm = $<HTMLFormElement>('note-form');
const noteText = $<HTMLTextAreaElement>('note-text');

type Args = ExecuteRequest['args'];
const run = (id: string, source: ExecuteRequest['source'] = 'toolbar', args?: Args) =>
  void window.anne.execute({ id, source, ...(args && { args }) });

let state: WindowState | undefined;
let lastFocus = 0;
let lastBookmarksFocus = 0;
let lastFindFocus = 0;
let lastTab: number | undefined;
/** The user has edited the address field and not yet submitted or cancelled. */
let typing = false;
let hits: PaletteHit[] = [];
let selected = 0;
let searchSeq = 0;
let listSeq = 0;
let shownListVersion = -1;
let shownListView = '';
let shownPanel: ListKind | undefined;

const PANEL_TITLES: Record<ListKind, string> = { bookmarks: 'Bookmarks', history: 'History', downloads: 'Downloads', tabs: 'Tabs', alltabs: 'All tabs', cookies: 'Cookies', passwords: 'Saved passwords', reading: 'Reading list', notes: 'Notes',
  sessions: 'Saved sessions', quickmarks: 'Quickmarks', speeddial: 'Speed Dial tiles', tasks: 'Task manager' };
const isListKind = (o: string | undefined): o is ListKind => o !== undefined && Object.hasOwn(PANEL_TITLES, o);

/** The list this view shows: the overlay panel in the toolbar view, the docked panel in the sidebar view. */
function currentKind(s: WindowState | undefined): ListKind | undefined {
  if (!s) return undefined;
  if (sidebarMode) return s.sidebar?.docked && s.sidebar.panel !== 'web' ? s.sidebar.panel : undefined;
  return isListKind(s.overlay) ? s.overlay : undefined;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// ---- tabs ----

function renderTabs(s: WindowState): void {
  const groups = new Map((s.groups ?? []).map((g) => [g.id, g]));
  const labelled = new Set<number>();
  const nodes: HTMLElement[] = [];
  if (vtabsMode) {
    const fold = el('button', 'vtabs-fold', s.verticalTabs?.collapsed ? '»' : '«');
    fold.title = s.verticalTabs?.collapsed ? 'Widen the tab strip' : 'Narrow the tab strip to icons';
    fold.setAttribute('aria-label', fold.title);
    fold.addEventListener('click', () => run('tab.collapse-vertical'));
    nodes.push(fold);
  }
  s.tabs.forEach((tab, i) => {
    const g = tab.group === undefined ? undefined : groups.get(tab.group);
    // A group's label comes before its first tab: its name as text, in the group's colour. A stack has no label.
    if (g && !g.stack && !labelled.has(g.id)) {
      labelled.add(g.id);
      const label = el('button', `group-label color-${/^[a-z]{1,10}$/.test(g.color) ? g.color : 'grey'}${g.collapsed ? ' collapsed' : ''}`, g.name || ' ');
      label.title = `${g.name || 'Unnamed group'}: click to ${g.collapsed ? 'unfold' : 'fold'}`;
      label.setAttribute('aria-expanded', String(!g.collapsed));
      label.addEventListener('click', () => run('tab.collapse-group', 'toolbar', { group: g.id }));
      label.addEventListener('dblclick', () => run('tab.rename-group', 'toolbar', { group: g.id }));
      nodes.push(label);
    }
    const hiddenInGroup = !!g && ((!g.stack && g.collapsed) || (g.stack && g.current !== tab.id));
    const classes = ['tab', tab.active ? 'active' : '', tab.loading ? 'loading' : '', tab.pinned ? 'pinned' : '', tab.suspended ? 'suspended' : '',
      g ? `grouped color-${/^[a-z]{1,10}$/.test(g.color) ? g.color : 'grey'}` : '', g?.stack ? 'stacked' : '', hiddenInGroup ? 'folded' : '', tab.split ? 'split' : ''];
    const node = el('div', classes.filter(Boolean).join(' '));
    node.dataset['id'] = String(tab.id);
    node.setAttribute('role', 'tab');
    node.setAttribute('aria-selected', String(tab.active));
    node.title = tab.title;
    node.append(el('span', 'icon', [...tab.title.trim()][0] ?? '·'));
    node.append(el('span', 'title', tab.title));
    const members = g?.stack ? s.tabs.filter((t) => t.group === g.id) : [];
    if (g?.stack) node.append(el('span', 'count', String(members.length)));
    if (tab.muted || tab.audible) {
      const sound = el('button', 'sound', tab.muted ? '♪̸' : '♪');
      sound.title = tab.muted ? 'Unmute tab' : 'Mute tab';
      sound.setAttribute('aria-label', sound.title);
      sound.addEventListener('click', (e) => { e.stopPropagation(); run('tab.mute', 'toolbar', { index: i + 1 }); });
      node.append(sound);
    }
    if (!tab.pinned) {
      const close = el('button', 'close', '×');
      close.setAttribute('aria-label', 'Close tab');
      close.addEventListener('click', (e) => { e.stopPropagation(); run('tab.close', 'toolbar', { index: i + 1 }); });
      node.append(close);
    }
    node.addEventListener('click', () => {
      // The slot of a stack that is already showing moves on to the stack's next tab.
      if (g?.stack && tab.active && members.length > 1) {
        const next = members[(members.findIndex((t) => t.id === tab.id) + 1) % members.length]!;
        return run('tab.select', 'toolbar', { index: s.tabs.indexOf(next) + 1 });
      }
      run('tab.select', 'toolbar', { index: i + 1 });
    });
    node.addEventListener('auxclick', (e) => { if (e.button === 1) run('tab.close', 'toolbar', { index: i + 1 }); });
    nodes.push(node);
  });
  const add = el('button', '', '+');
  add.id = 'newtab';
  add.title = 'New tab';
  add.addEventListener('click', () => run('tab.new'));
  tabsEl.replaceChildren(...nodes, add);
  document.body.classList.toggle('vtabs-collapsed', vtabsMode && !!s.verticalTabs?.collapsed);
}

/** The one-line prompt the main process asks for (naming a group or window, editing the address). */
function renderPrompt(s: WindowState): void {
  promptEl.hidden = !s.prompt;
  if (!s.prompt || s.prompt.seq === shownPrompt) return;
  shownPrompt = s.prompt.seq;
  promptLabel.textContent = s.prompt.label;
  promptInput.value = s.prompt.value;
  promptInput.focus();
  promptInput.select();
}
promptEl.addEventListener('submit', (e) => {
  e.preventDefault();
  const p = state?.prompt;
  if (!p) return;
  run(p.command, 'toolbar', { ...(p.args ?? {}), [p.arg]: promptInput.value.slice(0, 8000) });
});
promptInput.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.anne.closeOverlay(); });
$('prompt-cancel').addEventListener('click', () => window.anne.closeOverlay());

// ---- palette ----

function renderPalette(): void {
  paletteList.replaceChildren(...hits.map((hit, i) => {
    const li = el('li', i === selected ? 'sel' : '');
    li.setAttribute('role', 'option');
    li.append(el('span', '', hit.label));
    if (hit.via) li.append(el('span', 'via', hit.via));
    if (hit.planned) li.append(el('span', 'planned', 'planned'));
    li.addEventListener('click', () => run(hit.id, 'palette'));
    return li;
  }));
  paletteList.children[selected]?.scrollIntoView({ block: 'nearest' });
}

async function search(): Promise<void> {
  const seq = ++searchSeq;
  const result = (await window.anne.paletteSearch(paletteInput.value)) as PaletteHit[];
  if (seq !== searchSeq) return; // a newer search is already under way
  hits = Array.isArray(result) ? result : [];
  selected = 0;
  renderPalette();
}

// ---- list panels (bookmarks, history, downloads) ----

function renderList(items: ListItem[]): void {
  panelEmpty.hidden = items.length > 0;
  panelList.replaceChildren(...items.map((item) => {
    const li = el('li', '');
    const text = el('span', `text${item.open ? ' openable' : ''}`);
    text.append(el('span', 'title', item.title), el('span', 'url', item.url));
    if (item.detail) text.append(el('span', 'detail', item.detail));
    if (item.open) {
      const open = item.open;
      text.addEventListener('click', () => run(open, 'toolbar', { id: item.id }));
    }
    li.append(text);
    if (item.secondary) {
      const { command, label } = item.secondary;
      const b = el('button', '', label);
      b.addEventListener('click', () => run(command, 'toolbar', { id: item.id }));
      li.append(b);
    }
    if (item.remove) {
      const remove = item.remove;
      const b = el('button', 'remove', '×');
      b.title = 'Remove';
      b.setAttribute('aria-label', `Remove ${item.title}`);
      b.addEventListener('click', () => run(remove, 'toolbar', { id: item.id }));
      li.append(b);
    }
    return li;
  }));
}

async function loadList(): Promise<void> {
  const kind = currentKind(state);
  if (!kind) return;
  const seq = ++listSeq;
  const items = (await window.anne.list({ kind, query: panelInput.value.slice(0, 200) })) as ListItem[];
  if (seq !== listSeq || currentKind(state) !== kind) return;
  renderList(Array.isArray(items) ? items : []);
}

// ---- state ----

const bmTools = $('bm-tools');
const bmPath = $('bm-path');
const bmForm = $<HTMLFormElement>('bm-form');
const bmTitle = $<HTMLInputElement>('bm-title');
const bmUrl = $<HTMLInputElement>('bm-url');
const bmUrlRow = $('bm-url-row');
const bmFolder = $<HTMLSelectElement>('bm-folder');
const bmFolderRow = $('bm-folder-row');
let shownForm = '';
/** The bookmark manager's heading, buttons and inline form. Every action is an ordinary command. */
function renderBookmarkTools(s: WindowState): void {
  const panel = currentKind(s) === 'bookmarks' ? s.bookmarks : undefined;
  bmTools.hidden = !panel;
  if (!panel) { bmForm.hidden = true; shownForm = ''; return; }
  bmPath.textContent = panel.path.join(' › ');
  const form = panel.form;
  const key = JSON.stringify(form ?? null);
  if (key === shownForm) return;
  shownForm = key;
  bmForm.hidden = !form;
  if (!form) return;
  bmTitle.value = form.title;
  bmUrlRow.hidden = form.url === undefined;
  bmUrl.value = form.url ?? '';
  bmFolderRow.hidden = form.kind !== 'edit';
  bmFolder.replaceChildren(...panel.folders.map((f) => { const o = el('option', '', f.path); o.value = String(f.id); return o; }));
  bmFolder.value = String(form.folder);
  bmTitle.focus();
  bmTitle.select();
}
for (const b of bmTools.querySelectorAll<HTMLButtonElement>('button[data-cmd]')) {
  b.addEventListener('click', () => run(b.dataset['cmd']!));
}
bmForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const form = state?.bookmarks?.form;
  if (!form) return;
  const title = bmTitle.value.slice(0, 500);
  if (form.kind === 'folder') run('bookmark.new-folder', 'toolbar', { name: title || 'New folder', parent: form.folder });
  else if (form.kind === 'bookmark') { if (bmUrl.value.trim()) run('bookmark.new-bookmark', 'toolbar', { name: title, url: bmUrl.value.trim(), parent: form.folder }); }
  else run('bookmark.properties', 'toolbar', { id: form.id!, title, ...(form.url !== undefined && { url: bmUrl.value.trim() }), folder: Number(bmFolder.value) });
});
$('bm-cancel').addEventListener('click', () => run('bookmark.show', 'toolbar', { id: state?.bookmarks?.folder ?? 1 }));

let shownPrefs = '';
/** Preferences: every control runs an ordinary, validated command; the panel itself changes nothing. */
function renderPrefs(s: WindowState): void {
  prefsEl.hidden = s.overlay !== 'settings' || !s.prefs;
  if (!s.prefs) { shownPrefs = ''; return; }
  const p = s.prefs;
  const key = JSON.stringify(p);
  if (key === shownPrefs) return;
  shownPrefs = key;
  prefsReadOnly.hidden = !p.readOnly;
  const nodes: HTMLElement[] = [];
  const section = (title: string) => nodes.push(el('h2', '', title));
  const select = (label: string, value: string, options: { id: string; label: string }[], onPick: (id: string) => void) => {
    const row = el('label', '');
    const box = el('select', '');
    for (const o of options) { const opt = el('option', '', o.label); opt.value = o.id; box.append(opt); }
    if (!options.some((o) => o.id === value)) { const opt = el('option', '', 'Custom'); opt.value = ''; box.append(opt); }
    box.value = value;
    box.disabled = p.readOnly;
    box.addEventListener('change', () => { if (box.value) onPick(box.value); });
    row.append(el('span', '', label), box);
    nodes.push(row);
  };
  const toggle = (label: string, checked: boolean, command: string) => {
    const row = el('label', '');
    const box = el('input', '');
    box.type = 'checkbox';
    box.checked = checked;
    box.disabled = p.readOnly;
    box.addEventListener('change', () => run(command));
    row.append(box, el('span', '', label));
    nodes.push(row);
  };
  const action = (label: string, command: string, value?: string, rowLabel = '') => {
    const row = el('label', '');
    const button = el('button', 'action', label);
    button.type = 'button';
    button.addEventListener('click', () => run(command));
    row.append(el('span', '', rowLabel), ...(value !== undefined ? [el('span', 'value', value)] : []), button);
    nodes.push(row);
  };
  section('Menus and keys');
  select('Menu layout', p.layout, p.layouts, (id) => run('view.menu-layout', 'toolbar', { layout: id }));
  select('Keymap', p.keymap, p.keymaps, (id) => run('view.keymap', 'toolbar', { keymap: id }));
  section('Toolbar');
  {
    const order = p.toolbar.buttons;
    const fixed = p.readOnly || p.toolbar.locked;
    const label = (id: string) => TOOLBAR_BUTTONS.find((b) => b.id === id)?.label ?? id;
    const arrange = (next: string[]) => run('view.customize-toolbar', 'toolbar', { buttons: next.join(',') });
    order.forEach((id, i) => {
      const row = el('div', 'tb-row');
      const button = (text: string, title: string, disabled: boolean, next: () => string[]) => {
        const b = el('button', '', text);
        b.type = 'button';
        b.title = title;
        b.setAttribute('aria-label', `${title}: ${label(id)}`);
        b.disabled = fixed || disabled;
        b.addEventListener('click', () => arrange(next()));
        return b;
      };
      const swap = (j: number) => () => { const n = [...order]; [n[i], n[j]] = [n[j]!, n[i]!]; return n; };
      row.append(el('span', '', label(id)),
        button('\u2191', 'Move earlier', i === 0, swap(i - 1)),
        button('\u2193', 'Move later', i === order.length - 1, swap(i + 1)),
        button('\u00d7', 'Remove', id === 'address', () => order.filter((x) => x !== id)));
      nodes.push(row);
    });
    const missing = TOOLBAR_BUTTONS.filter((b) => !order.includes(b.id));
    if (missing.length > 0) {
      const row = el('label', '');
      const box = el('select', '');
      const first = el('option', '', 'Choose a button…');
      first.value = '';
      box.append(first);
      for (const b of missing) { const o = el('option', '', b.label); o.value = b.id; box.append(o); }
      box.disabled = fixed;
      box.addEventListener('change', () => { if (box.value) arrange([...order, box.value]); });
      row.append(el('span', '', 'Add a button'), box);
      nodes.push(row);
    }
  }
  toggle('Lock toolbars', p.toolbar.locked, 'view.lock-toolbars');
  action('Reset toolbars…', 'view.reset-toolbars');
  select('Text size', p.textSize, TEXT_SIZES.map((t) => ({ id: t, label: TEXT_SIZE_LABELS[t] })), (id) => run('view.text-size', 'toolbar', { size: id }));
  select('Sidebar position', p.sidebarPosition, [{ id: 'left', label: 'Left' }, { id: 'right', label: 'Right' }, { id: 'floating', label: 'Floating over the page' }], (id) => run('view.sidebar-position', 'toolbar', { position: id }));
  section('Pages and colours');
  {
    const d = p.display;
    select('Interface colours', d.theme, THEMES.map((t) => ({ id: t, label: THEME_LABELS[t] })), (id) => run('view.theme', 'toolbar', { theme: id }));
    const fonts = [{ id: 'page', label: "Each page's own" }, ...GENERIC_FONTS.map((f) => ({ id: f, label: GENERIC_FONT_LABELS[f] }))];
    if (d.fontFamily && !(GENERIC_FONTS as readonly string[]).includes(d.fontFamily)) fonts.push({ id: d.fontFamily, label: d.fontFamily });
    select('Font', d.fontFamily || 'page', fonts, (id) => run('view.text-font', 'toolbar', { family: id === 'page' ? '' : id }));
    action('Other font…', 'view.text-font', undefined, '');
    select('Base text size', String(d.fontSize), FONT_SIZES.map((n) => ({ id: String(n), label: n === 0 ? "Each page's own" : `${n} pixels` })), (id) => run('view.text-font', 'toolbar', { size: Number(id) }));
    select('Link underlines', d.linkUnderline, LINK_UNDERLINES.map((u) => ({ id: u, label: LINK_UNDERLINE_LABELS[u] })), (id) => run('view.link-underline', 'toolbar', { style: id }));
    toggle('Use the colours pages ask for', d.pageColors, 'view.page-colors');
    toggle('Draw pages dark', d.forceDark, 'view.force-dark');
    toggle('Load pages without images', d.delayImages, 'view.delay-images');
  }
  section('Start and search');
  action('Use current page', 'nav.set-home-page', p.homePage, 'Home page');
  select('Search engine', p.engine, p.engines, (id) => run('tools.search-engine', 'toolbar', { engine: id }));
  section('Bars');
  toggle('Tab bar', p.bars.tabs, 'view.tab-bar');
  toggle('Toolbar', p.bars.toolbar, 'view.toolbar');
  toggle('Address bar', p.bars.address, 'view.address-bar');
  toggle('Bookmarks bar', p.bars.bookmarks, 'view.toggle-bookmarks-bar');
  toggle('Status bar', p.bars.status, 'view.status-bar');
  toggle('Menu bar', p.bars.menu, 'view.menu-bar');
  toggle('Show full addresses', p.fullUrls, 'view.show-full-urls');
  section('Privacy (every site)');
  toggle('Allow JavaScript', p.privacy.javascript, 'privacy.javascript');
  toggle('Block pop-ups I did not ask for', !p.privacy.popups, 'privacy.popups');
  toggle('Tell sites which page I came from', p.privacy.referrer, 'privacy.referrer');
  toggle('HTTPS-Only Mode', p.privacy.httpsOnly, 'privacy.force-https');
  if (p.site) {
    section(`This site: ${p.site.host}`);
    const choices = (allow: string, block: string) => [{ id: 'default', label: 'Use the setting above' }, { id: 'allow', label: allow }, { id: 'block', label: block }];
    const site = (label: string, key: 'javascript' | 'popups' | 'referrer' | 'httpsOnly', allow: string, block: string) =>
      select(label, p.site!.rules[key], choices(allow, block), (value) => run('privacy.site-preferences', 'toolbar', { setting: key, value }));
    site('JavaScript', 'javascript', 'Allow', 'Block');
    site('Pop-ups', 'popups', 'Allow', 'Block unrequested');
    site('Referrer', 'referrer', 'Send', 'Do not send');
    site('HTTPS only', 'httpsOnly', 'Require HTTPS', 'Allow plain HTTP');
  }
  section('Network');
  {
    const row = el('label', '');
    const mode = el('select', '');
    for (const [id, label] of [['system', 'Use the system setting'], ['direct', 'No proxy'], ['manual', 'This proxy:']] as const) { const o = el('option', '', label); o.value = id; mode.append(o); }
    mode.value = p.proxy.mode;
    mode.disabled = p.readOnly;
    row.append(el('span', '', 'Proxy'), mode);
    const row2 = el('label', '');
    const server = el('input', 'text');
    server.type = 'text';
    server.spellcheck = false;
    server.placeholder = 'socks5://127.0.0.1:9050';
    server.value = p.proxy.server;
    server.disabled = p.readOnly;
    const apply = el('button', 'action', 'Apply');
    apply.type = 'button';
    apply.disabled = p.readOnly;
    apply.addEventListener('click', () => run('tools.proxy-settings', 'toolbar', { mode: mode.value, server: mode.value === 'manual' ? server.value.trim() : '' }));
    row2.append(el('span', '', ''), server, apply);
    nodes.push(row, row2);
  }
  section('My details (used only when you choose AutoFill Form)');
  {
    const inputs: Record<string, HTMLInputElement> = {};
    for (const [key, label] of [['name', 'Name'], ['email', 'E-mail'], ['phone', 'Phone'], ['address', 'Address'], ['city', 'City'], ['postcode', 'Postcode'], ['country', 'Country']] as const) {
      const row = el('label', '');
      const box = el('input', 'text');
      box.type = 'text';
      box.spellcheck = false;
      box.maxLength = 200;
      box.placeholder = p.contactSet[key] ? 'Saved. Type to replace it.' : '';
      box.disabled = p.readOnly;
      inputs[key] = box;
      row.append(el('span', '', label), box);
      nodes.push(row);
    }
    const row = el('label', '');
    const save = el('button', 'action', 'Save details');
    save.type = 'button';
    save.disabled = p.readOnly;
    // Saved details are not sent back to this page; only what is typed now is sent, to be saved.
    save.addEventListener('click', () => {
      const typed = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value.trim()]).filter(([, v]) => v !== ''));
      if (Object.keys(typed).length > 0) run('tools.autofill-data', 'toolbar', typed);
    });
    const forget = el('button', 'action', 'Forget details');
    forget.type = 'button';
    forget.disabled = p.readOnly;
    forget.addEventListener('click', () => run('tools.autofill-data', 'toolbar', { clear: true }));
    row.append(el('span', '', ''), save, forget);
    nodes.push(row);
  }
  section('Data and reset');
  action('Language…', 'app.switch-language');
  action('Saved passwords…', 'tools.view-passwords');
  action('Cookies…', 'privacy.cookies');
  action('Clear browsing data…', 'privacy.clear-data');
  action('Reset all settings…', 'tools.reset-settings');
  prefsBody.replaceChildren(...nodes);
}

// ---- toolbar ----

/** The toolbar's buttons by id: the ones written in the page, and the rest made when first shown. */
const toolbarButtons = new Map<string, HTMLButtonElement>([['back', back], ['forward', forward], ['reload', reload], ['star', star], ['downloads', $<HTMLButtonElement>('downloads')], ['commands', $<HTMLButtonElement>('commands')]]);
function toolbarButton(id: string): HTMLButtonElement | undefined {
  const existing = toolbarButtons.get(id);
  if (existing) return existing;
  const def = TOOLBAR_BUTTONS.find((b) => b.id === id);
  if (!def || id === 'address') return undefined;
  const b = el('button', 'tb', def.glyph);
  b.id = `tb-${id}`;
  b.title = def.label;
  b.setAttribute('aria-label', def.label);
  // The menu button opens the menus under itself; every other button runs its command.
  b.addEventListener('click', () => {
    if (id !== 'menu') return run(def.command);
    const r = b.getBoundingClientRect();
    run('view.app-menu', 'toolbar', { x: Math.round(r.left), y: Math.round(r.bottom) });
  });
  toolbarButtons.set(id, b);
  return b;
}
let shownToolbar = '';
const SECURITY_TEXT = { https: 'Secure', http: 'Not secure', internal: 'Built in', file: 'File' } as const;
function renderToolbar(s: WindowState): void {
  const key = s.toolbar.buttons.join();
  if (key !== shownToolbar) {
    shownToolbar = key;
    const nodes: HTMLElement[] = [];
    for (const id of s.toolbar.buttons) {
      if (id === 'address') nodes.push(privateBadge, security, address);
      else { const b = toolbarButton(id); if (b) nodes.push(b); }
    }
    barEl.replaceChildren(...nodes, mode, throbber);
  }
  // From the page's scheme only, computed by the main process: a page cannot choose what this says.
  security.hidden = !s.security || !s.bars.address;
  security.className = s.security ?? '';
  security.textContent = s.security ? SECURITY_TEXT[s.security] : '';
  security.title = s.security === 'https' ? 'The connection to this site is encrypted (HTTPS).'
    : s.security === 'http' ? 'The connection to this site is not encrypted. Others on the network can read or change this page.'
      : s.security === 'internal' ? "A page built into Anne's Browser." : s.security === 'file' ? 'A file on this computer.' : '';
  throbber.hidden = !s.loading;
}

// ---- sidebar view ----

let shownSidebarPanel: SidebarPanel | undefined;
function renderSidebar(s: WindowState): void {
  const side = s.sidebar;
  sidebarHead.hidden = !side?.docked;
  for (const b of sidebarHead.querySelectorAll<HTMLButtonElement>('button[data-panel]')) b.setAttribute('aria-pressed', String(b.dataset['panel'] === side?.panel));
  const web = side?.docked && side.panel === 'web';
  $('sidebar-web-address').textContent = web ? side.webPanel ?? '' : '';
  $('sidebar-web-remove').hidden = !web || !side.webPanel;
  webEmpty.hidden = !web || !!side.webPanel;
  if (side?.panel !== shownSidebarPanel) { shownSidebarPanel = side?.panel; panelInput.value = ''; }
}
for (const b of sidebarHead.querySelectorAll<HTMLButtonElement>('button[data-panel]')) {
  b.addEventListener('click', () => run('view.toggle-sidebar', 'toolbar', { panel: b.dataset['panel']! }));
}
$('sidebar-close').addEventListener('click', () => run('view.toggle-sidebar'));
$('sidebar-web-remove').addEventListener('click', () => run('view.web-panel', 'toolbar', { remove: true }));
noteForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = noteText.value.trim().slice(0, 2000);
  if (!text) return;
  run('module.notes', 'toolbar', { text });
  noteText.value = '';
});

let shownBookmarks = '';
function renderBars(s: WindowState): void {
  renderToolbar(s);
  tabsEl.classList.toggle('hidden-bar', !s.bars.tabs);
  barEl.classList.toggle('hidden-bar', !s.bars.toolbar && !s.bars.address);
  for (const b of barEl.querySelectorAll('button')) b.classList.toggle('hidden-bar', !s.bars.toolbar);
  address.classList.toggle('hidden-bar', !s.bars.address);
  bookmarksBar.hidden = !s.bars.bookmarks;
  const key = JSON.stringify(s.bookmarksBar ?? []);
  if (key === shownBookmarks) return;
  shownBookmarks = key;
  bookmarksBar.replaceChildren(...(s.bookmarksBar ?? []).map((b) => {
    const button = el('button', '', b.folder ? `▸ ${b.title}` : b.title);
    button.title = b.title;
    button.addEventListener('click', () => run(b.folder ? 'bookmark.show' : 'bookmark.open', 'toolbar', { id: b.id }));
    return button;
  }));
}

function apply(s: WindowState): void {
  // The interface's colour scheme: one of the fixed themes in chrome.css, or the system's.
  if (s.theme) document.body.dataset['theme'] = s.theme;
  else delete document.body.dataset['theme'];
  if (statusMode) { statusEl.textContent = s.status ?? (s.loading ? 'Loading…' : ''); return; }
  if (sidebarMode) {
    state = s;
    document.body.classList.toggle('private', s.isPrivate);
    renderSidebar(s);
    renderPanel(s);
    return;
  }
  if (vtabsMode) {
    state = s;
    document.body.classList.toggle('private', s.isPrivate);
    renderTabs(s);
    return;
  }
  const previousOverlay = state?.overlay;
  state = s;
  renderBars(s);
  renderPrefs(s);
  document.body.classList.toggle('private', s.isPrivate);
  privateBadge.hidden = !s.isPrivate;
  // With the tab strip down the side, its own view draws the tabs.
  tabsEl.classList.toggle('vertical-elsewhere', s.verticalTabs !== undefined);
  renderTabs(s);
  renderPrompt(s);
  back.disabled = !s.canGoBack;
  forward.disabled = !s.canGoForward;
  reload.textContent = s.loading ? '×' : '↻';
  reload.title = s.loading ? 'Stop' : 'Reload';
  star.textContent = s.isBookmarked ? '★' : '☆';
  star.setAttribute('aria-pressed', String(s.isBookmarked));
  star.title = s.isBookmarked ? 'Remove bookmark' : 'Bookmark this page';
  // The badge says which keyboard mode is on: a key mode (hints, caret, pass next key), else MODAL.
  mode.hidden = !s.modal && s.keyMode === undefined;
  mode.textContent = s.keyMode ?? 'MODAL';
  notice.hidden = s.notice === undefined;
  notice.textContent = s.notice ?? '';

  // The address field tracks the page unless the user has typed something not yet submitted.
  // Switching tabs discards such text.
  const activeTab = s.tabs.find((t) => t.active)?.id;
  if (activeTab !== lastTab) { lastTab = activeTab; typing = false; }
  // At rest the field may show the short form; while it has focus it always holds the full address.
  const editing = document.activeElement === address && document.hasFocus();
  const shown = editing ? s.address : (s.addressShort ?? s.address);
  if (!typing && address.value !== shown) address.value = shown;
  if (s.focusBookmarks !== lastBookmarksFocus) {
    lastBookmarksFocus = s.focusBookmarks;
    bookmarksBar.querySelector('button')?.focus();
  }
  if (s.focusAddress !== lastFocus) {
    lastFocus = s.focusAddress;
    address.focus();
    address.select();
  }

  // Find bar.
  findBar.hidden = s.find === undefined;
  if (s.find) {
    const { matches, active } = s.find;
    // A search started elsewhere (Find Selected Text) shows its text, unless the user is typing in the field.
    if (s.find.text !== undefined && document.activeElement !== findInput && findInput.value !== s.find.text) findInput.value = s.find.text;
    findCount.textContent = matches === undefined || findInput.value === '' ? '' : matches === 0 ? 'No matches' : `${active ?? 0} of ${matches}`;
    findInput.classList.toggle('none', matches === 0 && findInput.value !== '');
  }
  if (s.focusFind !== lastFindFocus) {
    lastFindFocus = s.focusFind;
    findInput.focus();
    findInput.select();
  }

  // Palette.
  paletteEl.hidden = s.overlay !== 'palette';
  if (s.overlay === 'palette' && previousOverlay !== 'palette') {
    paletteInput.value = '';
    paletteInput.focus();
    void search();
  }

  renderPanel(s);
}

/** The list panel: an overlay in the toolbar view, or the docked panel in the sidebar view. */
function renderPanel(s: WindowState): void {
  const kind = currentKind(s);
  panelEl.hidden = !kind;
  noteForm.hidden = kind !== 'notes';
  if (kind) {
    if (shownPanel !== kind) {
      shownPanel = kind;
      panelTitle.textContent = PANEL_TITLES[kind];
      panelInput.value = '';
      panelInput.placeholder = `Search ${PANEL_TITLES[kind].toLowerCase()}`;
      panelClear.hidden = kind !== 'downloads';
      panelList.replaceChildren();
      panelList.classList.toggle('notes', kind === 'notes');
      if (!sidebarMode) panelInput.focus();
      shownListVersion = -1;
    }
    if (shownListVersion !== s.listVersion || shownListView !== s.listView) {
      shownListVersion = s.listVersion;
      shownListView = s.listView;
      void loadList();
    }
    renderBookmarkTools(s);
  } else {
    shownPanel = undefined;
  }
}

// ---- events ----

back.addEventListener('click', () => run('nav.back'));
forward.addEventListener('click', () => run('nav.forward'));
reload.addEventListener('click', () => run(state?.loading ? 'nav.stop' : 'nav.reload'));
star.addEventListener('click', () => run('bookmark.toggle'));
$('downloads').addEventListener('click', () => run('tools.downloads'));
$('commands').addEventListener('click', () => run('app.command-palette'));

address.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { typing = false; run('nav.go', 'toolbar', { text: address.value.slice(0, 8000) }); address.blur(); }
  else if (e.key === 'Escape') { typing = false; address.value = state?.address ?? ''; address.select(); }
});
address.addEventListener('focus', () => {
  if (!typing && state && address.value !== state.address) address.value = state.address;
  address.select();
});
address.addEventListener('blur', () => { if (!typing && state) address.value = state.addressShort ?? state.address; });
address.addEventListener('input', () => { typing = true; });

findInput.addEventListener('input', () => { if (state?.find?.incremental !== false) run('edit.find-next', 'toolbar', { text: findInput.value.slice(0, 1000) }); });
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') run(e.shiftKey ? 'edit.find-previous' : 'edit.find-next', 'toolbar', { text: findInput.value.slice(0, 1000) });
  else if (e.key === 'Escape') run('edit.find-close');
});
$('find-next').addEventListener('click', () => run('edit.find-next', 'toolbar', { text: findInput.value.slice(0, 1000) }));
$('find-prev').addEventListener('click', () => run('edit.find-previous', 'toolbar', { text: findInput.value.slice(0, 1000) }));
$('find-close').addEventListener('click', () => run('edit.find-close'));

paletteInput.addEventListener('input', () => void search());
paletteInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.anne.closeOverlay();
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (hits.length > 0) selected = (selected + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length;
    renderPalette();
  } else if (e.key === 'Enter') {
    const hit = hits[selected];
    if (hit) run(hit.id, 'palette');
  }
});

panelInput.addEventListener('input', () => void loadList());
panelInput.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !sidebarMode) window.anne.closeOverlay(); });
panelClear.addEventListener('click', () => run('tools.downloads-clear'));
$('panel-close').addEventListener('click', () => (sidebarMode ? run('view.toggle-sidebar') : window.anne.closeOverlay()));
$('prefs-close').addEventListener('click', () => window.anne.closeOverlay());
prefsEl.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.anne.closeOverlay(); });

for (const overlay of [paletteEl, panelEl, prefsEl]) {
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) window.anne.closeOverlay(); });
}

window.anne.onState(apply);
