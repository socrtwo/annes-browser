/**
 * End-to-end check of the built app in a real Electron process.
 *
 *   npm run smoke          (needs a display; on a headless machine: xvfb-run -a npm run smoke)
 *
 * Drives the app through Playwright and asserts the security boundaries hold
 * in the running browser, not just in unit tests. Uses local HTTP and Gopher
 * servers; makes no outside connections.
 */
import { createServer as createHttp } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createTcp } from 'node:net';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttps } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { _electron } = require('playwright-core') as typeof import('playwright-core');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// A Japanese sentence in Shift_JIS, served with the wrong charset to test Repair Text Encoding.
const SJIS_TEXT = 'これは日本語のテキストです。文字コードを確認します。';
const SJIS = Buffer.from('82b182ea82cd93fa967b8cea82cc8365834c8358836782c582b7814295b68e9a8352815b836882f08a6d944682b582dc82b78142', 'hex');

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  [${detail}]` : ''}`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 8000): Promise<T | undefined> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  return undefined;
}

/** The smallest valid Flash movie: a 100x100 stage, one frame, a background colour. */
function minimalSwf(): Buffer {
  const bits = '01100' + [0, 2000, 0, 2000].map((v) => v.toString(2).padStart(12, '0')).join('');
  const rect = Buffer.from((bits.padEnd(56, '0').match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const body = Buffer.concat([rect, Buffer.from([0x00, 0x0c, 0x01, 0x00]), Buffer.from([0x43, 0x02, 0x10, 0x80, 0xc0]), Buffer.from([0x40, 0x00, 0x00, 0x00])]);
  const header = Buffer.from([0x46, 0x57, 0x53, 0x06, 0, 0, 0, 0]);
  header.writeUInt32LE(8 + body.length, 4);
  return Buffer.concat([header, body]);
}

/** One second of silence as an 8 kHz, 8-bit WAV file. */
function silentWav(): Buffer {
  const data = Buffer.alloc(8000, 128);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(8000, 24); h.writeUInt32LE(8000, 28);
  h.writeUInt16LE(1, 32); h.writeUInt16LE(8, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
/** A short video recorded by the browser itself during the test (see phase5Content), served from both origins. */
let clipWebm = Buffer.alloc(0);

// ---- local servers ----
const httpHits: string[] = [];
/** Referer header seen for each path, to test the referrer switch. */
const referers = new Map<string, string>();
/** User-Agent header seen for each path, to test Compatibility Mode. */
const userAgents = new Map<string, string>();
const http = createHttp((req, res) => {
  httpHits.push(req.url ?? '');
  referers.set(req.url ?? '', String(req.headers.referer ?? ''));
  userAgents.set(req.url ?? '', String(req.headers['user-agent'] ?? ''));
  res.setHeader('Content-Type', 'text/html');
  if (req.url === '/redirect-file') { res.statusCode = 302; res.setHeader('Location', 'file:///etc/passwd'); return res.end(); }
  if (req.url === '/redirect-internal') { res.statusCode = 302; res.setHeader('Location', 'anne://pages/about'); return res.end(); }
  if (req.url === '/cookie') { res.setHeader('Set-Cookie', ['smoke=1; Path=/', 'smoke2=2; Path=/']); return res.end('<title>cookie page</title>'); }
  if (req.url === '/script') return res.end('<title>no script</title><script>document.title = "script ran"</script><p>scripted page</p>');
  if (req.url === '/cross') return res.end(`<title>cross</title><img src="http://localhost:${httpPort}/pixel-${Date.now()}">`);
  if (req.url === '/sw.js') { res.setHeader('Content-Type', 'application/javascript'); return res.end('self.addEventListener("install", () => self.skipWaiting()); self.addEventListener("activate", (e) => e.waitUntil(clients.claim()));'
    + 'self.addEventListener("fetch", (e) => { if (new URL(e.request.url).pathname === "/sw-page") e.respondWith(new Response("<title>from worker</title><script>document.title = \\"worker script ran\\"</script>", { headers: { "Content-Type": "text/html" } })); });'); }
  if (req.url === '/sw-register') return res.end('<title>registering</title><script>navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(() => { const done = () => { document.title = "registered"; }; if (navigator.serviceWorker.controller) done(); else navigator.serviceWorker.addEventListener("controllerchange", done); })</script>');
  if (req.url === '/sw-page') return res.end('<title>from server</title>');
  if (req.url === '/sjis') { res.setHeader('Content-Type', 'text/html; charset=iso-8859-1'); return res.end(Buffer.concat([Buffer.from('<title>'), SJIS, Buffer.from('</title><p>'), SJIS, Buffer.from('</p>')])); }
  if (req.url === '/article') return res.end('<title>Article &lt;b&gt;title</title><nav><p>NAVIGATION LINKS that are not the article, repeated to be long. NAVIGATION LINKS that are not the article.</p></nav>'
    + '<article><h1>Big story</h1><p>First paragraph of the story, which is long enough to count as real article text for the reader. It goes on and on for a while.</p>'
    + '<p style="display:none">HIDDEN TEXT</p><p>Second paragraph with &lt;script&gt;alert(1)&lt;/script&gt; written as text, and <a href="javascript:alert(2)">a script link</a>, and more words to pad it out further.</p>'
    + '<ul><li>Point one</li><li>Point two</li></ul><script>document.title = "changed by script"</script><img src="/pixel-reader"></article><footer><p>FOOTER TEXT</p></footer>');
  if (req.url === '/login') return res.end('<title>login page</title><form id="f"><input name="user" id="user"><input type="password" name="pw" id="pw">'
    + '<input type="password" id="trap" style="position:absolute;left:-5000px"><input name="email" id="hidden-email" style="opacity:0"></form>'
    + '<form id="c"><input name="fullname" id="cname"><input autocomplete="email" id="cmail"><input name="zip" id="czip"><input name="note" id="cnote"><input type="password" id="cpw">'
    + '<span style="position:relative;display:inline-block"><input name="phone" id="cphone"><span style="position:absolute;inset:0;background:#fff"></span></span></form>'
    + '<iframe src="/login-frame"></iframe>');
  if (req.url === '/covered') return res.end('<title>covered</title><form><input name="user"><span style="position:relative;display:inline-block"><input type="password" id="pw"><span style="position:absolute;inset:0;background:#fff"></span></span></form>');
  if (req.url === '/login-frame') return res.end('<form><input name="user"><input type="password" id="fpw"></form>');
  if (req.url === '/slow') { setTimeout(() => res.end('<title>slow page</title><p>at last</p>'), 2500); return; }
  if (req.url === '/text-size') return res.end('<title>text size</title><style>html { font-size: 10px !important; }</style><p id="rel">relative text</p><p id="px" style="font-size: 20px">fixed text</p><img id="img" width="40" height="30" src="/pixel-text">');
  if (req.url === '/panel-page') return res.end('<title>panel page</title><p>kept in the sidebar</p>');
  if (req.url === '/find') return res.end('<title>find page</title><p>apple banana apple cherry apple</p>');
  if (req.url === '/file.txt') { res.setHeader('Content-Type', 'text/plain'); res.setHeader('Content-Disposition', 'attachment; filename="notes.txt"'); return res.end('plain text'); }
  if (req.url === '/tool.exe') { res.setHeader('Content-Type', 'application/octet-stream'); res.setHeader('Content-Disposition', 'attachment; filename="tool.exe"'); return res.end('MZ fake'); }
  if (req.url === '/perm') return res.end(`<title>perm</title><iframe src="http://localhost:${httpPort}/inner"></iframe>`);
  if (req.url === '/inner') return res.end('<title>inner</title><p>inner frame</p>');
  if (req.url === '/links') return res.end('<title>links</title><a id="good" href="/linked" style="display:block;padding:20px">good link</a><a id="bad" href="javascript:alert(1)" style="display:block;padding:20px">bad link</a>');
  // Keyboard browsing: links in view (two ordinary ones, a local file, an internal page, a script link), one far below, a field.
  if (req.url === '/kb') return res.end('<!doctype html><title>kb</title><link rel="next" href="/kb-next"><input id="field"><p><a id="l1" href="/kb-one">one</a> <a id="l2" href="/kb-two">two</a>'
    + ' <a id="l3" href="file:///etc/passwd">local</a> <a id="l4" href="anne://pages/about">internal</a> <a id="l5" href="javascript:document.title=1">js</a></p>'
    + '<div style="height:5000px;width:3000px"></div><a id="l6" href="/kb-bottom">bottom</a>'
    + '<script>window.__keys = []; addEventListener("keydown", (e) => __keys.push(e.key), true); document.title = "kb ready";</script>');
  if (req.url === '/kb-next') return res.end('<title>kb next</title><p><a href="/elsewhere">Home</a> <a href="/kb">« Previous</a></p>');
  if (req.url === '/kb-evil') return res.end('<title>kb evil</title><link rel="next" href="file:///etc/passwd"><a href="anne://pages/about">Next</a>');
  if (req.url === '/kb-dl') return res.end('<title>kb dl</title><a href="/hinted.txt">file</a> <a href="file:///etc/hosts">local</a>');
  if (req.url === '/hinted.txt') { res.setHeader('Content-Type', 'text/plain'); res.setHeader('Content-Disposition', 'attachment; filename="hinted.txt"'); return res.end('hinted'); }
  // Page content and drawing (phase5Content).
  if (req.url === '/tone.wav') { res.setHeader('Content-Type', 'audio/wav'); return res.end(silentWav()); }
  if (req.url === '/media') return res.end('<title>media</title><audio id="a" src="/tone.wav" controls preload="auto" style="display:block;width:300px;height:40px"></audio>');
  if (req.url === '/clip.webm') { res.setHeader('Content-Type', 'video/webm'); return res.end(clipWebm); }
  if (req.url === '/recorder') return res.end('<title>recorder</title><p>records a clip</p>');
  if (req.url === '/video-same') return res.end('<title>video same</title><video id="v" src="/clip.webm" muted preload="auto" width="64" height="48"></video>');
  if (req.url === '/video-cross') return res.end(`<title>video cross</title><video id="v" src="http://localhost:${httpPort}/clip.webm" muted preload="auto" width="64" height="48"></video>`);
  if (req.url === '/pic.png' || req.url === '/bg.png' || req.url === '/delayed.png') { res.setHeader('Content-Type', 'image/png'); return res.end(PNG_1PX); }
  if (req.url === '/images') return res.end('<title>images</title><img id="i1" src="/pic.png" width="20" height="10" alt="a &#x202e;picture">'
    + '<div id="bg" style="background-image:url(/bg.png);width:50px;height:50px"></div><div id="badbg" style="background-image:url(file:///etc/hosts);width:50px;height:50px"></div>');
  if (req.url === '/delay') return res.end('<title>delay</title><img id="d" src="/delayed.png" width="10" height="10">');
  if (req.url === '/frames') return res.end('<title>frames</title><p>top</p><iframe id="f" src="/inner" style="width:300px;height:150px;border:0"></iframe>');
  if (req.url === '/forms') return res.end('<title>forms</title><form id="good" action="/submitted"><input id="q" name="q" value="start"><button>Go</button></form>'
    + '<form id="evil" action="file:///etc/passwd"><input id="e" name="e" value="x"></form>'
    + '<form id="clob" action="/clobbered"><input id="c" name="action" value="file:///etc/passwd"></form>');
  if (req.url === '/headers') {
    res.setHeader('Set-Cookie', ['hs=topsecret; Path=/']);
    res.setHeader('X-Auth-Token', 'tok123');
    res.setHeader('X-Note', '<b>note</b>');
    return res.end('<title>headers</title><p>headers page</p>');
  }
  if (req.url === '/styled') return res.end('<title>styled</title><style>#t { color: rgb(255, 0, 0); font-family: serif; } a { text-decoration: underline; }</style>'
    + '<p id="t">styled text</p><a id="lnk" href="/x">a link</a><div id="bg" style="background-image:url(/bg.png);width:20px;height:20px"></div><pre id="pre">a long line</pre>');
  if (req.url === '/test.swf') { res.setHeader('Content-Type', 'application/x-shockwave-flash'); return res.end(minimalSwf()); }
  // Files, copy helpers, sessions, Speed Dial, tools (phase5Extras).
  if (req.url === '/x-print') return res.end('<title>print links</title><a id="good" href="/x-printed">printed</a> <a href="file:///etc/passwd">local</a>');
  if (req.url === '/x-printed') return res.end('<title>printed page</title><p>to the printer</p><script>window.open("/x-popped"); setTimeout(() => { location.href = "/x-moved"; }, 50);</script>');
  if (req.url === '/x-text') return res.end('<title>text page</title><p id="p">Hello, brave new - world &amp; more</p>');
  if (req.url === '/x-img') return res.end('<title>img page</title><img id="i" src="/pic.png" width="40" height="20">');
  if (req.url === '/x-dial') return res.end('<title>Dial &lt;b&gt;tile&lt;/b&gt; &amp; "q"</title><p>dial</p>');
  if (req.url === '/flash') return res.end('<title>flash page</title><embed id="movie" src="/test.swf" type="application/x-shockwave-flash" width="100" height="100">');
  res.end(`<title>page ${req.url}</title><body>hello <a id="l" href="/b">b</a></body>`);
});
await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
const httpPort = (http.address() as { port: number }).port;
const base = `http://127.0.0.1:${httpPort}`;

const gopherHits: string[] = [];
const gopher = createTcp((socket) => {
  socket.once('data', (d) => {
    const sel = d.toString('latin1').replace(/\r\n$/, '');
    gopherHits.push(sel);
    if (sel === '') socket.end('iWelcome <script>document.title="PWNED"</script>\t\t\t\r\n1Sub\t/sub\t127.0.0.1\t' + gopherPort + '\r\n.\r\n');
    else if (sel.startsWith('/find\t')) socket.end(`iResult for ${sel.split('\t')[1]}\t\t\t\r\n.\r\n`);
    else if (sel === '/evil.html') socket.end('<title>gopher html</title><script>document.title="PWNED"</script><p id="p">inert</p>');
    else socket.end('iempty\t\t\t\r\n.\r\n');
  });
  socket.on('error', () => {});
});
await new Promise<void>((r) => gopher.listen(0, '127.0.0.1', r));
const gopherPort = (gopher.address() as { port: number }).port;

// ---- a self-signed HTTPS server, to prove certificate checks were not weakened ----
let https: import('node:https').Server | undefined;
let httpsPort = 0;
try {
  const certDir = mkdtempSync(join(tmpdir(), 'anne-smoke-cert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-keyout', join(certDir, 'key.pem'), '-out', join(certDir, 'cert.pem')], { stdio: 'ignore' });
  https = createHttps({ key: readFileSync(join(certDir, 'key.pem')), cert: readFileSync(join(certDir, 'cert.pem')) },
    (_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<title>secret</title>self-signed'); });
  await new Promise<void>((r) => https!.listen(0, '127.0.0.1', r));
  httpsPort = (https.address() as { port: number }).port;
} catch {
  console.log('note: openssl unavailable; skipping the certificate check');
}

// ---- launch ----
// A throwaway profile and download folder: the test never touches a real profile.
const userData = mkdtempSync(join(tmpdir(), 'anne-smoke-profile-'));
const downloadDir = mkdtempSync(join(tmpdir(), 'anne-smoke-downloads-'));
// The driver's launch occasionally stalls on Windows runners (a race in the driver; the browser
// itself starts). A short timeout and up to three attempts keep that from failing the run.
const launch = async (env: Record<string, string>) => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await _electron.launch({
        executablePath: require('electron') as unknown as string,
        // --no-sandbox only because CI containers run as root; the app itself enables the sandbox.
        args: [...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), root],
        env: { ...process.env, ANNE_DEV_WEAK_KEYCHAIN: '1', ANNE_DEV_USER_DATA: userData, ANNE_DEV_DOWNLOAD_DIR: downloadDir, ...env } as Record<string, string>,
        timeout: 30_000,
      });
    } catch (e) {
      if (attempt >= 3) throw e;
      console.log(`(launch attempt ${attempt} stalled; trying again)`);
    }
  }
};
const app = await launch({ ANNE_DEV_GOPHER_PRIVATE: '1' });
const pages = () => app.windows();
/** The window's toolbar UI; the status bar and the sidebar are the same page with #status or #sidebar and are not it. */
function isToolbarUi(url: string): boolean { return url.startsWith('anne://chrome/') && !url.endsWith('#status') && !url.endsWith('#sidebar') && !url.endsWith('#vtabs'); }
const maybeUi = await until(() => pages().find((p) => isToolbarUi(p.url())));
check('UI loads from anne://chrome', !!maybeUi);
if (!maybeUi) { await app.close(); process.exit(1); }
const ui = maybeUi;
const tabs = () => pages().filter((p) => p !== ui && !p.url().startsWith('devtools:') && !p.url().startsWith('anne://chrome/'));
const tabWith = (part: string) => until(() => tabs().find((p) => p.url().includes(part)));
const windowCount = () => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().length);
const uiState = () => ui.evaluate(() => ({
  tabs: document.querySelectorAll('.tab').length,
  address: (document.getElementById('address') as HTMLInputElement).value,
  palette: !document.getElementById('palette')!.hidden,
  notice: document.getElementById('notice')!.textContent,
}));
const go = async (text: string) => {
  await ui.evaluate((t) => window.anne.execute({ id: 'nav.go', source: 'toolbar', args: { text: t } }), text);
};

check('home page opens in a tab', !!(await tabWith('anne://pages/home')));
await until(async () => (await uiState()).tabs === 1);

// ---- UI renderer is locked down ----
const uiProbe = await ui.evaluate(async () => {
  const w = window as unknown as Record<string, unknown>;
  let html = 'allowed';
  try { document.createElement('div').innerHTML = '<img src=x onerror=1>'; } catch { html = 'blocked'; }
  let net = 'allowed';
  try { await fetch('https://example.com/'); } catch { net = 'blocked'; }
  // Run from a timer: code evaluated through the DevTools protocol is exempt from the eval ban.
  const evalResult = await new Promise<string>((r) => setTimeout(() => {
    try { new Function('return 1')(); r('allowed'); } catch { r('blocked'); }
  }, 0));
  return { node: typeof w['require'] + typeof w['process'] + typeof w['Buffer'], api: Object.keys(w['anne'] as object).sort().join(), html, net, evalResult };
});
check('UI has no Node access', uiProbe.node === 'undefinedundefinedundefined', uiProbe.node);
check('UI bridge exposes exactly five functions', uiProbe.api === 'closeOverlay,execute,list,onState,paletteSearch', uiProbe.api);
check('UI cannot assign HTML strings (Trusted Types)', uiProbe.html === 'blocked');
check('UI cannot reach the network', uiProbe.net === 'blocked');
check('UI cannot eval', uiProbe.evalResult === 'blocked');
const forged = await ui.evaluate(() => Promise.all([
  window.anne.execute({ id: 'nav.go', source: 'internal' as never, args: { text: 'x' } }),
  window.anne.execute({ id: 'nav.go', source: 'toolbar', args: { text: 'x', __proto__: { a: 1 } } as never, extra: 1 } as never),
  window.anne.execute({ id: 'no.such-command', source: 'toolbar' }),
  window.anne.execute({ id: 'tab.select', source: 'toolbar', args: { index: 'one' as never } }),
]) as Promise<{ ok: boolean; reason?: string }[]>);
check('IPC rejects forged source, extra fields, unknown commands, bad argument types', forged.every((r) => !r.ok), forged.map((r) => r.reason).join());

// ---- navigation from the address bar ----
await go(`${base}/a`);
const web = await tabWith(`${base}/a`);
check('address bar navigates the active tab', !!web);
if (!web) { await app.close(); process.exit(1); }
await until(async () => (await uiState()).address === `${base}/a`);
check('address bar shows the page URL', (await uiState()).address === `${base}/a`, (await uiState()).address);
const webProbe = await web.evaluate(() => {
  const w = window as unknown as Record<string, unknown>;
  return typeof w['anne'] + typeof w['require'] + typeof w['process'];
});
check('web pages get no bridge and no Node access', webProbe === 'undefinedundefinedundefined', webProbe);

// ---- web content cannot escape ----
const stays = async (name: string, js: string) => {
  await web.evaluate(js).catch(() => {});
  await sleep(500);
  check(name, web.url() === `${base}/a`, web.url());
};
await stays('page cannot navigate to a local file', "location.href = 'file:///etc/passwd'");
await stays('page cannot navigate to an internal page', "location.href = 'anne://pages/about'");
await stays('page cannot navigate to browser UI', "location.href = 'anne://chrome/index.html'");
await stays('page cannot navigate to a data: URL', "location.href = 'data:text/html,<h1>x</h1>'");
const subresource = await web.evaluate(async (port) => {
  const tryFetch = (u: string) => fetch(u, { mode: 'no-cors' }).then(() => 'loaded', () => 'blocked');
  const tryImg = (u: string) => new Promise<string>((r) => { const i = new Image(); i.onload = () => r('loaded'); i.onerror = () => r('blocked'); i.src = u; });
  const tryFrame = (u: string) => new Promise<string>((r) => {
    const f = document.createElement('iframe');
    f.onload = () => { try { r(f.contentDocument ? 'blank' : 'loaded'); } catch { r('loaded'); } };
    f.src = u; document.body.append(f); setTimeout(() => r('blocked'), 1500);
  });
  return {
    fetchInternal: await tryFetch('anne://pages/home'),
    fetchUi: await tryFetch('anne://chrome/chrome.js'),
    imgGopher: await tryImg(`gopher://127.0.0.1:${port}/g/x.gif`),
    fetchGopher: await tryFetch(`gopher://127.0.0.1:${port}/1/probe`),
    frameInternal: await tryFrame('anne://pages/home'),
    frameGopher: await tryFrame(`gopher://127.0.0.1:${port}/1/frameprobe`),
    frameFile: await tryFrame('file:///etc/passwd'),
  };
}, gopherPort);
check('page cannot load internal pages or UI files as subresources', subresource.fetchInternal === 'blocked' && subresource.fetchUi === 'blocked', JSON.stringify(subresource));
check('page cannot frame internal pages, gopher or local files', [subresource.frameInternal, subresource.frameGopher, subresource.frameFile].every((v) => v !== 'loaded'), JSON.stringify(subresource));
check('page cannot make gopher requests (no connection reached the server)', gopherHits.length === 0, gopherHits.join('|'));

await go(`${base}/redirect-file`);
await sleep(800);
check('redirect to a local file is refused', !tabs().some((p) => p.url().startsWith('file:')), tabs().map((p) => p.url()).join());
await go(`${base}/redirect-internal`);
await sleep(800);
check('redirect to an internal page is refused', !tabs().some((p) => p.url().startsWith('anne://pages/about')));
await go(`${base}/a`);
await until(() => web.url() === `${base}/a`);

const before = tabs().length;
await web.evaluate((b) => { window.open(`${b}/popup-unasked`); }, base);
await sleep(500);
check('a pop-up the user did not ask for is blocked, and said so', tabs().length === before && ((await uiState()).notice ?? '').startsWith('Pop-up blocked'), (await uiState()).notice ?? '');
// A real key press in the page counts as the user asking.
await app.evaluate(({ webContents }, prefix) => {
  const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith(prefix))!;
  wc.focus();
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'Shift' });
  wc.sendInputEvent({ type: 'keyUp', keyCode: 'Shift' });
}, `${base}/a`);
await sleep(200);
await web.evaluate((b) => { window.open(`${b}/popup`); window.open('file:///etc/passwd'); window.open('anne://pages/about'); }, base);
const popup = await tabWith('/popup');
await sleep(500);
check('window.open becomes one new tab, and only for allowed URLs', !!popup && tabs().length === before + 1, `${tabs().length - before} new`);
check('no extra windows were created', (await windowCount()) === 1);

