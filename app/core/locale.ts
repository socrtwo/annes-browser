import type { CommandRecord, LayoutItem, MenuLayout } from './catalog/types.ts';

/**
 * Interface languages. A locale file (catalog/locales/<code>.yaml) gives a
 * label for each command and for the menu titles of the browser's own
 * layouts. Anything it does not cover stays in English. Layouts that show a
 * historic browser keep that browser's own wording.
 */
export interface Locale {
  /** Language tag, e.g. `es`. */
  language: string;
  /** The language's name in itself, e.g. `Español`. */
  name: string;
  /** Where the translation came from and whether anyone checked it. */
  note?: string;
  menus: Record<string, string>;
  commands: Record<string, string>;
}

export const isLanguageTag = (v: unknown): v is string => typeof v === 'string' && /^[a-z]{2,3}(-[A-Z]{2})?$/.test(v);

const isLabel = (v: unknown): v is string => {
  if (typeof v !== 'string' || v.length === 0 || v.length > 80 || v !== v.trim()) return false;
  for (const ch of v) { const p = ch.codePointAt(0)!; if (p < 0x20 || p === 0x7f) return false; }
  return true;
};

/** Check a locale file. Returns the usable part and what was wrong with the rest. */
export function validateLocale(raw: unknown, commandIds: ReadonlySet<string>): { locale?: Locale; problems: string[] } {
  const problems: string[] = [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { problems: ['not a mapping'] };
  const r = raw as Record<string, unknown>;
  if (!isLanguageTag(r['language'])) return { problems: ['`language` must be a tag such as `es` or `pt-BR`'] };
  if (!isLabel(r['name'])) return { problems: ['`name` is missing'] };
  const locale: Locale = { language: r['language'], name: r['name'], menus: {}, commands: {} };
  if (r['note'] !== undefined) { if (isLabel(r['note']) || (typeof r['note'] === 'string' && r['note'].length <= 300)) locale.note = String(r['note']); else problems.push('`note` is not text'); }
  const section = (key: 'menus' | 'commands', check: (k: string) => string | undefined) => {
    const m = r[key];
    if (m === undefined) return;
    if (typeof m !== 'object' || m === null || Array.isArray(m)) { problems.push(`\`${key}\` is not a mapping`); return; }
    for (const [k, v] of Object.entries(m)) {
      const bad = check(k) ?? (isLabel(v) ? undefined : 'is not a label of 1 to 80 characters');
      if (bad) problems.push(`${key}.${k}: ${bad}`); else locale[key][k] = v as string;
    }
  };
  section('commands', (k) => (commandIds.has(k) ? undefined : 'is not a command'));
  section('menus', (k) => (isLabel(k) ? undefined : 'is not a menu title'));
  return { locale, problems };
}

/** The locale for a language tag: an exact match, or the same language without the region. */
export function pickLocale(locales: readonly Locale[], tag: string): Locale | undefined {
  return locales.find((l) => l.language === tag) ?? locales.find((l) => l.language === tag.split('-')[0]);
}

/**
 * Commands with translated labels. The English label is kept as an alias, so
 * the command palette still finds a command by the name in the documentation.
 */
export function localizeCommands(commands: readonly CommandRecord[], locale: Locale): CommandRecord[] {
  return commands.map((c) => {
    const label = Object.hasOwn(locale.commands, c.id) ? locale.commands[c.id]! : undefined;
    return label === undefined || label === c.label ? c : { ...c, label, aliases: [c.label, ...(c.aliases ?? [])] };
  });
}

/** A layout with its menu titles translated. Items that carry their own wording are left alone. */
export function localizeLayout(layout: MenuLayout, locale: Locale): MenuLayout {
  const title = (t: string) => (Object.hasOwn(locale.menus, t) ? locale.menus[t]! : t);
  const items = (list: readonly LayoutItem[]): LayoutItem[] =>
    list.map((i) => (typeof i === 'object' && 'items' in i ? { label: title(i.label), items: items(i.items) } : i));
  return { ...layout, menus: layout.menus.map((m) => ({ label: title(m.label), items: items(m.items) })) };
}
