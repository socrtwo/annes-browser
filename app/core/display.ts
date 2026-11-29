/**
 * How pages are drawn: the user style sheet the browser puts into every page (text size, font,
 * colours, forced dark mode, link underlines, background images, line wrapping), and the stored
 * display settings it is made from.
 *
 * The style sheet is built here from settings and per-tab switches only. Nothing a page supplies
 * is ever put into it: font names are checked against a plain-text pattern and every other value
 * is chosen from a fixed list.
 */

export const LINK_UNDERLINES = ['normal', 'none', 'heavy'] as const;
export type LinkUnderline = (typeof LINK_UNDERLINES)[number];
export const LINK_UNDERLINE_LABELS: Record<LinkUnderline, string> = { normal: 'As the page draws them', none: 'Never', heavy: 'Always, heavy' };

/** Colour schemes for the browser's own interface. 'system' follows the operating system. */
export const THEMES = ['system', 'light', 'dark', 'sepia', 'contrast'] as const;
export type Theme = (typeof THEMES)[number];
export const THEME_LABELS: Record<Theme, string> = { system: 'Follow the system', light: 'Light', dark: 'Dark', sepia: 'Sepia', contrast: 'High contrast' };

/** Generic CSS families, always available. Any other family is an installed font's name. */
export const GENERIC_FONTS = ['serif', 'sans-serif', 'monospace', 'system-ui', 'cursive', 'fantasy'] as const;
export const GENERIC_FONT_LABELS: Record<(typeof GENERIC_FONTS)[number], string> = {
  serif: 'Serif', 'sans-serif': 'Sans-serif', monospace: 'Monospace', 'system-ui': 'System font', cursive: 'Cursive', fantasy: 'Fantasy',
};
/** Base text sizes offered, in CSS pixels (16 is the engine's default). 0 means the page's own. */
export const FONT_SIZES = [0, 12, 14, 16, 18, 20, 24, 28] as const;
export const MIN_FONT_SIZE = 8;
export const MAX_FONT_SIZE = 48;

export const IMAGE_ANIMATIONS = ['loop', 'once', 'still'] as const;
export type ImageAnimation = (typeof IMAGE_ANIMATIONS)[number];

export interface DisplaySetting {
  /** Draw every page dark, by inverting its colours (images are turned back). */
  forceDark: boolean;
  /** Use the colours a page asks for; false draws text black on white with plain link colours. */
  pageColors: boolean;
  linkUnderline: LinkUnderline;
  /** '' for the page's own; a generic family; or an installed font's name. */
  fontFamily: string;
  /** Base text size in pixels, or 0 for the page's own. */
  fontSize: number;
  /** New pages load without images until Load Images is chosen. */
  delayImages: boolean;
  /** The browser interface's colour scheme. */
  theme: Theme;
}

export const DEFAULT_DISPLAY: DisplaySetting = {
  forceDark: false, pageColors: true, linkUnderline: 'normal', fontFamily: '', fontSize: 0, delayImages: false, theme: 'system',
};

/**
 * A font family the user may choose: '', a generic family, or an installed font's name as plain
 * text (letters, digits, spaces, dots, hyphens and underscores; no quotes, so it cannot end the
 * CSS string it is put into).
 */
export function isFontFamily(v: unknown): v is string {
  if (v === '') return true;
  if (typeof v !== 'string' || v.length > 64) return false;
  if ((GENERIC_FONTS as readonly string[]).includes(v)) return true;
  return /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(v) && !/ {2}/.test(v) && v.trim() === v;
}

export function isFontSize(v: unknown): v is number {
  return v === 0 || (typeof v === 'number' && Number.isInteger(v) && v >= MIN_FONT_SIZE && v <= MAX_FONT_SIZE);
}

export function isDisplay(v: unknown): v is DisplaySetting {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const d = v as Record<string, unknown>;
  return Object.keys(d).length === Object.keys(DEFAULT_DISPLAY).length
    && typeof d['forceDark'] === 'boolean' && typeof d['pageColors'] === 'boolean' && typeof d['delayImages'] === 'boolean'
    && (LINK_UNDERLINES as readonly unknown[]).includes(d['linkUnderline'])
    && (THEMES as readonly unknown[]).includes(d['theme'])
    && isFontFamily(d['fontFamily']) && isFontSize(d['fontSize']);
}

/** A family as CSS: a generic keyword as it is, a font name quoted, with a fallback. */
function familyCss(family: string): string {
  // "monospace" alone makes the engine shrink text to its smaller monospace size; repeated, it does not.
  if (family === 'monospace') return 'monospace, monospace';
  return (GENERIC_FONTS as readonly string[]).includes(family) ? family : `"${family}", sans-serif`;
}

/** Switches that belong to one tab and are not stored. */
export interface TabDisplay {
  /** False hides the images drawn behind page text. */
  backgroundImages?: boolean;
  /** Wrap long lines of plain text and page source (true), keep them long (false), or the page's own (undefined). */
  lineWrap?: boolean;
  /** Zoom changes the size of text only. */
  zoomTextOnly?: boolean;
  /** The text zoom used while `zoomTextOnly` is on (1 = 100%). */
  textZoom?: number;
}

const MEDIA_SKIP = 'img, video, picture, canvas, iframe, embed, object, svg image';

/**
 * The one user style sheet put into a page, or undefined when nothing needs changing.
 * `textPercent` is the Text Size setting's scale (100 for Medium).
 */
export function pageCss(textPercent: number, display: DisplaySetting, tab: TabDisplay = {}): string | undefined {
  const rules: string[] = [];
  const zoom = tab.zoomTextOnly && typeof tab.textZoom === 'number' && Number.isFinite(tab.textZoom) ? tab.textZoom : 1;
  const base = display.fontSize > 0 ? display.fontSize / 16 : 1;
  const percent = Math.round(textPercent * zoom * base * 10) / 10;
  if (percent !== 100 && percent > 0) rules.push(`html { font-size: ${percent}% !important; }`);
  if (display.fontFamily) {
    rules.push(`body, body *:not(pre):not(code):not(kbd):not(samp):not(tt):not(var):not(pre *):not(code *) { font-family: ${familyCss(display.fontFamily)} !important; }`);
  }
  if (!display.pageColors) {
    rules.push('html, body, body *:not(img):not(video):not(canvas) { color: #000 !important; background-color: #fff !important; border-color: #888 !important; }');
    rules.push('a:link, a:link * { color: #0000ee !important; } a:visited, a:visited * { color: #551a8b !important; }');
  }
  if (display.linkUnderline === 'none') rules.push('a:any-link, a:any-link * { text-decoration: none !important; }');
  if (display.linkUnderline === 'heavy') {
    rules.push('a:any-link { text-decoration: underline !important; text-decoration-thickness: 0.14em !important; text-underline-offset: 0.18em !important; }');
  }
  if (tab.backgroundImages === false) rules.push('*, *::before, *::after { background-image: none !important; }');
  if (tab.lineWrap === true) rules.push('pre, td.line-content, body > pre { white-space: pre-wrap !important; overflow-wrap: anywhere !important; }');
  if (tab.lineWrap === false) rules.push('pre, td.line-content, body > pre { white-space: pre !important; overflow-wrap: normal !important; }');
  if (display.forceDark) {
    // The page is inverted as a whole and its pictures inverted back, so photographs keep their colours.
    rules.push('html { filter: invert(1) hue-rotate(180deg) !important; background-color: #fff !important; }');
    rules.push(`${MEDIA_SKIP} { filter: invert(1) hue-rotate(180deg) !important; }`);
  }
  return rules.length ? rules.join('\n') : undefined;
}
