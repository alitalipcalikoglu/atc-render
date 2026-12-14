/**
 * The Unicode Bidirectional Algorithm (UAX #9) for one paragraph at a time: explicit embeddings,
 * overrides and isolates (X1-X10: LRE, RLE, LRO, RLO, PDF, LRI, RLI, FSI, PDI, a directional status
 * stack up to depth 125 with overflow counters, isolating run sequences), then W1-W7, N0 (bracket
 * pairs), N1-N2 and I1-I2 per isolating run sequence; L1 and L2 order a line; L4 mirrors characters on
 * odd levels. LRM, RLM and ALM work as strong marks. Explicit formatting characters are never drawn
 * ({@link Bidi.hidden}).
 *
 * Bidi classes come from Unicode properties the JavaScript regex engine knows (general category,
 * script blocks) plus explicit lists for digits, separators and terminators, a close approximation of
 * the Bidi_Class table for the scripts this service draws (Latin, Greek, Cyrillic, Hebrew, Arabic and
 * the other right-to-left blocks, CJK).
 */
export class Bidi {
  /** @typedef {'L'|'R'|'AL'|'EN'|'ES'|'ET'|'AN'|'CS'|'NSM'|'BN'|'B'|'S'|'WS'|'ON'|'LRE'|'RLE'|'LRO'|'RLO'|'PDF'|'LRI'|'RLI'|'FSI'|'PDI'} BidiClass */
  /** @typedef {{ level: number, override: 'L'|'R'|null, isolate: boolean }} StatusEntry */

  /** Explicit formatting characters by code point (Bidi_Class LRE ... PDI). */
  static EXPLICIT = /** @type {ReadonlyMap<number, BidiClass>} */ (new Map([[0x202a, 'LRE'], [0x202b, 'RLE'], [0x202c, 'PDF'], [0x202d, 'LRO'], [0x202e, 'RLO'], [0x2066, 'LRI'], [0x2067, 'RLI'], [0x2068, 'FSI'], [0x2069, 'PDI']]));
  /** Deepest embedding level (BD2, max_depth). */
  static MAX_DEPTH = 125;
  /** Classes rule X9 removes: they take no part in resolving levels. */
  static REMOVED = new Set(['LRE', 'RLE', 'LRO', 'RLO', 'PDF', 'BN']);
  static #ISOLATE_INITIATORS = new Set(['LRI', 'RLI', 'FSI']);

  static #B = /[\n\r\x1C-\x1E\x85\u2029]/;
  static #S = /[\t\x0B\x1F]/;
  static #WS = /[\x0C \u1680\u2000-\u200A\u2028\u205F\u3000]/;
  static #BN = /[\x00-\x08\x0E-\x1B\x7F-\x84\x86-\x9F\u00AD\u180E\u200B-\u200D\u2060-\u2065\u206A-\u206F\uFEFF]/;
  static #NSM = /[\p{Mn}\p{Me}]/u;
  static #EN = /[0-9\u00B2\u00B3\u00B9\u06F0-\u06F9\u2070\u2074-\u2079\u2080-\u2089\u2488-\u249B\uFF10-\uFF19]|\uD835[\uDFCE-\uDFFF]/;
  static #AN = /[\u0600-\u0605\u0660-\u0669\u066B\u066C\u06DD\u0890\u0891\u08E2]/;
  static #ES = /[+\-\u207A\u207B\u208A\u208B\u2212\uFB29\uFE62\uFE63\uFF0B\uFF0D]/;
  static #ET = /[#$%\u00A2-\u00A5\u00B0\u00B1\u0609\u060A\u066A\u09F2\u09F3\u2030-\u2034\u212E\u2213\uFE5F\uFE69\uFE6A\uFF03-\uFF05\uFFE0\uFFE1\uFFE5\uFFE6]|\p{Sc}/u;
  static #CS = /[,./:\u00A0\u060C\u202F\u2044\uFE50\uFE52\uFE55\uFF0C\uFF0E\uFF0F\uFF1A]/;
  static #AL = /[\u0608\u060B\u060D\u061B-\u064A\u066D-\u066F\u0671-\u06D5\u06E5\u06E6\u06EE\u06EF\u06FA-\u070D\u070F-\u074A\u074D-\u07A5\u07B1\u0860-\u088E\u08A0-\u08C9\uFB50-\uFD3D\uFD50-\uFDFF\uFE70-\uFEFE]|\uD83B[\uDE00-\uDEFF]/;
  static #R = /[\u0590-\u05FF\u07C0-\u085F\u200F\uFB1D-\uFB4F]|[\uD802-\uD803\uD83A][\uDC00-\uDFFF]/;
  static #L = /[\p{L}\p{Mc}\p{Nd}\p{Nl}\u200E]/u;
  static #ON = /[\p{P}\p{S}\p{No}\p{Zs}]/u;

