/**
 * Checks that need the real operating system rather than a stand-in, and two starts of the app:
 * the saved-password store against the system keychain, and the interface language.
 *
 *   npm run build && node tools/smoke-platform.ts
 *
 * ANNE_EXPECT_KEYCHAIN says what the machine is expected to have:
 *   real   a working keychain (macOS Keychain, Windows DPAPI, libsecret or KWallet): a password
 *          must be saved encrypted, survive a restart and be filled again;
 *   none   no keychain: saving must be refused and nothing written;
 *   (unset) either, whichever the machine turns out to have; the result says which was tested.
 * ANNE_PASSWORD_STORE, on Linux, is passed to the engine as --password-store (e.g. gnome-libsecret).
 */
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { _electron } = require('playwright-core') as typeof import('playwright-core');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const expect = process.env['ANNE_EXPECT_KEYCHAIN'] ?? '';
const PASSWORD = 'pl4tform-s3cret!';

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  [${detail}]` : ''}`);
}
// A hang must end with a line saying where, not with the machine's own timeout an age later.
let step = 'starting';
let running: { process(): { kill(signal?: NodeJS.Signals | number): boolean } } | undefined;
const at = (what: string) => { step = what; console.log(`.. ${what}`); };
setTimeout(() => {
  console.log(`FAIL timed out during: ${step}`);
  try { running?.process().kill('SIGKILL'); } catch { /* already gone */ }
  process.exit(1);
}, 240_000).unref();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 15000): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* the page may be navigating */ }
    if (Date.now() > end) return undefined;
    await sleep(150);
  }
}

const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  if (req.url === '/login') return res.end('<title>login</title><form><input name="user" id="user"><input type="password" id="pw"></form>');
  res.end('<title>page</title>');
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

const userData = mkdtempSync(join(tmpdir(), 'anne-platform-profile-'));
const profile = join(userData, 'profile');
const readProfile = (name: string) => { try { return JSON.parse(readFileSync(join(profile, name), 'utf8')); } catch { return undefined; } };

async function start() {
  const env = { ...process.env, ANNE_DEV_USER_DATA: userData, ANNE_DEV_REPORT_ERRORS: '1', ELECTRON_ENABLE_LOGGING: '1' } as Record<string, string>;
  delete env['ANNE_DEV_WEAK_KEYCHAIN'];
  const store = process.platform === 'linux' && process.env['ANNE_PASSWORD_STORE'] ? [`--password-store=${process.env['ANNE_PASSWORD_STORE']}`] : [];
  at('launching the browser');
  // The driver's launch occasionally stalls on Windows runners (a race in the driver, not the app:
  // the browser itself starts). A short timeout and a retry keep that from failing the run.
  let app!: Awaited<ReturnType<typeof _electron.launch>>;
  for (let attempt = 1; ; attempt++) {
    try {
      app = await _electron.launch({
        executablePath: require('electron') as unknown as string,
        args: [...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), ...store, root],
        env,
        timeout: 30_000,
      });
      break;
    } catch (e) {
      if (attempt >= 3) throw e;
      console.log(`.. launch attempt ${attempt} stalled; trying again`);
    }
  }
  running = app;
  at('waiting for the interface');
  const ui = await until(() => app.windows().find((p) => p.url().startsWith('anne://chrome/') && !p.url().endsWith('#status')), 30000);
  if (!ui) { console.log('FAIL the browser interface did not load'); await app.close(); process.exit(1); }
  // Native dialogs: confirm everything except restarting.
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = (async (a: unknown, b?: unknown) => {
      const o = (b ?? a) as Electron.MessageBoxOptions;
      return { response: /restarts/.test(o.message) ? 0 : 1, checkboxChecked: false };
    }) as never;
  });
  const run = (id: string, args?: Record<string, string | number | boolean>) =>
    ui.evaluate((a) => window.anne.execute({ id: a.id, source: 'toolbar', ...(a.args && { args: a.args }) }), { id, args }) as Promise<{ ok: boolean; reason?: string; message?: string }>;
  const notice = () => ui.evaluate(() => document.getElementById('notice')?.textContent ?? '');
  const tab = (part: string) => until(() => app.windows().find((p) => !p.url().startsWith('anne://chrome/') && p.url().includes(part)));
  const go = (text: string) => run('nav.go', { text });
  return { app, ui, run, notice, tab, go };
}

