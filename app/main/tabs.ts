import { clipboard, dialog, screen, type WebContents } from 'electron';
import type { SavedWindow } from '../core/data/session.ts';
import type { SettingsStore } from '../core/data/settings.ts';
import type { CommandRegistry } from '../core/registry.ts';
import { displayUrl, interpretAddressInput, searchUrl } from '../core/security/url-policy.ts';
import { cascadeBounds, tileBounds } from '../core/tabs.ts';
import type { BrowserWindow } from './window.ts';

/**
 * Tabs and windows: pinning, muting, suspending, peeking and the all-tabs list; tab groups and
 * stacks; split view; the vertical tab strip; arranging, merging, naming and protecting windows;
 * and the copy and open helpers that are about tabs.
 *
 * Names given to groups and windows are text only (`cleanName`): bounded, with control and
 * direction characters removed, and shown with `textContent`. Addresses from the clipboard pass the
 * same policy as typed ones; selected page text is the page's, so it opens with the page's authority.
 */

/** Isolated world for reading the page's selection (Open Selection as Link). */
const WORLD = 1011;
const MAX_TEXT = 8192;

export interface TabServices {
  settings: SettingsStore;
  windows(): BrowserWindow[];
  newWindow(options: { isPrivate?: boolean; saved?: SavedWindow }): void;
  /** The clipboard holds a password copied from Saved Passwords. */
  clipboardHoldsPassword(): Promise<boolean>;
}

