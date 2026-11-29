/**
 * The saved-password store against this system's real keychain, without a test driver:
 * the browser is started twice on a new profile. The first start saves a login; the second,
 * a separate process, must get the password back. Between them the file is checked.
 *
 *   npm run build && node tools/ci/keychain-selftest.ts
 *
 * Used on Windows, where the Playwright driver's launch does not complete (the browser itself
 * starts). The browser writes its result to a file in the profile: 0 ok, 5 no keychain, 6 password not recovered, 4 error.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const electron = require('electron') as unknown as string;
const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const userData = mkdtempSync(join(tmpdir(), 'anne-selftest-'));
const args = [...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), ...(process.env['ANNE_PASSWORD_STORE'] ? [`--password-store=${process.env['ANNE_PASSWORD_STORE']}`] : []), root];
const start = (phase: string) => {
  const env = { ...process.env, ANNE_DEV_USER_DATA: userData, ANNE_DEV_KEYCHAIN_SELFTEST: phase } as Record<string, string>;
  delete env['ANNE_DEV_WEAK_KEYCHAIN'];
  const r = spawnSync(electron, args, { env, timeout: 120_000, encoding: 'utf8' });
  let result: number | undefined;
  try { result = Number(readFileSync(join(userData, `selftest-${phase}.txt`), 'utf8')); } catch { /* the browser did not get that far */ }
  console.log(`${phase}: result ${result}, process exit ${r.status}${r.error ? ` (${r.error.message})` : ''} ${(r.stderr ?? '').split('\n').filter((l) => l.includes('ANNE-SELFTEST')).join(' | ')}`);
  return result;
};

let ok = start('save') === 0;
if (ok) {
  const file = readFileSync(join(userData, 'profile', 'logins.json'));
  const entry = JSON.parse(file.toString('utf8')).entries?.[0];
  const clear = file.includes('selftest-pa55word') || file.includes(Buffer.from('selftest-pa55word').toString('base64'));
  console.log(`stored: origin ${entry?.origin}, secret ${Buffer.from(String(entry?.secret ?? ''), 'base64').length} bytes, password in the clear: ${clear}`);
  ok = !clear && entry?.origin === 'https://selftest.example' && start('read') === 0;
}
console.log(ok ? 'keychain self-test: passed' : 'keychain self-test: FAILED');
process.exit(ok ? 0 : 1);
