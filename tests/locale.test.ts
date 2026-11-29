import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { CommandRecord, MenuLayout } from '../app/core/catalog/types.ts';
import { isLanguageTag, localizeCommands, localizeLayout, pickLocale, validateLocale } from '../app/core/locale.ts';
import { loadCatalog } from '../tools/build-catalog.ts';

const cmd = (id: string, label: string, aliases?: string[]): CommandRecord =>
  ({ id, label, category: 'file', description: 'd', status: 'implement', phase: 3, platforms: ['desktop'], ...(aliases && { aliases }) }) as CommandRecord;

describe('interface languages', () => {
  it('accepts a locale file and reports what is wrong with one', () => {
    const ids = new Set(['tab.new', 'file.print']);
    const ok = validateLocale({ language: 'es', name: 'Español', menus: { File: 'Archivo' }, commands: { 'tab.new': 'Nueva pestaña' } }, ids);
    expect(ok.problems).toEqual([]);
    expect(ok.locale?.commands['tab.new']).toBe('Nueva pestaña');
    const bad = validateLocale({ language: 'es', name: 'Español', commands: { 'no.such': 'x', 'tab.new': ' padded ', 'file.print': 'a\nb' } }, ids);
    expect(bad.problems.length).toBe(3);
    expect(bad.locale?.commands).toEqual({});
    for (const raw of [null, [], 'es', { language: 'ES!', name: 'x' }, { language: 'es' }]) expect(validateLocale(raw, ids).locale).toBeUndefined();
    expect(isLanguageTag('pt-BR') && isLanguageTag('de') && !isLanguageTag('../x') && !isLanguageTag('')).toBe(true);
  });

  it('translates labels and keeps the English name findable', () => {
    const locale = validateLocale({ language: 'es', name: 'Español', menus: { File: 'Archivo' }, commands: { 'tab.new': 'Nueva pestaña' } }, new Set(['tab.new'])).locale!;
    const [a, b] = localizeCommands([cmd('tab.new', 'New Tab', ['Add Tab']), cmd('file.print', 'Print')], locale);
    expect(a).toMatchObject({ label: 'Nueva pestaña', aliases: ['New Tab', 'Add Tab'] });
    expect(b!.label).toBe('Print');
    const layout: MenuLayout = { id: 'modern', label: 'Modern', menus: [{ label: 'File', items: ['tab.new', { separator: true }, { label: 'File', items: ['file.print'] }, { command: 'file.print', label: 'Print...' }] }, { label: 'Odd', items: [] }] };
    const out = localizeLayout(layout, locale);
    expect(out.menus.map((m) => m.label)).toEqual(['Archivo', 'Odd']);
    expect(out.menus[0]!.items[2]).toEqual({ label: 'Archivo', items: ['file.print'] });
    expect(out.menus[0]!.items[3]).toEqual({ command: 'file.print', label: 'Print...' });
    expect(pickLocale([locale], 'es-MX')).toBe(locale);
    expect(pickLocale([locale], 'fr')).toBeUndefined();
  });

  it('the shipped translations are valid and cover every command', () => {
    const catalog = loadCatalog();
    const ids = new Set(catalog.commands.map((c) => c.id));
    const dir = join(import.meta.dirname, '../catalog/locales');
    const files = readdirSync(dir).filter((f) => f.endsWith('.yaml'));
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const f of files) {
      const { locale, problems } = validateLocale(parse(readFileSync(join(dir, f), 'utf8')), ids);
      expect(problems, f).toEqual([]);
      expect(Object.keys(locale!.commands).length, f).toBe(ids.size);
    }
  });
});
