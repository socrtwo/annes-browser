/**
 * Diagnostic: launch the browser through Playwright's Electron driver several times and report
 * how each attempt went. On the Windows runner the driver's launch has stalled without protocol
 * logging and completed with it (DEBUG=pw:protocol), which points to a timing race in the driver.
 */
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { _electron } = require('playwright-core') as typeof import('playwright-core');
const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const attempts = Number(process.env['ANNE_PROBE_ATTEMPTS'] ?? 3);
let ok = 0;
for (let i = 1; i <= attempts; i++) {
  const t0 = Date.now();
  const userData = mkdtempSync(join(tmpdir(), 'anne-probe-'));
  try {
    const app = await _electron.launch({
      executablePath: require('electron') as unknown as string,
      args: [root],
      env: { ...process.env, ANNE_DEV_USER_DATA: userData } as Record<string, string>,
      timeout: 25_000,
    });
    const ready = await app.evaluate(({ app: a }) => a.isReady());
    console.log(`attempt ${i}: launched in ${Date.now() - t0} ms, ready=${ready}`);
    await app.close();
    ok++;
  } catch (e) {
    console.log(`attempt ${i}: failed after ${Date.now() - t0} ms: ${String(e).split('\n')[0]}`);
  }
}
console.log(`probe: ${ok} of ${attempts} launches completed`);
process.exit(ok > 0 ? 0 : 1);
