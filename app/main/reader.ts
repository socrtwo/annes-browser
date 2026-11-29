import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WebContents } from 'electron';
import { MAX_READER_BLOCK_CHARS, MAX_READER_BLOCKS } from '../core/reader.ts';

/**
 * Reading a page's text for Reader View, and rendering a page to PDF for
 * Print Preview. Both run only when the user chose the command.
 *
 * The extraction runs in an isolated JavaScript world (it shares the DOM, not
 * the page's script objects) and returns plain text blocks. Its result is
 * still treated as untrusted and validated in `core/reader.ts`.
 */

const WORLD = 1002;

const EXTRACT = `(() => {
  const MAX_BLOCKS = ${MAX_READER_BLOCKS}, MAX_CHARS = ${MAX_READER_BLOCK_CHARS};
  const SKIP = 'nav,aside,footer,header,form,script,style,noscript,template,iframe,svg,button,select,textarea,menu,dialog,[hidden],[aria-hidden="true"],[role="navigation"],[role="banner"],[role="contentinfo"],[role="complementary"]';
  const shown = (el) => { const st = getComputedStyle(el); return st.display !== 'none' && st.visibility === 'visible'; };
  const len = (el) => (el.innerText || '').length;
  const candidates = [...document.querySelectorAll('article, main, [role="main"], [itemprop="articleBody"]')].filter(shown);
  let root = candidates.sort((a, b) => len(b) - len(a))[0];
  if (!root || len(root) < 200) {
    // No marked-up article: take the element holding the most paragraph text directly.
    const score = new Map();
    for (const p of document.querySelectorAll('p')) {
      const parent = p.parentElement;
      if (parent && !p.closest(SKIP)) score.set(parent, (score.get(parent) || 0) + (p.innerText || '').length);
    }
    root = [...score.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || document.body;
  }
  const blocks = [];
  if (root) {
    for (const el of root.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,pre,blockquote')) {
      if (blocks.length >= MAX_BLOCKS) break;
      if (el.closest(SKIP) || !shown(el)) continue;
      const tag = el.tagName.toLowerCase();
      // A list item or quote that holds its own paragraphs is covered by those.
      if ((tag === 'li' || tag === 'blockquote') && el.querySelector('p,li,pre')) continue;
      const text = String(tag === 'pre' ? el.textContent : el.innerText || '').slice(0, MAX_CHARS);
      if (!text.trim()) continue;
      if (/^h[1-6]$/.test(tag)) blocks.push({ kind: 'h', level: Number(tag[1]), text });
      else blocks.push({ kind: tag === 'blockquote' ? 'quote' : tag === 'p' && el.closest('blockquote') ? 'quote' : tag, text });
    }
  }
  return { title: String(document.title || '').slice(0, 300), blocks };
})()`;

/** The page's main text as untrusted plain data; undefined if the script could not run. */
export async function extractReaderText(wc: WebContents): Promise<unknown> {
  return wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: EXTRACT }], false).catch(() => undefined);
}

let previewRoot: string | undefined;

/**
 * Render the page as it would print and write the PDF into a new private folder inside the
 * browser's own data folder (not the shared temporary folder, where another user of the computer
 * could prepare a file of the same name). Returns the file. The PDF is produced by the browser
 * engine and is opened by the system's PDF viewer, never inside the browser (plugins stay off).
 */
export async function writePrintPreview(wc: WebContents, root: string): Promise<string> {
  const pdf = await wc.printToPDF({ printBackground: true, generateTaggedPDF: false });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  previewRoot = root;
  const file = join(mkdtempSync(join(root, 'p-')), 'print-preview.pdf');
  // `wx`: the file must not exist yet, so nothing already there is written through.
  writeFileSync(file, pdf, { mode: 0o600, flag: 'wx' });
  return file;
}

/** Delete every preview: called when the browser starts (in case it crashed last time) and when it quits. */
export function removePrintPreviews(root: string | undefined = previewRoot): void {
  if (!root) return;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
