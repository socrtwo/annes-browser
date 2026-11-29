import { app, type Session, type WebContents } from 'electron';
import { mediaPermission, type PermissionPolicy } from '../core/security/permissions.ts';
import { withCharset } from '../core/encoding.ts';
import { redactHeaders } from '../core/content.ts';
import { NO_SCRIPT_CSP, type SiteSettings } from '../core/security/site-settings.ts';
import { CHROME_ORIGIN, INTERNAL_SCHEME, RUFFLE_SCHEME } from '../core/security/url-policy.ts';

/**
 * Two sessions, never mixed:
 *  - the UI session holds only the browser's own interface and has no network access;
 *  - the web session holds everything the user browses.
 * They have separate storage, separate protocol handlers and separate rules.
 */
export const UI_PARTITION = 'anne-ui';
export const WEB_PARTITION = 'persist:web';

let privateCount = 0;
/** A fresh in-memory partition for one private window. Nothing in it is written to disk. */
export function newPrivatePartition(): string {
  return `anne-private-${++privateCount}`;
}

/** Renderer settings for web content. Nothing here may be loosened per tab. */
export function webPreferences(partition: string) {
  return { ...WEB_PREFERENCES_BASE, partition };
}

const WEB_PREFERENCES_BASE = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  experimentalFeatures: false,
  webviewTag: false,
  navigateOnDragDrop: false,
  safeDialogs: true,
  spellcheck: true,
} as const;

/** Renderer settings for the browser UI: sandboxed, with only the preload bridge. */
export function uiPreferences(preload: string) {
  return {
    partition: UI_PARTITION,
    preload,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true,
    webviewTag: false,
    navigateOnDragDrop: false,
    spellcheck: false,
    devTools: !app.isPackaged,
  } as const;
}

/**
 * Tabs (by WebContents id) where the user has turned Flash emulation on.
 * Only these may load the emulator's files, so other pages cannot probe for
 * them to identify the browser.
 */
export const flashTabs = new Set<number>();

/**
 * Tabs (by WebContents id) whose page is being loaded without images (Delay Image Loading).
 * Load Images takes a tab out until its next page.
 */
export const heldImageTabs = new Set<number>();

/** Work Offline: while on, every web session has its network turned off (and Gopher is refused). For this run only. */
export const netState = { offline: false };

/** The response headers of each tab's last main document, for Show HTTP Headers. Secret values are removed as they arrive. */
export interface DocumentHeaders { url: string; status: string; headers: [string, string][] }
export const documentHeaders = new Map<number, DocumentHeaders>();
const MAX_DOCUMENT_HEADERS = 300;

function originOf(url: string | undefined): string | undefined {
  try { return url ? new URL(url).origin : undefined; } catch { return undefined; }
}

/** What the certificate of a site looked like when Chromium last verified it. */
export interface CertificateSummary {
  subject: string;
  issuer: string;
  validFrom: number;
  validTo: number;
  fingerprint: string;
  /** Chromium's own verdict, e.g. `net::OK`. */
  verification: string;
}

const certificates = new Map<string, CertificateSummary>();
const MAX_CERTIFICATES = 500;

export function certificateFor(hostname: string): CertificateSummary | undefined {
  return certificates.get(hostname.toLowerCase());
}

/**
 * Repair Text Encoding: tabs (by WebContents id) whose page is to be read in a chosen encoding.
 * Applies to that one address in that one tab.
 */
export const encodingOverrides = new Map<number, { url: string; charset: string }>();

/**
 * `mayConnect` resolves once the session's proxy setting has been applied: true if traffic may
 * flow. Requests wait for it, so nothing leaves directly while a proxy is still being set.
 */