export function registerTabs(registry: CommandRegistry<BrowserWindow>, s: TabServices): void {
  const on = registry.register.bind(registry);
  /** A 1-based `index` argument as a position in the strip, or undefined for the active tab. */
  const at = (index: unknown) => (typeof index === 'number' ? Math.trunc(index) - 1 : undefined);
  const groupArg = (group: unknown) => (typeof group === 'number' ? Math.trunc(group) : undefined);
  const remember = (w: BrowserWindow, patch: Parameters<SettingsStore['update']>[0]) => { if (!w.isPrivate) s.settings.update(patch); };
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

  /** Text the user typed or copied: an address or a search, under the typed-address policy, in a new tab. */
  const openTyped = (w: BrowserWindow, text: string) => {
    const input = interpretAddressInput(text.slice(0, MAX_TEXT));
    if (input.kind === 'empty') return w.showNotice('There is no address to open.');
    w.newTab(input.kind === 'url' ? input.url : searchUrl(s.settings.get().searchTemplate, input.query), 'user-typed');
  };

  // ---- single tabs ----
  on('tab.pin', (w, { index }) => w.togglePin(at(index)));
  on('tab.mute', (w, { index }) => w.toggleMute(at(index)));
  on('tab.mute-all', (w, { which }) => {
    if (which !== undefined && which !== 'all' && which !== 'others') throw new Error('which must be "all" or "others"');
    const muted = w.muteAll(which === 'others');
    w.showNotice(`${which === 'others' ? 'Other tabs' : 'All tabs'} ${muted ? 'muted' : 'unmuted'}.`);
  });
  on('tab.reload-all', (w) => w.reloadAll());
  on('tab.select-first', (w) => w.selectIndex(0));
  on('tab.visit-previous', (w) => w.visitPrevious());
  on('tab.clear-history', (w) => { w.clearTabHistory(); w.showNotice('This tab\'s back and forward history is cleared.'); });
  on('tab.close-left', (w) => { w.closeLeft(); });
  on('tab.close-unpinned', (w) => { w.closeUnpinned(); });
  on('tab.close-duplicates', (w) => { const n = w.closeDuplicates(); w.showNotice(n ? `Closed ${plural(n, 'duplicate tab')}.` : 'No two tabs show the same address.'); });
  on('tab.sort', (w, { by }) => {
    if (by !== undefined && by !== 'title' && by !== 'site') throw new Error('by must be "title" or "site"');
    w.sortTabs(by === 'site' ? 'site' : 'title');
  });
  on('tab.suspend', (w, { index }) => w.suspend(at(index)));
  on('tab.peek', (w, { id }) => w.peek(typeof id === 'number' ? id : undefined));
  on('tab.show-all', (w, { id }) => {
    if (typeof id !== 'number') return w.setOverlay('alltabs');
    // Only a tab the list could show: this window's, or a normal window's when this one is normal too.
    const owner = s.windows().find((x) => x.hasTab(id) && (x === w || (!x.isPrivate && !w.isPrivate)));
    if (!owner) throw new Error('that tab is closed');
    w.setOverlay(undefined);
    owner.selectById(id);
    if (owner !== w) owner.win.focus();
  });

  // ---- private windows (this browser keeps private tabs in private windows) ----
  const closePrivate = async (w: BrowserWindow, ask: boolean) => {
    const list = s.windows().filter((x) => x.isPrivate && !x.win.isDestroyed());
    if (list.length === 0) return w.showNotice('There are no private windows.');
    if (ask) {
      const { response } = await dialog.showMessageBox(w.win, {
        type: 'question', buttons: ['Cancel', 'Close'], defaultId: 0, cancelId: 0, noLink: true,
        message: `Close ${plural(list.length, 'private window')} and all ${list.length === 1 ? 'its' : 'their'} tabs?`,
        detail: 'Everything those windows kept (cookies, site data, history of the session) is erased.',
      });
      if (response !== 1) return;
    }
    for (const x of list) if (!x.win.isDestroyed()) x.win.close();
  };
  on('tab.close-private', (w) => closePrivate(w, true));
  on('tab.close-private-now', (w) => closePrivate(w, false));

  // ---- tab groups ----
  on('tab.new-group', (w, { name }) => {
    const id = w.newGroup(typeof name === 'string' ? name : undefined);
    if (typeof name !== 'string') w.openPrompt({ label: 'Name the new tab group', value: '', command: 'tab.rename-group', arg: 'name', args: { group: id } });
  });
  on('tab.new-in-group', (w) => w.newTabInGroup());
  on('tab.group-tabs', (w, { which }) => {
    if (which !== undefined && which !== 'ungrouped' && which !== 'all' && which !== 'site') throw new Error('which must be "ungrouped", "all" or "site"');
    w.groupTabs(which === undefined ? 'ungrouped' : which);
  });
  on('tab.ungroup', (w, { group, all }) => w.ungroup(groupArg(group), all === true));
  on('tab.rename-group', (w, { group, name }) => {
    if (typeof name === 'string') return w.renameGroup(groupArg(group), name);
    const g = w.groupName(groupArg(group));
    w.openPrompt({ label: 'Name the tab group', value: g.name, command: 'tab.rename-group', arg: 'name', args: { group: g.id } });
  });
  on('tab.collapse-group', (w, { group }) => w.toggleCollapse(groupArg(group)));
  on('tab.close-group', (w, { group }) => { w.closeGroup(groupArg(group)); });
  on('tab.close-outside-group', (w) => { w.closeOutsideGroup(); });
  on('tab.next-group', (w, { delta }) => w.nextGroup(typeof delta === 'number' && delta < 0 ? -1 : 1));
  on('tab.open-link-in-group', (w, { url, group }) => {
    if (typeof url !== 'string' || !url) throw new Error('no address given');
    // A link from the page: opened with the page's authority, as a click would be.
    w.openLinkInGroup(url, w.activeContents?.getURL(), groupArg(group));
  });
  on('tab.move-group-to-new-window', (w, { group }) => {
    const ids = w.groupTabIds(groupArg(group));
    const { name: _name, protected: _protected, ...saved } = w.exportTabs((id) => ids.includes(id));
    if (saved.tabs.length === 0) throw new Error('this group has no pages to move');
    // The pages load again in the new window; their back/forward history stays behind.
    s.newWindow({ isPrivate: w.isPrivate, saved });
    w.closeTabsById(ids);
  });
  on('tab.stack', (w, { by }) => {
    if (by !== undefined && by !== 'site' && by !== 'group') throw new Error('by must be "site" or "group"');
    w.stack(by === 'group' ? 'group' : 'site');
  });
  on('tab.unstack', (w, { tab }) => w.unstack(tab === true));

  // ---- split view ----
  on('tab.split-horizontal', (w) => w.splitView('horizontal'));
  on('tab.split-vertical', (w) => w.splitView('vertical'));
  on('tab.swap-split', (w) => w.swapSplit());
  on('tab.close-split', (w) => w.closeSplitHalf());
  on('tab.untile', (w) => w.untile());
  on('tab.link-split-views', (w, { mode }) => {
    if (mode !== undefined && mode !== 'link' && mode !== 'lock') throw new Error('mode must be "link" or "lock"');
    const on = w.linkSplit(mode === 'lock' ? 'lock' : 'link');
    w.showNotice(mode === 'lock'
      ? (on ? 'This half stays on its page: links in it open in the other half.' : 'This half follows its own links again.')
      : (on ? 'The split view is linked: a link followed in one half opens in the other.' : 'The halves of the split view follow their own links again.'));
  });

  // ---- vertical tabs ----
  on('tab.toggle-vertical', (w) => {
    w.setVerticalTabs(!w.verticalTabs, w.verticalCollapsed);
    remember(w, { tabStrip: { vertical: w.verticalTabs, collapsed: w.verticalCollapsed } });
  });
  on('tab.collapse-vertical', (w) => {
    // Narrowing a strip that is not down the side puts it there first.
    w.setVerticalTabs(true, w.verticalTabs ? !w.verticalCollapsed : true);
    remember(w, { tabStrip: { vertical: true, collapsed: w.verticalCollapsed } });
  });

  // ---- windows ----
  const arranged = (w: BrowserWindow) => s.windows().filter((x) => !x.win.isDestroyed() && !x.win.isMinimized() && !x.win.isFullScreen())
    .sort((a, b) => (a === w ? 1 : b === w ? -1 : 0));
  const place = (w: BrowserWindow, layout: (n: number, area: Electron.Rectangle) => Electron.Rectangle[]) => {
    const list = arranged(w);
    const bounds = layout(list.length, screen.getDisplayMatching(w.win.getBounds()).workArea);
    list.forEach((x, i) => {
      if (x.win.isMaximized()) x.win.unmaximize();
      x.win.setBounds(bounds[i]!);
    });
    w.win.focus();
  };
  on('app.always-on-top', (w) => { w.win.setAlwaysOnTop(!w.win.isAlwaysOnTop()); w.refreshState(); });
  on('app.cascade-windows', (w) => place(w, (n, area) => cascadeBounds(n, area)));
  on('app.tile-windows', (w) => place(w, (n, area) => tileBounds(n, area)));
  on('app.merge-windows', async (w) => {
    if (w.isPrivate) throw new Error('a private window keeps its own session, so other windows\' tabs cannot be moved into it');
    const others = s.windows().filter((x) => x !== w && !x.isPrivate && !x.win.isDestroyed());
    if (others.length === 0) return w.showNotice('There is no other window to merge into this one. (Private windows are never merged.)');
    const { response } = await dialog.showMessageBox(w.win, {
      type: 'question', buttons: ['Cancel', 'Merge'], defaultId: 0, cancelId: 0, noLink: true,
      message: `Move the tabs of ${plural(others.length, 'other window')} into this one?`,
      detail: 'Their pages load again here, keeping pins and groups; each tab\'s back and forward history stays behind. Private windows are left alone.',
    });
    if (response !== 1 || w.win.isDestroyed()) return;
    for (const x of others) {
      if (x.win.isDestroyed()) continue;
      w.importTabs(x.exportTabs(), true);
      x.win.close();
    }
  });
  on('app.name-window', (w, { name }) => {
    if (typeof name === 'string') {
      w.setName(name);
      return w.showNotice(w.name ? `This window is now called "${w.name}".` : 'This window has no name now.');
    }
    w.openPrompt({ label: 'Name this window', value: w.name, command: 'app.name-window', arg: 'name' });
  });
  on('app.protect-window', (w) => {
    w.setProtected(!w.protected);
    w.showNotice(w.protected ? 'This window is protected: links opened from other programs open in another window.' : 'Links from other programs may open in this window again.');
  });

  // ---- copying and opening addresses ----
  on('edit.copy-tab-urls', (w) => {
    const urls = w.tabUrls().map((u) => displayUrl(u));
    if (urls.length === 0) return w.showNotice('No tab here shows a page with an address.');
    clipboard.writeText(urls.join('\n'));
    w.showNotice(`Copied the addresses of ${plural(urls.length, 'tab')}.`);
  });
  on('tab.open-copied-url', async (w) => {
    if (await s.clipboardHoldsPassword()) return w.showNotice('The clipboard holds a copied password; it was not used as an address.');
    openTyped(w, (await clipboard.readText()).trim());
  });
  on('tab.open-selection', async (w, { text }) => {
    const wc = w.activeContents;
    const from = wc?.getURL();
    const selected = typeof text === 'string' ? text : wc ? await readSelection(wc) : '';
    const input = interpretAddressInput(selected.slice(0, MAX_TEXT));
    if (input.kind === 'empty') return w.showNotice('No text is selected.');
    // The selection is the page's text: an address in it opens as a link on that page would.
    if (input.kind === 'url') return w.newTab(input.url, 'web-content', from, { afterActive: true });
    w.newTab(searchUrl(s.settings.get().searchTemplate, input.query), 'user-command', undefined, { afterActive: true });
  });
  on('file.open-location-new-tab', (w, { text }) => {
    if (typeof text === 'string') { w.closePrompt(); return openTyped(w, text); }
    w.openPrompt({ label: 'Open in a new tab', value: '', command: 'file.open-location-new-tab', arg: 'text' });
  });
  on('file.edit-url', (w, { text }) => {
    if (typeof text === 'string') { w.closePrompt(); return w.go(text); }
    w.openPrompt({ label: 'Edit address', value: displayUrl(w.activeContents?.getURL() ?? ''), command: 'file.edit-url', arg: 'text' });
  });
}

/** The page's selected text, read in an isolated world (the page cannot replace `getSelection` there), as plain bounded text. */
async function readSelection(wc: WebContents): Promise<string> {
  const raw: unknown = await wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: `String(getSelection()).slice(0, ${MAX_TEXT})` }], false).catch(() => '');
  return typeof raw === 'string' ? raw.slice(0, MAX_TEXT) : '';
}
