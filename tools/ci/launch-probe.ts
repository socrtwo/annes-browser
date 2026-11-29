/**
 * Diagnostic only: launch the browser through Playwright's Electron driver and report how far it
 * gets. Run with DEBUG=pw:protocol,pw:browser to see the driver's last messages before a stall.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { _electron } = require('playwright-core') as typeof import('playwright-core');
const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const userData = mkdtempSync(join(tmpdir(), 'anne-probe-'));
const t0 = Date.now();
const say = (s: string) => console.log(`[probe +${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
setTimeout(() => { say('gave up after 75 s'); process.exit(2); }, 75_000).unref();
say('launching');
const app = await _electron.launch({
  executablePath: require('electron') as unknown as string,
  args: [root],
  env: { ...process.env, ANNE_DEV_USER_DATA: userData, ANNE_DEV_REPORT_ERRORS: '1' } as Record<string, string>,
  timeout: 70_000,
});
say('launched');
say(`windows: ${app.windows().map((w) => w.url()).join(', ')}`);
say(`main process: ${await app.evaluate(({ app: a }) => `${a.getName()} ready=${a.isReady()}`)}`);
await app.close();
say('closed');