export function hardenWebSession(ses: Session, policy: PermissionPolicy<WebContents>, site: SiteSettings, mayConnect: () => Promise<boolean>): void {
  // Present as the underlying engine. Naming the app adds a fingerprint and breaks user-agent checks.
  ses.setUserAgent(ses.getUserAgent().replace(/\s(Electron|annes-browser)\/\S+/gi, ''));

  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    // Only the top-level page's own origin may ask; embedded third-party frames may not.
    const origin = details.isMainFrame === false ? undefined : originOf(details.requestingUrl ?? wc?.getURL());
    if (!origin || !wc) return callback(false);
    const name = permission === 'media' ? mediaPermission((details as { mediaTypes?: string[] }).mediaTypes) : permission;
    policy.request(origin, name, wc).then(callback, () => callback(false));
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
    const name = permission === 'media' ? mediaPermission([(details as { mediaType?: string }).mediaType ?? '']) : permission;
    return policy.check(requestingOrigin, name);
  });
  ses.setDevicePermissionHandler(() => false);

  // Record certificates for Page Info. The callback value -3 means "use Chromium's own
  // verification result": this hook only observes, and must never accept a certificate
  // Chromium rejected.
  ses.setCertificateVerifyProc((request, callback) => {
    const c = request.certificate;
    if (certificates.size >= MAX_CERTIFICATES) certificates.delete(certificates.keys().next().value!);
    certificates.set(request.hostname.toLowerCase(), {
      subject: c.subjectName, issuer: c.issuerName, validFrom: c.validStart * 1000, validTo: c.validExpiry * 1000,
      fingerprint: c.fingerprint, verification: request.verificationResult,
    });
    callback(-3);
  });

  // Requests the navigation policy cannot see (subresources) get a second check here.
  ses.webRequest.onBeforeRequest(async (details, callback) => {
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(details.url)?.[1]?.toLowerCase();
    // Work Offline: the engine's offline emulation is on too, but this is what makes it certain.
    if (netState.offline && (scheme === 'http' || scheme === 'https' || scheme === 'ws' || scheme === 'wss')) return callback({ cancel: true });
    if ((scheme === 'http' || scheme === 'https' || scheme === 'ws' || scheme === 'wss') && !(await mayConnect().catch(() => false))) return callback({ cancel: true });
    const type = details.resourceType;
    if (type === 'image' && heldImageTabs.has(details.webContentsId ?? -1)) return callback({ cancel: true });
    // Gopher opens raw TCP connections: allow it only as a top-level page the user can see,
    // never as an image, frame, script or fetch issued by a page.
    if (scheme === 'gopher' && type !== 'mainFrame') return callback({ cancel: true });
    // The Flash emulator's files load only in tabs where the user enabled it, and never as a page.
    if (scheme === RUFFLE_SCHEME && (type === 'mainFrame' || type === 'subFrame' || !flashTabs.has(details.webContentsId ?? -1))) {
      return callback({ cancel: true });
    }
    // Internal pages are documents, never subresources of web pages.
    if (scheme === INTERNAL_SCHEME && type !== 'mainFrame') return callback({ cancel: true });
    // HTTPS-only: a top-level http:// page is requested over https:// instead. There is no silent
    // fallback: if the site has no HTTPS the load fails and the user decides whether to except it.
    if (type === 'mainFrame' && scheme === 'http') {
      const upgraded = site.httpsUpgrade(details.url);
      if (upgraded) return callback({ redirectURL: upgraded });
    }
    callback({});
  });

  // Referrer switch: cross-site requests from a site with it off carry no Referer header.
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = details.requestHeaders;
    // A service worker can answer for a page without the response passing the script switch below.
    // Where scripts are off, no worker script is fetched, so none can be installed or updated.
    const worker = Object.keys(headers).find((h) => h.toLowerCase() === 'service-worker');
    if (worker && site.blocksScripts(details.url)) return callback({ cancel: true });
    const name = Object.keys(headers).find((h) => h.toLowerCase() === 'referer');
    if (name && site.stripsReferrer(details.url, headers[name] || details.referrer)) delete headers[name];
    callback({ requestHeaders: headers });
  });

  // JavaScript switch: documents of a site with scripts off (and frames inside its pages) get an
  // extra `script-src 'none'` policy. It is added beside the page's own policies, which a browser
  // combines by taking the strictest, so this can only ever remove abilities.
  ses.webRequest.onHeadersReceived((details, callback) => {
    if (details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') return callback({});
    if (details.resourceType === 'mainFrame' && details.webContentsId !== undefined) {
      const id = details.webContentsId;
      documentHeaders.delete(id);
      if (documentHeaders.size >= MAX_DOCUMENT_HEADERS) documentHeaders.delete(documentHeaders.keys().next().value!);
      documentHeaders.set(id, { url: details.url, status: String(details.statusLine ?? '').slice(0, 200), headers: redactHeaders(details.responseHeaders) });
    }
    const headers = { ...(details.responseHeaders ?? {}) };
    let changed = false;
    // Repair Text Encoding: the charset in the Content-Type header outranks the page's own <meta>.
    const override = details.resourceType === 'mainFrame' ? encodingOverrides.get(details.webContentsId ?? -1) : undefined;
    if (override) {
      if (override.url !== details.url) encodingOverrides.delete(details.webContentsId ?? -1);
      else {
        const type = Object.keys(headers).find((h) => h.toLowerCase() === 'content-type');
        const value = withCharset(type ? headers[type]?.[0] : undefined, override.charset);
        if (value) { if (type) delete headers[type]; headers['Content-Type'] = [value]; changed = true; }
      }
    }
    const top = details.resourceType === 'subFrame' ? details.webContents?.getURL() : undefined;
    if (site.blocksScripts(details.url) || (top && site.blocksScripts(top))) {
      const name = Object.keys(headers).find((h) => h.toLowerCase() === 'content-security-policy') ?? 'Content-Security-Policy';
      headers[name] = [...(headers[name] ?? []), NO_SCRIPT_CSP];
      changed = true;
    }
    callback(changed ? { responseHeaders: headers } : {});
  });
}

export function hardenUiSession(ses: Session): void {
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.on('will-download', (event) => event.preventDefault());
  // The interface is local files only. It has no reason to reach the network.
  ses.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !details.url.startsWith(`${CHROME_ORIGIN}/`) && !details.url.startsWith('devtools:') });
  });
}

const known = new WeakSet<WebContents>();

/** Mark a WebContents as one the browser created on purpose (a tab or a window's UI). */
export function adopt(wc: WebContents): void {
  known.add(wc);
}

/**
 * Backstop for anything the window code did not create itself: it may not
 * navigate, open windows or embed other contents.
 */
export function installGlobalGuards(): void {
  app.on('web-contents-created', (_event, wc) => {
    wc.on('will-attach-webview', (event) => event.preventDefault());
    // Give the creator one tick to adopt it; DevTools and unknown contents stay locked down.
    setImmediate(() => {
      if (wc.isDestroyed() || known.has(wc) || wc.getType() === 'remote' || wc.getURL().startsWith('devtools:')) return;
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-navigate', (event) => event.preventDefault());
    });
  });
}