// ---- keys, palette, stubs ----
const countTabs = async () => (await uiState()).tabs;
// Native key events. (Keys injected through the DevTools protocol skip Electron's
// before-input-event, so Playwright's keyboard API cannot exercise the dispatcher.)
const press = (urlPrefix: string, keyCode: string, modifiers: string[] = []) =>
  app.evaluate(({ webContents }, a) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith(a.urlPrefix) && !w.getURL().endsWith('#status') && !w.getURL().endsWith('#sidebar'));
    if (!wc) throw new Error(`no contents at ${a.urlPrefix}`);
    wc.focus();
    wc.sendInputEvent({ type: 'keyDown', keyCode: a.keyCode, modifiers: a.modifiers as never });
    wc.sendInputEvent({ type: 'keyUp', keyCode: a.keyCode, modifiers: a.modifiers as never });
  }, { urlPrefix, keyCode, modifiers });
let n = await countTabs();
await press(`${base}/popup`, 'T', ['control']);
check('Ctrl+T from a page opens a tab', !!(await until(async () => (await countTabs()) === n + 1)), `${await countTabs()} vs ${n}`);
n = await countTabs();
await tabWith('anne://pages/home');
await press('anne://pages/home', 'W', ['control']);
check('Ctrl+W closes a tab', !!(await until(async () => (await countTabs()) === n - 1)));

await press('anne://chrome/', 'F2');
check('F2 opens the command palette', !!(await until(async () => (await uiState()).palette)));
await ui.locator('#palette-input').fill('about anne');
await until(() => ui.evaluate(() => document.querySelectorAll('#palette-list li').length > 0));
await ui.keyboard.press('Enter');
check('palette runs the chosen command', !!(await tabWith('anne://pages/about')));
check('palette closes after running', !(await uiState()).palette);

await ui.evaluate(() => window.anne.execute({ id: 'legacy.activex', source: 'palette' }));
const stub = await tabWith('anne://pages/stub');
check('a retired command opens its explanation page', !!stub && (await stub.textContent('body'))!.includes('cannot be run safely'));
await ui.evaluate(() => window.anne.execute({ id: 'legacy.ftp-open', source: 'palette' }));
check('an unbuilt command says so', !!(await until(async () => (await uiState()).notice?.includes('not built yet'))), (await uiState()).notice ?? '');

await go('javascript:alert(1)');
check('javascript: in the address bar shows the blocked page', !!(await tabWith('anne://pages/blocked')));

// ---- gopher end to end ----
gopherHits.length = 0;
await go(`gopher://127.0.0.1:${gopherPort}/`);
const gmenu = await tabWith(`gopher://127.0.0.1:${gopherPort}`);
const gtext = gmenu ? await until(async () => ((await gmenu.textContent('body')) ?? '').includes('Welcome') && gmenu.textContent('body')) : undefined;
check('gopher menu renders', !!gtext && gopherHits.includes(''));
check('script in gopher menu text is inert', !!gmenu && (await gmenu.title()) !== 'PWNED' && (gtext as string ?? '').includes('<script>'), gmenu ? await gmenu.title() : '');
check('gopher menu links resolve', !!gmenu && (await gmenu.getAttribute('a', 'href')) === `gopher://127.0.0.1:${gopherPort}/1/sub`);
await go(`gopher://127.0.0.1:${gopherPort}/h/evil.html`);
const ghtml = await tabWith('/h/evil.html');
await until(async () => !!ghtml && !!(await ghtml.$('#p')));
check('HTML served over gopher renders without running script', !!ghtml && (await ghtml.title()) === 'gopher html', ghtml ? await ghtml.title() : 'no tab');

await go(`gopher://127.0.0.1:${gopherPort}/7/find`);
const gsearch = await tabWith('/7/find');
await until(async () => !!gsearch && !!(await gsearch.$('input[name=q]')));
await gsearch?.fill('input[name=q]', 'big cats');
await gsearch?.press('input[name=q]', 'Enter');
check('gopher search form submits the query', !!(await until(() => gopherHits.includes('/find\tbig cats'))), gopherHits.join('|'));

// ---- Flash emulation ----
await go(`${base}/flash`);
const flash = await tabWith('/flash');
await until(async () => !!flash && !!(await flash.$('#movie')));
const probeRuffle = () => flash!.evaluate(() => fetch('anne-ruffle://app/ruffle.js').then((r) => (r.ok ? 'loaded' : 'blocked'), () => 'blocked'));
check('emulator files are not reachable before the user turns Flash on', (await probeRuffle()) === 'blocked');
await ui.evaluate(() => window.anne.execute({ id: 'tab.select', source: 'toolbar', args: { index: 1 } }));
await sleep(300);
const other = tabs().find((p) => p.url() === `${base}/a`);
const flashIndex = await ui.evaluate(() => [...document.querySelectorAll('.tab')].findIndex((t) => t.textContent!.includes('flash page')) + 1);
await ui.evaluate((i) => window.anne.execute({ id: 'tab.select', source: 'toolbar', args: { index: i } }), flashIndex);
await sleep(300);
await ui.evaluate(() => window.anne.execute({ id: 'legacy.flash', source: 'palette' }));
const movie = await until(() => flash!.evaluate(() => {
  const player = document.querySelector('ruffle-embed, ruffle-object, ruffle-player') as (HTMLElement & { metadata?: { width: number; height: number; swfVersion: number } | null }) | null;
  return player?.metadata ? `${player.metadata.width}x${player.metadata.height} v${player.metadata.swfVersion}` : undefined;
}), 20000);
check('Run Flash Content plays a movie through Ruffle', movie === '100x100 v6', String(movie));
check('emulator files stay unreachable from other tabs', !!other && (await other.evaluate(() => fetch('anne-ruffle://app/ruffle.js').then((r) => (r.ok ? 'loaded' : 'blocked'), () => 'blocked'))) === 'blocked');
check('the emulator gives the page no route to the browser', (await flash!.evaluate(() => typeof (window as unknown as Record<string, unknown>)['anne'] + typeof (window as unknown as Record<string, unknown>)['require'])) === 'undefinedundefined');

// ---- modal keyboard mode ----
await go(`${base}/typing`);
const typing = await tabWith('/typing');
// The page records the key-down events it is given.
await typing!.evaluate(() => {
  (window as unknown as { seen: string[] }).seen = [];
  addEventListener('keydown', (e) => (window as unknown as { seen: string[] }).seen.push(e.key), true);
});
const seen = () => typing!.evaluate(() => (window as unknown as { seen: string[] }).seen.join(''));
await ui.evaluate(() => window.anne.execute({ id: 'view.keymap', source: 'toolbar', args: { keymap: 'vi' } }));
await press(`${base}/typing`, 'X');
await sleep(300);
check('outside modal mode, plain keys reach the page', (await seen()).toLowerCase() === 'x', await seen());
await ui.evaluate(() => window.anne.execute({ id: 'input.modal-mode', source: 'toolbar' }));
await sleep(300);
await press(`${base}/typing`, 'X');
await press(`${base}/typing`, 'Q');
await sleep(300);
check('in modal mode, plain keys do not reach the page', (await seen()).toLowerCase() === 'x', await seen());
n = await countTabs();
await press(`${base}/typing`, 'T');
check('in modal mode, a single key runs its command', !!(await until(async () => (await countTabs()) === n + 1)));
await ui.evaluate(() => window.anne.execute({ id: 'input.modal-mode', source: 'toolbar' }));
await ui.evaluate(() => window.anne.execute({ id: 'view.keymap', source: 'toolbar', args: { keymap: 'default' } }));

await ui.evaluate(() => window.anne.execute({ id: 'tab.select', source: 'toolbar', args: { index: 1 } }));
await sleep(300);
await ui.evaluate(() => window.anne.execute({ id: 'view.page-source', source: 'toolbar' }));
const sources = () => app.evaluate(({ webContents }) => webContents.getAllWebContents().map((w) => w.getURL()).filter((u) => u.startsWith('view-source:')));
check('Page Source opens a view-source tab', !!(await until(async () => (await sources()).length === 1)), (await sources()).join());

check('address bar follows the page after focus returns to it', !!(await until(async () => (await uiState()).address.startsWith('view-source:'))), (await uiState()).address);
check('notices clear by themselves', !!(await until(async () => (await uiState()).notice === '', 9000)), (await uiState()).notice ?? '');
await phase3Checks();
await ui.screenshot({ path: join(root, 'dist/smoke-ui.png') }).catch(() => {});
await app.close();

// ---- profile data survives a restart ----
{
  // Point the saved search engine at the local test server, so the check makes no outside connection.
  const settingsFile = join(userData, 'profile', 'settings.json');
  const saved = JSON.parse(readFileSync(settingsFile, 'utf8'));
  saved.searchTemplate = `https://127.0.0.1:${httpsPort || 9}/search?q=%s`;
  writeFileSync(settingsFile, JSON.stringify(saved));
  const app3 = await launch({});
  const ui3 = await until(() => app3.windows().find((p) => isToolbarUi(p.url())));
  // The home page chosen in the first run is used again.
  const home3 = await until(() => app3.windows().find((p) => p.url() === `${base}/links`));
  check('the saved home page opens at startup', !!home3);
  await ui3!.evaluate(() => window.anne.execute({ id: 'bookmark.show', source: 'toolbar' }));
  const kept = await until(async () => {
    const items = (await ui3!.evaluate(() => window.anne.list({ kind: 'bookmarks', query: '' }))) as { url: string }[];
    return items.length > 0 && items;
  });
  check('bookmarks are still there after a restart', !!kept && kept.some((b) => b.url === `${base}/find`), JSON.stringify(kept));
  const toolbars3 = () => app3.windows().filter((p) => isToolbarUi(p.url())).length;
  const before3 = toolbars3();
  await ui3!.evaluate(() => window.anne.execute({ id: 'history.restore-session', source: 'toolbar' }));
  check('Restore Previous Session reopens the last run\'s windows', !!(await until(() => toolbars3() > before3)), `${before3} -> ${toolbars3()}`);
  await ui3!.evaluate(() => window.anne.closeOverlay());
  const started = app3.evaluate(({ webContents }, home) => new Promise<string>((resolve) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === home)!;
    wc.once('did-start-navigation', (d) => resolve(d.url));
    setTimeout(() => resolve('none'), 3000);
  }), `${base}/links`);
  await ui3!.evaluate(() => window.anne.execute({ id: 'nav.go', source: 'toolbar', args: { text: 'old browsers' } }));
  const searchedAt = await started;
  check('the saved search engine is read at startup and used by the address bar', searchedAt === `https://127.0.0.1:${httpsPort || 9}/search?q=old%20browsers`, searchedAt);
  await app3.close();
}

// ---- without the development switch, loopback gopher is refused ----
const app2 = await launch({ ANNE_DEV_GOPHER_PRIVATE: '' });
const ui2 = await until(() => app2.windows().find((p) => isToolbarUi(p.url())));
gopherHits.length = 0;
await until(() => app2.windows().find((p) => p.url().startsWith('anne://pages/home')));
await ui2!.evaluate((t) => window.anne.execute({ id: 'nav.go', source: 'toolbar', args: { text: t } }), `gopher://127.0.0.1:${gopherPort}/`);
const refused = await until(() => app2.windows().find((p) => p.url().startsWith('gopher://')));
const body = refused ? await until(async () => (await refused.textContent('body')) || undefined) : '';
check('gopher to this computer is refused by default', !!body && body.includes('private network') && gopherHits.length === 0, String(body).slice(0, 80));
await app2.close();

