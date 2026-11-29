import { describe, expect, it } from 'vitest';
import { type ContextTarget, contextMenuItems } from '../app/core/menu/context.ts';
import { checkCatalog, loadCatalog } from '../tools/build-catalog.ts';

const base: ContextTarget = {
  x: 10.4, y: 20.6, linkURL: '', srcURL: '', mediaType: 'none', hasImageContents: false, selectionText: '',
  isEditable: false, misspelledWord: '', dictionarySuggestions: [], inBrowserUi: false,
  editFlags: { canUndo: false, canRedo: false, canCut: false, canCopy: false, canPaste: true, canSelectAll: true },
};
const ids = (t: Partial<ContextTarget>) => contextMenuItems({ ...base, ...t }).map((i) => ('separator' in i ? '-' : i.id));

describe('context menu', () => {
  it('offers page commands on an empty area', () => {
    expect(ids({})).toEqual([
      'nav.back', 'nav.forward', 'nav.reload', '-', 'edit.copy-page-url', 'bookmark.toggle', 'file.save-page-as', 'file.print', '-',
      'view.page-source', 'page.info', '-', 'tools.inspect-element',
    ]);
    const inspect = contextMenuItems(base).at(-1);
    expect(inspect).toEqual({ id: 'tools.inspect-element', args: { x: 10, y: 21 } });
  });

  it('offers link commands, passing the link only as an argument', () => {
    const items = contextMenuItems({ ...base, linkURL: 'https://example.com/a', linkText: '  Example  ' });
    const a = { url: 'https://example.com/a' };
    expect(items.slice(0, 12)).toEqual([
      { id: 'tab.open-link', args: a }, { id: 'tab.open-link-background', args: a },
      { id: 'tab.open-link-in-window', args: a }, { id: 'tab.open-link-private-window', args: a }, { id: 'tab.open-link-in-group', args: a }, { separator: true },
      { id: 'file.save-link', args: a, enabled: true }, { id: 'bookmark.link', args: a, enabled: true },
      { id: 'bookmark.add-to-reading-list', args: a, label: 'Add Link to Reading List', enabled: true }, { id: 'edit.copy-link', args: a },
      { id: 'edit.copy-link-text', args: { text: 'Example' } }, { separator: true },
    ]);
    expect(ids({ linkURL: 'gopher://g.example/1/' })).toContain('tab.open-link');
  });

  it('ignores links and images it could not open', () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,x', 'anne://pages/about', 'mailto:a@b.c']) {
      expect(ids({ linkURL: url }), url).not.toContain('tab.open-link');
    }
    const img = contextMenuItems({ ...base, mediaType: 'image', srcURL: 'data:image/png;base64,AAAA', hasImageContents: true });
    expect(img.find((i) => 'id' in i && i.id === 'tab.open-image')).toMatchObject({ enabled: false });
    expect(img.find((i) => 'id' in i && i.id === 'file.save-image')).toMatchObject({ enabled: false });
    expect(img.find((i) => 'id' in i && i.id === 'edit.copy-image')).toMatchObject({ enabled: true, args: { x: 10, y: 21 } });
  });

  it('offers to open selected text as an address only when it reads as one', () => {
    expect(ids({ selectionText: ' example.com/page ' })).toContain('tab.open-selection');
    const open = contextMenuItems({ ...base, selectionText: ' example.com/page ' }).find((i) => 'id' in i && i.id === 'tab.open-selection');
    expect(open).toEqual({ id: 'tab.open-selection', args: { text: 'example.com/page' } });
    for (const text of ['hello', 'two words', 'javascript:alert(1)']) expect(ids({ selectionText: text }), text).not.toContain('tab.open-selection');
  });

  it('offers search for selected text, trimmed and bounded', () => {
    const items = contextMenuItems({ ...base, selectionText: `  ${'word '.repeat(400)}` });
    const search = items.find((i) => 'id' in i && i.id === 'page.search-selection') as unknown as { args: { text: string } };
    expect(search.args.text.length).toBe(1000);
    expect(ids({ selectionText: 'hello' })).toEqual(['edit.copy', 'edit.copy-link-to-highlight', 'page.search-selection', 'module.notes', '-', 'tools.inspect-element']);
    const note = contextMenuItems({ ...base, selectionText: '  a note  ' }).find((i) => 'id' in i && i.id === 'module.notes');
    expect(note).toEqual({ id: 'module.notes', args: { text: 'a note' }, label: 'Add to Notes' });
  });

  it('offers editing commands with the field’s own enabled states, and spelling suggestions', () => {
    const items = contextMenuItems({ ...base, isEditable: true, misspelledWord: 'teh', dictionarySuggestions: ['the', 'ten', 'tea', 'tech', 'tee', 'tel'] });
    const suggestions = items.filter((i) => 'id' in i && i.id === 'edit.replace-misspelling');
    expect(suggestions.map((i) => ('label' in i ? i.label : ''))).toEqual(['the', 'ten', 'tea', 'tech', 'tee']);
    expect(items.find((i) => 'id' in i && i.id === 'edit.paste')).toMatchObject({ enabled: true });
    expect(items.find((i) => 'id' in i && i.id === 'edit.cut')).toMatchObject({ enabled: false });
    const none = contextMenuItems({ ...base, isEditable: true, misspelledWord: 'zzxq' });
    expect(none[0]).toMatchObject({ label: 'No suggestions', enabled: false });
  });

  it('shows only editing commands inside the browser interface', () => {
    expect(ids({ inBrowserUi: true, isEditable: true })).toEqual(['edit.undo', 'edit.redo', '-', 'edit.cut', 'edit.copy', 'edit.paste', 'edit.paste-match-style', 'edit.delete', '-', 'edit.select-all']);
    expect(ids({ inBrowserUi: true })).toEqual([]);
  });

  it('offers media, frame and form commands where they apply', () => {
    const video = ids({ mediaType: 'video', srcURL: 'https://e.example/v.webm' });
    for (const id of ['page.media-play-pause', 'page.media-mute', 'page.picture-in-picture', 'page.capture-video-frame']) expect(video).toContain(id);
    const audio = ids({ mediaType: 'audio', srcURL: 'blob:https://e.example/1' });
    expect(audio).toContain('page.media-speed');
    expect(audio).not.toContain('page.picture-in-picture');
    expect(ids({ inFrame: true })).toContain('page.reload-frame');
    expect(ids({})).not.toContain('page.reload-frame');
    expect(ids({ formControl: true }).slice(0, 2)).toEqual(['page.submit-form', 'page.reset-form']);
    expect(ids({ isEditable: true })).toContain('page.reset-form');
    expect(ids({ inBrowserUi: true, isEditable: true })).not.toContain('page.reset-form');
    const img = contextMenuItems({ ...base, mediaType: 'image', srcURL: 'file:///x.png' });
    expect(img.find((i) => 'id' in i && i.id === 'page.reload-image')).toMatchObject({ enabled: false });
  });

  it('only names commands that exist in the catalog with matching arguments', () => {
    const catalog = loadCatalog();
    expect(checkCatalog(catalog).errors).toEqual([]);
    const byId = new Map(catalog.commands.map((c) => [c.id, c]));
    const targets: Partial<ContextTarget>[] = [
      {}, { linkURL: 'https://e.example/' }, { mediaType: 'image', srcURL: 'https://e.example/i.png', hasImageContents: true },
      { selectionText: 'x' }, { isEditable: true, misspelledWord: 'teh', dictionarySuggestions: ['the'] },
      { mediaType: 'video', srcURL: 'https://e.example/v.webm' }, { mediaType: 'audio', srcURL: '' }, { inFrame: true }, { formControl: true },
    ];
    for (const t of targets) {
      for (const item of contextMenuItems({ ...base, ...t })) {
        if ('separator' in item) continue;
        const record = byId.get(item.id);
        expect(record, item.id).toBeDefined();
        const required = (record!.args ?? []).filter((a) => !a.optional).map((a) => a.name).sort();
        const given = Object.keys(item.args ?? {}).sort();
        for (const name of required) expect(given, `${item.id} needs ${name}`).toContain(name);
        for (const name of given) expect((record!.args ?? []).map((a) => a.name), `${item.id} has no ${name}`).toContain(name);
      }
    }
  });
});

describe('context menu: Phase 5 extras', () => {
  it('offers the link tools only for web links, and image search only for web images', () => {
    const web = ids({ linkURL: 'https://example.com/a' });
    for (const id of ['edit.copy-clean-url', 'file.print-link', 'file.open-external']) expect(web).toContain(id);
    const local = ids({ linkURL: 'file:///etc/passwd' });
    for (const id of ['edit.copy-clean-url', 'file.print-link', 'file.open-external']) expect(local).not.toContain(id);
    expect(ids({ mediaType: 'image', srcURL: 'https://e.example/a.png' })).toContain('page.search-image');
    expect(ids({ mediaType: 'image', srcURL: 'data:image/png;base64,AAAA' })).not.toContain('page.search-image');
  });
  it('passes the selection to Copy Link to Highlight as an argument only', () => {
    const item = contextMenuItems({ ...base, selectionText: 'some words' }).find((i) => 'id' in i && i.id === 'edit.copy-link-to-highlight');
    expect(item).toEqual({ id: 'edit.copy-link-to-highlight', args: { text: 'some words' } });
  });
});
