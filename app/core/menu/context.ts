import { interpretAddressInput } from '../security/url-policy.ts';

/**
 * Which commands a context (right-click) menu offers, given what was
 * clicked. Pure: the platform adapter supplies the click details and turns
 * the result into a native menu, running each entry through the registry.
 *
 * Everything in `ContextTarget` that comes from a page (link, image and
 * selection text) is untrusted. It is only ever passed as a command
 * argument, where the registry checks its type and length and the handler
 * applies the navigation policy.
 */

export interface ContextTarget {
  x: number;
  y: number;
  linkURL: string;
  /** The link's visible text. */
  linkText?: string;
  srcURL: string;
  mediaType: string;
  hasImageContents: boolean;
  selectionText: string;
  isEditable: boolean;
  misspelledWord: string;
  dictionarySuggestions: readonly string[];
  editFlags: {
    canUndo: boolean; canRedo: boolean; canCut: boolean; canCopy: boolean; canPaste: boolean; canSelectAll: boolean;
  };
  /** The click was in the browser's own interface, not in a page. */
  inBrowserUi: boolean;
  /** The click was inside a frame of the page, not its top-level document. */
  inFrame?: boolean;
  /** The click was on a form control (a field, a button, a list). */
  formControl?: boolean;
}

export type ContextItem =
  | { separator: true }
  | { id: string; args?: Record<string, string | number>; label?: string; enabled?: boolean };

const SEP: ContextItem = { separator: true };
const MAX_SELECTION = 1000;
const MAX_SUGGESTIONS = 5;

/** Only these link and image addresses are offered for opening and saving. */
function isOpenable(url: string): boolean {
  return /^(https?|gopher|file):/i.test(url) && url.length <= 8192;
}

function trimSeparators(items: ContextItem[]): ContextItem[] {
  const out: ContextItem[] = [];
  for (const it of items) {
    if ('separator' in it && (out.length === 0 || 'separator' in out.at(-1)!)) continue;
    out.push(it);
  }
  while (out.length > 0 && 'separator' in out.at(-1)!) out.pop();
  return out;
}