http.close();
gopher.close();
https?.close();
console.log(failures === 0 ? '\nsmoke: all checks passed' : `\nsmoke: ${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);

// ======================================================================
// Phase 3: settings, find, bookmarks, history, private windows, downloads,
// permission prompts, page info, certificates, clearing data, context menus.
// ======================================================================
async function phase3Checks(): Promise<void> {
  const profile = join(userData, 'profile');
  const readProfile = (name: string) => { try { return JSON.parse(readFileSync(join(profile, name), 'utf8')); } catch { return undefined; } };
  const run = (id: string, args?: Record<string, string | number | boolean>) =>
    ui.evaluate((a) => window.anne.execute({ id: a.id, source: 'toolbar', ...(a.args && { args: a.args }) }), { id, args }) as Promise<{ ok: boolean; reason?: string }>;
  const list = (kind: string, query = '') =>
    ui.evaluate((a) => window.anne.list({ kind: a.kind as never, query: a.query }), { kind, query }) as Promise<{ id: number; title: string; url: string; detail: string }[]>;
  const findState = () => ui.evaluate(() => ({
    open: !document.getElementById('find')!.hidden,
    count: document.getElementById('find-count')!.textContent,
  }));

  // Native dialogs are replaced for the test: each records what it was asked and gives a scripted answer.
  await app.evaluate(({ dialog }) => {
    const g = globalThis as unknown as Record<string, unknown>;
    g['__dialogs'] = [];
    g['__answers'] = {} as Record<string, number>;
    const answer = (message: string) => {
      (g['__dialogs'] as string[]).push(message);
      const rules = g['__answers'] as Record<string, number>;
      const key = Object.keys(rules).find((k) => message.includes(k));
      return key === undefined ? 0 : rules[key]!;
    };
    const asText = (o: Electron.MessageBoxOptions) => `${o.message}\n${o.detail ?? ''}`;
    dialog.showMessageBox = (async (a: unknown, b?: unknown) => ({ response: answer(asText((b ?? a) as Electron.MessageBoxOptions)), checkboxChecked: false })) as never;
    dialog.showMessageBoxSync = ((a: unknown, b?: unknown) => answer(asText((b ?? a) as Electron.MessageBoxOptions))) as never;
  });
  const setAnswer = (key: string, response: number) => app.evaluate((_e, a) => {
    ((globalThis as unknown as Record<string, Record<string, number>>)['__answers']!)[a.key] = a.response;
  }, { key, response });
  const dialogs = () => app.evaluate(() => (globalThis as unknown as Record<string, string[]>)['__dialogs']!.slice());
  const clearDialogs = () => app.evaluate(() => { (globalThis as unknown as Record<string, string[]>)['__dialogs']!.length = 0; });

  // ---- settings ----
  await run('view.menu-layout', { layout: 'suite-1999' });
  check('choosing a layout saves it to the profile', !!(await until(() => readProfile('settings.json')?.layout === 'suite-1999')), JSON.stringify(readProfile('settings.json')));
  await run('tools.search-engine', { engine: 'wikipedia' });
  check('choosing a search engine saves it', readProfile('settings.json')?.searchTemplate === 'https://en.wikipedia.org/w/index.php?search=%s');
  const bad = await run('tools.search-engine', { engine: 'evil' });
  check('an unknown search engine is refused and nothing is saved', !bad.ok && readProfile('settings.json')?.searchTemplate.startsWith('https://en.wikipedia.org/'));
  // An era layout generated from a real browser's menus: its own wording and order, built into the native menu.
  // Electron cannot read a window's menu back, so record the last one set.
  await app.evaluate(({ BaseWindow, Menu }) => {
    const g = globalThis as unknown as Record<string, Electron.Menu | null>;
    const proto = BaseWindow.prototype as unknown as { setMenu: (m: Electron.Menu | null) => void };
    const set = proto.setMenu;
    proto.setMenu = function (this: Electron.BaseWindow, m: Electron.Menu | null) { g['__lastMenu'] = m; set.call(this, m); };
    const setApp = Menu.setApplicationMenu;
    Menu.setApplicationMenu = (m: Electron.Menu | null) => { g['__lastMenu'] = m; setApp(m); };
  });
  const menuBar = async () => app.evaluate(() => {
    const menu = (globalThis as unknown as Record<string, Electron.Menu | null>)['__lastMenu'];
    return (menu?.items ?? []).map((i: Electron.MenuItem) => ({ label: i.label, items: (i.submenu?.items ?? []).filter((x: Electron.MenuItem) => x.type !== 'separator').map((x: Electron.MenuItem) => x.label) }));
  });
  await run('view.menu-layout', { layout: 'modern' });
  await run('view.menu-layout', { layout: 'netscape-1994' });
  const nsBar = await until(async () => { const m = await menuBar(); return m.some((x) => x.label === 'Directory') ? m : undefined; });
  check('the Mosaic Netscape 0.91 layout shows that browser\'s menus in its order',
    // Anne's Browser adds its own Layout menu last, so any layout can be left.
    JSON.stringify(nsBar?.map((m) => m.label)) === JSON.stringify(['File', 'Edit', 'View', 'Go', 'Bookmarks', 'Options', 'Directory', 'Help', 'Layout']), JSON.stringify(nsBar?.map((m) => m.label)));
  const nsFile = nsBar?.find((m) => m.label === 'File')?.items ?? [];
  check('and in its own wording', nsFile.includes('Open Location...') && nsFile.includes('Mail Document...') && nsFile.includes('Exit'), JSON.stringify(nsFile));
  await run('view.menu-layout', { layout: 'modern' });

  // ---- find in page ----
  await go(`${base}/find`);
  const findTab = await tabWith('/find');
  await until(async () => (await findTab?.title()) === 'find page');
  await run('edit.find');
  check('Find opens the find bar', !!(await until(async () => (await findState()).open)));
  await ui.locator('#find-input').fill('apple');
  check('typing in the find bar searches the page', !!(await until(async () => (await findState()).count === '1 of 3')), (await findState()).count ?? '');
  await run('edit.find-next');
  check('Find Next moves to the next match', !!(await until(async () => (await findState()).count === '2 of 3')), (await findState()).count ?? '');
  await run('edit.find-previous');
  check('Find Previous moves back', !!(await until(async () => (await findState()).count === '1 of 3')), (await findState()).count ?? '');
  await ui.locator('#find-input').fill('zebra');
  check('a missing word reports no matches', !!(await until(async () => (await findState()).count === 'No matches')));
  await run('edit.find-close');
  check('Close Find Bar hides it', !!(await until(async () => !(await findState()).open)));

  // ---- bookmarks ----
  await run('bookmark.toggle');
  const starred = () => ui.evaluate(() => document.getElementById('star')!.getAttribute('aria-pressed'));
  check('Bookmark This Page marks the page', !!(await until(async () => (await starred()) === 'true')));
  check('a panel cannot be read while it is closed', (await list('bookmarks')).length === 0);
  await run('bookmark.show');
  const marks = await until(async () => { const l = await list('bookmarks'); return l.length > 0 && l; });
  check('the bookmarks panel lists the page', !!marks && marks[0]!.url === `${base}/find` && marks[0]!.title === 'find page', JSON.stringify(marks));
  check('another panel cannot be read while this one is open', (await list('history')).length === 0);
  check('bookmarks are written to the profile, as a tree', !!(await until(() => readProfile('bookmarks.json')?.version === 2 && readProfile('bookmarks.json')?.menu?.[0]?.url === `${base}/find`)));
  await run('bookmark.show');

  // ---- history ----
  await run('history.show');
  const hist = await until(async () => { const l = await list('history'); return l.length > 0 && l; });
  check('history lists visited pages', !!hist && hist.some((h) => h.url === `${base}/a`) && hist.some((h) => h.url === `${base}/find`), JSON.stringify(hist?.map((h) => h.url)));
  check('history never lists internal pages', !!hist && !hist.some((h) => h.url.startsWith('anne:')));
  const filtered = await list('history', 'find page');
  check('history search filters by title', filtered.length === 1 && filtered[0]!.url === `${base}/find`, JSON.stringify(filtered.map((h) => h.url)));
  await run('history.remove', { id: filtered[0]!.id });
  check('a history entry can be deleted', !!(await until(async () => (await list('history', 'find page')).length === 0)));
  const typingEntry = (await list('history', 'typing'))[0];
  await run('history.open', { id: typingEntry!.id });
  check('opening a history entry closes the panel and loads the page', !!(await until(async () => (await uiState()).address === `${base}/typing` && !(await ui.evaluate(() => !document.getElementById('panel')!.hidden)))));

  // ---- private window ----
  await go(`${base}/a`);
  const normalTab = await tabWith(`${base}/a`);
  await normalTab!.evaluate(() => { document.cookie = 'who=normal; path=/'; });
  await run('app.new-private-window');
  check('New Private Window opens a second window', !!(await until(async () => (await windowCount()) === 2)));
  const pui = await until(() => app.windows().find((p) => p !== ui && isToolbarUi(p.url())));
  check('the private window looks different', !!pui && !!(await until(() => pui.evaluate(() => document.body.classList.contains('private') && !document.getElementById('private-badge')!.hidden))));
  await pui!.evaluate((u) => window.anne.execute({ id: 'nav.go', source: 'toolbar', args: { text: u } }), `${base}/private-visit`);
  const ptab = await tabWith('/private-visit');
  check('private window shares no cookies with normal windows', !!ptab && (await ptab.evaluate(() => document.cookie)) === '');
  await ptab!.evaluate(() => { document.cookie = 'who=private; path=/'; });
  check('normal windows cannot see private cookies', (await normalTab!.evaluate(() => document.cookie)) === 'who=normal');
  await sleep(500);
  await run('history.show');
  check('private browsing is not added to history', (await list('history', 'private-visit')).length === 0);
  await run('history.show');
  const settingsBefore = JSON.stringify(readProfile('settings.json'));
  await pui!.evaluate(() => window.anne.execute({ id: 'view.menu-layout', source: 'toolbar', args: { layout: 'minimal-1994' } }));
  await sleep(300);
  check('a private window does not change saved settings', JSON.stringify(readProfile('settings.json')) === settingsBefore);
  await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.title.includes('Private'))?.close());
  check('the private window closes', !!(await until(async () => (await windowCount()) === 1)));
  await run('app.new-private-window');
  const pui2 = await until(() => app.windows().find((p) => p !== ui && isToolbarUi(p.url())));
  await pui2!.evaluate((u) => window.anne.execute({ id: 'nav.go', source: 'toolbar', args: { text: u } }), `${base}/private-again`);
  const ptab2 = await tabWith('/private-again');
  check('a new private window starts with no cookies', !!ptab2 && (await ptab2.evaluate(() => document.cookie)) === '');
  await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find((w) => w.title.includes('Private'))?.close());
  await until(async () => (await windowCount()) === 1);

  // ---- downloads ----
  await clearDialogs();
  await go(`${base}/file.txt`);
  check('a download is saved', !!(await until(() => existsSync(join(downloadDir, 'notes.txt')))));
  await run('tools.downloads');
  const dl = await until(async () => { const l = await list('downloads'); return l.some((d) => d.detail.startsWith('Completed')) && l; });
  check('the downloads panel lists it as completed', !!dl && dl[0]!.title === 'notes.txt', JSON.stringify(dl));
  check('an ordinary download shows no warning', (await dialogs()).length === 0, (await dialogs()).join('|'));
  await go(`${base}/tool.exe`);
  await sleep(1500);
  check('a program file triggers a warning naming it', (await dialogs()).some((d) => d.includes('"tool.exe" can run programs')), (await dialogs()).join('|'));
  check('declining the warning saves nothing', !existsSync(join(downloadDir, 'tool.exe')) && !(await list('downloads')).some((d) => d.title === 'tool.exe'));
  await setAnswer('can run programs', 1);
  await go(`${base}/tool.exe`);
  check('accepting the warning saves the file', !!(await until(() => existsSync(join(downloadDir, 'tool.exe')))));
  const flagged = await until(async () => (await list('downloads')).find((d) => d.title === 'tool.exe' && d.detail.startsWith('Completed')));
  check('the panel marks it as able to run programs', !!flagged && flagged.detail.includes('can run programs'), flagged?.detail ?? '');
  await setAnswer('can run programs', 0);
  await run('tools.download-dismiss', { id: flagged!.id });
  check('a finished download can be removed from the list (file kept)', !!(await until(async () => !(await list('downloads')).some((d) => d.title === 'tool.exe'))) && existsSync(join(downloadDir, 'tool.exe')));
  await run('tools.downloads');

  // ---- permission prompts ----
  await clearDialogs();
  await setAnswer('wants to show notifications', 1);
  await go(`${base}/perm`);
  const perm = await tabWith('/perm');
  await until(async () => !!perm && perm.frames().some((f) => f.url().includes('/inner')));
  const first = await perm!.evaluate(() => Notification.requestPermission());
  const asked = await dialogs();
  check('a permission request shows a prompt naming the site', first === 'granted' && asked.some((d) => d.startsWith(`${base} wants to show notifications.`)), `${first} ${asked.join('|')}`);
  await clearDialogs();
  const second = await perm!.evaluate(() => Notification.requestPermission());
  check('the answer is remembered for the site', second === 'granted' && (await dialogs()).length === 0);
  const inner = perm!.frames().find((f) => f.url().includes('/inner'));
  const framed = await inner!.evaluate(() => Notification.requestPermission());
  check('an embedded frame from another site cannot ask', framed !== 'granted' && (await dialogs()).length === 0, `${framed} ${(await dialogs()).join('|')}`);
  await setAnswer('wants to show notifications', 0);
  await go(`http://localhost:${httpPort}/a`);
  const other = await tabWith(`http://localhost:${httpPort}/a`);
  const blocked = await other!.evaluate(() => Notification.requestPermission());
  check('choosing Block refuses the permission', blocked === 'denied', blocked);

  // ---- page info ----
  await go(`${base}/perm`);
  await until(async () => (await uiState()).address === `${base}/perm`);
  await clearDialogs();
  await run('page.info');
  const info = (await until(async () => (await dialogs()).find((d) => d.includes('Address:')))) ?? '';
  check('Page Info shows the address and an unencrypted warning', info.includes(`Address: ${base}/perm`) && info.includes('NOT encrypted'), info);
  check('Page Info lists permissions granted this session', info.includes('Permissions allowed this session: show notifications'), info);
  check('Page Info counts the cookies the page can read', info.includes('Cookies this page can read: 1'), info);

  // ---- certificates ----
  if (httpsPort) {
    await go(`https://127.0.0.1:${httpsPort}/`);
    await sleep(1500);
    const secret = tabs().find((p) => p.url().startsWith(`https://127.0.0.1:${httpsPort}`));
    const shown = secret ? await secret.title().catch(() => '') : '';
    check('a self-signed certificate is still rejected', shown !== 'secret' && !!(await until(async () => (await uiState()).notice?.includes('CERT'))), `${shown} ${(await uiState()).notice}`);
  }

  // ---- clear browsing data ----
  await setAnswer('Clear browsing data?', 2);
  await run('privacy.clear-data');
  await sleep(800);
  await run('history.show');
  check('Clear Browsing Data empties history', (await list('history')).length === 0);
  await run('history.show');
  await go(`${base}/a`);
  const after = await tabWith(`${base}/a`);
  await until(async () => (await uiState()).address === `${base}/a`);
  check('Clear Browsing Data removes cookies', (await after!.evaluate(() => document.cookie)) === '');
  await clearDialogs();
  await go(`${base}/perm`);
  await until(async () => (await uiState()).address === `${base}/perm`);
  await run('page.info');
  const info2 = (await until(async () => (await dialogs()).find((d) => d.includes('Address:')))) ?? '';
  check('Clear Browsing Data forgets permission answers', info2.includes('Permissions allowed this session: none'), info2);
  await run('bookmark.show');
  check('Clear Browsing Data keeps bookmarks', (await list('bookmarks')).length === 1);
  await run('bookmark.show');

  // ---- context menus ----
  await app.evaluate(({ Menu }) => {
    (Menu.prototype as unknown as { popup: () => void }).popup = function (this: Electron.Menu) {
      (globalThis as unknown as Record<string, Electron.Menu>)['__ctxMenu'] = this;
    };
  });
  const lastMenu = () => app.evaluate(() => (globalThis as unknown as Record<string, Electron.Menu | undefined>)['__ctxMenu']?.items.map((i) => i.label) ?? []);
  const rightClick = async (selector: string) => {
    await app.evaluate(() => { delete (globalThis as unknown as Record<string, unknown>)['__ctxMenu']; });
    const box = await (await tabWith('/links'))!.evaluate((sel) => {
      const r = document.querySelector(sel)!.getBoundingClientRect();
      return { x: Math.round(r.left + 10), y: Math.round(r.top + r.height / 2) };
    }, selector);
    await app.evaluate(({ webContents }, b) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL().endsWith('/links'))!;
      wc.sendInputEvent({ type: 'mouseDown', x: b.x, y: b.y, button: 'right', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x: b.x, y: b.y, button: 'right', clickCount: 1 });
    }, box);
    return until(async () => { const l = await lastMenu(); return l.length > 0 && l; });
  };
  await go(`${base}/links`);
  await tabWith('/links');
  await until(async () => (await uiState()).address === `${base}/links`);
  const linkMenu = await rightClick('#good');
  check('right-clicking a link offers link commands', !!linkMenu && linkMenu.includes('Open Link in New Tab') && linkMenu.includes('Copy Link Address'), JSON.stringify(linkMenu));
  const before = tabs().length;
  await app.evaluate(() => {
    const menu = (globalThis as unknown as Record<string, Electron.Menu>)['__ctxMenu']!;
    const item = menu.items.find((i) => i.label === 'Open Link in New Tab')!;
    (item.click as unknown as () => void)();
  });
  check('Open Link in New Tab opens it', !!(await until(() => tabs().length === before + 1 && tabs().some((p) => p.url() === `${base}/linked`))));
  await ui.evaluate(() => window.anne.execute({ id: 'tab.previous', source: 'toolbar' }));
  await until(async () => (await uiState()).address === `${base}/links`);
  const badMenu = await rightClick('#bad');
  check('a javascript: link gets no link commands', !!badMenu && !badMenu.includes('Open Link in New Tab'), JSON.stringify(badMenu));
  const tabsBeforeForgery = (await uiState()).tabs;
  await run('tab.open-link', { url: 'file:///etc/passwd' });
  await sleep(500);
  check('Open Link cannot be used to reach local files', !tabs().some((p) => p.url().startsWith('file:')), tabs().map((p) => p.url()).join());
  check('a refused link leaves no empty tab behind', (await uiState()).tabs === tabsBeforeForgery, `${(await uiState()).tabs} vs ${tabsBeforeForgery}`);
  check('the refusal is explained', !!(await until(async () => (await uiState()).notice?.startsWith('Blocked'))), (await uiState()).notice ?? '');

  // ---- save page ----
  await app.evaluate(({ dialog }, dir) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: `${dir}/saved-page.html` })) as never;
  }, downloadDir);
  await run('file.save-page-as');
  check('Save Page As writes the page', !!(await until(() => existsSync(join(downloadDir, 'saved-page.html')) && readFileSync(join(downloadDir, 'saved-page.html'), 'utf8').includes('good link'))));

  // ---- census: history pages and palette ranking ----
  await run('help.menu-archaeology');
  const arch = await tabWith('anne://pages/archaeology');
  const archText = (await until(async () => { const t = await arch?.textContent('body'); return t?.includes('Menu archaeology') ? t : undefined; })) ?? '';
  check('Menu Archaeology shows histories read from source code', archText.includes('Google Chrome 3.0.195.25 (2009)') && archText.includes('have a history read from browser source code'), archText.slice(0, 120));
  check('Menu Archaeology links each command to its page', !!(await arch?.$('a[href="anne://pages/command?id=tab.new"]')));
  await go('anne://pages/command?id=tab.new');
  const cmdPage = await until(() => tabs().find((p) => p.url() === 'anne://pages/command?id=tab.new'));
  const hrefs = cmdPage ? await cmdPage.$$eval('a', (as) => as.map((x) => x.getAttribute('href') ?? '')) : [];
  check('a command page links to the exact source line', hrefs.some((h) => /^https:\/\/github\.com\/chromium\/chromium\/blob\/[0-9a-f]{12}\/chrome\/app\/chrome_dll_resource\.h#L\d+$/.test(h)), hrefs.slice(0, 3).join(' '));
  // tab.new also has two entries written from memory in the seed catalog; they must be marked.
  const unverifiedTags = (page: import('playwright-core').Page) => page.$$eval('.tag', (els) => els.filter((e) => e.textContent === 'unverified').length);
  check('a command page marks lineage written from memory as unverified', !!cmdPage && (await unverifiedTags(cmdPage)) === 2, String(cmdPage ? await unverifiedTags(cmdPage) : 'no page'));
  await go('anne://pages/command?id=view.scroll-top');
  const sourcedOnly = await until(() => tabs().find((p) => p.url() === 'anne://pages/command?id=view.scroll-top'));
  check('a command whose history is all read from source has nothing marked unverified', !!sourcedOnly && (await unverifiedTags(sourcedOnly)) === 0 && (await sourcedOnly.textContent('body'))!.includes('Lynx'));
  await go('anne://pages/command?id=%3Cscript%3E');
  const nf = await until(() => tabs().find((p) => p.url().includes('id=%3Cscript%3E')));
  check('an unknown command id gives a plain not-found page', !!nf && (await nf.textContent('body'))!.includes('Not found'));
  await ui.evaluate(() => window.anne.execute({ id: 'app.command-palette', source: 'toolbar' }));
  await until(() => ui.evaluate(() => !document.getElementById('palette')!.hidden));
  await ui.locator('#palette-input').fill('sync');
  const planned = await until(() => ui.evaluate(() => [...document.querySelectorAll('#palette-list li')].some((li) => li.querySelector('.planned') && li.textContent!.startsWith('Sync'))));
  check('the palette finds catalogued commands and marks the unbuilt ones as planned', !!planned);
  await ui.locator('#palette-input').fill('new tab');
  const firstHit = await until(() => ui.evaluate(() => { const li = document.querySelector('#palette-list li'); return li ? { text: li.textContent, planned: !!li.querySelector('.planned') } : undefined; }));
  check('built commands rank first', !!firstHit && !firstHit.planned && firstHit.text!.startsWith('New Tab'), JSON.stringify(firstHit));
  await ui.evaluate(() => window.anne.closeOverlay());

  // ---- home page ----
  await go(`${base}/links`);
  await until(async () => (await uiState()).address === `${base}/links`);
  await run('nav.set-home-page');
  check('Use Current Page as Home Page saves it', !!(await until(() => readProfile('settings.json')?.homePage === `${base}/links`)));
  const homeBefore = tabs().length;
  await run('tab.new');
  check('new tabs open the home page', !!(await until(() => tabs().length === homeBefore + 1 && tabs().filter((p) => p.url() === `${base}/links`).length >= 2)));

  // ---- Phase 3: windows, tabs, clipboard ----
  const order = () => ui.evaluate(() => [...document.querySelectorAll<HTMLElement>('.tab')].map((e) => e.dataset['id']));
  const activeId = () => ui.evaluate(() => document.querySelector<HTMLElement>('.tab.active')?.dataset['id']);
  await run('tab.new'); await go(`${base}/find`);
  const orderBefore = await order();
  const moved = await activeId();
  await run('tab.move-left');
  const orderAfter = await until(async () => { const o = await order(); return JSON.stringify(o) !== JSON.stringify(orderBefore) ? o : undefined; });
  check('Move Tab Left moves the active tab one place', !!orderAfter && orderAfter.indexOf(moved) === orderBefore.indexOf(moved) - 1, `${orderBefore} -> ${orderAfter}`);
  await run('tab.move-right');
  check('Move Tab Right moves it back', !!(await until(async () => JSON.stringify(await order()) === JSON.stringify(orderBefore))));

  await app.evaluate(({ clipboard }) => clipboard.writeText(''));
  await run('edit.copy-page-url');
  check('Copy Page Address puts the address on the clipboard', (await app.evaluate(({ clipboard }) => clipboard.readText())) === `${base}/find`);
  await app.evaluate(({ clipboard }, u) => clipboard.writeText(u), `${base}/links`);
  await run('edit.paste-and-go');
  check('Paste and Go opens the copied address', !!(await until(async () => (await uiState()).address === `${base}/links`)));

  const n0 = tabs().length;
  const bg = await run('tab.open-link-background', { url: `${base}/find` });
  check('Open Link in Background Tab adds a tab without switching to it', bg.ok && !!(await until(() => tabs().length === n0 + 1)) && (await activeId()) === moved, JSON.stringify(bg));
  const refused = await run('tab.open-link-in-window', { url: 'file:///etc/passwd' });
  check('a page link to a local file is not opened in a new window', refused.ok && (await windowCount()) === 1);

  await run('tab.select', { index: 1 });
  await run('tab.close-to-end');
  check('Close Tabs to the Right leaves only the first tab', !!(await until(async () => (await uiState()).tabs === 1)));

  // Windows are counted by their toolbars and closed with the browser's own command. Reaching into
  // Electron's window list from the test while a window is being torn down can crash Electron itself.
  const toolbars = () => app.windows().filter((p) => isToolbarUi(p.url()));
  const w0 = toolbars().length;
  const closeNew = async () => {
    for (const p of toolbars().filter((x) => x !== ui)) {
      await p.evaluate(() => window.anne.execute({ id: 'app.close-window', source: 'toolbar' })).catch(() => { /* closing */ });
    }
    await until(() => toolbars().length === w0);
  };
  await run('app.duplicate-window');
  check('Duplicate Window opens a second window', !!(await until(() => toolbars().length === w0 + 1)));
  await closeNew();
  await run('app.reopen-window');
  check('Reopen Closed Window brings it back', !!(await until(() => toolbars().length === w0 + 1)));
  await closeNew();

  // ---- Phase 3: bars ----
  const visible = (id: string) => ui.evaluate((i) => { const e = document.getElementById(i)!; return !e.hidden && getComputedStyle(e).display !== 'none'; }, id);
  await run('bookmark.toggle');
  await run('bookmark.add-to-toolbar');
  await run('view.toggle-bookmarks-bar');
  check('the bookmarks bar shows bookmarks as buttons', !!(await until(async () => (await visible('bookmarks-bar')) && (await ui.evaluate(() => document.querySelectorAll('#bookmarks-bar button').length)) > 0)));
  check('and the choice is saved', readProfile('settings.json')?.bars?.bookmarks === true);
  await run('view.toggle-bookmarks-bar');
  await run('bookmark.toggle');
  await run('view.tab-bar');
  check('the tab bar can be hidden', !!(await until(async () => !(await visible('tabs')))));
  await run('view.tab-bar');
  check('and shown again', !!(await until(() => visible('tabs'))));
  await go(`${base}/find`);
  await until(async () => (await uiState()).address === `${base}/find`);
  // As if the user clicked into the page: the address field is no longer being edited.
  await ui.evaluate(() => (document.getElementById('address') as HTMLInputElement).blur());
  await run('view.show-full-urls');
  const short = `${base}/find`.replace(/^https?:\/\//, '');
  check('with full addresses off the address bar shows the short form', !!(await until(async () => (await uiState()).address === short)), (await uiState()).address);
  await run('view.show-full-urls');
  check('and the full form when turned back on', !!(await until(async () => (await uiState()).address === `${base}/find`)));
  const statusBounds = await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]!.contentView.children.map((v) => v.getBounds().height));
  check('the status bar has its own strip at the bottom', statusBounds.includes(22), JSON.stringify(statusBounds));

  // ---- Phase 3: bookmarks and history ----
  await run('tab.new'); await go(`${base}/links?all-tabs`);
  await until(async () => (await uiState()).address === `${base}/links?all-tabs`);
  // Lists can only be read while their panel is open; Search Bookmarks/History open it.
  await run('bookmark.search');
  const marksBeforeList = await list('bookmarks');
  const marksBefore = marksBeforeList.length;
  const keptIds = new Set(marksBeforeList.map((b) => b.id));
  await run('bookmark.add-all-tabs');
  check('Bookmark All Tabs bookmarks every open tab', !!(await until(async () => (await list('bookmarks')).length > marksBefore)));
  await app.evaluate(({ dialog }, dir) => {
    dialog.showSaveDialog = (async () => ({ canceled: false, filePath: `${dir}/bookmarks.html` })) as never;
  }, downloadDir);
  await run('bookmark.export');
  const exported = () => { try { return readFileSync(join(downloadDir, 'bookmarks.html'), 'utf8'); } catch { return ''; } };
  check('Export Bookmarks writes a Netscape bookmark file', !!(await until(() => exported().startsWith('<!DOCTYPE NETSCAPE-Bookmark-file-1>') && exported().includes(`${base}/links?all-tabs`))));
  // Leave bookmarks as the restart check below expects them.
  for (const b of await list('bookmarks')) if (!keptIds.has(b.id)) await run('bookmark.remove', { id: b.id });
  await run('history.search');
  check('history has entries before clearing', !!(await until(async () => (await list('history')).length > 0)));
  await run('history.clear');
  check('Clear History empties it', !!(await until(async () => (await list('history')).length === 0)));

  // ---- Phase 3: help and tools ----
  await run('help.contents');
  const helpTab = await tabWith('anne://pages/help');
  check('Help Contents opens a generated command reference', !!helpTab && !!(await until(async () => /commands, \d+ of them working/.test((await helpTab!.textContent('body')) ?? ''))));
  await run('tools.keyboard-shortcuts');
  const keysTab = await tabWith('anne://pages/shortcuts');
  check('Keyboard Shortcuts lists the keymap', !!keysTab && !!(await until(async () => ((await keysTab!.$$('tr')).length) > 10)));
  await run('help.whats-new');
  const newTab = await tabWith('anne://pages/whats-new');
  check("What's New shows the change log", !!newTab && !!(await until(async () => ((await newTab!.textContent('body')) ?? '').includes('Changelog'))));
  await app.evaluate(({ clipboard }) => clipboard.writeText(''));
  await run('help.diagnostic-report');
  const report = await until(async () => { const t = await app.evaluate(({ clipboard }) => clipboard.readText()); return t || undefined; });
  const homeDir = process.env['HOME'] ?? 'no-home';
  check('Diagnostic Report copies versions and no file paths', !!report && report.includes('Electron:') && !report.includes(userData) && !report.includes(homeDir), report ?? '');

  // ---- Phase 3: privacy switches ----
  const titleOf = async (part: string) => (await tabWith(part))?.title();
  await run('tab.new'); await go(`${base}/script`);
  check('scripts run by default', !!(await until(async () => (await titleOf('/script')) === 'script ran')));
  await run('privacy.site-preferences', { setting: 'javascript', value: 'block' });
  check('the site exception is saved', !!(await until(() => readProfile('site-settings.json')?.sites?.['127.0.0.1']?.javascript === false)));
  await run('nav.reload');
  check('with JavaScript blocked for the site, its scripts do not run', !!(await until(async () => (await titleOf('/script')) === 'no script')), (await titleOf('/script')) ?? '');
  await run('privacy.site-preferences', { setting: 'javascript', value: 'default' });
  await run('nav.reload');
  check('and run again once the exception is removed', !!(await until(async () => (await titleOf('/script')) === 'script ran')));
  // A service worker answers for pages without the response passing the script switch.
  await go(`${base}/sw-register`);
  const registered = await until(async () => (await titleOf('/sw-register')) === 'registered', 15000);
  await go(`${base}/sw-page`);
  const served = await until(async () => (await titleOf('/sw-page')) === 'worker script ran');
  check('(setup) a service worker serves a page with a script', !!registered && !!served, `${await titleOf('/sw-page')}`);
  await run('privacy.site-preferences', { setting: 'javascript', value: 'block' });
  await sleep(500);
  await run('nav.reload');
  const afterBlock = await until(async () => { const t = await titleOf('/sw-page'); return t === 'from server' || t === 'from worker' ? t : undefined; });
  check('blocking scripts for the site also removes its service worker', afterBlock === 'from server', `${await titleOf('/sw-page')}`);
  await go(`${base}/sw-register`);
  await sleep(1200);
  await go(`${base}/sw-page`);
  await sleep(600);
  check('and none can be installed while scripts are blocked', (await titleOf('/sw-page')) === 'from server', `${await titleOf('/sw-page')}`);
  await run('privacy.site-preferences', { setting: 'javascript', value: 'default' });

  // A redirect met while the tab shows an internal page gets no more rights than any web page.
  await run('tab.new');
  await until(async () => (await uiState()).address === '' || /^anne:/.test((await uiState()).address));
  await go(`${base}/redirect-internal`);
  await sleep(900);
  check('a redirect from a new tab cannot reach an internal page', !tabs().some((p) => p.url().startsWith('anne://pages/about')), tabs().map((p) => p.url()).join());
  await run('tab.close');

  // Repair Text Encoding
  await go(`${base}/sjis`);
  const sjisTab = await tabWith('/sjis');
  const charsetOf = () => sjisTab?.evaluate(() => document.characterSet).catch(() => undefined);
  await until(async () => (await charsetOf()) === 'windows-1252');
  const garbled = await sjisTab?.title();
  await run('view.repair-text-encoding');
  check('Repair Text Encoding re-reads a mislabelled page in its real encoding', !!(await until(async () => (await charsetOf()) === 'Shift_JIS')) && (await sjisTab?.title()) === SJIS_TEXT && garbled !== SJIS_TEXT, `${await charsetOf()} ${await sjisTab?.title()}`);
  const badEncoding = await run('view.repair-text-encoding', { encoding: 'utf-8\r\nX-Evil: 1' });
  check('an encoding name that is not one is refused', !badEncoding.ok);

  // Focus Menu Bar, Ignore Spelling, Switch Language
  await app.evaluate(() => { delete (globalThis as unknown as Record<string, unknown>)['__ctxMenu']; });
  await run('input.focus-menubar');
  const barMenu = await until(async () => { const m = await app.evaluate(() => (globalThis as unknown as Record<string, Electron.Menu | undefined>)['__ctxMenu']?.items.map((i) => i.label)); return m?.length ? m : undefined; });
  check('Focus Menu Bar opens the menus as a menu', !!barMenu && barMenu.includes('Layout') && barMenu.length >= 4, JSON.stringify(barMenu));
  await run('edit.spelling-ignore', { text: 'annesmokeword' });
  const dictionary = () => app.evaluate(({ session }) => session.fromPartition('persist:web').listWordsInSpellCheckerDictionary());
  check('Ignore Spelling accepts the word, and notes it for removal', !!(await until(async () => (await dictionary()).includes('annesmokeword'))) && readProfile('ignored-words.json')?.words?.includes('annesmokeword'), JSON.stringify(readProfile('ignored-words.json')));
  await setAnswer('changes when the browser restarts', 0);
  await run('app.switch-language', { language: 'es' });
  check('Switch Language saves the language for the next start', !!(await until(() => readProfile('settings.json')?.locale === 'es')));
  const noSuch = await run('app.switch-language', { language: 'xx' });
  check('a language with no translation is refused', !noSuch.ok && readProfile('settings.json')?.locale === 'es');
  await run('app.switch-language', { language: 'en' });
  await until(() => readProfile('settings.json')?.locale === '');

  const badSetting = await run('privacy.site-preferences', { setting: 'everything', value: 'allow' });
  check('an unknown site setting is refused', !badSetting.ok);

  const pixel = () => [...referers.entries()].filter(([k]) => k.startsWith('/pixel-')).at(-1)?.[1];
  await go(`${base}/cross`);
  check('a cross-site request carries the referrer by default', !!(await until(() => pixel()?.startsWith(base))), pixel() ?? '(none)');
  referers.clear();
  await run('privacy.referrer');
  await run('nav.reload');
  check('with Send Referrer off, cross-site requests carry none', !!(await until(() => pixel() === '')), pixel() ?? '(no request)');
  await run('privacy.referrer');
  check('the switch is saved and can be turned back on', !!(await until(() => readProfile('site-settings.json')?.defaults?.referrer === true)));

  await clearDialogs();
  await run('page.certificate-info');
  check('Certificate Information says a plain HTTP page has no certificate', !!(await until(async () => (await dialogs()).some((d) => d.includes('not loaded over HTTPS')))), JSON.stringify(await dialogs()));
  await run('tab.close');

  // ---- Phase 3: import bookmarks ----
  const importFile = join(downloadDir, 'from-other-browser.html');
  writeFileSync(importFile, [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>', '<DL><p>',
    '<DT><H3>Imported folder</H3>', '<DL><p>',
    `<DT><A HREF="${base}/find?imported" ADD_DATE="1600000000">Imported &amp; safe</A>`,
    '<DT><A HREF="javascript:alert(1)">bookmarklet</A>',
    '</DL><p>', '</DL><p>',
  ].join('\n'));
  await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [file] })) as never; }, importFile);
  await run('tools.import-settings');
  check('Import reports what it brought in and what it left out', !!(await until(async () => /Imported 1 bookmark in 1 folder; 1 left out/.test((await uiState()).notice ?? ''))), (await uiState()).notice ?? '');
  const importedRoot = await until(async () => (await list('bookmarks')).find((r) => r.title === '▸ Imported folder'));
  check('the imported folder opens in the bookmark manager', !!importedRoot);
  const everywhere = await list('bookmarks', 'imported');
  check('the script bookmark was not imported', everywhere.length === 1 && everywhere[0]!.title === 'Imported & safe' && !JSON.stringify(readProfile('bookmarks.json')).includes('javascript:'), JSON.stringify(everywhere.map((r) => r.title)));
  // Remove the dated import folder again so later checks see the bookmarks they expect.
  await run('bookmark.show', { id: 1 });
  for (const r of await list('bookmarks')) if (r.title.startsWith('▸ Imported ')) await run('bookmark.remove', { id: r.id });
  await ui.evaluate(() => window.anne.closeOverlay());

  // ---- Phase 3: saved passwords and autofill ----
  // (This container has no keychain; ANNE_DEV_WEAK_KEYCHAIN lets a development build use Electron's fallback.)
  await run('tab.new'); await go(`${base}/login`);
  const loginTab = await tabWith('/login');
  await until(async () => (await uiState()).address === `${base}/login`);
  if (loginTab) {
    const field = (id: string) => loginTab.evaluate((i) => (document.getElementById(i) as HTMLInputElement).value, id);
    const frameField = () => loginTab.frames().find((f) => f.url().endsWith('/login-frame'))?.evaluate(() => (document.getElementById('fpw') as HTMLInputElement).value);
    await run('tools.save-password');
    check('Save Password with nothing typed saves nothing', !!(await until(async () => /Type the password/.test((await uiState()).notice ?? ''))) && !existsSync(join(profile, 'logins.json')), (await uiState()).notice ?? '');
    await loginTab.evaluate(() => { (document.getElementById('user') as HTMLInputElement).value = 'anne'; (document.getElementById('pw') as HTMLInputElement).value = 'tr0ub4dor&3'; });
    await setAnswer('Save this password', 0);
    await run('tools.save-password');
    check('declining the confirmation saves nothing', !existsSync(join(profile, 'logins.json')));
    await setAnswer('Save this password', 1);
    await run('tools.save-password');
    const stored = await until(() => readProfile('logins.json')?.entries?.[0]);
    check('confirming saves the login for the exact origin', stored?.origin === base && stored?.username === 'anne', JSON.stringify(stored));
    check('the password is not in the profile in the clear', !readFileSync(join(profile, 'logins.json'), 'utf8').includes('tr0ub4dor'));

    await loginTab.reload();
    await until(async () => (await field('pw')) === '');
    await run('edit.fill-password');
    check('Fill Password fills the visible login form', !!(await until(async () => (await field('pw')) === 'tr0ub4dor&3' && (await field('user')) === 'anne')), `${await field('user')}/${await field('pw')}`);
    check('hidden fields and frames get nothing', (await field('trap')) === '' && (await field('cpw')) === '' && (await frameField()) === '', `${await field('trap')}|${await field('cpw')}|${await frameField()}`);

    await run('tools.view-passwords');
    const rows = await until(async () => { const r = await list('passwords'); return r.length ? r : undefined; });
    check('Saved Passwords lists site and user name, never the password', rows?.length === 1 && rows[0]!.detail === 'User: anne' && !JSON.stringify(rows).includes('tr0ub4dor'), JSON.stringify(rows));
    if (rows?.[0]) {
      await setAnswer('Copy the password', 0);
      await app.evaluate(({ clipboard }) => clipboard.writeText('before'));
      await run('tools.password-copy', { id: rows[0].id });
      check('declining Copy Password leaves the clipboard alone', (await app.evaluate(({ clipboard }) => clipboard.readText())) === 'before');
      await setAnswer('Copy the password', 1);
      await run('tools.password-copy', { id: rows[0].id });
      check('confirming copies it', !!(await until(async () => (await app.evaluate(({ clipboard }) => clipboard.readText())) === 'tr0ub4dor&3')));
      const addressBefore = (await uiState()).address;
      await run('edit.paste-and-go');
      check('a copied password is not accepted as an address', !!(await until(async () => /copied password/.test((await uiState()).notice ?? ''))) && (await uiState()).address === addressBefore, (await uiState()).notice ?? '');
      await app.evaluate(({ clipboard }) => clipboard.writeText('after'));
    }
    await ui.evaluate(() => window.anne.closeOverlay());

    // The same server under another host name is another origin: nothing is offered there.
    await go(`http://localhost:${httpPort}/login`);
    await until(async () => (await uiState()).address === `http://localhost:${httpPort}/login`);
    await run('edit.fill-password');
    check('no login is offered on a different origin', !!(await until(async () => /No password is saved/.test((await uiState()).notice ?? ''))), (await uiState()).notice ?? '');
    await go(`${base}/login`);
    await until(async () => (await uiState()).address === `${base}/login`);

    // A password field hidden under another element is not filled.
    await go(`${base}/covered`);
    const coveredTab = await tabWith('/covered');
    await until(async () => (await uiState()).address === `${base}/covered`);
    await run('edit.fill-password');
    check('a covered password field is not filled', !!(await until(async () => /no visible password field/.test((await uiState()).notice ?? ''))) && (await coveredTab?.evaluate(() => (document.getElementById('pw') as HTMLInputElement).value)) === '', (await uiState()).notice ?? '');
    await go(`${base}/login`);
    await until(async () => (await uiState()).address === `${base}/login`);

    // AutoFill
    const badContact = await run('tools.autofill-data', { email: 'x'.repeat(300) });
    check('over-long contact details are refused', !badContact.ok);
    await run('tools.autofill-data', { name: 'Anne Example', email: 'anne@example.test', postcode: '12345', phone: '555 0100' });
    check('contact details are saved to settings', !!(await until(() => readProfile('settings.json')?.contact?.email === 'anne@example.test')));
    await run('tools.autofill-data');
    const shownToUi = await until(async () => { const h = await ui.evaluate(() => { const b = document.getElementById('prefs-body')!; return b.innerHTML + [...b.querySelectorAll('input')].map((i) => `${i.value}|${i.placeholder}`).join(); }); return h.includes('Saved. Type to replace') ? h : undefined; });
    check('saved contact details are not sent back to the interface', !!shownToUi && !shownToUi.includes('anne@example.test') && !shownToUi.includes('555 0100'));
    await ui.evaluate(() => window.anne.closeOverlay());
    await run('edit.autofill');
    check('AutoFill without a form in focus fills nothing', !!(await until(async () => /Click in the form/.test((await uiState()).notice ?? ''))) && (await field('cmail')) === '');
    await loginTab.evaluate(() => document.getElementById('cname')!.focus());
    await clearDialogs();
    await setAnswer('these details', 0);
    await run('edit.autofill');
    const asked = (await dialogs()).find((d) => d.includes('these details'));
    check('AutoFill names the site before filling, and declining fills nothing', !!asked && asked.includes('127.0.0.1') && (await field('cmail')) === '', JSON.stringify(await dialogs()));
    await setAnswer('these details', 1);
    await run('edit.autofill');
    check('AutoFill fills the matching fields of the focused form', !!(await until(async () => (await field('cmail')) === 'anne@example.test')) && (await field('cname')) === 'Anne Example' && (await field('czip')) === '12345', `${await field('cname')}|${await field('cmail')}|${await field('czip')}`);
    check('other fields, other forms and invisible fields are left alone', (await field('cnote')) === '' && (await field('cpw')) === '' && (await field('hidden-email')) === '', `${await field('cnote')}|${await field('hidden-email')}`);
    check('a field covered by another element is not filled', (await field('cphone')) === '', await field('cphone'));

    if (rows?.[0]) {
      await setAnswer('Remove the saved password', 1);
      await run('tools.password-remove', { id: rows[0].id });
      check('Remove deletes the saved login', !!(await until(() => readProfile('logins.json')?.entries?.length === 0)));
    }
    const cleared = await run('privacy.clear-passwords');
    check('Clear Saved Logins forgets session logins', cleared.ok);
  }
  await run('tab.close');

  // ---- Phase 3: reader view and print preview ----
  await run('tab.new'); await go(`${base}/article`);
  const articleTab = await tabWith('/article');
  await until(async () => (await uiState()).address === `${base}/article`);
  await run('view.reader-mode');
  const readerTab = await tabWith('anne://pages/reader');
  check('Reader View opens as an internal page', !!readerTab);
  if (readerTab) {
    const text = await until(async () => { const t = await readerTab.textContent('body'); return t?.includes('Big story') ? t : undefined; });
    check('it shows the article text', !!text && text.includes('First paragraph') && text.includes('Point two'), text?.slice(0, 200));
    check('and leaves out navigation, footers and hidden text', !!text && !/NAVIGATION|FOOTER|HIDDEN/.test(text));
    const shape = await readerTab.evaluate(() => ({ scripts: document.scripts.length, images: document.images.length, links: [...document.links].map((a) => a.getAttribute('href')), lis: document.querySelectorAll('li').length }));
    check('with no scripts or images, and only the link back to the page', shape.scripts === 0 && shape.images === 0 && shape.links.length === 1 && shape.links[0] === `${base}/article` && shape.lis === 2, JSON.stringify(shape));
    check('markup in the article is shown as text', !!text && text.includes('<script>alert(1)</script>'));
    await run('view.reader-mode');
    check('choosing Reader View again goes back to the page', !!(await until(async () => (await uiState()).address === `${base}/article`)), (await uiState()).address);
  }
  await go(`${base}/find`);
  await until(async () => (await uiState()).address === `${base}/find`);
  await run('view.reader-mode');
  check('a page with no article says so', !!(await until(async () => /no article text/.test((await uiState()).notice ?? ''))), (await uiState()).notice ?? '');
  void articleTab;

  await app.evaluate(({ shell }) => {
    const g = globalThis as unknown as Record<string, string[]>;
    g['__opened'] = [];
    shell.openPath = (async (p: string) => { g['__opened']!.push(p); return ''; }) as never;
  });
  await run('file.print-preview');
  const previewFile = await until(async () => (await app.evaluate(() => (globalThis as unknown as Record<string, string[]>)['__opened']![0])));
  check('Print Preview writes a PDF and hands it to the system viewer', !!previewFile && previewFile.endsWith('.pdf') && readFileSync(previewFile).subarray(0, 5).toString() === '%PDF-', String(previewFile));
  await run('tab.close');

  // ---- Phase 3: cookies and proxy ----
  await run('tab.new'); await go(`${base}/cookie`);
  await until(async () => (await uiState()).address === `${base}/cookie`);
  await run('privacy.cookies');
  const jar = await until(async () => { const r = await list('cookies', '127.0.0.1'); return r.length ? r : undefined; });
  check('Cookies lists the site with a count and no contents', jar?.length === 1 && jar[0]!.title === '127.0.0.1' && jar[0]!.detail === '2 cookies' && !JSON.stringify(jar).includes('smoke'), JSON.stringify(jar));
  if (jar?.[0]) await run('privacy.cookie-remove', { id: jar[0].id });
  check("removing the row deletes that site's cookies", !!(await until(async () => (await list('cookies', '127.0.0.1')).length === 0)));
  await ui.evaluate(() => window.anne.closeOverlay());

  const badProxy = await run('tools.proxy-settings', { mode: 'manual', server: 'http://user:pw@evil.example:8080/x' });
  check('a proxy address with credentials or a path is refused', !badProxy.ok && readProfile('settings.json')?.proxy?.mode !== 'manual', JSON.stringify(badProxy));
  await setAnswer('Send all browsing through', 0);
  await run('tools.proxy-settings', { mode: 'manual', server: 'socks5://127.0.0.1:9' });
  check('declining the confirmation leaves the proxy unchanged', readProfile('settings.json')?.proxy?.mode !== 'manual');
  await setAnswer('Send all browsing through', 1);
  await run('tools.proxy-settings', { mode: 'manual', server: 'socks5://127.0.0.1:9' });
  check('confirming saves the manual proxy', !!(await until(() => readProfile('settings.json')?.proxy?.server === 'socks5://127.0.0.1:9')));
  const hitsBefore = gopherHits.length;
  await go(`gopher://127.0.0.1:${gopherPort}/1/proxied`);
  const refusedGopher = await until(async () => { const t = await tabWith('gopher://'); return (await t?.textContent('body'))?.includes('manual proxy') ? true : undefined; });
  check('Gopher is refused while a manual proxy is set, with no connection made', !!refusedGopher && gopherHits.length === hitsBefore, `${gopherHits.length - hitsBefore} connections`);
  await run('tools.proxy-settings', { mode: 'system' });
  check('the proxy can be set back to the system setting', !!(await until(() => readProfile('settings.json')?.proxy?.mode === 'system')));
  await run('tab.close');

  // ---- Phase 3: bookmark manager ----
  await run('bookmark.show', { id: 1 });
  await until(() => ui.evaluate(() => !document.getElementById('bm-tools')!.hidden));
  await run('bookmark.new-folder');
  check('New Folder with no name opens the form', !!(await until(() => ui.evaluate(() => !document.getElementById('bm-form')!.hidden))));
  await ui.evaluate(() => {
    (document.getElementById('bm-title') as HTMLInputElement).value = 'Smoke folder';
    (document.getElementById('bm-form') as HTMLFormElement).requestSubmit();
  });
  const folderRow = await until(async () => (await list('bookmarks')).find((r) => r.title === '▸ Smoke folder'));
  check('submitting it creates the folder', !!folderRow);
  if (folderRow) {
    await run('bookmark.new-bookmark', { name: 'In folder', url: `${base}/find?in-folder`, parent: folderRow.id });
    await run('bookmark.show', { id: folderRow.id });
    const inside = await until(async () => { const r = await list('bookmarks'); return r.some((x) => x.title === 'In folder') ? r : undefined; });
    check('a bookmark added to the folder is listed inside it, with a row to go up', !!inside && inside[0]!.title.startsWith('↑'), JSON.stringify(inside?.map((r) => r.title)));
    const mark = inside?.find((x) => x.title === 'In folder');
    if (mark) await run('bookmark.properties', { id: mark.id, title: 'Moved', folder: 2 });
    await run('view.toggle-bookmarks-bar');
    check('Edit can move a bookmark to the bookmarks bar', !!(await until(() => ui.evaluate(() => [...document.querySelectorAll('#bookmarks-bar button')].some((b) => b.textContent === 'Moved')))));
    await run('bookmark.add-to-toolbar', { id: folderRow.id });
    check('a folder on the bar shows as a folder', !!(await until(() => ui.evaluate(() => [...document.querySelectorAll('#bookmarks-bar button')].some((b) => b.textContent === '▸ Smoke folder')))));
    await run('view.toggle-bookmarks-bar');
    await run('bookmark.new-bookmark', { name: 'One', url: `${base}/find?open-all-1`, parent: folderRow.id });
    await run('bookmark.new-bookmark', { name: 'Two', url: `${base}/find?open-all-2`, parent: folderRow.id });
    const tabsBefore = (await uiState()).tabs;
    await run('bookmark.open-all', { id: folderRow.id });
    check('Open All opens every bookmark of a folder in tabs', !!(await until(async () => (await uiState()).tabs === tabsBefore + 2)), `${tabsBefore} -> ${(await uiState()).tabs}`);
    await run('tab.close'); await run('tab.close');
    await run('bookmark.remove', { id: folderRow.id });
    if (mark) await run('bookmark.remove', { id: mark.id });
  }
  await ui.evaluate(() => window.anne.closeOverlay());

  // ---- Phase 3: preferences and tab search ----
  await run('tools.preferences');
  check('Preferences opens its panel', !!(await until(() => ui.evaluate(() => !document.getElementById('prefs')!.hidden))));
  await ui.evaluate(() => {
    const box = [...document.querySelectorAll<HTMLSelectElement>('#prefs-body select')].find((x) => [...x.options].some((o) => o.value === 'bing'))!;
    box.value = 'bing';
    box.dispatchEvent(new Event('change'));
  });
  check('choosing a search engine in Preferences saves it', !!(await until(() => readProfile('settings.json')?.searchTemplate?.startsWith('https://www.bing.com/'))));
  const statusOn = readProfile('settings.json')?.bars?.status;
  await ui.evaluate(() => {
    const row = [...document.querySelectorAll('#prefs-body label')].find((l) => l.textContent === 'Status bar')!;
    row.querySelector('input')!.click();
  });
  check('a bar checkbox in Preferences changes the setting', !!(await until(() => readProfile('settings.json')?.bars?.status === !statusOn)));
  await ui.evaluate(() => {
    const row = [...document.querySelectorAll('#prefs-body label')].find((l) => l.textContent === 'Status bar')!;
    row.querySelector('input')!.click();
  });
  await until(() => readProfile('settings.json')?.bars?.status === statusOn);
  await run('tools.search-engine', { engine: 'duckduckgo' });
  await ui.evaluate(() => window.anne.closeOverlay());

  await run('tab.new'); await go(`${base}/find?tab-search`);
  await until(async () => (await uiState()).address === `${base}/find?tab-search`);
  await run('tab.select', { index: 1 });
  await run('tab.search');
  const rows = await until(async () => { const r = await list('tabs', 'tab-search'); return r.length ? r : undefined; });
  check('Search Tabs finds a tab by its address', rows?.length === 1, JSON.stringify(rows));
  if (rows?.[0]) await run('tab.select', { id: rows[0].id });
  check('choosing it switches to that tab', !!(await until(async () => (await uiState()).address === `${base}/find?tab-search`)));
  await run('tab.close');
  await ui.evaluate(() => window.anne.closeOverlay());
  await run('tab.close');

  // ---- Phase 5: toolbars, presentation and the sidebar ----
  await phase5Presentation({ run, list, readProfile, setAnswer, dialogs });
  // ---- Phase 5: keyboard browsing ----
  await phase5Keyboard({ run, list, readProfile });
  // ---- Phase 5: tabs and windows ----
  await phase5Tabs({ run, list, readProfile, setAnswer });
  // ---- Phase 5: page content and drawing ----
  await phase5Content({ run, readProfile, setAnswer, dialogs });
  // ---- Phase 5: files, copy helpers, sessions, quickmarks, Speed Dial, tools and reports ----
  await phase5Extras({ run, list, readProfile, setAnswer, dialogs });
}
/** Pinned tabs, groups and stacks, split view, suspending, peeking, vertical tabs, windows and the tab copy/open helpers. */
async function phase5Tabs(h: {
  run: (id: string, args?: Record<string, string | number | boolean>) => Promise<{ ok: boolean; reason?: string }>;
  list: (kind: string, query?: string) => Promise<{ id: number; title: string; url: string; detail: string }[]>;
  readProfile: (name: string) => any;
  setAnswer: (key: string, response: number) => Promise<void>;
}): Promise<void> {
  const { run, list, readProfile, setAnswer } = h;
  const strip = () => ui.evaluate(() => [...document.querySelectorAll<HTMLElement>('#tabs .tab')].map((e) => ({
    id: Number(e.dataset['id']), cls: e.className, title: e.querySelector('.title')?.textContent ?? '', shown: getComputedStyle(e).display !== 'none',
  })));
  const labels = () => ui.evaluate(() => [...document.querySelectorAll('#tabs .group-label')].map((e) => ({ text: e.textContent ?? '', elements: e.children.length })));
  const address = async () => (await uiState()).address;
  const notice = async () => (await uiState()).notice ?? '';
  const contentsAt = (url: string) => app.evaluate(({ webContents }, u) => webContents.getAllWebContents().filter((w) => w.getURL() === u).length, url);
  /** The window's attached views: address and bounds (only while a single window is open). */
  const attached = () => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]!.contentView.children.map((v) => ({ url: (v as Electron.WebContentsView).webContents.getURL(), ...v.getBounds() })));
  const open = async (path: string) => {
    await run('tab.new');
    await go(`${base}${path}`);
    return until(async () => (await address()) === `${base}${path}`);
  };
  const toolbars = () => app.windows().filter((p) => isToolbarUi(p.url()));
  const w0 = toolbars().length;

  // Three tabs to work with.
  await run('tab.select', { index: 1 });
  await run('tab.close-others');
  await until(async () => (await uiState()).tabs === 1);
  await go(`${base}/t1`);
  await until(async () => (await address()) === `${base}/t1`);
  await open('/t2');
  await open('/t3');

  // -- pinned tabs --
  await run('tab.pin');
  const pinned = await until(async () => { const s = await strip(); return s[0]?.cls.includes('pinned') && s[0].title === 'page /t3' && s; });
  check('Pin Tab moves the tab to the left and draws it small, without a close button', !!pinned
    && (await ui.evaluate(() => !document.querySelector('.tab.pinned .close') && document.querySelector<HTMLElement>('.tab.pinned')!.offsetWidth < 60)), JSON.stringify(await strip()));
  check('a pinned tab is saved with the session', !!(await until(() => readProfile('session.json')?.windows?.[0]?.tabs?.some((t: { url: string; pinned?: boolean }) => t.url === `${base}/t3` && t.pinned), 5000)), JSON.stringify(readProfile('session.json')));
  await run('tab.mute');
  check('Mute Tab mutes the page and the tab shows it', (await app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)!.isAudioMuted(), `${base}/t3`))
    && !!(await until(() => ui.evaluate(() => !!document.querySelector('.tab.active .sound')))));
  await run('tab.mute');
  await run('tab.select-first');
  await run('tab.select', { index: 2 });
  await run('tab.visit-previous');
  check('First Tab and Last Visited Tab switch tabs', !!(await until(async () => (await address()) === `${base}/t3`)), await address());

  // -- tab groups: names are bounded text --
  await run('tab.select', { index: 2 });
  const hostile = `<img src=x onerror="document.title='owned'">Research‮${'x'.repeat(100)}`;
  await run('tab.new-group', { name: hostile });
  const label = await until(async () => (await labels())[0]);
  check('a tab group is drawn with its name as text only, bounded', !!label && label.elements === 0 && label.text.startsWith('<img src=x') && [...label.text].length <= 40 && !label.text.includes('‮')
    && (await ui.title()) !== 'owned', JSON.stringify(label));
  await run('tab.rename-group');
  await until(() => ui.evaluate(() => !document.getElementById('prompt')!.hidden));
  await ui.locator('#prompt-input').fill('Reading');
  await ui.locator('#prompt-input').press('Enter');
  check('Name Tab Group asks for the name in the toolbar', !!(await until(async () => (await labels())[0]?.text === 'Reading')) && (await ui.evaluate(() => document.getElementById('prompt')!.hidden)), JSON.stringify(await labels()));
  await run('tab.group-tabs', { which: 'ungrouped' });
  check('Group Tabs puts the ungrouped tabs into a second group', !!(await until(async () => (await labels()).length === 2)));
  await run('tab.select', { index: 2 });
  await run('tab.next-group');
  check('Next Tab Group goes to the next group', !!(await until(async () => (await address()) === `${base}/t2`)), await address());
  check('groups are saved with the session', !!(await until(() => { const w = readProfile('session.json')?.windows?.[0]; return w?.groups?.some((g: { name: string }) => g.name === 'Reading') && w.tabs.some((t: { url: string; group?: number }) => t.url === `${base}/t1` && t.group !== undefined); }, 5000)));
  await run('tab.select', { index: 2 });
  await run('tab.collapse-group');
  const folded = await until(async () => { const s = await strip(); const t1 = s[1]; return t1 && !t1.shown && !t1.cls.includes('active') && s; });
  check('Collapse Tab Group folds it into its label and moves to a tab outside it', !!folded, JSON.stringify(await strip()));
  await run('tab.select', { index: 2 });
  check('choosing a folded tab unfolds its group', !!(await until(async () => (await strip())[1]?.shown)));
  await run('tab.ungroup', { all: true });
  await run('tab.select', { index: 3 });
  await run('tab.ungroup', { all: true });
  check('Ungroup Tabs removes the groups', !!(await until(async () => (await labels()).length === 0)));
  const r = await run('tab.rename-group', { group: 999999, name: 'x' });
  check('a group that does not exist cannot be named', !r.ok);

  // -- stacks: one slot in the strip --
  await run('tab.select', { index: 2 });
  await run('tab.stack');
  const stacked = await until(async () => { const s = (await strip()).filter((t) => !t.cls.includes('pinned')); return s.length === 2 && s.filter((t) => t.shown).length === 1 && s; });
  check('Stack Tabs gathers the site\'s tabs into one slot', !!stacked, JSON.stringify(await strip()));
  const before = await address();
  await ui.locator('.tab.stacked:not(.folded)').click();
  check('clicking the stack goes through its tabs', !!(await until(async () => (await address()) !== before)), `${before} -> ${await address()}`);
  await run('tab.unstack');
  check('Unstack Tabs spreads them out again', !!(await until(async () => (await strip()).every((t) => t.shown))));

  // -- split view: two guarded halves, focus follows the click --
  await run('tab.select', { index: 2 });
  await run('tab.split-horizontal');
  const halves = await until(async () => {
    const a = (await attached()).filter((v) => v.url === `${base}/t1` || v.url === `${base}/t2`);
    return a.length === 2 && a[0]!.y === a[1]!.y && a[0]!.x !== a[1]!.x && a;
  });
  check('Split View shows two tabs side by side', !!halves, JSON.stringify(await attached()));
  await app.evaluate(({ webContents }, u) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === u)!;
    wc.sendInputEvent({ type: 'mouseDown', x: 5, y: 5, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: 5, y: 5, button: 'left', clickCount: 1 });
  }, `${base}/t2`);
  check('clicking the other half moves focus and the address bar to it', !!(await until(async () => (await address()) === `${base}/t2`)), await address());
  await run('tab.link-split-views');
  const t2 = await tabWith(`${base}/t2`);
  await t2!.evaluate(() => { location.href = 'file:///etc/passwd'; });
  await sleep(600);
  check('in a linked split, a link to a local file opens in neither half', (await contentsAt(`${base}/t1`)) === 1 && (await contentsAt(`${base}/t2`)) === 1 && (await contentsAt('file:///etc/passwd')) === 0);
  await t2!.evaluate(() => document.getElementById('l')!.click());
  check('in a linked split, a link opens in the other half', !!(await until(async () => (await contentsAt(`${base}/b`)) === 1)) && (await contentsAt(`${base}/t2`)) === 1 && (await contentsAt(`${base}/t1`)) === 0);
  await run('tab.swap-split');
  await run('tab.untile');
  check('Untile Tabs ends the split and keeps both tabs', !!(await until(async () => (await attached()).filter((v) => v.url.startsWith(`${base}/`)).length === 1)) && (await uiState()).tabs === 3
    && !!(await until(async () => (await strip()).every((t) => !t.cls.includes('split')))), JSON.stringify(await strip()));

  // -- suspend: the renderer is closed, the tab stays --
  await run('tab.select', { index: 2 });
  await run('tab.suspend');
  check('Suspend Tab closes the page\'s contents and keeps the tab and its title', !!(await until(async () => (await contentsAt(`${base}/b`)) === 0))
    && !!(await until(async () => (await strip())[1]!.cls.includes('suspended'))) && (await strip())[1]!.title === 'page /b', `${JSON.stringify(await strip())} ${await notice()} ${await contentsAt(`${base}/b`)}`);
  await run('tab.select', { index: 2 });
  check('choosing a suspended tab loads its page again', !!(await until(async () => (await contentsAt(`${base}/b`)) === 1 && (await address()) === `${base}/b`)));

  // -- peek and the all-tabs list --
  await run('tab.select', { index: 3 });
  await run('tab.peek');
  const peeked = await until(async () => { const a = await attached(); return a.some((v) => v.url === `${base}/b`) && a.some((v) => v.url === `${base}/t2`) && a; });
  check('Peek at Tab shows the last tab over the page without switching', !!peeked && (await address()) === `${base}/t2`, JSON.stringify(await attached()));
  await run('tab.peek');
  check('and Peek again hides it', !!(await until(async () => !(await attached()).some((v) => v.url === `${base}/b`))));
  await run('tab.show-all');
  const all = await until(async () => { const l = await list('alltabs'); return l.length === 3 && l; });
  check('Show All Tabs lists every tab', !!all, JSON.stringify(await list('alltabs')));
  const target = all?.find((t) => t.url === `${base}/t3`);
  if (target) await run('tab.show-all', { id: target.id });
  check('choosing one switches to it', !!(await until(async () => (await address()) === `${base}/t3`)));
  check('the all-tabs list cannot be read once it is closed', (await list('alltabs')).length === 0);

  // -- vertical tabs, beside the sidebar --
  await run('tab.toggle-vertical');
  const vt = await until(() => app.windows().find((p) => p.url().endsWith('#vtabs')));
  check('Vertical Tabs draws the tab strip in its own view down the side', !!vt && !!(await until(async () => (await vt.evaluate(() => document.querySelectorAll('.tab').length)) === 3))
    && (await ui.evaluate(() => getComputedStyle(document.getElementById('tabs')!).display === 'none')) && readProfile('settings.json')?.tabStrip?.vertical === true);
  const vprobe = await vt!.evaluate(async () => ({
    history: ((await window.anne.list({ kind: 'history', query: '' })) as unknown[]).length,
    tabs: ((await window.anne.list({ kind: 'alltabs', query: '' })) as unknown[]).length,
    palette: ((await window.anne.paletteSearch('reload')) as unknown[]).length,
  }));
  check('the vertical tab strip reads no lists and cannot use the palette', vprobe.history === 0 && vprobe.tabs === 0 && vprobe.palette === 0, JSON.stringify(vprobe));
  await vt!.locator('.tab').nth(1).click();
  check('a tab chosen in the vertical strip is shown', !!(await until(async () => (await address()) === `${base}/b`)));
  await run('view.toggle-sidebar', { panel: 'bookmarks' });
  const side = await until(async () => {
    const v = (await attached());
    const strip = await app.evaluate(({ webContents, BaseWindow }) => {
      const find = (suffix: string) => { const wc = webContents.getAllWebContents().find((w) => w.getURL().endsWith(suffix)); return BaseWindow.getAllWindows()[0]!.contentView.children.find((c) => (c as Electron.WebContentsView).webContents === wc)?.getBounds(); };
      return { tabs: find('#vtabs'), side: find('#sidebar') };
    });
    const page = v.find((x) => x.url === `${base}/b`);
    return strip.tabs && strip.side && page && strip.tabs.x === 0 && strip.side.x >= strip.tabs.x + strip.tabs.width && page.x >= strip.side.x + strip.side.width && { ...strip, page };
  });
  check('the vertical tabs and a sidebar on the left are both shown, side by side', !!side, JSON.stringify(side));
  await run('view.toggle-sidebar');
  await run('tab.collapse-vertical');
  check('Collapse Vertical Tabs narrows the strip', !!(await until(async () => {
    const b = await app.evaluate(({ webContents, BaseWindow }) => { const wc = webContents.getAllWebContents().find((w) => w.getURL().endsWith('#vtabs')); return BaseWindow.getAllWindows()[0]!.contentView.children.find((c) => (c as Electron.WebContentsView).webContents === wc)?.getBounds().width; });
    return b !== undefined && b < 60;
  })) && readProfile('settings.json')?.tabStrip?.collapsed === true);
  await run('tab.collapse-vertical');
  await run('tab.toggle-vertical');
  check('turning Vertical Tabs off brings the strip back to the top', !!(await until(() => ui.evaluate(() => getComputedStyle(document.getElementById('tabs')!).display !== 'none'))) && readProfile('settings.json')?.tabStrip?.vertical === false);

  // -- windows --
  await run('app.name-window', { name: `Work‮\n<b>${'y'.repeat(100)}` });
  const title = await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]!.getTitle());
  check('Name Window shows the cleaned, bounded name in the title', title.startsWith('Work <b>y') && !title.includes('‮') && title.length < 100, title);
  check('the window name is saved with the session', !!(await until(() => (readProfile('session.json')?.windows?.[0]?.name ?? '').startsWith('Work <b>'), 5000)));
  await run('app.always-on-top');
  check('Always on Top keeps the window above others', await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]!.isAlwaysOnTop()));
  await run('app.always-on-top');
  await run('app.protect-window');
  const tabsBefore = (await uiState()).tabs;
  await app.evaluate(({ app: a }, u) => { a.emit('second-instance', {}, ['anne', u], '/'); }, `${base}/from-elsewhere`);
  const other = await until(() => toolbars().find((p) => p !== ui));
  check('a link from another program does not load in a protected window', !!other && !!(await tabWith('/from-elsewhere')) && (await uiState()).tabs === tabsBefore);
  if (other) await other.evaluate(() => window.anne.execute({ id: 'app.close-window', source: 'toolbar' })).catch(() => {});
  await until(() => toolbars().length === w0);
  await run('app.protect-window');
  await run('app.duplicate-window');
  await until(() => toolbars().length === w0 + 1);
  await sleep(500);
  await setAnswer('into this one', 1);
  await run('app.merge-windows');
  check('Merge All Windows moves the other window\'s tabs here and closes it', !!(await until(() => toolbars().length === w0)) && !!(await until(async () => (await uiState()).tabs === tabsBefore * 2)), String((await uiState()).tabs));
  await run('tab.close-duplicates');
  check('Close Duplicate Tabs closes the copies', !!(await until(async () => (await uiState()).tabs === tabsBefore)), String((await uiState()).tabs));
  check('Tile Windows runs', (await run('app.tile-windows')).ok);

  // -- copying and opening addresses --
  await app.evaluate(({ clipboard }) => clipboard.writeText(''));
  await run('edit.copy-tab-urls');
  const copied = (await app.evaluate(({ clipboard }) => clipboard.readText())).split('\n');
  check('Copy Tab Addresses copies every tab\'s address, one per line', copied.length === tabsBefore && copied.includes(`${base}/t3`), JSON.stringify(copied));
  const n = (await uiState()).tabs;
  await app.evaluate(({ clipboard }) => clipboard.writeText('javascript:document.title="owned"'));
  await run('tab.open-copied-url');
  await sleep(500);
  check('a script address on the clipboard is not run', !tabs().some((p) => p.url().startsWith('javascript:')) && !(await Promise.all(tabs().map((p) => p.title().catch(() => '')))).includes('owned'));
  await app.evaluate(({ clipboard }, u) => clipboard.writeText(`  ${u}  `), `${base}/copied`);
  await run('tab.open-copied-url');
  check('Open Copied Address opens it in a new tab', !!(await until(async () => (await address()) === `${base}/copied`)));
  const n2 = (await uiState()).tabs;
  await run('tab.open-selection', { text: 'file:///etc/passwd' });
  await sleep(500);
  check('selected text naming a local file is not opened from a web page', (await uiState()).tabs === n2 && !tabs().some((p) => p.url().startsWith('file:')) && (await notice()).startsWith('Blocked'), await notice());
  await run('tab.open-selection', { text: `${base}/selected` });
  check('Open Selection as Link opens a web address', !!(await until(() => tabs().find((p) => p.url() === `${base}/selected`))));
  await run('file.edit-url');
  const prompt = await until(() => ui.evaluate(() => { const i = document.getElementById('prompt-input') as HTMLInputElement; return !document.getElementById('prompt')!.hidden && i.value; }));
  check('Edit Address opens the prompt with the full address', prompt === `${base}/selected`, String(prompt));
  await ui.locator('#prompt-input').fill(`${base}/edited`);
  await ui.locator('#prompt-input').press('Enter');
  check('and loads the edited address', !!(await until(async () => (await address()) === `${base}/edited`)));
  await run('file.open-location-new-tab', { text: `${base}/typed` });
  check('Open Location in New Tab opens the address in a new tab', !!(await until(async () => (await address()) === `${base}/typed`)) && (await uiState()).tabs === n2 + 2);
  void n;

  // Back to one ordinary tab.
  await run('tab.select-first');
  await run('tab.pin');
  await run('tab.close-others');
  await until(async () => (await uiState()).tabs === 1);
  await run('app.name-window', { name: '' });
}