// ---- first start: save a password ----
let a = await start();
const backend = await a.app.evaluate(({ safeStorage }) => ({
  available: safeStorage.isEncryptionAvailable(),
  backend: process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : process.platform,
}));
console.log(`keychain: ${JSON.stringify(backend)}; expected: ${expect || 'either'}`);
at('saving a password');
await a.go(`${base}/login`);
const login = await a.tab('/login');
await login?.evaluate((pw) => { (document.getElementById('user') as HTMLInputElement).value = 'anne'; (document.getElementById('pw') as HTMLInputElement).value = pw; }, PASSWORD);
await a.run('tools.save-password');
const said = await until(async () => { const n = await a.notice(); return /Password (saved|replaced)|no system keychain/.test(n) ? n : undefined; });
const saved = /Password (saved|replaced)/.test(said ?? '');
check('Save Password gave an answer', said !== undefined, said ?? (await a.notice()));
if (expect === 'real') check('this machine has a keychain the browser accepts', saved, said ?? '');
if (expect === 'none') check('this machine has no keychain', !saved, said ?? '');

const loginsFile = join(profile, 'logins.json');
if (saved) {
  const entry = await until(() => readProfile('logins.json')?.entries?.[0]);
  check('the login is stored for the exact origin', entry?.origin === base && entry?.username === 'anne', JSON.stringify(entry && { origin: entry.origin, username: entry.username }));
  const raw = existsSync(loginsFile) ? readFileSync(loginsFile) : Buffer.alloc(0);
  check('the stored file does not contain the password', raw.length > 0 && !raw.includes(PASSWORD) && !raw.includes(Buffer.from(PASSWORD).toString('base64')));
  // What the keychain produced must not be the password under a reversible disguise of the same length.
  const secret = Buffer.from(String(entry?.secret ?? ''), 'base64');
  check('the stored secret is longer than the password (it carries real encryption)', secret.length > PASSWORD.length, `${secret.length} bytes`);
} else {
  check('with no keychain, nothing is written', !existsSync(loginsFile) || (readProfile('logins.json')?.entries?.length ?? 0) === 0);
  await a.run('edit.fill-password');
  check('and Fill Password says so', !!(await until(async () => /no system keychain/.test(await a.notice()))), await a.notice());
}

// ---- language: chosen now, in force after a restart ----
at('choosing a language');
await a.run('app.switch-language', { language: 'de' });
check('the language is saved', !!(await until(() => readProfile('settings.json')?.locale === 'de')));
at('closing the browser');
await a.app.close();

// ---- second start ----
a = await start();
at('reading the help page');
await a.go('anne://pages/help');
const help = await a.tab('anne://pages/help');
const helpText = await until(async () => { const t = await help?.textContent('body'); return t && t.length > 500 ? t : undefined; });
check('after a restart the commands are named in German', !!helpText && helpText.includes('Lesezeichen') && helpText.includes('Neuer Tab'), helpText?.slice(0, 120));
await a.go(`${base}/login`);
const again = await a.tab('/login');
if (process.platform !== 'darwin') {
  const lang = await again?.evaluate(() => navigator.language);
  check('and web sites are asked for German', !!lang && lang.startsWith('de'), String(lang));
}
at('filling the password');
if (saved) {
  await until(async () => (await again?.evaluate(() => document.getElementById('pw') !== null)));
  await a.run('edit.fill-password');
  const filled = await until(async () => (await again?.evaluate(() => (document.getElementById('pw') as HTMLInputElement).value)) || undefined);
  check('after a restart the keychain gives the password back and it is filled', filled === PASSWORD, filled === PASSWORD ? '' : `got ${filled ? 'a different value' : 'nothing'}: ${await a.notice()}`);
}
at('closing the browser again');
await a.app.close();
server.close();

console.log(failures === 0 ? `platform: all checks passed (${saved ? 'keychain' : 'no keychain'} path)` : `platform: ${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