  /** Mirrored glyph pairs (Bidi_Mirroring_Glyph) for the brackets and symbols in common use. */
  static MIRROR = new Map(['()', '<>', '[]', '{}', '\u00AB\u00BB', '\u2039\u203A', '\u2045\u2046', '\u207D\u207E', '\u208D\u208E', '\u2264\u2265', '\u226A\u226B', '\u2282\u2283', '\u2286\u2287', '\u2208\u220B', '\u2308\u2309', '\u230A\u230B', '\u3008\u3009', '\u2768\u2769', '\u276A\u276B', '\u276C\u276D', '\u276E\u276F', '\u2770\u2771', '\u2772\u2773', '\u2774\u2775', '\u27E6\u27E7', '\u27E8\u27E9', '\u27EA\u27EB', '\u3008\u3009', '\u300A\u300B', '\u300C\u300D', '\u300E\u300F', '\u3010\u3011', '\u3014\u3015', '\u3016\u3017', '\u3018\u3019', '\u301A\u301B', '\uFF08\uFF09', '\uFF3B\uFF3D', '\uFF5B\uFF5D', '\uFF5F\uFF60', '\uFF62\uFF63', '\uFF1C\uFF1E']
    .flatMap((p) => [[p.codePointAt(0), p.codePointAt(1)], [p.codePointAt(1), p.codePointAt(0)]]).map(([a, b]) => [/** @type {number} */ (a), /** @type {number} */ (b)]));
  /** Paired brackets (Bidi_Paired_Bracket): opening code point to its closing one. */
  static BRACKETS = new Map(['()', '[]', '{}', '\u2045\u2046', '\u207D\u207E', '\u208D\u208E', '\u2308\u2309', '\u230A\u230B', '\u3008\u3009', '\u2768\u2769', '\u276A\u276B', '\u276C\u276D', '\u276E\u276F', '\u2770\u2771', '\u2772\u2773', '\u2774\u2775', '\u27E6\u27E7', '\u27E8\u27E9', '\u27EA\u27EB', '\u3008\u3009', '\u300A\u300B', '\u300C\u300D', '\u300E\u300F', '\u3010\u3011', '\u3014\u3015', '\u3016\u3017', '\u3018\u3019', '\u301A\u301B', '\uFF08\uFF09', '\uFF3B\uFF3D', '\uFF5B\uFF5D', '\uFF5F\uFF60', '\uFF62\uFF63']
    .map((p) => [/** @type {number} */ (p.codePointAt(0)), /** @type {number} */ (p.codePointAt(1))]));
  static MAX_BRACKET_DEPTH = 63;

