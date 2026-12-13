/**
 * Basic Arabic shaping for fonts without OpenType Arabic features: letters become their isolated,
 * final, initial or medial presentation forms (Unicode Arabic Presentation Forms-A/B) by the joining
 * rules of ArabicShaping.txt, and lam + alef become the mandatory ligature. Covers the Arabic letters
 * U+0621-U+064A and the Persian/Urdu letters peh, tcheh, jeh, keheh, gaf and Farsi yeh; marks are
 * transparent. Text stays in logical order; reordering is the bidi algorithm's job. Fonts that carry
 * an `arab` GSUB script are shaped by the font engine instead and never come here.
 */
export class ArabicShaper {
  /** Code point to [isolated, final, initial, medial]; two entries = right-joining (no initial/medial forms). */
  static FORMS = new Map(/** @type {[number, number[]][]} */ ([
    [0x0621, [0xfe80]], [0x0622, [0xfe81, 0xfe82]], [0x0623, [0xfe83, 0xfe84]], [0x0624, [0xfe85, 0xfe86]], [0x0625, [0xfe87, 0xfe88]],
    [0x0626, [0xfe89, 0xfe8a, 0xfe8b, 0xfe8c]], [0x0627, [0xfe8d, 0xfe8e]], [0x0628, [0xfe8f, 0xfe90, 0xfe91, 0xfe92]], [0x0629, [0xfe93, 0xfe94]],
    [0x062a, [0xfe95, 0xfe96, 0xfe97, 0xfe98]], [0x062b, [0xfe99, 0xfe9a, 0xfe9b, 0xfe9c]], [0x062c, [0xfe9d, 0xfe9e, 0xfe9f, 0xfea0]],
    [0x062d, [0xfea1, 0xfea2, 0xfea3, 0xfea4]], [0x062e, [0xfea5, 0xfea6, 0xfea7, 0xfea8]], [0x062f, [0xfea9, 0xfeaa]], [0x0630, [0xfeab, 0xfeac]],
    [0x0631, [0xfead, 0xfeae]], [0x0632, [0xfeaf, 0xfeb0]], [0x0633, [0xfeb1, 0xfeb2, 0xfeb3, 0xfeb4]], [0x0634, [0xfeb5, 0xfeb6, 0xfeb7, 0xfeb8]],
    [0x0635, [0xfeb9, 0xfeba, 0xfebb, 0xfebc]], [0x0636, [0xfebd, 0xfebe, 0xfebf, 0xfec0]], [0x0637, [0xfec1, 0xfec2, 0xfec3, 0xfec4]],
    [0x0638, [0xfec5, 0xfec6, 0xfec7, 0xfec8]], [0x0639, [0xfec9, 0xfeca, 0xfecb, 0xfecc]], [0x063a, [0xfecd, 0xfece, 0xfecf, 0xfed0]],
    [0x0641, [0xfed1, 0xfed2, 0xfed3, 0xfed4]], [0x0642, [0xfed5, 0xfed6, 0xfed7, 0xfed8]], [0x0643, [0xfed9, 0xfeda, 0xfedb, 0xfedc]],
    [0x0644, [0xfedd, 0xfede, 0xfedf, 0xfee0]], [0x0645, [0xfee1, 0xfee2, 0xfee3, 0xfee4]], [0x0646, [0xfee5, 0xfee6, 0xfee7, 0xfee8]],
    [0x0647, [0xfee9, 0xfeea, 0xfeeb, 0xfeec]], [0x0648, [0xfeed, 0xfeee]], [0x0649, [0xfeef, 0xfef0]], [0x064a, [0xfef1, 0xfef2, 0xfef3, 0xfef4]],
    [0x067e, [0xfb56, 0xfb57, 0xfb58, 0xfb59]], [0x0686, [0xfb7a, 0xfb7b, 0xfb7c, 0xfb7d]], [0x0698, [0xfb8a, 0xfb8b]],
    [0x06a9, [0xfb8e, 0xfb8f, 0xfb90, 0xfb91]], [0x06af, [0xfb92, 0xfb93, 0xfb94, 0xfb95]], [0x06cc, [0xfbfc, 0xfbfd, 0xfbfe, 0xfbff]],
  ]));
  /** Lam + alef (madda, hamza above, hamza below, plain) to [isolated, final] ligatures. */
  static LAM_ALEF = new Map([[0x0622, [0xfef5, 0xfef6]], [0x0623, [0xfef7, 0xfef8]], [0x0625, [0xfef9, 0xfefa]], [0x0627, [0xfefb, 0xfefc]]]);
  static LAM = 0x0644;
  /** Join-causing characters with no forms of their own: tatweel and ZERO WIDTH JOINER. */
  static CAUSING = new Set([0x0640, 0x200d]);
  static #MARK = /[\p{Mn}\p{Me}]/u;

  /** @param {number} cp @returns {'D'|'R'|'C'|'T'|'U'} */
  static joining(cp) {
    if (ArabicShaper.CAUSING.has(cp)) return 'C';
    const f = ArabicShaper.FORMS.get(cp);
    if (f) return f.length === 4 ? 'D' : f.length === 2 ? 'R' : 'U';
    return ArabicShaper.#MARK.test(String.fromCodePoint(cp)) ? 'T' : 'U';
  }

  /** True when the code points hold a letter this shaper changes. @param {number[]} cps */
  static applies(cps) {
    return cps.some((cp) => ArabicShaper.FORMS.has(cp));
  }

  /**
   * Shape logical-order code points. The result has one entry per input code point: the shaped code
   * point, or `null` where a lam-alef ligature absorbed the alef (the caller drops it).
   * @param {number[]} cps
   * @returns {(number|null)[]}
   */
  static shape(cps) {
    const type = cps.map((cp) => ArabicShaper.joining(cp));
    const neighbour = (/** @type {number} */ i, /** @type {1|-1} */ step) => {
      for (let j = i + step; j >= 0 && j < cps.length; j += step) if (type[j] !== 'T') return j;
      return -1;
    };
    /** @type {(number|null)[]} */
    const out = [...cps];
    for (let i = 0; i < cps.length; i++) {
      const t = type[i];
      if (t !== 'D' && t !== 'R') continue;
      const p = neighbour(i, -1);
      const n = neighbour(i, 1);
      const prev = p >= 0 && (type[p] === 'D' || type[p] === 'C');
      const forms = /** @type {number[]} */ (ArabicShaper.FORMS.get(cps[i]));
      if (cps[i] === ArabicShaper.LAM && n >= 0 && ArabicShaper.LAM_ALEF.has(cps[n])) {
        const lig = /** @type {number[]} */ (ArabicShaper.LAM_ALEF.get(cps[n]));
        out[i] = prev ? lig[1] : lig[0];
        out[n] = null;
        i = n;
        continue;
      }
      const next = t === 'D' && n >= 0 && (type[n] === 'D' || type[n] === 'R' || type[n] === 'C');
      out[i] = t === 'R' ? forms[prev ? 1 : 0] : forms[prev && next ? 3 : prev ? 1 : next ? 2 : 0];
    }
    return out;
  }
}