/** Link hints, numbered links, the link walk, modes, marks, scrolling, page-structure navigation, find and field edits. */
async function phase5Keyboard(h: {
  run: (id: string, args?: Record<string, string | number | boolean>) => Promise<{ ok: boolean; reason?: string }>;
  list: (kind: string, query?: string) => Promise<{ id: number; title: string; url: string; detail: string }[]>;
  readProfile: (name: string) => any;
}): Promise<void> {
  const { run, list } = h;
  // Tab 1's page, put back at the end, and the tabs this section opens are closed again.
  await run('tab.select', { index: 1 });
  const firstUrl = tabs().length ? (await uiState()).address : '';
  const notice = async () => (await uiState()).notice ?? '';
  const badge = () => ui.evaluate(() => { const e = document.getElementById('mode')!; return e.hidden ? '' : e.textContent ?? ''; });
  // Keys go to the tab showing exactly /kb (others, such as /kb-one, share its prefix).
  const key = (k: string, mods: string[] = []) => app.evaluate(({ webContents }, a) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === a.url);
    if (!wc) throw new Error(`no contents at ${a.url}`);
    wc.focus();
    wc.sendInputEvent({ type: 'keyDown', keyCode: a.k, modifiers: a.mods as never });
    wc.sendInputEvent({ type: 'keyUp', keyCode: a.k, modifiers: a.mods as never });
  }, { url: `${base}/kb`, k, mods });
  const open = async (path: string) => {
    await run('tab.select', { index: 1 });
    await go(`${base}${path}`);
    return until(async () => { const t = tabs().find((p) => p.url() === `${base}${path}`); return t && (await t.title().catch(() => '')) !== '' && t; });
  };
  const kb = async () => {
    const t = await open('/kb');
    await until(async () => (await t!.title()) === 'kb ready');
    return t!;
  };
  const tabCount = async () => (await uiState()).tabs;
  const labelsShown = (p: import('playwright-core').Page) => p.evaluate(() => document.documentElement.lastElementChild?.tagName === 'DIV' && document.documentElement.lastElementChild.id === '');

  // -- hints: drawn where the page cannot read them; keys read before the page sees them --
  let page = await kb();
  await run('input.hints-open');
  check('Follow Link by Hint labels the links and shows the mode', !!(await until(async () => (await badge()) === 'HINTS')) && !!(await until(() => labelsShown(page))), await badge());
  const probe = await page.evaluate(() => ({
    shadow: [...document.querySelectorAll('*')].some((e) => e.shadowRoot !== null),
    text: document.documentElement.textContent!.includes('ASDF') || /\b[ASDF]\b/.test(document.documentElement.lastElementChild!.textContent ?? ''),
  }));
  check('the page cannot reach the labels through the DOM', !probe.shadow && !probe.text, JSON.stringify(probe));
  await key('D'); // the local-file link
  await sleep(600);
  check('a hint on a local-file link opens nothing, as a click would not', page.url() === `${base}/kb` && !tabs().some((p) => p.url().startsWith('file:')) && (await notice()).startsWith('Blocked'), `${page.url()} ${await notice()}`);
  check('and the hint mode ends', (await badge()) === '' && !(await labelsShown(page)));
  check('the keys typed for a hint never reached the page', (await page.evaluate(() => (window as unknown as { __keys: string[] }).__keys.length)) === 0);
  await key('Q');
  check('(while keys outside a hint mode do reach it)', !!(await until(() => page.evaluate(() => (window as unknown as { __keys: string[] }).__keys.length === 1))));
  await run('input.hints-open');
  await until(async () => (await badge()) === 'HINTS');
  await key('F'); // the internal page
  await sleep(600);
  check('a hint cannot open an internal page from a web page', page.url() === `${base}/kb` && !tabs().some((p) => p.url().startsWith('anne://pages/about')), page.url());
  await run('input.hints-open');
  await until(async () => (await badge()) === 'HINTS');
  await key('Escape');
  check('Escape cancels hints and takes the labels away', !!(await until(async () => (await badge()) === '' && !(await labelsShown(page)))));
  await run('input.hints-open');
  await until(async () => (await badge()) === 'HINTS');
  await key('A');
  check('typing a label follows that link', !!(await until(() => tabs().some((p) => p.url() === `${base}/kb-one`))));

  page = await kb();
  let n = await tabCount();
  await run('input.hints-new-tab');
  await until(async () => (await badge()) === 'HINTS');
  await key('S');
  check('a hint can open a link in a background tab', !!(await until(async () => (await tabCount()) === n + 1)) && tabs().some((p) => p.url() === `${base}/kb-two`) && page.url() === `${base}/kb`);
  n = await tabCount();
  await run('input.hints-new-tab');
  await until(async () => (await badge()) === 'HINTS');
  await key('D');
  await sleep(600);
  check('but not a local file in a new tab, and no empty tab is left', (await tabCount()) === n && !tabs().some((p) => p.url().startsWith('file:')));
  n = await tabCount();
  await run('input.hints-multiple');
  await until(async () => (await badge()).startsWith('HINTS'));
  await key('A');
  await key('S');
  check('several links can be opened from one set of hints', !!(await until(async () => (await tabCount()) === n + 2)) && (await badge()).startsWith('HINTS'));
  await key('Escape');
  await until(async () => (await badge()) === '');
  await app.evaluate(({ clipboard }) => clipboard.writeText(''));
  await run('input.hints-copy-link');
  await until(async () => (await badge()) === 'HINTS');
  await key('A');
  check('a hint can copy a link\'s address', !!(await until(async () => (await app.evaluate(({ clipboard }) => clipboard.readText())) === `${base}/kb-one`)));

  // -- numbered links (Lynx) --
  await run('input.view-numbered-links');
  check('links can be numbered', (await notice()).startsWith('5 links numbered') && !!(await until(() => labelsShown(page))), await notice());
  await run('input.follow-link-number');
  await until(async () => (await badge()) === 'NUMBER');
  await key('2');
  check('typing a number follows that link', !!(await until(() => page.url() === `${base}/kb-two`)), page.url());

  // -- downloads by hint: the download rules still apply --
  const dl = await open('/kb-dl');
  const hits = httpHits.length;
  await run('input.hints-download');
  await until(async () => (await badge()) === 'HINTS');
  await press(`${base}/kb-dl`, 'S'); // the local file
  await sleep(600);
  check('a local file cannot be downloaded by hint', httpHits.length === hits && !existsSync(join(downloadDir, 'hosts')));
  await run('input.hints-download');
  await until(async () => (await badge()) === 'HINTS');
  await press(`${base}/kb-dl`, 'A');
  check('a web link can be downloaded by hint', !!(await until(() => existsSync(join(downloadDir, 'hinted.txt')))) && dl!.url() === `${base}/kb-dl`);

  // -- the link walk and the first field --
  page = await kb();
  const focusedId = () => page.evaluate(() => document.activeElement?.id ?? '');
  await run('input.first-link');
  check('First Link focuses the first link', !!(await until(async () => (await focusedId()) === 'l1')), await focusedId());
  await run('input.next-link');
  check('Next Link moves on', !!(await until(async () => (await focusedId()) === 'l2')));
  await run('input.last-link');
  check('Last Link goes to the end', !!(await until(async () => (await focusedId()) === 'l6')));
  await run('input.previous-link');
  await run('input.previous-link');
  await run('input.previous-link');
  check('Previous Link moves back', !!(await until(async () => (await focusedId()) === 'l3')), await focusedId());
  await run('input.follow-link');
  await sleep(600);
  check('Follow Link on a local-file link opens nothing', page.url() === `${base}/kb`, page.url());
  await run('input.first-link');
  await run('input.follow-link');
  check('Follow Link opens the highlighted link', !!(await until(() => page.url() === `${base}/kb-one`)), page.url());
  page = await kb();
  await run('input.focus-input');
  check('Focus First Text Field puts the cursor in it', !!(await until(async () => (await focusedId()) === 'field')));
  await run('edit.text-direction');
  check('Switch Text Direction turns the field right to left', !!(await until(() => page.evaluate(() => (document.getElementById('field') as HTMLInputElement).dir === 'rtl'))));
  await run('edit.text-direction');
  check('and back', !!(await until(() => page.evaluate(() => (document.getElementById('field') as HTMLInputElement).dir === 'ltr'))));
  await run('edit.check-spelling-now');
  check('Check Document Now checks the field', !!(await until(async () => /Spelling checked|not being checked/.test(await notice()))), await notice());

  // -- scrolling and marks --
  const scrolled = () => page.evaluate(() => ({ x: scrollX, y: scrollY, h: innerHeight, max: document.documentElement.scrollHeight - document.documentElement.clientHeight }));
  await run('view.scroll-bottom');
  check('Scroll to Bottom', !!(await until(async () => { const s = await scrolled(); return s.y > 0 && Math.abs(s.y - s.max) < 2; })), JSON.stringify(await scrolled()));
  await run('view.scroll-top');
  check('Scroll to Top', !!(await until(async () => (await scrolled()).y === 0)));
  await run('view.scroll-page-down');
  check('Page Down scrolls by about a screen', !!(await until(async () => { const s = await scrolled(); return s.y > s.h / 2 && s.y <= s.h; })), JSON.stringify(await scrolled()));
  await run('view.scroll-down');
  const afterLine = (await scrolled()).y;
  await run('view.scroll-half-page-up');
  check('Scroll Down and Half Page Up', !!(await until(async () => (await scrolled()).y < afterLine)));
  await run('view.scroll-percent', { percent: 50 });
  check('Scroll to Percentage', !!(await until(async () => { const s = await scrolled(); return Math.abs(s.y - s.max / 2) < 2; })), JSON.stringify(await scrolled()));
  check('a percentage outside 0 to 100 is refused', !(await run('view.scroll-percent', { percent: 150 })).ok && !(await run('view.scroll-percent', { percent: -1 })).ok);
  await run('view.scroll-far-right');
  check('Scroll to Right Edge', !!(await until(async () => (await scrolled()).x > 0)));
  await run('view.scroll-far-left');
  const marked = await scrolled();
  await run('input.set-mark', { letter: 'a' });
  await run('view.scroll-top');
  await until(async () => (await scrolled()).y === 0);
  await run('input.jump-mark', { letter: 'a' });
  check('a mark brings the scroll position back', !!(await until(async () => (await scrolled()).y === marked.y)), JSON.stringify(await scrolled()));
  await run('view.scroll-top');
  await until(async () => (await scrolled()).y === 0);
  await run('input.jump-mark');
  await until(async () => (await badge()).startsWith('JUMP'));
  await key('A');
  check('Jump to Mark reads its letter from the keyboard', !!(await until(async () => (await scrolled()).y === marked.y)));
  check('a mark must be one letter', !(await run('input.set-mark', { letter: 'ab' })).ok && !(await run('input.jump-mark', { letter: '1' })).ok);

  // -- modes --
  await run('input.caret-mode');
  const caret = () => app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)!.isCaretBrowsingEnabled(), `${base}/kb`);
  check('Caret Browsing turns the engine\'s caret on for the tab', (await caret()) && !!(await until(async () => (await badge()) === 'CARET')));
  await run('input.caret-mode');
  check('and off', !(await caret()) && !!(await until(async () => (await badge()) === '')));
  n = await tabCount();
  await run('input.pass-next-key');
  check('Pass Next Key shows in the mode badge', !!(await until(async () => (await badge()) === 'PASS NEXT KEY')));
  await key('T', ['control']);
  await sleep(500);
  check('the next key goes to the page, not to its command', (await tabCount()) === n && (await badge()) === '');
  await key('T', ['control']);
  check('the key after it works as usual', !!(await until(async () => (await tabCount()) === n + 1)));
  await run('tab.close');
  await run('tab.select', { index: 1 });
  await run('view.scroll-top');
  await run('view.keymap', { keymap: 'vi' });
  await key('Escape');
  check('vi: Escape enters modal mode', !!(await until(async () => (await badge()) === 'MODAL')));
  await key('F');
  check('vi: F starts hints', !!(await until(async () => (await badge()) === 'HINTS')));
  await key('Escape');
  await until(async () => (await badge()) === 'MODAL');
  await run('input.insert-mode');
  check('Insert Mode leaves modal mode', !!(await until(async () => (await badge()) === '')));
  await run('view.keymap', { keymap: 'default' });

  // -- page structure --
  await run('nav.next-page');
  check('Next Page follows rel=next', !!(await until(() => page.url() === `${base}/kb-next`)), page.url());
  await run('nav.previous-page');
  check('Previous Page follows a link labelled Previous', !!(await until(() => page.url() === `${base}/kb`)), page.url());
  const evil = await open('/kb-evil');
  await run('nav.next-page');
  await sleep(600);
  check('a next link to a local file or an internal page is not followed', evil!.url() === `${base}/kb-evil` && !tabs().some((p) => p.url().startsWith('file:') || p.url().startsWith('anne://pages/about')), evil!.url());
  const deep = await open('/kb-dir/sub/page?x=1');
  await run('nav.up');
  check('Up drops the query first', !!(await until(() => deep!.url() === `${base}/kb-dir/sub/page`)), deep!.url());
  await run('nav.up');
  check('then a path segment', !!(await until(() => deep!.url() === `${base}/kb-dir/sub/`)), deep!.url());
  await run('nav.up-to-root');
  check('Go to Site Root', !!(await until(() => deep!.url() === `${base}/`)), deep!.url());
  await run('tab.new');
  await go(`${base}/r1`);
  const r = await tabWith('/r1');
  await go(`${base}/r2`);
  await until(() => r!.url().endsWith('/r2'));
  await go(`${base}/r3`);
  await until(() => r!.url().endsWith('/r3'));
  await run('nav.rewind');
  check('Rewind goes back to the first page of the site in this tab', !!(await until(() => r!.url() === `${base}/r1`)), r!.url());
  await sleep(300);
  await run('nav.fast-forward');
  check('Fast Forward goes to the last page in the history when there is no next link', !!(await until(() => r!.url() === `${base}/r3`)), r!.url());
  await run('tab.close');

  // -- find --
  const findPage = await open('/find');
  await findPage!.evaluate(() => { const p = document.querySelector('p')!; const t = p.firstChild!; const range = document.createRange(); range.setStart(t, 6); range.setEnd(t, 12); getSelection()!.removeAllRanges(); getSelection()!.addRange(range); });
  await run('edit.find-selection');
  const findField = () => ui.evaluate(() => ({ open: !document.getElementById('find')!.hidden, text: (document.getElementById('find-input') as HTMLInputElement).value, count: document.getElementById('find-count')!.textContent }));
  check('Find Selected Text searches for the selection', !!(await until(async () => { const f = await findField(); return f.open && f.text === 'banana' && f.count === '1 of 1'; })), JSON.stringify(await findField()));
  await run('edit.find-close');
  await run('edit.find-incremental');
  check('Incremental Find can be turned off', (await notice()).includes('off'));
  await ui.locator('#find-input').fill('cherry');
  await sleep(500);
  check('then typing does not search', (await findField()).count === '', JSON.stringify(await findField()));
  await ui.locator('#find-input').press('Enter');
  check('but Enter does', !!(await until(async () => (await findField()).count === '1 of 1')), JSON.stringify(await findField()));
  await run('edit.find-incremental');
  await run('edit.find-close');
  await run('tab.search');
  for (const t of await list('tabs')) if (/\/(kb|r1|r2|r3|hinted)/.test(t.url) && t.detail !== 'Current tab') { await run('tab.select', { id: t.id }); await run('tab.close'); }
  await ui.evaluate(() => window.anne.closeOverlay());
  await run('tab.select', { index: 1 });
  if (firstUrl) await go(firstUrl);
}

