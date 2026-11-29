/**
 * Repair Text Encoding: working out which character encoding a page's bytes
 * are really in, when the server did not say (or said wrongly) and the text
 * shows as garbage.
 *
 * This is a small detector, not a full one. It recognises UTF-8, the common
 * East Asian encodings, Cyrillic (two encodings) and Western European. Anything
 * else needs the encoding to be named by the user.
 */

/** Encodings offered by name, in the order they are listed to the user. */
export const ENCODING_CHOICES: readonly { charset: string; label: string }[] = [
  { charset: 'utf-8', label: 'Unicode (UTF-8)' },
  { charset: 'windows-1252', label: 'Western (Windows-1252)' },
  { charset: 'shift_jis', label: 'Japanese (Shift_JIS)' },
  { charset: 'euc-jp', label: 'Japanese (EUC-JP)' },
  { charset: 'gbk', label: 'Chinese Simplified (GBK)' },
  { charset: 'big5', label: 'Chinese Traditional (Big5)' },
  { charset: 'euc-kr', label: 'Korean (EUC-KR)' },
  { charset: 'windows-1251', label: 'Cyrillic (Windows-1251)' },
];

/** How many bytes of a page are looked at. */
export const MAX_DETECT_BYTES = 512 * 1024;

/**
 * The standard name of an encoding label, or undefined if it is not one a
 * page may be shown in. UTF-16 is left out: a wrong guess there turns the
 * markup itself into noise.
 */
export function canonicalEncoding(label: unknown): string | undefined {
  if (typeof label !== 'string' || label.length > 40 || !/^[A-Za-z0-9._:-]+$/.test(label)) return undefined;
  try {
    const name = new TextDecoder(label).encoding.toLowerCase();
    return name.startsWith('utf-16') || name === 'replacement' ? undefined : name;
  } catch { return undefined; }
}

/** A Content-Type header value that names `charset`; undefined if the response is not text. */
export function withCharset(contentType: string | undefined, charset: string): string | undefined {
  const mime = (contentType ?? '').split(';')[0]!.trim().toLowerCase() || 'text/html';
  if (!/^(text\/[a-z0-9.+-]+|application\/xhtml\+xml)$/.test(mime)) return undefined;
  return `${mime}; charset=${charset}`;
}

function decode(bytes: Uint8Array, charset: string): string | undefined {
  try { return new TextDecoder(charset, { fatal: true }).decode(bytes); } catch { return undefined; }
}

// The most frequent characters of written Chinese, in each script.
const COMMON_SIMPLIFIED = new Set('的一是不了在人有我他这个们中来上大为和国地到以说时要就出会可也你对生能而子那得于着下自之年过发后作里用道行所然家种事成方多经么去法学如都同现当没动面起看定天分还进好小部其些主样理心她本前开但因只从想实日军者意无力它与长把机十民第公此已工使情明性知全三又关点正业外将两高间由问很最重并物手应战向头文体政美相见被利什二等产或新己制身果加西斯月话合回特代内信表化老给世位次度门任常先海通教儿原东声提立及比员解水名真论处走义各入几口认条平系气题活尔更别打女变四神总何电数安少报才结反受目太量再感建务做接必场件计管期市直德资命山金指克许统区保至队形社便空决治展马科司五基眼书非则听白却界达光放强即像难且权思王象完设式色路记南品住告类求据程北边死张该交规万取拉格望觉术领共确传师观清今切院让识候带导争运笑飞风步改收根干造言联持组每济车亲极林服快办议往元英士证近失转夫令准布始怎呢存未远叫台单影具罗字爱击流备兵连调深商算质团集百需价花党华城石级整府离况亚请技际约示复病息究线似官火断精满支视消越器容照须九增研写称企八功吗包片史委乎查轻易早曾除农找装广显吧阿李标谈吃图念六引历首医局突专费号尽另周较注语仅考落青随选列');
const COMMON_TRADITIONAL = new Set('的一是不了在人有我他這個們中來上大為和國地到以說時要就出會可也你對生能而子那得於著下自之年過發後作裡用道行所然家種事成方多經麼去法學如都同現當沒動面起看定天分還進好小部其些主樣理心她本前開但因只從想實日軍者意無力它與長把機十民第公此已工使情明性知全三又關點正業外將兩高間由問很最重並物手應戰向頭文體政美相見被利什二等產或新己制身果加西斯月話合回特代內信表化老給世位次度門任常先海通教兒原東聲提立及比員解水名真論處走義各入幾口認條平系氣題活爾更別打女變四神總何電數安少報才結反受目太量再感建務做接必場件計管期市直德資命山金指克許統區保至隊形社便空決治展馬科司五基眼書非則聽白卻界達光放強即像難且權思王象完設式色路記南品住告類求據程北邊死張該交規萬取拉格望覺術領共確傳師觀清今切院讓識候帶導爭運笑飛風步改收根幹造言聯持組每濟車親極林服快辦議往元英士證近失轉夫令準布始怎呢存未遠叫台單影具羅字愛擊流備兵連調深商算質團集百需價花黨華城石級整府離況亞請技際約示復病息究線似官火斷精滿支視消越器容照須九增研寫稱企八功嗎包片史委乎查輕易早曾除農找裝廣顯吧阿李標談吃圖念六引歷首醫局突專費號盡另周較注語僅考落青隨選列');

