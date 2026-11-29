import type { WebContents } from 'electron';

/**
 * Reading and filling forms in a page, for saved logins and contact details.
 *
 * Rules that hold for everything here:
 *  - It runs only when the user chose a command; nothing is filled or read on page load.
 *  - The code runs in an isolated JavaScript world: it shares the page's DOM but not its
 *    script objects, so a page cannot replace the functions it uses or read its variables.
 *  - Only the top-level document is touched, never a frame: an embedded third-party frame
 *    gets nothing.
 *  - Only fields a person can see are read or filled (not hidden, tiny, transparent or
 *    off-screen ones), so a page cannot harvest details into fields the user never saw.
 *  - Filling a login checks the document's origin again inside the page, in the same step
 *    that writes the values, so a navigation in between cannot redirect a password.
 */

const WORLD = 1001;

/** JavaScript source shared by the scripts below. */
const HELPERS = `
  const visible = (el, allowReadOnly) => {
    if (!(el instanceof HTMLElement) || el.disabled || (!allowReadOnly && el.readOnly)) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) return false;
    if (r.right + scrollX <= 0 || r.bottom + scrollY <= 0) return false;
    for (let n = el; n instanceof HTMLElement; n = n.parentElement) {
      const st = getComputedStyle(n);
      if (st.display === 'none' || st.visibility !== 'visible' || Number(st.opacity) < 0.1) return false;
    }
    return true;
  };
  const isText = (el) => el instanceof HTMLInputElement && ['text', 'email', 'tel', ''].includes((el.getAttribute('type') || '').toLowerCase());
  const setValue = (el, v) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const passwordField = (needValue) => {
    const all = [...document.querySelectorAll('input[type=password]')].filter((e) => visible(e, false) && (!needValue || e.value));
    const active = document.activeElement;
    return all.find((e) => e === active) || all.find((e) => active && e.form && e.form === active.form) || all[0];
  };
  const userFieldFor = (field) => {
    let found;
    for (const e of (field.form || document).querySelectorAll('input')) {
      if (isText(e) && visible(e, true) && (e.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING)) found = e;
    }
    return found;
  };
`;

const run = (wc: WebContents, body: string): Promise<unknown> =>
  wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: `(() => { ${HELPERS} ${body} })()` }], false);

export interface PageLogin { origin: string; username: string; password: string }

/** The login typed into the page's visible password form, if there is one. */
export async function readLogin(wc: WebContents): Promise<PageLogin | undefined> {
  const r = await run(wc, `
    const field = passwordField(true);
    if (!field) return null;
    const user = userFieldFor(field);
    return { origin: location.origin, username: String(user ? user.value : '').slice(0, 500), password: String(field.value).slice(0, 1001) };
  `).catch(() => null);
  if (typeof r !== 'object' || r === null) return undefined;
  const { origin, username, password } = r as Record<string, unknown>;
  if (typeof origin !== 'string' || typeof username !== 'string' || typeof password !== 'string' || !password) return undefined;
  return { origin, username, password };
}

export type FillResult = 'filled' | 'origin' | 'no-field' | 'failed';

/** Put a saved login into the page's visible password form, only if the document is still at `origin`. */
export async function fillLogin(wc: WebContents, origin: string, username: string, password: string): Promise<FillResult> {
  const r = await run(wc, `
    if (location.origin !== ${JSON.stringify(origin)}) return 'origin';
    const field = passwordField(false);
    if (!field) return 'no-field';
    const user = userFieldFor(field);
    if (user && !user.readOnly && ${JSON.stringify(username)}) setValue(user, ${JSON.stringify(username)});
    setValue(field, ${JSON.stringify(password)});
    return 'filled';
  `).catch(() => 'failed');
  return r === 'filled' || r === 'origin' || r === 'no-field' ? r : 'failed';
}

export const CONTACT_FIELDS = ['name', 'email', 'phone', 'address', 'city', 'postcode', 'country'] as const;
export type ContactField = (typeof CONTACT_FIELDS)[number];
export type Contact = Record<ContactField, string>;

/**
 * Fill the form the cursor is in with contact details: empty, visible text fields only,
 * matched by their `autocomplete` hint or, failing that, their name. Returns what was filled.
 */
export async function fillContact(wc: WebContents, contact: Contact): Promise<ContactField[] | 'no-form'> {
  const r = await run(wc, `
    const data = ${JSON.stringify(contact)};
    const active = document.activeElement;
    const form = active && active.form;
    if (!form) return 'no-form';
    const HINTS = { name: 'name', email: 'email', tel: 'phone', 'tel-national': 'phone', 'street-address': 'address', 'address-line1': 'address',
      'address-level2': 'city', 'postal-code': 'postcode', 'country-name': 'country' };
    const NAMES = [[/e-?mail/, 'email'], [/phone|mobile|(^|[^a-z])tel/, 'phone'], [/post|zip/, 'postcode'], [/city|town/, 'city'], [/country/, 'country'],
      [/address|street/, 'address'], [/^(full|your)?[-_]?name$|fullname/, 'name']];
    const kindOf = (el) => {
      for (const t of (el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/)) if (Object.hasOwn(HINTS, t)) return HINTS[t];
      const label = ((el.getAttribute('name') || '') + ' ' + (el.id || '')).toLowerCase();
      for (const [re, k] of NAMES) if (re.test(label)) return k;
      return undefined;
    };
    const filled = [];
    for (const el of form.elements) {
      if (!isText(el) || !visible(el, false) || el.value) continue;
      const k = kindOf(el);
      if (k && data[k]) { setValue(el, data[k]); filled.push(k); }
    }
    return filled;
  `).catch(() => []);
  if (r === 'no-form') return 'no-form';
  return Array.isArray(r) ? r.filter((k): k is ContactField => (CONTACT_FIELDS as readonly string[]).includes(k as string)) : [];
}