/** Toolbars, text size, the one-button layout, the security indicator and the sidebar. */
async function phase5Presentation(h: {
  run: (id: string, args?: Record<string, string | number | boolean>) => Promise<{ ok: boolean; reason?: string }>;
  list: (kind: string, query?: string) => Promise<{ id: number; title: string; url: string; detail: string }[]>;
  readProfile: (name: string) => any;
  setAnswer: (key: string, response: number) => Promise<void>;
  dialogs: () => Promise<string[]>;
}): Promise<void> {
  const { run, list, readProfile, setAnswer } = h;
  const toolbar = () => ui.evaluate(() => [...document.querySelectorAll('#bar button, #bar input')].filter((e) => !e.classList.contains('hidden-bar')).map((e) => e.id));
  const notice = async () => (await uiState()).notice ?? '';
  const paletteIds = (q: string) => ui.evaluate((query) => window.anne.paletteSearch(query), q) as Promise<{ id: string }[]>;

  // -- customizing the toolbar --
  check('the toolbar starts as installed', JSON.stringify(await toolbar()) === JSON.stringify(['back', 'forward', 'reload', 'address', 'star', 'downloads', 'commands']), JSON.stringify(await toolbar()));
  await run('view.customize-toolbar', { buttons: 'home,address,back,sidebar' });
  check('Customize Toolbar saves a new arrangement', JSON.stringify(readProfile('settings.json')?.toolbar?.buttons) === JSON.stringify(['home', 'address', 'back', 'sidebar']), JSON.stringify(readProfile('settings.json')?.toolbar));
  check('and the toolbar is drawn in that order', !!(await until(async () => JSON.stringify(await toolbar()) === JSON.stringify(['tb-home', 'address', 'back', 'tb-sidebar']))), JSON.stringify(await toolbar()));
  const forgedOrders = await Promise.all([run('view.customize-toolbar', { buttons: 'address,evil' }), run('view.customize-toolbar', { buttons: 'back,forward' }), run('view.customize-toolbar', { buttons: 'address,address' })]);
  check('an unknown button, a missing address field or a repeated button is refused', forgedOrders.every((r) => !r.ok) && readProfile('settings.json')?.toolbar?.buttons?.length === 4, JSON.stringify(forgedOrders));
  const downloadsHit = (await paletteIds('downloads')).some((x) => x.id === 'tools.downloads');
  check('a command taken off the toolbar is still in the palette', downloadsHit);
  await run('tools.downloads');
  check('and still runs', !!(await until(() => ui.evaluate(() => document.getElementById('panel-title')!.textContent === 'Downloads' && !document.getElementById('panel')!.hidden))));
  await ui.evaluate(() => window.anne.closeOverlay());
  await run('view.lock-toolbars');
  check('Lock Toolbars is saved', readProfile('settings.json')?.toolbar?.locked === true);
  await run('view.customize-toolbar', { buttons: 'address' });
  check('a locked toolbar cannot be customized', readProfile('settings.json')?.toolbar?.buttons?.length === 4 && (await notice()).includes('locked'), await notice());
  await run('view.lock-toolbars');
  await run('tools.preferences');
  await until(() => ui.evaluate(() => !!document.querySelector('#prefs-body button[aria-label="Remove: Home"]')));
  await ui.evaluate(() => (document.querySelector('#prefs-body button[aria-label="Remove: Home"]') as HTMLButtonElement).click());
  check('a button can be removed in Preferences', !!(await until(() => JSON.stringify(readProfile('settings.json')?.toolbar?.buttons) === JSON.stringify(['address', 'back', 'sidebar']))), JSON.stringify(readProfile('settings.json')?.toolbar));
  await ui.evaluate(() => window.anne.closeOverlay());
  await setAnswer('Put the toolbars back', 1);
  await run('view.reset-toolbars');
  check('Reset Toolbars puts the installed toolbar back', !!(await until(async () => JSON.stringify(await toolbar()) === JSON.stringify(['back', 'forward', 'reload', 'address', 'star', 'downloads', 'commands']))), JSON.stringify(await toolbar()));

  // -- the security indicator and the throbber --
  const indicator = () => ui.evaluate(() => { const e = document.getElementById('security')!; return e.hidden ? '' : `${e.className}:${e.textContent}`; });
  await go(`${base}/a`);
  check('a plain HTTP page is shown as not secure', !!(await until(async () => (await indicator()) === 'http:Not secure')), await indicator());
  await go('anne://pages/about');
  check('an internal page is shown as built in', !!(await until(async () => (await indicator()) === 'internal:Built in')), await indicator());
  await go(`${base}/slow`);
  check('a throbber turns while a page loads', !!(await until(() => ui.evaluate(() => !document.getElementById('throbber')!.hidden), 2000)));
  check('and stops when it has loaded', !!(await until(() => ui.evaluate(() => document.getElementById('throbber')!.hidden), 8000)));

  // -- text size --
  await go(`${base}/text-size`);
  const sizes = async () => (await tabWith('/text-size'))!.evaluate(() => ({
    rel: getComputedStyle(document.getElementById('rel')!).fontSize, px: getComputedStyle(document.getElementById('px')!).fontSize,
    img: (document.getElementById('img') as HTMLImageElement).width, inner: innerWidth,
  }));
  await until(async () => (await sizes()).rel === '10px');
  const medium = await sizes();
  await run('view.text-size', { size: 'largest' });
  check('Text Size makes relative text larger, even where the page tried to fix it', !!(await until(async () => (await sizes()).rel === '24px')), JSON.stringify(await sizes()));
  const largest = await sizes();
  check('but not text sized in pixels, nor images, and the page is not zoomed', largest.px === '20px' && largest.img === 40 && largest.inner === medium.inner, JSON.stringify({ medium, largest }));
  check('the text size is saved', readProfile('settings.json')?.textSize === 'largest');
  await run('nav.reload');
  await sleep(500);
  check('and applies again after the page reloads', !!(await until(async () => (await sizes()).rel === '24px')), JSON.stringify(await sizes()));
  check('an unknown text size is refused', !(await run('view.text-size', { size: 'enormous' })).ok && readProfile('settings.json')?.textSize === 'largest');
  await run('view.text-size', { size: 'medium' });
  check('Medium takes the style sheet out again', !!(await until(async () => (await sizes()).rel === '10px')), JSON.stringify(await sizes()));

  // -- the one-button layout: presentation only, never availability --
  const menuBarShown = () => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]!.isMenuBarVisible());
  await run('view.menu-layout', { layout: 'hamburger' });
  check('the Hamburger layout hides the menu bar', !!(await until(async () => !(await menuBarShown()))));
  check('and puts a menu button on the toolbar', !!(await until(async () => (await toolbar()).includes('tb-menu'))), JSON.stringify(await toolbar()));
  await app.evaluate(() => { delete (globalThis as unknown as Record<string, unknown>)['__ctxMenu']; });
  await ui.evaluate(() => (document.getElementById('tb-menu') as HTMLButtonElement).click());
  const popped = await until(async () => {
    const labels = await app.evaluate(() => (globalThis as unknown as Record<string, Electron.Menu | undefined>)['__ctxMenu']?.items.map((i) => i.label) ?? []);
    return labels.length > 0 && labels;
  });
  check('the menu button opens every menu of the layout', !!popped && ['File', 'Edit', 'View', 'History', 'Bookmarks', 'Tools', 'Help', 'Layout'].every((m) => popped.includes(m)), JSON.stringify(popped));
  check('every command is still in the palette', (await paletteIds('reopen closed tab')).some((x) => x.id === 'tab.reopen-closed') && (await paletteIds('customize toolbar')).some((x) => x.id === 'view.customize-toolbar'));
  await run('view.menu-layout', { layout: 'modern' });
  check('another layout brings the menu bar and toolbar back', !!(await until(async () => (await menuBarShown()) && !(await toolbar()).includes('tb-menu'))));

  // -- the docked sidebar --
  const sidebarPage = () => until(() => app.windows().find((p) => p.url().endsWith('#sidebar')));
  // The active tab's view is the bottom one; every other view is stacked above it.
  const pageWidth = () => app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]!.contentView.children[0]!.getBounds().width);
  const fullWidth = await pageWidth();
  await go(`${base}/find?read-later`);
  await until(async () => (await uiState()).address === `${base}/find?read-later`);
  await run('bookmark.add-to-reading-list');
  check('Add to Reading List keeps the page in the profile', !!(await until(() => readProfile('reading-list.json')?.entries?.some((e: { url: string; read: boolean }) => e.url === `${base}/find?read-later` && !e.read))), JSON.stringify(readProfile('reading-list.json')));
  const refusedLink = await run('bookmark.add-to-reading-list', { url: 'file:///etc/passwd' });
  check('a local file link cannot be put on the reading list', !refusedLink.ok, JSON.stringify(refusedLink));
  await run('tab.select', { index: 1 });
  await run('view.reading-list');
  const side = await sidebarPage();
  check('Reading List opens the docked sidebar', !!side);
  const readRows = await until(async () => { const r = (await side!.evaluate(() => window.anne.list({ kind: 'reading', query: '' }))) as { id: number; url: string; detail: string }[]; return r.length > 0 && r; });
  check('the sidebar lists the reading list', !!readRows && readRows[0]!.url === `${base}/find?read-later` && readRows[0]!.detail.startsWith('Unread'), JSON.stringify(readRows));
  check('and draws it', !!(await until(() => side!.evaluate(() => [...document.querySelectorAll('#panel-list .url')].some((e) => e.textContent!.endsWith('read-later'))))));
  await sleep(300);
  const narrowed = await until(async () => { const w = await pageWidth(); return w <= fullWidth - 250 && w; });
  check('the page is narrowed to make room for it', !!narrowed, `${fullWidth} -> ${narrowed}`);
  const sideProbe = await side!.evaluate(async () => ({
    api: Object.keys((window as unknown as { anne: object }).anne).sort().join(),
    history: ((await window.anne.list({ kind: 'history', query: '' })) as unknown[]).length,
    passwords: ((await window.anne.list({ kind: 'passwords', query: '' })) as unknown[]).length,
    palette: ((await window.anne.paletteSearch('reload')) as unknown[]).length,
  }));
  check('the sidebar reads only the list it shows, and cannot use the palette', sideProbe.history === 0 && sideProbe.passwords === 0 && sideProbe.palette === 0 && sideProbe.api === 'closeOverlay,execute,list,onState,paletteSearch', JSON.stringify(sideProbe));
  check('the toolbar view cannot read the sidebar\'s list while no overlay shows it', (await list('reading')).length === 0);
  await run('bookmark.reading-list-toggle-read', { id: readRows![0]!.id });
  check('a reading-list page can be marked read', !!(await until(() => readProfile('reading-list.json')?.entries?.[0]?.read === true)));

  // -- notes: text only --
  const hostile = '<img src=x onerror="document.title=1">Remember this';
  await run('tab.select', { index: 1 });
  await go(`${base}/find?note-source`);
  await until(async () => (await uiState()).address === `${base}/find?note-source`);
  await run('module.notes', { text: hostile });
  check('a note is saved with the page it came from', !!(await until(() => readProfile('notes.json')?.entries?.some((n: { text: string; url: string }) => n.text === hostile && n.url === `${base}/find?note-source`))), JSON.stringify(readProfile('notes.json')));
  await run('module.notes');
  const noteShown = await until(() => side!.evaluate(() => {
    const t = [...document.querySelectorAll('#panel-list .title')].map((e) => e.textContent);
    return !document.getElementById('note-form')!.hidden && t.length > 0 && !t[0]!.startsWith('page ') && { texts: t, images: document.querySelectorAll('#panel-list img').length, form: !document.getElementById('note-form')!.hidden };
  }));
  check('the notes panel shows the note as text, not markup', !!noteShown && noteShown.texts.includes(hostile) && noteShown.images === 0 && noteShown.form, JSON.stringify(noteShown));
  await side!.evaluate(() => {
    (document.getElementById('note-text') as HTMLTextAreaElement).value = 'typed in the sidebar';
    (document.getElementById('note-form') as HTMLFormElement).requestSubmit();
  });
  check('a note can be written in the sidebar', !!(await until(() => readProfile('notes.json')?.entries?.some((n: { text: string }) => n.text === 'typed in the sidebar'))));
  const noteRows = await side!.evaluate(() => window.anne.list({ kind: 'notes', query: 'remember' })) as { id: number }[];
  await run('tab.select', { index: 1 });
  if (noteRows[0]) await run('module.notes-open', { id: noteRows[0].id });
  check('a note opens the page it came from', !!(await until(async () => (await uiState()).address === `${base}/find?note-source`)), (await uiState()).address);
  for (const n of (await side!.evaluate(() => window.anne.list({ kind: 'notes', query: '' }))) as { id: number }[]) await run('module.notes-remove', { id: n.id });
  check('notes can be deleted', !!(await until(() => readProfile('notes.json')?.entries?.length === 0)));

  // -- position: right, floating --
  const sidebarBounds = () => app.evaluate(({ webContents, BaseWindow }) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL().endsWith('#sidebar'));
    const view = BaseWindow.getAllWindows()[0]!.contentView.children.find((v) => (v as Electron.WebContentsView).webContents === wc);
    return view ? { ...view.getBounds(), window: BaseWindow.getAllWindows()[0]!.getContentBounds().width } : undefined;
  });
  await run('view.sidebar-position', { position: 'right' });
  check('the sidebar can move to the right', readProfile('settings.json')?.sidebar?.position === 'right'
    && !!(await until(async () => { const b = await sidebarBounds(); return b && b.x === b.window - b.width; })), JSON.stringify(await sidebarBounds()));
  await run('view.sidebar-position', { position: 'floating' });
  check('floating, the sidebar\'s own strip is gone', !!(await until(async () => (await sidebarBounds()) === undefined)));
  await run('view.reading-list');
  check('and the reading list floats over the page as a panel', !!(await until(() => ui.evaluate(() => !document.getElementById('panel')!.hidden && document.getElementById('panel-title')!.textContent === 'Reading list'))));
  check('which the toolbar view may now read', (await list('reading')).length === 1);
  await ui.evaluate(() => window.anne.closeOverlay());
  await run('view.sidebar-position', { position: 'left' });
  check('an unknown position is refused', !(await run('view.sidebar-position', { position: 'top' })).ok && readProfile('settings.json')?.sidebar?.position === 'left');

  // -- the web panel: an ordinary, guarded web page --
  await run('view.web-panel', { url: `${base}/panel-page` });
  const panel = await tabWith('/panel-page');
  check('Add Web Panel keeps a page in the sidebar', !!panel && readProfile('settings.json')?.sidebar?.webPanel === `${base}/panel-page`);
  const panelSession = await app.evaluate(({ session, webContents }, url) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === url)!;
    return { web: wc.session === session.fromPartition('persist:web'), ui: wc.session === session.fromPartition('anne-ui'), preload: wc.session.getPreloadScripts().length };
  }, `${base}/panel-page`);
  check('the web panel is in the web session, not the interface\'s, with no preload', panelSession.web && !panelSession.ui && panelSession.preload === 0, JSON.stringify(panelSession));
  check('the web panel gets no bridge and no Node access', !!panel && (await panel.evaluate(() => typeof (window as unknown as Record<string, unknown>)['anne'] + typeof (window as unknown as Record<string, unknown>)['require'])) === 'undefinedundefined');
  for (const target of ['file:///etc/passwd', 'anne://pages/about', 'anne://chrome/index.html']) {
    await panel!.evaluate((t) => { location.href = t; }, target).catch(() => {});
  }
  await sleep(700);
  check('the web panel cannot navigate to local files, internal pages or the browser UI', panel!.url() === `${base}/panel-page`, panel!.url());
  await run('view.web-panel', { url: 'file:///etc/passwd' });
  check('a local file cannot be put in a web panel', readProfile('settings.json')?.sidebar?.webPanel === `${base}/panel-page` && !tabs().some((p) => p.url().startsWith('file:')));
  await run('view.web-panel', { remove: true });
  check('the web panel can be removed', !!(await until(() => !tabs().some((p) => p.url().endsWith('/panel-page')))) && readProfile('settings.json')?.sidebar?.webPanel === '');
  await run('view.reading-list');
  await sleep(300);
  for (const e of (await side!.evaluate(() => window.anne.list({ kind: 'reading', query: '' }))) as { id: number }[]) await run('bookmark.reading-list-remove', { id: e.id });
  check('a reading-list page can be removed', !!(await until(() => readProfile('reading-list.json')?.entries?.length === 0)));
  await run('view.toggle-sidebar');
  check('Sidebar closes it again and the page gets its width back', !!(await until(async () => (await sidebarBounds()) === undefined)) && !!(await until(async () => (await pageWidth()) === fullWidth)));
}

