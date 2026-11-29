/**
 * Compile catalog/*.yaml into dist/catalog.json.
 *
 *   node tools/build-catalog.ts
 *
 * Fails (exit 1) on any schema violation or cross-reference error, so an
 * invalid catalog can never be packaged.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv } from 'ajv';
import { parse } from 'yaml';
import type { Catalog } from '../app/core/catalog/types.ts';
import { validateCatalog } from '../app/core/catalog/validate.ts';
import { type Locale, validateLocale } from '../app/core/locale.ts';
import { lineageFor, loadNames, loadOverrides, matchCensus } from './census/merge.ts';
import { loadAllCensus } from './census-load.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readYaml = (path: string): unknown => parse(readFileSync(path, 'utf8'), { maxAliasCount: 0 });
const readDir = (dir: string): unknown[] =>
  readdirSync(join(root, dir)).filter((f) => f.endsWith('.yaml')).sort().map((f) => readYaml(join(root, dir, f)));

export function loadCatalog(): Catalog {
  return {
    version: 1,
    commands: readDir('catalog/commands').flat() as Catalog['commands'],
    layouts: readDir('catalog/layouts') as Catalog['layouts'],
    keymaps: readDir('catalog/keymaps') as Catalog['keymaps'],
  };
}

/**
 * Attach lineage read from the census to each command. Lineage written by hand is kept but marked
 * `recalled`, so nothing unchecked can pass for a sourced fact.
 */
export function applyCensus(catalog: Catalog): { problems: string[]; matched: number; unmatched: number } {
  const ids = new Set(catalog.commands.map((c) => c.id));
  const result = matchCensus(loadAllCensus(), loadNames(), loadOverrides(), ids);
  for (const c of catalog.commands) {
    const recalled = (c.lineage ?? []).filter((l) => l.source !== 'census').map((l) => ({ ...l, source: 'recalled' as const }));
    const sourced = lineageFor(c.id, result.matches);
    const all = [...sourced, ...recalled];
    if (all.length > 0) c.lineage = all; else delete c.lineage;
  }
  return { problems: result.problems, matched: result.matches.length, unmatched: result.unmatched.length };
}

/** Interface translations (catalog/locales/*.yaml), checked against the commands. */
export function loadLocales(catalog: Catalog): { locales: Locale[]; errors: string[]; notes: string[] } {
  const ids = new Set(catalog.commands.map((c) => c.id));
  const locales: Locale[] = [];
  const errors: string[] = [];
  const notes: string[] = [];
  let files: string[] = [];
  try { files = readdirSync(join(root, 'catalog/locales')).filter((f) => f.endsWith('.yaml')).sort(); } catch { /* no translations yet */ }
  for (const f of files) {
    const { locale, problems } = validateLocale(readYaml(join(root, 'catalog/locales', f)), ids);
    for (const p of problems) errors.push(`locale ${f}: ${p}`);
    if (!locale) continue;
    if (`${locale.language}.yaml` !== f) errors.push(`locale ${f}: \`language\` is ${locale.language}, which does not match the file name`);
    const missing = catalog.commands.filter((c) => c.status !== 'omit' && !Object.hasOwn(locale.commands, c.id)).length;
    if (missing > 0) notes.push(`locale ${f}: ${missing} commands have no translation and stay in English`);
    locales.push(locale);
  }
  return { locales, errors, notes };
}

export function checkCatalog(catalog: Catalog): { errors: string[]; warnings: string[] } {
  const schema = JSON.parse(readFileSync(join(root, 'schema/catalog.schema.json'), 'utf8'));
  const ajv = new Ajv({ allErrors: true, allowUnionTypes: true });
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!ajv.validate(schema, catalog)) {
    for (const e of ajv.errors ?? []) errors.push(`schema ${e.instancePath || '/'}: ${e.message} ${JSON.stringify(e.params)}`);
    return { errors, warnings };
  }
  for (const p of validateCatalog(catalog)) (p.level === 'error' ? errors : warnings).push(`${p.where}: ${p.message}`);
  return { errors, warnings };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const catalog = loadCatalog();
  const census = applyCensus(catalog);
  const { errors, warnings } = checkCatalog(catalog);
  for (const p of census.problems) errors.push(`census: ${p}`);
  const translations = loadLocales(catalog);
  errors.push(...translations.errors);
  for (const n of translations.notes) console.warn(`note: ${n}`);
  for (const w of warnings) console.warn(`warning: ${w}`);
  if (errors.length > 0) {
    for (const e of errors) console.error(`error: ${e}`);
    console.error(`catalog: ${errors.length} error(s)`);
    process.exit(1);
  }
  mkdirSync(join(root, 'dist'), { recursive: true });
  writeFileSync(join(root, 'dist/catalog.json'), JSON.stringify(catalog));
  writeFileSync(join(root, 'dist/locales.json'), JSON.stringify(translations.locales));
  console.log(`catalog: ${catalog.commands.length} commands, ${catalog.layouts.length} layouts, ${catalog.keymaps.length} keymaps; census ${census.matched} items linked, ${census.unmatched} not yet`);
}