export function contextMenuItems(t: ContextTarget): ContextItem[] {
  const items: ContextItem[] = [];
  const x = Math.round(t.x);
  const y = Math.round(t.y);

  if (t.isEditable) {
    if (t.misspelledWord) {
      const suggestions = t.dictionarySuggestions.filter((s) => s.length > 0 && s.length <= 100).slice(0, MAX_SUGGESTIONS);
      for (const s of suggestions) items.push({ id: 'edit.replace-misspelling', args: { text: s }, label: s });
      if (suggestions.length === 0) items.push({ id: 'edit.replace-misspelling', args: { text: '' }, label: 'No suggestions', enabled: false });
      items.push({ id: 'edit.spelling-learn', args: { text: t.misspelledWord.slice(0, 100) } }, { id: 'edit.spelling-ignore', args: { text: t.misspelledWord.slice(0, 100) } }, SEP);
    }
    const f = t.editFlags;
    items.push(
      { id: 'edit.undo', enabled: f.canUndo }, { id: 'edit.redo', enabled: f.canRedo }, SEP,
      { id: 'edit.cut', enabled: f.canCut }, { id: 'edit.copy', enabled: f.canCopy }, { id: 'edit.paste', enabled: f.canPaste },
      { id: 'edit.paste-match-style', enabled: f.canPaste }, { id: 'edit.delete', enabled: f.canCut }, SEP,
      { id: 'edit.select-all', enabled: f.canSelectAll },
    );
    if (t.inBrowserUi) return trimSeparators(items);
    items.push(SEP, { id: 'page.submit-form', args: { x, y } }, { id: 'page.reset-form', args: { x, y } }, SEP);
  } else if (t.inBrowserUi) {
    return [];
  } else if (t.formControl) {
    items.push({ id: 'page.submit-form', args: { x, y } }, { id: 'page.reset-form', args: { x, y } }, SEP);
  }

  if (t.linkURL && isOpenable(t.linkURL)) {
    items.push(
      { id: 'tab.open-link', args: { url: t.linkURL } },
      { id: 'tab.open-link-background', args: { url: t.linkURL } },
      { id: 'tab.open-link-in-window', args: { url: t.linkURL } },
      { id: 'tab.open-link-private-window', args: { url: t.linkURL } },
      { id: 'tab.open-link-in-group', args: { url: t.linkURL } }, SEP,
      { id: 'file.save-link', args: { url: t.linkURL }, enabled: /^https?:/i.test(t.linkURL) },
      { id: 'bookmark.link', args: { url: t.linkURL }, enabled: /^(https?|gopher):/i.test(t.linkURL) },
      { id: 'bookmark.add-to-reading-list', args: { url: t.linkURL }, label: 'Add Link to Reading List', enabled: /^(https?|gopher):/i.test(t.linkURL) },
      { id: 'edit.copy-link', args: { url: t.linkURL } },
      ...(t.linkText?.trim() ? [{ id: 'edit.copy-link-text', args: { text: t.linkText.trim().slice(0, MAX_SELECTION) } }] : []),
      SEP,
    );
    if (/^https?:/i.test(t.linkURL)) {
      items.push(
        { id: 'edit.copy-clean-url', args: { url: t.linkURL }, label: 'Copy Clean Link' },
        { id: 'file.print-link', args: { url: t.linkURL } },
        { id: 'file.open-external', args: { url: t.linkURL }, label: 'Open Link in Default Browser' },
        SEP,
      );
    }
  }

  if (t.mediaType === 'image' && t.srcURL) {
    const src = t.srcURL;
    items.push(
      { id: 'tab.open-image', args: { url: src }, enabled: isOpenable(src) },
      { id: 'tab.open-image-in-window', args: { url: src }, enabled: isOpenable(src) },
      { id: 'file.save-image', args: { url: src }, enabled: /^https?:/i.test(src) },
      { id: 'edit.copy-image', args: { x, y }, enabled: t.hasImageContents },
      { id: 'edit.copy-image-location', args: { url: src } },
      { id: 'page.reload-image', args: { url: src, x, y }, enabled: /^https?:/i.test(src) },
      { id: 'file.print-image', args: { url: src }, enabled: /^https?:/i.test(src) },
      { id: 'page.image-properties', args: { url: src, x, y } },
      ...(/^https?:/i.test(src) ? [{ id: 'page.search-image', args: { url: src } }] : []),
      SEP,
    );
  }

  if ((t.mediaType === 'video' || t.mediaType === 'audio') && t.srcURL) {
    const src = t.srcURL;
    items.push(
      { id: 'tab.open-media', args: { url: src }, enabled: isOpenable(src) },
      { id: 'file.save-media', args: { url: src }, enabled: /^https?:/i.test(src) },
      { id: 'edit.copy-media-url', args: { url: src } },
      SEP,
    );
  }
  if (t.mediaType === 'video' || t.mediaType === 'audio') {
    items.push(
      { id: 'page.media-play-pause', args: { x, y } }, { id: 'page.media-mute', args: { x, y } }, { id: 'page.media-loop', args: { x, y } },
      { id: 'page.media-speed', args: { x, y } }, { id: 'page.media-controls', args: { x, y } },
      ...(t.mediaType === 'video' ? [
        { id: 'page.picture-in-picture', args: { x, y } },
        { id: 'page.capture-video-frame', args: { x, y } },
        { id: 'page.capture-video-frame', args: { x, y, mode: 'save' }, label: 'Save Video Frame As…' },
      ] : []),
      SEP,
    );
  }

  const selection = t.selectionText.trim().slice(0, MAX_SELECTION);
  if (selection && !t.isEditable) {
    items.push({ id: 'edit.copy' }, { id: 'edit.copy-link-to-highlight', args: { text: t.selectionText.slice(0, 8000) } }, { id: 'page.search-selection', args: { text: selection } }, { id: 'module.notes', args: { text: selection }, label: 'Add to Notes' });
    // Selected text that reads as an address can be opened (with the page's authority, as a link would be).
    const asAddress = interpretAddressInput(selection);
    if (asAddress.kind === 'url' && isOpenable(asAddress.url)) items.push({ id: 'tab.open-selection', args: { text: selection } });
    items.push(SEP);
  }

  if (!t.linkURL && !['image', 'video', 'audio'].includes(t.mediaType) && !selection && !t.isEditable) {
    items.push(
      { id: 'nav.back' }, { id: 'nav.forward' }, { id: 'nav.reload' }, SEP,
      { id: 'edit.copy-page-url' },
      { id: 'bookmark.toggle' }, { id: 'file.save-page-as' }, { id: 'file.print' }, SEP,
      { id: 'view.page-source' }, { id: 'page.info' }, SEP,
    );
  }

  if (t.inFrame) items.push({ id: 'page.reload-frame' }, { id: 'page.view-frame-source' }, { id: 'file.save-frame-as' }, SEP);

  items.push({ id: 'tools.inspect-element', args: { x, y } });
  return trimSeparators(items);
}