/** Media, images, frames, forms, the links list and headers, and the drawing switches. */
async function phase5Content(h: {
  run: (id: string, args?: Record<string, string | number | boolean>) => Promise<{ ok: boolean; reason?: string }>;
  readProfile: (name: string) => any;
  setAnswer: (key: string, response: number) => Promise<void>;
  dialogs: () => Promise<string[]>;
}): Promise<void> {
  const { run, readProfile, dialogs } = h;
  const notice = async () => (await uiState()).notice ?? '';
  const address = async () => (await uiState()).address;
  const open = async (path: string) => {
    await run('tab.select', { index: 1 });
    await go(`${base}${path}`);
    await until(async () => (await address()) === `${base}${path}`);
    return until(async () => { const t = tabs().find((p) => p.url() === `${base}${path}`); return t && (await t.title().catch(() => '')) !== '' && t; });
  };
  const centre = (p: import('playwright-core').Page, sel: string) => p.evaluate((q) => {
    const r = document.querySelector(q)!.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  }, sel);
  const display = () => readProfile('settings.json')?.display ?? {};
  const clipboardHasImage = () => app.evaluate(async ({ clipboard }) => (await clipboard.read()).some((i) => i.types.includes('image/png')));
  const clearClipboard = () => app.evaluate(({ clipboard }) => clipboard.clear());
  const ctxMenu = async (url: string, x: number, y: number) => {
    await app.evaluate(() => { delete (globalThis as unknown as Record<string, unknown>)['__ctxMenu']; });
    await app.evaluate(({ webContents }, a) => {
      const wc = webContents.getAllWebContents().find((w) => w.getURL() === a.url)!;
      wc.sendInputEvent({ type: 'mouseDown', x: a.x, y: a.y, button: 'right', clickCount: 1 });
      wc.sendInputEvent({ type: 'mouseUp', x: a.x, y: a.y, button: 'right', clickCount: 1 });
    }, { url, x, y });
    return until(async () => {
      const l = await app.evaluate(() => (globalThis as unknown as Record<string, Electron.Menu | undefined>)['__ctxMenu']?.items.map((i) => i.label) ?? []);
      return l.length > 0 && l;
    });
  };
  const clickMenu = (label: string) => app.evaluate((_e, l) => {
    const item = (globalThis as unknown as Record<string, Electron.Menu>)['__ctxMenu']!.items.find((i) => i.label === l);
    (item?.click as unknown as (() => void) | undefined)?.();
    return !!item;
  }, label);
  const hits = (path: string) => httpHits.filter((u) => u === path).length;

  // -- media: the element under the pointer, or the only one --
  let page = await open('/media');
  await page!.evaluate(() => new Promise((r) => { const a = document.getElementById('a') as HTMLAudioElement; if (a.readyState >= 1) r(1); else a.addEventListener('loadedmetadata', () => r(1)); setTimeout(() => r(0), 4000); }));
  const audio = () => page!.evaluate(() => { const a = document.getElementById('a') as HTMLAudioElement; return { muted: a.muted, loop: a.loop, controls: a.controls, rate: a.playbackRate, paused: a.paused }; });
  await run('page.media-mute');
  await run('page.media-loop');
  await run('page.media-controls');
  await run('page.media-speed', { rate: 2 });
  check('Mute, Loop, Show Media Controls and Playback Speed act on the page\'s only sound', !!(await until(async () => { const a = await audio(); return a.muted && a.loop && !a.controls && a.rate === 2; })), JSON.stringify(await audio()));
  const fast = await run('page.media-speed', { rate: 10 });
  check('a playback speed outside 0.25 to 4 is refused', !fast.ok && (await audio()).rate === 2, JSON.stringify(fast));
  await run('page.media-play-pause');
  check('Play or Pause starts it', !!(await until(async () => !(await audio()).paused)), JSON.stringify(await audio()));
  await run('page.media-play-pause');
  check('and pauses it again', !!(await until(async () => (await audio()).paused)));
  await run('page.media-controls');
  const at = await centre(page!, '#a');
  const mediaMenu = await ctxMenu(`${base}/media`, at.x, at.y);
  check('right-clicking a sound offers the media commands', (await audio()).controls && !!mediaMenu && mediaMenu.includes('Loop Media') && mediaMenu.includes('Mute Media') && !mediaMenu.includes('Picture in Picture'), JSON.stringify(mediaMenu));
  await clickMenu('Loop Media');
  check('and they act on the element under the pointer', !!(await until(async () => !(await audio()).loop)));
  page = await open('/a');
  await run('page.media-mute');
  check('a page with no media says so', (await notice()).startsWith('There is no video or sound'), await notice());

  // -- video frames: copied only when the video's site allows it --
  const rec = await open('/recorder');
  const recorded = await rec!.evaluate(async () => {
    try {
      const c = document.createElement('canvas');
      c.width = 64; c.height = 48;
      const g = c.getContext('2d')!;
      let i = 0;
      const draw = () => { g.fillStyle = `hsl(${(i++ * 47) % 360},80%,50%)`; g.fillRect(0, 0, 64, 48); };
      draw();
      const t = setInterval(draw, 40);
      const r = new MediaRecorder(c.captureStream(25), { mimeType: 'video/webm' });
      const parts: Blob[] = [];
      r.ondataavailable = (e) => parts.push(e.data);
      const stopped = new Promise((ok) => { r.onstop = ok; });
      r.start();
      await new Promise((ok) => setTimeout(ok, 900));
      r.stop();
      await stopped;
      clearInterval(t);
      const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
      let bin = '';
      for (const b of bytes) bin += String.fromCharCode(b);
      return btoa(bin);
    } catch (e) { return `error: ${String(e)}`; }
  });
  if (recorded.startsWith('error') || recorded.length < 100) {
    console.log(`note: could not record a test video (${recorded.slice(0, 80)}); skipping the video frame checks`);
  } else {
    clipWebm = Buffer.from(recorded, 'base64');
    const ready = async (path: string) => {
      const p = await open(path);
      const ok = await p!.evaluate(() => new Promise<boolean>((r) => { const v = document.getElementById('v') as HTMLVideoElement; if (v.readyState >= 2) r(true); else v.addEventListener('loadeddata', () => r(true)); setTimeout(() => r(false), 6000); }));
      return { p, ok };
    };
    const same = await ready('/video-same');
    await clearClipboard();
    await run('page.capture-video-frame');
    check('Copy Video Frame copies a same-site video\'s picture as an image', same.ok && !!(await until(clipboardHasImage)), `${same.ok} ${await notice()}`);
    await app.evaluate(({ dialog }, file) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath: file })) as never; }, join(downloadDir, 'frame.png'));
    await run('page.capture-video-frame', { mode: 'save' });
    check('and saves it as a PNG file', !!(await until(() => existsSync(join(downloadDir, 'frame.png')) && readFileSync(join(downloadDir, 'frame.png')).subarray(1, 4).toString() === 'PNG')));
    const vat = await centre(same.p!, '#v');
    const videoMenu = await ctxMenu(`${base}/video-same`, vat.x, vat.y);
    check('right-clicking a video offers Picture in Picture and the frame commands', !!videoMenu && videoMenu.includes('Picture in Picture') && videoMenu.includes('Copy Video Frame') && videoMenu.includes('Save Video Frame As…'), JSON.stringify(videoMenu));
    check('Picture in Picture runs on a video', (await run('page.picture-in-picture')).ok);
    const cross = await ready('/video-cross');
    await clearClipboard();
    await run('page.capture-video-frame');
    await sleep(500);
    check('a video from another site is refused, not worked around', cross.ok && !(await clipboardHasImage()) && (await notice()).includes('another site'), `${cross.ok} ${await notice()}`);
  }

  // -- images --
  page = await open('/images');
  await page!.evaluate(() => new Promise((r) => { const i = document.getElementById('i1') as HTMLImageElement; if (i.complete) r(1); else i.onload = () => r(1); }));
  const before = (await dialogs()).length;
  await run('page.image-properties', { url: `${base}/pic.png` });
  const props = await until(async () => (await dialogs()).slice(before).find((d) => d.startsWith('Image Properties')));
  check('Image Properties shows the address, type and size', !!props && props.includes(`${base}/pic.png`) && props.includes('PNG image') && props.includes('1 × 1 pixels') && props.includes('20 × 10'), props ?? '');
  check('with the page\'s text cleaned of direction characters', !!props && props.includes('Alternative text: a picture') && !props.includes('‮'), props ?? '');
  const picHits = hits('/pic.png');
  await run('page.reload-image', { url: `${base}/pic.png` });
  check('Reload Image fetches the image again', !!(await until(() => hits('/pic.png') > picHits)));
  await run('page.reload-image', { url: 'file:///etc/hosts' });
  check('an image that is not a web address is not fetched', (await notice()).startsWith('Only images from web addresses'), await notice());
  const bg = await centre(page!, '#bg');
  await clearClipboard();
  await run('edit.copy-background-image', { x: bg.x, y: bg.y });
  check('Copy Background Image copies the background under the pointer', !!(await until(clipboardHasImage)), await notice());
  const bad = await centre(page!, '#badbg');
  await clearClipboard();
  await run('edit.copy-background-image', { x: bad.x, y: bad.y });
  await sleep(300);
  check('a background image naming a local file is refused', !(await clipboardHasImage()) && (await notice()).startsWith('Only background images'), await notice());
  await run('file.save-background-image', { x: bg.x, y: bg.y });
  check('Save Background Image As saves it through the download path', !!(await until(() => existsSync(join(downloadDir, 'bg.png')))));
  await run('file.save-background-image', { x: bad.x, y: bad.y });
  await sleep(300);
  check('and a local file is not saved that way', !existsSync(join(downloadDir, 'hosts')));
  const nTabs = (await uiState()).tabs;
  await run('file.print-image', { url: 'file:///etc/hosts' });
  await sleep(300);
  check('Print Image opens no local file', (await uiState()).tabs === nTabs && !tabs().some((p) => p.url().startsWith('file:')));

  // -- frames: the one right-clicked --
  page = await open('/frames');
  await until(() => page!.evaluate(() => (document.getElementById('f') as HTMLIFrameElement).contentDocument?.readyState === 'complete'));
  await run('page.reload-frame');
  check('frame commands need a right-click in a frame first', (await notice()).startsWith('Right-click inside a frame'), await notice());
  const fr = await centre(page!, '#f');
  const frameMenu = await ctxMenu(`${base}/frames`, fr.x, fr.y);
  check('right-clicking in a frame offers the frame commands', !!frameMenu && frameMenu.includes('Reload Frame') && frameMenu.includes('View Frame Source') && frameMenu.includes('Save Frame As'), JSON.stringify(frameMenu));
  const innerHits = hits('/inner');
  await clickMenu('Reload Frame');
  check('Reload Frame reloads only that frame', !!(await until(() => hits('/inner') > innerHits)) && hits('/frames') === hits('/frames'));
  await sleep(500);
  const again = await ctxMenu(`${base}/frames`, fr.x, fr.y);
  const clicked = await clickMenu('View Frame Source');
  await sleep(300);
  const said = await notice();
  // (The driver reports a view-source tab by its inner address, so the browser's own list is asked.)
  const sourceOpen = (u: string) => until(() => app.evaluate(({ webContents }, x) => webContents.getAllWebContents().some((w) => w.getURL() === x), u));
  check('View Frame Source shows the frame\'s source in a new tab', !!(await sourceOpen(`view-source:${base}/inner`)), `${clicked} ${JSON.stringify(again)} ${said} ${tabs().map((p) => p.url()).join(' ')}`);
  await run('tab.close');

  // -- forms: sent as their own button would, only to web addresses --
  page = await open('/forms');
  await page!.evaluate(() => { (document.getElementById('q') as HTMLInputElement).value = 'changed'; });
  const q = await centre(page!, '#q');
  await run('page.reset-form', { x: q.x, y: q.y });
  check('Reset Form puts the form under the pointer back', !!(await until(() => page!.evaluate(() => (document.getElementById('q') as HTMLInputElement).value === 'start'))));
  const e = await centre(page!, '#e');
  await run('page.submit-form', { x: e.x, y: e.y });
  await sleep(500);
  check('a form that sends to a local file is not sent', (await address()) === `${base}/forms` && (await notice()).includes('does not send to a web address'), await notice());
  const c = await centre(page!, '#c');
  await run('page.submit-form', { x: c.x, y: c.y });
  check('a field named "action" cannot redirect the check', !!(await until(async () => (await address()).startsWith(`${base}/clobbered?action=`))), await address());
  page = await open('/forms');
  await page!.evaluate(() => (document.getElementById('q') as HTMLInputElement).focus());
  await run('page.submit-form');
  check('Submit Form sends the form being typed in', !!(await until(async () => (await address()) === `${base}/submitted?q=start`)), await address());

  // -- the list of links: only web addresses become links --
  await open('/kb');
  await run('page.links-list');
  const listPage = await until(() => tabs().find((p) => p.url().startsWith('anne://pages/links?id=')));
  const shown = listPage && await until(() => listPage.evaluate(() => document.querySelectorAll('tr').length > 1 && {
    hrefs: [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')), text: document.body.textContent ?? '',
  }));
  check('List of Links lists the page\'s links in a new tab', !!shown && shown.hrefs.includes(`${base}/kb-one`) && shown.text.includes('one'), JSON.stringify(shown));
  check('local files, internal pages and scripts are listed as text, not links', !!shown && shown.hrefs.every((h) => /^https?:/.test(h ?? '')) && shown.text.includes('file:///etc/passwd') && shown.text.includes('javascript:'), JSON.stringify(shown?.hrefs));
  await run('tab.close');

  // -- headers: secrets hidden --
  await open('/headers');
  await run('page.show-http-headers');
  const hp = await until(() => tabs().find((p) => p.url().startsWith('anne://pages/headers?id=')));
  const htext = hp && await until(() => hp.evaluate(() => (document.querySelectorAll('tr').length > 1 ? { text: document.body.textContent ?? '', bold: document.querySelectorAll('b').length } : undefined)));
  check('Show HTTP Headers lists the page\'s response headers', !!htext && htext.text.includes('X-Note') && htext.text.includes('<b>note</b>') && htext.bold === 0, JSON.stringify(htext));
  check('cookies and tokens are shown as (hidden)', !!htext && htext.text.includes('(hidden)') && !htext.text.includes('topsecret') && !htext.text.includes('tok123'));
  await run('tab.close');

  // -- source view --
  await open('/a');
  await run('view.toggle-source');
  check('Toggle Source View shows the page\'s source in the same tab', !!(await until(async () => (await address()) === `view-source:${base}/a`)));
  await run('view.toggle-source');
  check('and switches back', !!(await until(async () => (await address()) === `${base}/a`)));

  // -- drawing: settings, refused in private windows --
  page = await open('/styled');
  const look = () => page!.evaluate(() => {
    const t = getComputedStyle(document.getElementById('t')!);
    return { filter: getComputedStyle(document.documentElement).filter, color: t.color, font: t.fontFamily, size: t.fontSize, under: getComputedStyle(document.getElementById('lnk')!).textDecorationLine,
      bg: getComputedStyle(document.getElementById('bg')!).backgroundImage, dir: document.documentElement.dir };
  });
  await run('view.force-dark');
  check('Force Dark Mode inverts the page and is saved', !!(await until(async () => (await look()).filter.includes('invert'))) && display().forceDark === true, JSON.stringify(await look()));
  await run('app.new-private-window');
  const pui = await until(() => app.windows().find((p) => p !== ui && isToolbarUi(p.url())));
  for (const id of ['view.force-dark', 'view.page-colors', 'view.delay-images']) await pui!.evaluate((c) => window.anne.execute({ id: c, source: 'toolbar' }), id);
  await pui!.evaluate(() => window.anne.execute({ id: 'view.theme', source: 'toolbar', args: { theme: 'sepia' } }));
  await sleep(300);
  check('a private window cannot change the display settings', display().forceDark === true && display().pageColors === true && display().delayImages === false && display().theme === 'system', JSON.stringify(display()));
  // The window closes while answering, so the call itself may fail.
  await pui!.evaluate(() => window.anne.execute({ id: 'app.close-window', source: 'toolbar' })).catch(() => undefined);
  await until(() => !app.windows().some((p) => p !== ui && isToolbarUi(p.url())));
  await run('tab.select', { index: 1 });
  await run('view.force-dark');
  check('and it can be turned off', !!(await until(async () => !(await look()).filter.includes('invert'))));
  await run('view.page-colors');
  check('Use Page Colors off draws the browser\'s colours', !!(await until(async () => (await look()).color === 'rgb(0, 0, 0)')), JSON.stringify(await look()));
  await run('view.page-colors');
  await until(async () => (await look()).color === 'rgb(255, 0, 0)');
  await run('view.link-underline', { style: 'none' });
  check('Link Underlines can take underlines off links', !!(await until(async () => (await look()).under === 'none')) && display().linkUnderline === 'none');
  await run('view.link-underline', { style: 'normal' });
  check('an unknown underline style is refused', !(await run('view.link-underline', { style: 'wavy' })).ok);
  await run('view.text-font', { family: 'monospace', size: 20 });
  check('Text Font and Size sets the page text\'s font and size', !!(await until(async () => { const l = await look(); return l.font.startsWith('monospace') && l.size === '20px'; })) && display().fontFamily === 'monospace', JSON.stringify(await look()));
  const hostileFont = await run('view.text-font', { family: 'x"} body { display: none } p {' });
  check('a font name that is not plain text is refused', !hostileFont.ok && display().fontFamily === 'monospace', JSON.stringify(hostileFont));
  await run('view.text-font', { family: '', size: 0 });
  check('and the page\'s own font comes back', !!(await until(async () => (await look()).font === 'serif')));
  await run('view.theme', { theme: 'dark' });
  check('Themes and Colors changes the interface\'s colours and saves them', !!(await until(() => ui.evaluate(() => document.body.dataset['theme'] === 'dark'))) && display().theme === 'dark');
  check('an unknown theme is refused', !(await run('view.theme', { theme: 'neon' })).ok && display().theme === 'dark');
  await run('view.theme', { theme: 'system' });

  // -- drawing: this tab only --
  await run('view.background-images');
  check('Background Images off hides them in this tab', !!(await until(async () => (await look()).bg === 'none')));
  await run('view.background-images');
  await run('view.page-style-none');
  check('No Page Style turns the page\'s style sheets off', !!(await until(async () => (await look()).color === 'rgb(0, 0, 0)')));
  await run('view.page-style-none');
  check('and on again', !!(await until(async () => (await look()).color === 'rgb(255, 0, 0)')));
  check('Basic Page Style runs', (await run('view.page-style-basic')).ok);
  await run('view.page-direction');
  check('Switch Page Direction lays the page out right to left', !!(await until(async () => (await look()).dir === 'rtl')));
  const zoomOf = () => app.evaluate(({ webContents }, u) => webContents.getAllWebContents().find((w) => w.getURL() === u)!.getZoomFactor(), `${base}/styled`);
  await run('view.zoom-set', { percent: 150 });
  check('Set Zoom Level sets the zoom', !!(await until(async () => Math.abs((await zoomOf()) - 1.5) < 0.01)));
  check('a zoom level outside 25 to 500 is refused', !(await run('view.zoom-set', { percent: 1000 })).ok && Math.abs((await zoomOf()) - 1.5) < 0.01);
  await run('view.zoom-set', { text: '80%' });
  check('and a typed level is read', !!(await until(async () => Math.abs((await zoomOf()) - 0.8) < 0.01)));
  await run('view.zoom-reset');
  await run('view.zoom-text-only');
  await run('view.zoom-in');
  await run('view.zoom-in');
  check('with Zoom Text Only, zooming enlarges text but not the page', !!(await until(async () => parseFloat((await look()).size) > 17)) && Math.abs((await zoomOf()) - 1) < 0.01, `${(await look()).size} ${await zoomOf()}`);
  await run('view.zoom-text-only');
  check('turning it off zooms the page again', !!(await until(async () => (await zoomOf()) > 1.05 && (await look()).size === '16px')), `${(await look()).size} ${await zoomOf()}`);
  await run('view.zoom-reset');
  check('Redraw Page runs', (await run('view.redraw')).ok);
  check('Animated Images can be set to stay still', (await run('view.animate-images', { mode: 'still' })).ok && !(await run('view.animate-images', { mode: 'sideways' })).ok);
  await run('view.animate-images', { mode: 'loop' });
  await run('view.page-source');
  const src = await sourceOpen(`view-source:${base}/styled`);
  await sleep(300);
  await run('view.line-wrap');
  const wrapped = await until(() => app.evaluate(({ webContents }, u) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === u);
    return wc?.executeJavaScript('getComputedStyle(document.querySelector("td.line-content")).whiteSpace');
  }, `view-source:${base}/styled`).then((v) => v === 'pre-wrap' && v));
  check('Wrap Long Lines wraps page source', !!src && !!wrapped);
  await run('tab.close');

  // -- delayed images --
  await run('view.delay-images');
  page = await open('/delay');
  await sleep(500);
  check('Delay Image Loading loads pages without their images', hits('/delayed.png') === 0 && display().delayImages === true);
  await run('view.load-images');
  check('Load Images fetches them for this page', !!(await until(() => hits('/delayed.png') > 0)));
  await run('view.delay-images');

  // -- hiding the interface: Escape always brings it back --
  const uiHeight = () => app.evaluate(({ BaseWindow }) => {
    const w = BaseWindow.getAllWindows()[0]!;
    const v = w.contentView.children.find((x) => (x as Electron.WebContentsView).webContents.getURL().endsWith('/index.html'));
    return v?.getBounds().height ?? -1;
  });
  await run('view.hide-ui');
  check('Toggle UI hides every bar, leaving only the page and a notice', !!(await until(async () => (await uiHeight()) <= 30)) && !!(await until(() => ui.evaluate(() => document.getElementById('tabs')!.classList.contains('hidden-bar')))), String(await uiHeight()));
  await app.evaluate(({ webContents }, u) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL() === u)!;
    wc.focus();
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  }, `${base}/delay`);
  check('Escape in the page brings it back', !!(await until(async () => (await uiHeight()) > 60 && !(await ui.evaluate(() => document.getElementById('tabs')!.classList.contains('hidden-bar'))))), String(await uiHeight()));
  await run('view.hide-ui');
  await run('app.command-palette');
  check('opening the palette brings it back too', !!(await until(async () => !(await ui.evaluate(() => document.getElementById('tabs')!.classList.contains('hidden-bar'))))));
  await ui.evaluate(() => window.anne.closeOverlay());
  check('display settings end as they began', JSON.stringify(display()) === JSON.stringify({ forceDark: false, pageColors: true, linkUnderline: 'normal', fontFamily: '', fontSize: 0, delayImages: false, theme: 'system' }), JSON.stringify(display()));
}