interface Counts { other: number; kana: number; hangul: number; han: number; simplified: number; traditional: number; cyrLower: number; cyrUpper: number; odd: number }

function count(text: string): Counts {
  const c: Counts = { other: 0, kana: 0, hangul: 0, han: 0, simplified: 0, traditional: 0, cyrLower: 0, cyrUpper: 0, odd: 0 };
  for (const ch of text) {
    const p = ch.codePointAt(0)!;
    if (p < 0x80) continue;
    c.other++;
    if (p >= 0x3040 && p <= 0x30ff) c.kana++;
    else if (p >= 0xac00 && p <= 0xd7a3) c.hangul++;
    else if (p >= 0x4e00 && p <= 0x9fff) {
      c.han++;
      if (COMMON_SIMPLIFIED.has(ch)) c.simplified++;
      if (COMMON_TRADITIONAL.has(ch)) c.traditional++;
    } else if (p >= 0x430 && p <= 0x44f) c.cyrLower++;
    else if (p >= 0x410 && p <= 0x42f) c.cyrUpper++;
    // Half-width katakana, private use and box drawing: what a wrong East Asian guess produces.
    else if ((p >= 0xff61 && p <= 0xff9f) || (p >= 0xe000 && p <= 0xf8ff) || (p >= 0x2500 && p <= 0x257f)) c.odd++;
  }
  return c;
}

/**
 * The encoding these bytes are most plausibly in, or undefined when there is
 * nothing to decide (plain ASCII). Never throws; looks at no more than
 * MAX_DETECT_BYTES.
 */
export function detectEncoding(input: Uint8Array): string | undefined {
  let bytes = input.length > MAX_DETECT_BYTES ? input.subarray(0, MAX_DETECT_BYTES) : input;
  let high = 0;
  let letters = 0;
  for (const b of bytes) {
    if (b >= 0x80) high++;
    else if ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a)) letters++;
  }
  if (high === 0) return undefined;
  // A cut in the middle of a character must not make valid text look invalid.
  const utf8 = decode(bytes, 'utf-8') ?? (input.length > bytes.length ? decode(bytes.subarray(0, bytes.length - 3), 'utf-8') : undefined);
  if (utf8 !== undefined) return 'utf-8';
  if (input.length > bytes.length) bytes = bytes.subarray(0, bytes.length - (bytes.length % 2));

  let best: { charset: string; score: number } | undefined;
  const offer = (charset: string, score: number) => { if (score > (best?.score ?? 0.35)) best = { charset, score }; };
  for (const charset of ['shift_jis', 'euc-jp', 'euc-kr', 'gbk', 'big5']) {
    const text = decode(bytes, charset);
    if (text === undefined) continue;
    const c = count(text);
    if (c.other === 0) continue;
    const clean = 1 - c.odd / c.other;
    if (charset === 'shift_jis' || charset === 'euc-jp') offer(charset, c.kana > 0 ? ((c.kana + c.han) / c.other) * clean : 0);
    else if (charset === 'euc-kr') offer(charset, (c.hangul / c.other) * clean);
    else if (c.han > 0) {
      const common = charset === 'gbk' ? c.simplified : c.traditional;
      // Real text is mostly Han characters, and many of those are everyday ones.
      offer(charset, (c.han / c.other) * Math.min(1, (common / c.han) * 2.5) * clean);
    }
  }
  if (best) return (best as { charset: string }).charset;

  // Single-byte encodings. Text that is mostly high bytes is not Western European.
  if (high > letters) {
    const score = (charset: string) => { const c = count(decode(bytes, charset) ?? ''); return c.cyrLower - c.cyrUpper; };
    const cp1251 = score('windows-1251');
    const koi8 = score('koi8-r');
    if (Math.max(cp1251, koi8) > high * 0.3) return cp1251 >= koi8 ? 'windows-1251' : 'koi8-r';
  }
  return 'windows-1252';
}