  /** @param {number} cp @returns {BidiClass} */
  static classOf(cp) {
    const c = String.fromCodePoint(cp);
    if (cp === 0x200e) return 'L';
    if (cp === 0x200f) return 'R';
    if (cp === 0x061c) return 'AL';
    const explicit = Bidi.EXPLICIT.get(cp);
    if (explicit) return explicit;
    if (Bidi.#B.test(c)) return 'B';
    if (Bidi.#S.test(c)) return 'S';
    if (Bidi.#WS.test(c)) return 'WS';
    if (Bidi.#BN.test(c)) return 'BN';
    if (Bidi.#NSM.test(c)) return 'NSM';
    if (Bidi.#EN.test(c)) return 'EN';
    if (Bidi.#AN.test(c)) return 'AN';
    if (Bidi.#ES.test(c)) return 'ES';
    if (Bidi.#CS.test(c)) return 'CS';
    if (Bidi.#ET.test(c)) return 'ET';
    if (Bidi.#AL.test(c)) return 'AL';
    if (Bidi.#R.test(c)) return 'R';
    if (Bidi.#L.test(c)) return 'L';
    if (Bidi.#ON.test(c)) return 'ON';
    return 'L';
  }

  /** Not drawn: boundary neutrals and every explicit formatting character. @param {number} cp */
  static hidden(cp) {
    const t = Bidi.classOf(cp);
    return t === 'BN' || Bidi.EXPLICIT.has(cp);
  }

  /** True when the text has a right-to-left character (R or AL). @param {string} text */
  static hasRtl(text) {
    for (const ch of text) { const t = Bidi.classOf(/** @type {number} */ (ch.codePointAt(0))); if (t === 'R' || t === 'AL') return true; }
    return false;
  }

  /** @param {BidiClass} t */
  static #strong(t) {
    return t === 'L' ? 'L' : t === 'R' || t === 'AL' || t === 'EN' || t === 'AN' ? 'R' : null;
  }

  /**
   * Resolved embedding levels of one paragraph (no paragraph separators inside).
   * @param {number[]} cps code points in logical order
   * @param {0|1} base paragraph level: 0 left-to-right, 1 right-to-left
   * @returns {number[]} one level per code point (characters removed by X9 take their neighbour's)
   */
  static levels(cps, base) {
    const n = cps.length;
    const orig = cps.map((cp) => Bidi.classOf(cp));
    /** @type {BidiClass[]} */
    const types = [...orig];
    const { pdiOf, initiatorOf } = Bidi.#isolatePairs(orig);
    const levels = Bidi.#explicit(orig, types, pdiOf, base);
    for (const seq of Bidi.#sequences(orig, levels, pdiOf, initiatorOf, base)) Bidi.#resolve(seq, cps, orig, types, levels);
    // Characters removed by X9 take the level of the character before them (the paragraph level at the start).
    for (let i = 0; i < n; i++) if (Bidi.REMOVED.has(orig[i])) levels[i] = i > 0 ? levels[i - 1] : base;
    // L1 (per paragraph end; lines apply it again): segment separators, and whitespace and isolate
    // formatting characters before them or at the end, take the paragraph level.
    const trailing = (/** @type {BidiClass} */ t) => t === 'WS' || Bidi.#ISOLATE_INITIATORS.has(t) || t === 'PDI' || Bidi.REMOVED.has(t);
    for (let i = n - 1; i >= 0 && trailing(orig[i]); i--) levels[i] = base;
    for (let i = 0; i < n; i++) {
      if (orig[i] !== 'S' && orig[i] !== 'B') continue;
      levels[i] = base;
      for (let j = i - 1; j >= 0 && trailing(orig[j]); j--) levels[j] = base;
    }
    return levels;
  }

  /**
   * BD9: each isolate initiator's matching PDI and back; -1 when unmatched.
   * @param {BidiClass[]} orig
   */
  static #isolatePairs(orig) {
    const pdiOf = new Array(orig.length).fill(-1);
    const initiatorOf = new Array(orig.length).fill(-1);
    /** @type {number[]} */
    const open = [];
    for (let i = 0; i < orig.length; i++) {
      const t = orig[i];
      if (Bidi.#ISOLATE_INITIATORS.has(t)) open.push(i);
      else if (t === 'PDI' && open.length) { const j = /** @type {number} */ (open.pop()); pdiOf[j] = i; initiatorOf[i] = j; }
      else if (t === 'B') open.length = 0;
    }
    return { pdiOf, initiatorOf };
  }

  /**
   * P2/P3 for FSI: 1 when the first strong character in [from, to), skipping isolates, is R or AL;
   * 0 when it is L or there is none.
   * @param {BidiClass[]} orig @param {number} from @param {number} to @param {number[]} pdiOf
   */
  static #firstStrong(orig, from, to, pdiOf) {
    for (let k = from; k < to; k++) {
      const t = orig[k];
      if (t === 'L') return 0;
      if (t === 'R' || t === 'AL') return 1;
      if (Bidi.#ISOLATE_INITIATORS.has(t)) {
        if (pdiOf[k] < 0) return 0;
        k = pdiOf[k];
      }
    }
    return 0;
  }

  /**
   * X1-X8: explicit embedding levels with the directional status stack. Directional overrides reset
   * `types` (X6, and X5a-c / X6a for isolate initiators and PDI).
   * @param {BidiClass[]} orig @param {BidiClass[]} types @param {number[]} pdiOf @param {0|1} base
   * @returns {number[]}
   */
  static #explicit(orig, types, pdiOf, base) {
    const n = orig.length;
    const levels = new Array(n).fill(base);
    /** @type {StatusEntry[]} */
    const stack = [{ level: base, override: null, isolate: false }];
    let overflowIsolates = 0;
    let overflowEmbeddings = 0;
    let validIsolates = 0;
    const next = (/** @type {number} */ level, /** @type {boolean} */ rtl) => (rtl ? (level + 1) | 1 : (level + 2) & ~1);
    for (let i = 0; i < n; i++) {
      const t = orig[i];
      const top = stack[stack.length - 1];
      if (t === 'RLE' || t === 'LRE' || t === 'RLO' || t === 'LRO') {
        // X2-X5.
        const level = next(top.level, t === 'RLE' || t === 'RLO');
        if (level <= Bidi.MAX_DEPTH && overflowIsolates === 0 && overflowEmbeddings === 0) stack.push({ level, override: t === 'RLO' ? 'R' : t === 'LRO' ? 'L' : null, isolate: false });
        else if (overflowIsolates === 0) overflowEmbeddings++;
        levels[i] = top.level;
      } else if (Bidi.#ISOLATE_INITIATORS.has(t)) {
        // X5a-X5c.
        levels[i] = top.level;
        if (top.override) types[i] = top.override;
        const rtl = t === 'RLI' || (t === 'FSI' && Bidi.#firstStrong(orig, i + 1, pdiOf[i] < 0 ? n : pdiOf[i], pdiOf) === 1);
        const level = next(top.level, rtl);
        if (level <= Bidi.MAX_DEPTH && overflowIsolates === 0 && overflowEmbeddings === 0) { validIsolates++; stack.push({ level, override: null, isolate: true }); }
        else overflowIsolates++;
      } else if (t === 'PDI') {
        // X6a.
        if (overflowIsolates > 0) overflowIsolates--;
        else if (validIsolates > 0) {
          overflowEmbeddings = 0;
          while (!stack[stack.length - 1].isolate) stack.pop();
          stack.pop();
          validIsolates--;
        }
        const cur = stack[stack.length - 1];
        levels[i] = cur.level;
        if (cur.override) types[i] = cur.override;
      } else if (t === 'PDF') {
        // X7.
        if (overflowIsolates === 0) {
          if (overflowEmbeddings > 0) overflowEmbeddings--;
          else if (!top.isolate && stack.length >= 2) stack.pop();
        }
        levels[i] = top.level;
      } else if (t === 'B') {
        levels[i] = base; // X8
      } else {
        // X6 (BN keeps the level only for the X9 neighbour rule).
        levels[i] = top.level;
        if (top.override && t !== 'BN') types[i] = top.override;
      }
    }
    return levels;
  }

  /**
   * X10 (BD13): the isolating run sequences, each with its start and end of sequence types.
   * @param {BidiClass[]} orig @param {number[]} levels @param {number[]} pdiOf @param {number[]} initiatorOf @param {0|1} base
   * @returns {{ idx: number[], sos: 'L'|'R', eos: 'L'|'R' }[]}
   */
  static #sequences(orig, levels, pdiOf, initiatorOf, base) {
    /** @type {number[][]} */
    const runs = [];
    /** @type {Map<number, number[]>} */
    const runAt = new Map();
    let last = -1;
    for (let i = 0; i < orig.length; i++) {
      if (Bidi.REMOVED.has(orig[i])) continue;
      if (last >= 0 && levels[i] === levels[last]) runs[runs.length - 1].push(i);
      else { const run = [i]; runs.push(run); runAt.set(i, run); }
      last = i;
    }
    const kept = (/** @type {number} */ i) => !Bidi.REMOVED.has(orig[i]);
    const dir = (/** @type {number} */ level) => /** @type {'L'|'R'} */ (level % 2 ? 'R' : 'L');
    const out = [];
    for (const run of runs) {
      if (orig[run[0]] === 'PDI' && initiatorOf[run[0]] >= 0 && runAt.has(run[0])) {
        const init = initiatorOf[run[0]];
        // A continuation: its sequence starts at the run that ends with the matching initiator.
        if (runs.some((r) => r[r.length - 1] === init)) continue;
      }
      const idx = [...run];
      for (let end = idx[idx.length - 1]; Bidi.#ISOLATE_INITIATORS.has(orig[end]) && pdiOf[end] >= 0 && runAt.has(pdiOf[end]);) {
        const more = /** @type {number[]} */ (runAt.get(pdiOf[end]));
        idx.push(...more);
        end = more[more.length - 1];
      }
      const first = idx[0];
      const lastI = idx[idx.length - 1];
      let before = /** @type {number} */ (base);
      for (let k = first - 1; k >= 0; k--) if (kept(k)) { before = levels[k]; break; }
      let after = /** @type {number} */ (base);
      if (!Bidi.#ISOLATE_INITIATORS.has(orig[lastI])) for (let k = lastI + 1; k < orig.length; k++) if (kept(k)) { after = levels[k]; break; }
      out.push({ idx, sos: dir(Math.max(before, levels[first])), eos: dir(Math.max(after, levels[lastI])) });
    }
    return out;
  }

  /**
   * W1-W7, N0-N2 and I1-I2 over one isolating run sequence.
   * @param {{ idx: number[], sos: 'L'|'R', eos: 'L'|'R' }} seq
   * @param {number[]} cps @param {BidiClass[]} orig @param {BidiClass[]} types @param {number[]} levels
   */
  static #resolve({ idx, sos, eos }, cps, orig, types, levels) {
    const m = idx.length;
    const at = (/** @type {number} */ k) => types[idx[k]];
    const set = (/** @type {number} */ k, /** @type {BidiClass} */ v) => { types[idx[k]] = v; };
    const isolateControl = (/** @type {BidiClass} */ v) => Bidi.#ISOLATE_INITIATORS.has(v) || v === 'PDI';
    // W1: NSM takes the type of the previous character (sos at the start, ON after an isolate initiator or PDI).
    for (let k = 0; k < m; k++) if (at(k) === 'NSM') set(k, k === 0 ? sos : isolateControl(at(k - 1)) ? 'ON' : at(k - 1));
    // W2: EN after AL (looking back to the last strong type) becomes AN. W3: AL becomes R.
    /** @type {BidiClass} */
    let last = sos;
    for (let k = 0; k < m; k++) {
      const v = at(k);
      if (v === 'L' || v === 'R' || v === 'AL') last = v;
      else if (v === 'EN' && last === 'AL') set(k, 'AN');
    }
    for (let k = 0; k < m; k++) if (at(k) === 'AL') set(k, 'R');
    // W4: a single ES between two EN, or a single CS between two numbers of the same type.
    for (let k = 1; k < m - 1; k++) {
      const v = at(k), a = at(k - 1), b = at(k + 1);
      if (v === 'ES' && a === 'EN' && b === 'EN') set(k, 'EN');
      else if (v === 'CS' && a === b && (a === 'EN' || a === 'AN')) set(k, a);
    }
    // W5: a sequence of ET next to EN becomes EN.
    for (let k = 0; k < m; k++) {
      if (at(k) !== 'ET') continue;
      let e = k;
      while (e < m && at(e) === 'ET') e++;
      if ((k > 0 && at(k - 1) === 'EN') || (e < m && at(e) === 'EN')) for (let j = k; j < e; j++) set(j, 'EN');
      k = e - 1;
    }
    // W6: remaining separators and terminators become ON.
    for (let k = 0; k < m; k++) { const v = at(k); if (v === 'ES' || v === 'ET' || v === 'CS') set(k, 'ON'); }
    // W7: EN after L (looking back to the last strong type, sos included) becomes L.
    last = sos;
    for (let k = 0; k < m; k++) {
      const v = at(k);
      if (v === 'L' || v === 'R') last = v;
      else if (v === 'EN' && last === 'L') set(k, 'L');
    }
    const e = levels[idx[0]] % 2 ? 'R' : 'L';
    // N0: paired brackets take the direction of what they enclose (or of their context).
    Bidi.#brackets(idx.map((i) => cps[i]), idx.map((i) => orig[i]), at, set, sos, e);
    // N1 and N2: neutrals (isolate controls included) between two strong types of one direction take
    // it; the rest take the embedding direction. sos and eos stand at the edges.
    const neutral = (/** @type {BidiClass} */ v) => v === 'B' || v === 'S' || v === 'WS' || v === 'ON' || isolateControl(v);
    for (let k = 0; k < m; k++) {
      if (!neutral(at(k))) continue;
      let end = k;
      while (end < m && neutral(at(end))) end++;
      const before = k === 0 ? sos : Bidi.#strong(at(k - 1)) ?? sos;
      const after = end === m ? eos : Bidi.#strong(at(end)) ?? eos;
      const dir = before === after ? before : e;
      for (let j = k; j < end; j++) set(j, /** @type {BidiClass} */ (dir));
      k = end - 1;
    }
    // I1, I2.
    for (let k = 0; k < m; k++) {
      const i = idx[k];
      const v = types[i];
      const level = levels[i];
      levels[i] = level % 2 === 0
        ? (v === 'R' ? level + 1 : v === 'AN' || v === 'EN' ? level + 2 : level)
        : (v === 'L' || v === 'EN' || v === 'AN' ? level + 1 : level);
    }
  }

  /**
   * Rule N0 over the characters left after X9.
   * @param {number[]} cps @param {BidiClass[]} orig original classes (before W1)
   * @param {(k: number) => BidiClass} at @param {(k: number, v: BidiClass) => void} set
   * @param {string} sos @param {string} e embedding direction
   */
  static #brackets(cps, orig, at, set, sos, e) {
    /** @type {[number, number][]} */
    const pairs = [];
    /** @type {{ close: number, k: number }[]} */
    const stack = [];
    for (let k = 0; k < cps.length; k++) {
      if (at(k) !== 'ON') continue;
      // Canonical equivalents pair with each other (U+2329/U+232A decompose to U+3008/U+3009).
      const cp = Bidi.#canonicalBracket(cps[k]);
      const close = Bidi.BRACKETS.get(cp);
      if (close !== undefined) {
        if (stack.length === Bidi.MAX_BRACKET_DEPTH) break;
        stack.push({ close, k });
        continue;
      }
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].close !== cp) continue;
        pairs.push([stack[s].k, k]);
        stack.length = s;
        break;
      }
    }
    pairs.sort((a, b) => a[0] - b[0]);
    for (const [open, close] of pairs) {
      let found = null;
      for (let k = open + 1; k < close; k++) {
        const s = Bidi.#strong(at(k));
        if (s === e) { found = e; break; }
        if (s) found = s;
      }
      if (!found) continue;
      let dir = found;
      if (found !== e) {
        let ctx = sos;
        for (let k = open - 1; k >= 0; k--) { const s = Bidi.#strong(at(k)); if (s) { ctx = s; break; } }
        dir = ctx === found ? found : e;
      }
      for (const k of [open, close]) {
        set(k, /** @type {BidiClass} */ (dir));
        for (let j = k + 1; j < cps.length && orig[j] === 'NSM'; j++) set(j, /** @type {BidiClass} */ (dir));
      }
    }
  }

  /** @param {number} cp */
  static #canonicalBracket(cp) {
    return cp === 0x2329 ? 0x3008 : cp === 0x232a ? 0x3009 : cp;
  }

  /**
   * Rule L2: the visual order of items with the given levels (indices into `levels`, left to right).
   * @param {number[]} levels
   * @returns {number[]}
   */
  static order(levels) {
    const out = levels.map((_, i) => i);
    if (!levels.length) return out;
    const max = Math.max(...levels);
    const minOdd = Math.min(...levels.filter((l) => l % 2 === 1), Infinity);
    if (minOdd === Infinity) return out;
    const lv = [...levels];
    for (let level = max; level >= minOdd; level--) {
      for (let i = 0; i < out.length; i++) {
        if (lv[i] < level) continue;
        let j = i;
        while (j < out.length && lv[j] >= level) j++;
        out.splice(i, j - i, ...out.slice(i, j).reverse());
        lv.splice(i, j - i, ...lv.slice(i, j).reverse());
        i = j;
      }
    }
    return out;
  }

  /** Rule L4: the mirrored code point on an odd level. @param {number} cp */
  static mirror(cp) {
    return Bidi.MIRROR.get(cp) ?? cp;
  }

  /**
   * Visual string of a whole single-line text (levels, then L2 and L4): for tests and simple callers.
   * @param {string} text @param {0|1} base
   */
  static visual(text, base) {
    const cps = [...text].map((c) => /** @type {number} */ (c.codePointAt(0)));
    const levels = Bidi.levels(cps, base);
    return Bidi.order(levels).filter((i) => !Bidi.hidden(cps[i])).map((i) => String.fromCodePoint(levels[i] % 2 ? Bidi.mirror(cps[i]) : cps[i])).join('');
  }
}