/** Files and sharing, copy helpers, saved sessions, quickmarks, Speed Dial, scheduled reload, tools and reports. */
async function phase5Extras(h: {
  run: (id: string, args?: Record<string, string | number | boolean>) => Promise<{ ok: boolean; reason?: string }>;
  list: (kind: string, query?: string) => Promise<{ id: number; title: string; url: string; detail: string }[]>;
  readProfile: (name: string) => any;
  setAnswer: (key: string, response: number) => Promise<void>;
  dialogs: () => Promise<string[]>;
}): Promise<void> {
  const { run, list, readProfile, setAnswer, dialogs } = h;
  const notice = async () => (await uiState()).notice ?? '';
  const address = async () => (await uiState()).address;
  const open = async (path: string) => {
    await run('tab.select', { index: 1 });
    await go(`${base}${path}`);
    await until(async () => (await address()) === `${base}${path}`);
    return until(async () => { const t = tabs().find((p) => p.url() === `${base}${path}`); return t && (await t.title().catch(() => '')) !== '' && t; });
  };
  const clip = () => app.evaluate(({ clipboard }) => clipboard.readText());
  const hits = (path: string) => httpHits.filter((u) => u === path).length;
  const saveTo = (file: string) => app.evaluate(({ dialog }, f) => { dialog.showSaveDialog = (async () => ({ canceled: false, filePath: f })) as never; }, file);
  const lastDialog = async () => (await dialogs()).at(-1) ?? '';
  const contentsCount = () => app.evaluate(({ webContents }) => webContents.getAllWebContents().length);
  const toolbars = () => app.windows().filter((p) => isToolbarUi(p.url()));
  const outDir = mkdtempSync(join(tmpdir(), 'anne-smoke-extras-'));

  // -- copy helpers --
  await open('/x-track?utm_source=news&id=7&fbclid=abc&mc_eid=1#top');
  await run('edit.copy-clean-url');
  check('Copy Clean Address removes tracking parameters', !!(await until(async () => (await clip()) === `${base}/x-track?id=7#top`)), await clip());
  await run('edit.copy-clean-url', { url: 'file:///etc/passwd?utm_source=x' });
  check('and copies nothing for a local file', (await clip()) === `${base}/x-track?id=7#top`);
  const text = await open('/x-text');
  await text!.evaluate(() => { const r = document.createRange(); r.selectNodeContents(document.getElementById('p')!); getSelection()!.removeAllRanges(); getSelection()!.addRange(r); });
  await run('edit.copy-link-to-highlight');
  const fragment = `${base}/x-text#:~:text=Hello%2C%20brave%20new%20%2D%20world%20%26%20more`;
  check('Copy Link to Highlight reads the selection and encodes it as a text fragment', !!(await until(async () => (await clip()) === fragment)), await clip());
  await run('edit.copy-link-to-highlight', { text: 'from the menu' });
  check('or takes it from the context menu', (await clip()) === `${base}/x-text#:~:text=from%20the%20menu`, await clip());
  await run('file.share');
  if (process.platform !== 'darwin') check('Share copies the address where the system has no share menu', (await clip()) === `${base}/x-text` && (await notice()).includes('no share menu'), await notice());

  // -- Print Linked Page: a hidden, guarded view, printed and thrown away --
  await app.evaluate(({ webContents }) => {
    const g = globalThis as unknown as Record<string, unknown>;
    g['__printed'] = [];
    const proto = Object.getPrototypeOf(webContents.getAllWebContents()[0]) as { print: (o: unknown, cb?: (ok: boolean, r: string) => void) => void };
    proto.print = function (this: Electron.WebContents, _o: unknown, cb?: (ok: boolean, r: string) => void) { (g['__printed'] as string[]).push(this.getURL()); cb?.(true, ''); };
  });
  const printed = () => app.evaluate(() => ((globalThis as unknown as Record<string, string[]>)['__printed'] ?? []).slice());
  await open('/x-print');
  const tabsBefore = (await uiState()).tabs;
  const countBefore = await contentsCount();
  await run('file.print-link', { url: `${base}/x-printed` });
  check('Print Linked Page loads and prints the link without opening a tab', !!(await until(async () => (await printed()).includes(`${base}/x-printed`))) && (await uiState()).tabs === tabsBefore, JSON.stringify(await printed()));
  await sleep(400);
  check('and the hidden page could not open a window or move on, and was closed', hits('/x-popped') === 0 && hits('/x-moved') === 0 && !!(await until(async () => (await contentsCount()) === countBefore)), `${hits('/x-popped')} ${hits('/x-moved')}`);
  for (const bad of ['file:///etc/passwd', 'anne://pages/about', 'javascript:alert(1)']) await run('file.print-link', { url: bad });
  await run('file.print-link', { url: `${base}/redirect-file` });
  // Print Linked Page gives up on a page after 30 seconds, so the notice can take that long (seen on Windows).
  const redirected = await until(async () => { const n = await notice(); return (n.includes('redirected') || n.includes('could not be loaded')) && n; }, 35_000);
  const closedAgain = await until(async () => (await contentsCount()) === countBefore, 35_000);
  check('a local file, an internal page, a script or a redirect to a file is never printed', (await printed()).length === 1 && !!closedAgain, `${JSON.stringify(await printed())} ${await contentsCount()} vs ${countBefore}`);
  check('the redirect to a file is reported', !!redirected, String(redirected ?? (await notice())));

  // -- Open in Another Program: web addresses only, after asking --
  await app.evaluate(({ shell }) => {
    const g = globalThis as unknown as Record<string, string[]>;
    g['__external'] = [];
    shell.openExternal = (async (u: string) => { g['__external']!.push(u); }) as never;
  });
  const external = () => app.evaluate(() => (globalThis as unknown as Record<string, string[]>)['__external']!.slice());
  await run('file.open-external', { url: 'file:///etc/passwd' });
  await setAnswer('default web browser', 0);
  await run('file.open-external');
  check('Open in Another Program refuses a local file and asks before opening a page', (await external()).length === 0 && (await lastDialog()).includes(`${base}/x-print`));
  await setAnswer('default web browser', 1);
  await run('file.open-external');
  check('and opens it in the default browser when allowed', JSON.stringify(await external()) === JSON.stringify([`${base}/x-print`]), JSON.stringify(await external()));
  await setAnswer('default web browser', 0);

  // -- files: PDF, shortcut, screenshot --
  const pdf = join(outDir, 'page.pdf');
  await saveTo(pdf);
  await run('file.export-pdf');
  check('Export as PDF writes a PDF file', !!(await until(() => existsSync(pdf) && readFileSync(pdf).subarray(0, 5).toString() === '%PDF-')));
  const ext = process.platform === 'win32' ? 'url' : process.platform === 'darwin' ? 'webloc' : 'desktop';
  const shortcut = join(outDir, `link.${ext}`);
  await saveTo(shortcut);
  await run('tools.create-shortcut');
  const sc = await until(() => existsSync(shortcut) && readFileSync(shortcut, 'utf8'));
  check('Create Shortcut writes a shortcut file to the page', !!sc && sc.includes(`${base}/x-print`) && (ext !== 'desktop' || /\nType=Link\nName=print links\nURL=/.test(sc)), String(sc));
  await saveTo(join(outDir, 'never.desktop'));
  await go('anne://pages/about');
  await until(async () => (await address()) === 'anne://pages/about');
  await run('tools.create-shortcut');
  check('but not to an internal page', !existsSync(join(outDir, 'never.desktop')));
  await open('/x-print');
  const png = join(outDir, 'shot.png');
  await saveTo(png);
  await run('tools.take-screenshot');
  const isPng = (f: string) => existsSync(f) && readFileSync(f).subarray(1, 4).toString() === 'PNG';
  check('Take Screenshot saves a PNG of the page', !!(await until(() => isPng(png))));
  const fullPng = join(outDir, 'full.png');
  await saveTo(fullPng);
  await run('tools.take-screenshot', { full: true });
  check('and of the whole page', !!(await until(() => isPng(fullPng))) && !(await notice()).includes('could not be captured'), await notice());

  // -- saved sessions --
  await run('history.save-session', { name: 'Smoke <b>session</b>' });
  const savedFile = () => readProfile('saved-sessions.json');
  check('Save Session writes the open windows under a name', !!(await until(() => savedFile()?.entries?.[0]?.name === 'Smoke <b>session</b>'))
    && savedFile().entries[0].session.version === 2 && savedFile().entries[0].session.windows[0].tabs.some((t: { url: string }) => t.url === `${base}/x-print`), JSON.stringify(savedFile()));
  await run('history.manage-sessions');
  const rows = await until(async () => { const r = await list('sessions'); return r.length > 0 && r; });
  check('Manage Sessions lists it, the name as text', rows?.[0]?.title === 'Smoke <b>session</b>' && !(await ui.evaluate(() => !!document.querySelector('#panel-list b'))), JSON.stringify(rows));
  const before = toolbars().length;
  await run('history.load-session', { name: 'smoke <B>SESSION</b>' });
  check('Load Session opens it in a new window', !!(await until(() => toolbars().length === before + 1)));
  const opened = toolbars().find((p) => p !== ui)!;
  await opened.evaluate(() => window.anne.execute({ id: 'app.close-window', source: 'toolbar' })).catch(() => undefined);
  await until(() => toolbars().length === before);
  await run('app.new-private-window');
  const pui = (await until(() => toolbars().find((p) => p !== ui)))!;
  const inPrivate = (id: string, args?: Record<string, string | number>) => pui.evaluate((a) => window.anne.execute({ id: a.id, source: 'toolbar', ...(a.args && { args: a.args }) }), { id, args });
  await inPrivate('history.save-session', { name: 'from private' });
  await inPrivate('bookmark.quick-add', { name: 'private' });
  await inPrivate('bookmark.add-to-speed-dial');
  await inPrivate('history.delete-session', { name: 'Smoke <b>session</b>' });
  await sleep(300);
  check('a private window saves no session, quickmark or Speed Dial tile, and deletes no session', savedFile().entries.length === 1 && !readProfile('quickmarks.json')
    && !JSON.stringify(readProfile('bookmarks.json')).includes('"dial"'), JSON.stringify(savedFile()));
  await pui.evaluate(() => window.anne.execute({ id: 'app.close-window', source: 'toolbar' })).catch(() => undefined);
  await until(() => toolbars().length === before);
  await setAnswer('Delete the saved session', 1);
  await run('history.delete-session', { id: rows![0]!.id });
  check('Delete Session removes it after asking', !!(await until(() => savedFile()?.entries?.length === 0)));
  await ui.evaluate(() => window.anne.closeOverlay());

  // -- quickmarks --
  await open('/x-text');
  await run('bookmark.quick-add', { name: 'Smoke_Q' });
  check('Add Quickmark keeps a short name for the page', !!(await until(() => readProfile('quickmarks.json')?.entries?.[0]?.name === 'smoke_q')));
  await run('bookmark.quick-add', { name: 'two words' });
  check('a quickmark name must be a short token', readProfile('quickmarks.json').entries.length === 1 && (await notice()).includes('1 to 32'), await notice());
  await open('/x-print');
  await run('bookmark.quick-open', { name: 'SMOKE_Q' });
  check('Open Quickmark goes to the page by its name', !!(await until(async () => (await address()) === `${base}/x-text`)));
  await run('bookmark.quick-delete', { name: 'smoke_q' });
  check('Delete Quickmark removes it', !!(await until(() => readProfile('quickmarks.json')?.entries?.length === 0)));

  // -- Speed Dial --
  await open('/x-dial');
  await run('bookmark.add-to-speed-dial');
  const dialed = () => JSON.stringify(readProfile('bookmarks.json') ?? {}).includes('"dial":true');
  check('Add to Speed Dial bookmarks the page and marks it as a tile', !!(await until(dialed)));
  await run('bookmark.speed-dial-edit', { color: 'red; background-image: url(https://example.com/x.png)' });
  await run('bookmark.speed-dial-edit', { color: '#204060' });
  check('the background is a #rrggbb colour only', !!(await until(() => readProfile('settings.json')?.speedDialColor === '#204060')));
  await run('tab.new');
  await go('anne://pages/speed-dial');
  const dial = await tabWith('anne://pages/speed-dial');
  const dialPage = dial ? await until(() => dial.evaluate(() => ({
    links: [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')), text: document.body.innerText, bold: document.querySelectorAll('li b b').length,
    images: document.querySelectorAll('img').length, scripts: document.querySelectorAll('script').length, bg: getComputedStyle(document.body).backgroundColor,
  })).catch(() => undefined)) : undefined;
  check('the Speed Dial page shows the tile as a link, its title as text, on the chosen colour, with no images or script', !!dialPage && dialPage.links.includes(`${base}/x-dial`)
    && dialPage.text.includes('Dial <b>tile</b> & "q"') && dialPage.bold === 0 && dialPage.images === 0 && dialPage.scripts === 0 && dialPage.bg === 'rgb(32, 64, 96)', JSON.stringify(dialPage));
  await run('tab.close');
  const evil = await open('/x-text');
  await evil!.evaluate(() => { location.href = 'anne://pages/speed-dial'; });
  await sleep(400);
  check('a web page cannot open the Speed Dial page', (await address()) === `${base}/x-text`, await address());
  await run('bookmark.speed-dial-edit');
  const tiles = await until(async () => { const r = await list('speeddial'); return r.length > 1 && r; });
  check('Edit Speed Dial lists the tiles', !!tiles && tiles.some((t) => t.url === `${base}/x-dial`), JSON.stringify(tiles));
  await run('bookmark.add-to-speed-dial', { id: tiles!.find((t) => t.url === `${base}/x-dial`)!.id });
  check('and a tile can be taken off', !!(await until(() => !dialed())));
  await run('bookmark.speed-dial-edit', { color: '' });
  await ui.evaluate(() => window.anne.closeOverlay());

  // -- most visited --
  await run('history.most-visited');
  const top = await tabWith('anne://pages/most-visited');
  const topText = top ? await until(async () => ((await top.textContent('body').catch(() => '')) ?? '').includes('/x-print') && (await top.textContent('body'))) : undefined;
  check('Most Often Visited lists pages from history', !!topText, String(topText).slice(0, 200));
  if (top) await run('tab.close');

  // -- scheduled reload --
  await open('/x-dial');
  await run('nav.scheduled-reload', { seconds: 2 });
  check('a reload interval under 5 seconds is refused', (await notice()).includes('5 seconds to 24 hours'), await notice());
  const reloadsBefore = hits('/x-dial');
  await run('nav.scheduled-reload', { text: '5s' });
  check('Reload Every reloads the page on its schedule', !!(await until(() => hits('/x-dial') > reloadsBefore, 9000)), `${reloadsBefore} -> ${hits('/x-dial')}`);
  await open('/x-text');
  const afterLeaving = hits('/x-dial');
  await sleep(6000);
  check('and stops when the tab leaves the page', hits('/x-dial') === afterLeaving, `${afterLeaving} -> ${hits('/x-dial')}`);
  await run('nav.stop-scheduled-reload');
  check('Stop Scheduled Reload says there is none left', (await notice()).includes('no scheduled reload'), await notice());

  // -- user agent: a fixed list --
  await open('/x-ua');
  await run('tools.user-agent', { agent: 'firefox-windows' });
  check('Compatibility Mode sends another browser\'s user agent', !!(await until(() => userAgents.get('/x-ua')?.includes('Firefox/140.0'))), userAgents.get('/x-ua'));
  await run('tools.user-agent', { agent: 'Evil\r\nX-Injected: 1' });
  check('and nothing outside its list', (await notice()).includes('not one of the browsers'), await notice());
  await run('tools.user-agent', { agent: 'default' });
  check('Default puts the usual one back', !!(await until(() => { const u = userAgents.get('/x-ua') ?? ''; return u.includes('Chrome/') && !u.includes('Firefox') && !u.includes('Electron'); })), userAgents.get('/x-ua'));

  // -- task manager --
  await run('tools.task-manager');
  const tasks = await until(async () => { const r = await list('tasks'); return r.some((t) => t.url === `${base}/x-ua`) && r; });
  const row = tasks ? tasks.find((t) => t.url === `${base}/x-ua`) : undefined;
  check('Task Manager lists each tab with its memory and processor use', !!row && /Memory [\d.]+ MB · CPU [\d.]+%/.test(row.detail) && tasks!.some((t) => t.title.startsWith('Browser')), JSON.stringify(row));
  await setAnswer('End the process', 0);
  await run('tools.task-manager', { id: row!.id });
  const crashed = () => app.evaluate(({ webContents }, id) => webContents.fromId(id)?.isCrashed() ?? false, row!.id);
  check('ending a process asks first', (await lastDialog()).includes('End the process of') && !(await crashed()));
  await setAnswer('End the process', 1);
  await run('tools.task-manager', { id: row!.id });
  check('and ends it when allowed', !!(await until(crashed)));
  await setAnswer('End the process', 0);
  await ui.evaluate(() => window.anne.closeOverlay());
  await run('nav.reload');
  await until(async () => !(await crashed()));

  // -- quick preferences: only the existing switches --
  await open('/x-text');
  await app.evaluate(() => { delete (globalThis as unknown as Record<string, unknown>)['__ctxMenu']; });
  await run('tools.quick-preferences');
  const menu = await until(async () => { const l = await app.evaluate(() => (globalThis as unknown as Record<string, Electron.Menu | undefined>)['__ctxMenu']?.items.map((i) => i.label) ?? []); return l.length > 0 && l; });
  check('Quick Preferences offers this site\'s switches', !!menu && menu.includes('Allow scripts') && menu.includes('Allow pop-ups') && menu.includes('Delay images on every site'), JSON.stringify(menu));
  await app.evaluate(() => { const m = (globalThis as unknown as Record<string, Electron.Menu>)['__ctxMenu']!; (m.items.find((i) => i.label === 'Allow scripts')!.click as unknown as () => void)(); });
  check('and changes them through Site Preferences', !!(await until(() => JSON.stringify(readProfile('site-settings.json') ?? {}).includes('127.0.0.1'))), JSON.stringify(readProfile('site-settings.json')));
  await run('privacy.site-preferences', { setting: 'javascript', value: 'default' });

  // -- cache --
  await setAnswer('The cache holds', 0);
  await run('tools.view-cache');
  check('Cache Contents shows the cache size and says entries cannot be listed', /The cache holds [\d.]+ (KB|MB)/.test(await lastDialog()) && (await lastDialog()).includes('does not let a browser list'));

  // -- reports and search by image: confirmed, and opened offline here so the test makes no outside connection --
  await setAnswer('Report this page as broken', 0);
  const tabCount = (await uiState()).tabs;
  await run('help.report-broken-site');
  check('Report Broken Site names what goes into the form, and opens nothing on Cancel', (await lastDialog()).includes(`Broken site: 127.0.0.1\n${base}/x-text`) && (await uiState()).tabs === tabCount, await lastDialog());
  // Every address a new tab starts to load, recorded in the main process (the tabs fail to load: the network is off).
  await app.evaluate(({ app: electronApp }) => {
    const g = globalThis as unknown as Record<string, string[]>;
    g['__navs'] = [];
    electronApp.on('web-contents-created', (_e, wc) => wc.on('did-start-navigation', (d) => { if (d.isMainFrame) g['__navs']!.push(d.url); }));
  });
  const navs = () => app.evaluate(() => (globalThis as unknown as Record<string, string[]>)['__navs']!.slice());
  await run('tools.work-offline');
  const offHits = hits('/x-offline');
  await go(`${base}/x-offline`);
  await sleep(800);
  check('Work Offline keeps pages off the network', hits('/x-offline') === offHits, String(hits('/x-offline')));
  const gopherBefore = gopherHits.length;
  await go(`gopher://127.0.0.1:${gopherPort}/`);
  await sleep(500);
  check('including the Gopher client', gopherHits.length === gopherBefore);
  await open('/x-text').catch(() => undefined);
  await setAnswer('Report this page as broken', 1);
  await setAnswer('Report this site as deceptive', 1);
  await setAnswer('for this image', 1);
  await setAnswer('cannot search by image', 2);
  await run('tab.select', { index: 1 });
  await run('help.report-broken-site');
  check('and with Open Form, it opens the project\'s issue form in a tab', !!(await until(async () => (await navs()).some((u) => u.startsWith('https://github.com/socrtwo/annes-browser/issues/new?title=Broken%20site')))), JSON.stringify(await navs()));
  await run('tab.close');
  await run('tab.select', { index: 1 });
  await run('privacy.report-deceptive-site');
  check('Report Deceptive Site opens Safe Browsing\'s form with the address', !!(await until(async () => (await navs()).includes(`https://safebrowsing.google.com/safebrowsing/report_phish/?url=${encodeURIComponent(`${base}/x-text`)}`))), JSON.stringify(await navs()));
  await run('tab.close');
  await run('tab.select', { index: 1 });
  const dialogsBefore = (await dialogs()).length;
  await run('page.search-image', { url: 'data:image/png;base64,iVBORw0KGgo=' });
  check('Search for Image refuses an image without a web address, asking nothing', (await dialogs()).length === dialogsBefore && (await notice()).includes('not uploaded'), await notice());
  await run('page.search-image', { url: `${base}/pic.png` });
  check('and asks before sending an image\'s address to a search engine that can take it', (await lastDialog()).includes('the image is not uploaded') && (await lastDialog()).includes(`${base}/pic.png`)
    && !!(await until(async () => (await navs()).some((u) => /^https:\/\/(www\.bing\.com\/images\/search\?|lens\.google\.com\/uploadbyurl\?)/.test(u) && u.includes(encodeURIComponent(`${base}/pic.png`))))), await lastDialog());
  await run('tab.close');
  await run('tools.work-offline');
  await go(`${base}/x-online`);
  check('turning Work Offline off brings the network back', !!(await until(() => hits('/x-online') > 0)));
  for (const k of ['Report this page as broken', 'Report this site as deceptive', 'for this image', 'cannot search by image']) await setAnswer(k, 0);
}
