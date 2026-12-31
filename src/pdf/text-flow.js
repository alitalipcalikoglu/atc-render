import { ArabicShaper } from './arabic-shaper.js';
import { Bidi } from './bidi.js';

/**
 * @typedef {{ text: string, face: string, color: string }} Run   A styled piece of logical-order text; `face` is a registered pdfkit font name.
 * @typedef {{ cp: number, run: number, face: string, level: number, skip: boolean }} Char
 * @typedef {{ text: string, face: string, color: string, width: number, shift: number, odd: boolean }} Piece  Drawn left to right; `odd`: on a right-to-left level.
 * @typedef {{ pieces: Piece[], width: number, last: boolean }} Line  `last`: the paragraph's last line (never justified).
 * @typedef {{ width: number, size: number, direction?: 'ltr'|'rtl', align?: string }} FlowOptions
 */

/**
 * The text engine for what pdfkit's own line layout cannot do: right-to-left and mixed-direction text
 * (the Unicode bidi algorithm per paragraph, {@link Bidi}), Arabic shaping for fonts without Arabic
 * OpenType features ({@link ArabicShaper}), CJK line breaking (a break is allowed between any two
 * ideographs or kana, except before closing and after opening punctuation), and a fallback font for
 * characters the document font lacks. It breaks lines itself, orders each line visually, and draws it
 * piece by piece with pdfkit, without line wrapping. `align: 'justify'` fills every line but a
 * paragraph's last to both edges: by widening the spaces between words (in either direction), or, on
 * a line with CJK text, by spacing out the characters, never after an opening bracket or before
 * closing punctuation (the same kinsoku pairs that forbid a line break); a last line, or a line with
 * no place to stretch, keeps the start edge (right for right-to-left). Thai and other scripts that need a dictionary to
 * find word boundaries are not supported: they break at spaces only.
 *
 * The renderer uses it only when {@link TextFlow#needed} says so; left-to-right text in the document
 * font keeps pdfkit's layout unchanged.
 */
export class TextFlow {
  /** Faces of the `fonts.fallback` family, registered under these names, by the main face they back up. */
  static FALLBACK = /** @type {Record<string, string>} */ ({ sans: 'fb', 'sans-bold': 'fb-bold', 'sans-italic': 'fb-italic', 'sans-bolditalic': 'fb-bolditalic', mono: 'fb' });
  /** Right-to-left blocks and CJK: text with any of these goes through this engine. */
  static #COMPLEX = /[\u202A-\u202E\u2066-\u2069\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF\u2E80-\u2FFF\u3000-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uA960-\uA97F\uAC00-\uD7FF\uF900-\uFAFF\uFF00-\uFFEF\u200F\u061C]|[\uD802\uD803\uD83A\uD83B\uD840-\uD87F][\uDC00-\uDFFF]/;
  static NO_BREAK_BEFORE = new Set([0x29, 0x5d, 0x7d, 0x2c, 0x2e, 0x21, 0x3f, 0x3a, 0x3b, 0x3001, 0x3002, 0xff0c, 0xff0e, 0x30fb, 0xff1a, 0xff1b, 0xff1f, 0xff01, 0x30fc, 0x300d, 0x300f, 0xff09, 0x3011, 0x3015, 0x3009, 0x300b, 0x3019, 0x3017, 0x301b, 0xff5d, 0xff3d, 0x3063, 0x3083, 0x3085, 0x3087, 0x30c3, 0x30e3, 0x30e5, 0x30e7]);
  static NO_BREAK_AFTER = new Set([0x28, 0x5b, 0x7b, 0x300c, 0x300e, 0xff08, 0x3010, 0x3014, 0x3008, 0x300a, 0x3018, 0x3016, 0x301a, 0xff5b, 0xff3b]);

  /**
   * @param {any} doc  pdfkit document; its font objects (`_font.font` is the fontkit font) are read for glyph coverage and metrics.
   * @param {{ fallback?: boolean }} [o]  `fallback`: the `fb*` faces are registered.
   */
  constructor(doc, { fallback = false } = {}) {
    this.doc = doc;
    this.fallback = fallback;
    /** @type {Map<string, Map<number, boolean>>} */
    this.coverage = new Map();
  }

  /** @param {number} cp */
  static isCjk(cp) {
    return (cp >= 0x2e80 && cp <= 0x2fff) || (cp >= 0x3000 && cp <= 0x31ff) || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff)
      || (cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xffef) || (cp >= 0x20000 && cp <= 0x3ffff);
  }

  /** @param {number} cp */
  static isSpace(cp) {
    return cp === 0x20 || cp === 0x09 || cp === 0x3000 || cp === 0x1680 || (cp >= 0x2000 && cp <= 0x200a) || cp === 0x205f;
  }

  /** The pdfkit font object of a face (switches the document's current font). @param {string} face */
  #font(face) {
    this.doc.font(face);
    return this.doc._font;
  }

  /** @param {string} face @param {number} cp */
  #has(face, cp) {
    let map = this.coverage.get(face);
    if (!map) { map = new Map(); this.coverage.set(face, map); }
    let v = map.get(cp);
    if (v === undefined) { v = Boolean(this.#font(face).font?.hasGlyphForCodePoint(cp)); map.set(cp, v); }
    return v;
  }

  /**
   * Whether this text needs the engine: right-to-left direction, a right-to-left or CJK character, or
   * (with a fallback family) a character the face cannot draw.
   * @param {string} text @param {'ltr'|'rtl'} direction @param {string} [face]
   */
  needed(text, direction, face = 'sans') {
    if (direction === 'rtl' || TextFlow.#COMPLEX.test(text)) return true;
    if (!this.fallback) return false;
    for (const ch of text) { const cp = /** @type {number} */ (ch.codePointAt(0)); if (cp > 0x20 && !this.#has(face, cp)) return true; }
    return false;
  }

  /** Logical characters with their face (the fallback face where the run's face lacks a glyph). @param {Run[]} runs @returns {Char[]} */
  #chars(runs) {
    /** @type {Char[]} */
    const out = [];
    runs.forEach((r, run) => {
      const fb = this.fallback ? TextFlow.FALLBACK[r.face] : undefined;
      for (const ch of r.text) {
        const cp = /** @type {number} */ (ch.codePointAt(0));
        const face = fb && cp > 0x20 && !this.#has(r.face, cp) && this.#has(fb, cp) ? fb : r.face;
        out.push({ cp, run, face, level: 0, skip: false });
      }
    });
    return out;
  }

  /** Arabic shaping where the face has no Arabic OpenType features. @param {Char[]} chars */
  #shape(chars) {
    for (let i = 0; i < chars.length;) {
      let j = i;
      while (j < chars.length && chars[j].face === chars[i].face) j++;
      const cps = chars.slice(i, j).map((c) => c.cp);
      const font = this.#font(chars[i].face).font;
      const hasArab = (font?.GSUB?.scriptList ?? []).some((/** @type {{ tag: string }} */ s) => s.tag === 'arab');
      if (!hasArab && ArabicShaper.applies(cps)) {
        ArabicShaper.shape(cps).forEach((cp, k) => { if (cp === null) chars[i + k].skip = true; else chars[i + k].cp = cp; });
      }
      i = j;
    }
  }

  /**
   * Break opportunities of a paragraph: indices before which a line may start.
   * @param {Char[]} chars @returns {number[]}
   */
  static breaks(chars) {
    const out = [];
    for (let i = 1; i < chars.length; i++) {
      const a = chars[i - 1].cp, b = chars[i].cp;
      if (TextFlow.isSpace(a) && !TextFlow.isSpace(b)) { out.push(i); continue; }
      if ((TextFlow.isCjk(a) || TextFlow.isCjk(b)) && !TextFlow.isSpace(b) && !TextFlow.NO_BREAK_BEFORE.has(b) && !TextFlow.NO_BREAK_AFTER.has(a)) out.push(i);
    }
    return out;
  }

  /** Width of chars [from, to) drawn in their faces at `size`. @param {Char[]} chars @param {number} from @param {number} to @param {number} size */
  #width(chars, from, to, size) {
    let w = 0;
    for (let i = from; i < to;) {
      let j = i;
      while (j < to && chars[j].face === chars[i].face) j++;
      const text = chars.slice(i, j).filter((c) => !c.skip).map((c) => String.fromCodePoint(c.cp)).join('');
      if (text) w += this.#font(chars[i].face).widthOfString(text, size);
      i = j;
    }
    return w;
  }

  /**
   * Greedy line breaking of one paragraph: [start, end) ranges, trailing spaces excluded from `end`.
   * @param {Char[]} chars @param {number} width @param {number} size @returns {[number, number][]}
   */
  #lines(chars, width, size) {
    const cuts = [0, ...TextFlow.breaks(chars), chars.length];
    /** @type {[number, number][]} */
    const lines = [];
    const trim = (/** @type {number} */ s, /** @type {number} */ e) => { while (e > s && TextFlow.isSpace(chars[e - 1].cp)) e--; return e; };
    let start = 0;
    let used = 0;
    for (let k = 0; k < cuts.length - 1; k++) {
      const s = cuts[k], e = cuts[k + 1];
      const full = this.#width(chars, s, e, size);
      const fit = this.#width(chars, s, trim(s, e), size);
      if (s > start && used + fit > width) { lines.push([start, trim(start, s)]); start = s; used = 0; }
      if (s === start && fit > width) {
        // One unbreakable segment wider than the line: break it between characters.
        let from = s;
        for (let i = s + 1; i <= trim(s, e); i++) {
          if (i - from > 1 && this.#width(chars, from, i, size) > width) { lines.push([from, i - 1]); from = i - 1; }
        }
        start = from;
        used = this.#width(chars, from, e, size);
        continue;
      }
      used += full;
    }
    lines.push([start, trim(start, chars.length)]);
    return lines;
  }

  /**
   * Whether fontkit puts this text's glyphs in reverse order itself: it does when it decides the text is
   * right-to-left (by the script of its first letter, so Arabic digits count) and the font has an
   * OpenType (GSUB/GPOS) or AAT (morx) layout engine. fontkit does not mirror brackets.
   * @param {string} face @param {string} text
   */
  #reversedByFont(face, text) {
    const font = this.#font(face).font;
    if (!font || !(font.GSUB || font.GPOS || font.morx)) return false;
    return font.layout(text).direction === 'rtl';
  }

  /** Reverse code points keeping each base character with the marks that follow it. @param {number[]} cps */
  static reverseClusters(cps) {
    /** @type {number[][]} */
    const clusters = [];
    for (const cp of cps) {
      if (clusters.length && Bidi.classOf(cp) === 'NSM') clusters[clusters.length - 1].push(cp);
      else clusters.push([cp]);
    }
    return clusters.reverse().flat();
  }

  /**
   * Lay out runs into visual lines.
   * @param {Run[]} runs @param {FlowOptions} o
   * @returns {{ lines: Line[], lineHeight: number }}
   */
  layout(runs, o) {
    const base = o.direction === 'rtl' ? 1 : 0;
    const all = this.#chars(runs);
    const mainFace = runs[0]?.face ?? 'sans';
    const lineHeight = this.#font(mainFace).lineHeight(o.size, true);
    /** @type {Line[]} */
    const lines = [];
    /** @type {Char[][]} */
    const paragraphs = [[]];
    for (const c of all) { if (c.cp === 0x0a || c.cp === 0x0d || c.cp === 0x2029) paragraphs.push([]); else paragraphs[paragraphs.length - 1].push(c); }
    for (const chars of paragraphs) {
      const levels = Bidi.levels(chars.map((c) => c.cp), /** @type {0|1} */ (base));
      chars.forEach((c, i) => { c.level = levels[i]; });
      this.#shape(chars);
      const ranges = chars.length ? this.#lines(chars, o.width, o.size) : [[0, 0]];
      ranges.forEach(([s, e], k) => lines.push(this.#line(chars.slice(s, e), runs, o.size, k === ranges.length - 1)));
    }
    return { lines, lineHeight };
  }

  /** One line in visual order. @param {Char[]} chars @param {Run[]} runs @param {number} size @param {boolean} last @returns {Line} */
  #line(chars, runs, size, last) {
    /** @type {{ chars: Char[], level: number }[]} */
    const groups = [];
    for (const c of chars) {
      if (c.skip || Bidi.hidden(c.cp)) continue;
      const g = groups[groups.length - 1];
      if (g && g.level === c.level && g.chars[0].face === c.face && g.chars[0].run === c.run) g.chars.push(c);
      else groups.push({ chars: [c], level: c.level });
    }
    const order = Bidi.order(groups.map((g) => g.level));
    /** @type {Piece[]} */
    const pieces = [];
    for (const k of order) {
      const g = groups[k];
      const face = g.chars[0].face;
      const odd = g.level % 2 === 1;
      const run = runs[g.chars[0].run];
      const font = this.#font(face);
      const shift = ((this.#font(run.face).ascender - font.ascender) / 1000) * size;
      // pdfkit lays text out word by word (a word and its trailing space), so each word and each space
      // is its own piece. Odd levels read right to left: words in reverse order, each mirrored and
      // reversed; fontkit reverses right-to-left scripts on its own, so it gets the opposite of the goal.
      const words = String.fromCodePoint(...g.chars.map((c) => (odd ? Bidi.mirror(c.cp) : c.cp))).split(/([ \t])/).filter(Boolean);
      if (odd) words.reverse();
      for (const word of words) {
        const cps = [...word].map((ch) => /** @type {number} */ (ch.codePointAt(0)));
        const flip = cps.length > 1 && odd !== this.#reversedByFont(face, word);
        const text = flip ? String.fromCodePoint(...TextFlow.reverseClusters(cps)) : word;
        pieces.push({ text, face, color: run.color, width: this.#font(face).widthOfString(text, size), shift, odd });
      }
    }
    return { pieces, width: pieces.reduce((a, p) => a + p.width, 0), last };
  }

  /** Whether a line holds CJK text (justified between characters). @param {Line} line */
  static #cjkLine(line) {
    return line.pieces.some((p) => { for (const ch of p.text) if (TextFlow.isCjk(/** @type {number} */ (ch.codePointAt(0)))) return true; return false; });
  }

  /** @param {Piece} p */
  static #isSpace(p) {
    return [...p.text].every((ch) => TextFlow.isSpace(/** @type {number} */ (ch.codePointAt(0))));
  }

  /**
   * Inter-word justification: the spaces between words (not at either edge) share the slack, so the
   * line runs from the left edge to the right edge whatever its direction. Null when there is no
   * space to widen.
   * @param {Line} line @param {number} width
   * @returns {(Piece & { after: number })[]|null}
   */
  static #spreadWords(line, width) {
    const { pieces } = line;
    let first = 0;
    let last = pieces.length - 1;
    while (first <= last && TextFlow.#isSpace(pieces[first])) first++;
    while (last >= first && TextFlow.#isSpace(pieces[last])) last--;
    const gaps = [];
    for (let i = first + 1; i < last; i++) if (TextFlow.#isSpace(pieces[i])) gaps.push(i);
    if (gaps.length === 0) return null;
    const extra = (width - line.width) / gaps.length;
    const wide = new Set(gaps);
    return pieces.map((p, i) => ({ ...p, after: wide.has(i) ? extra : 0 }));
  }

  /**
   * Inter-character justification for CJK lines: left-to-right pieces are split into characters (a
   * base with its combining marks), right-to-left pieces stay whole (their glyphs may be shaped
   * together). The slack is shared by every gap between two units except after an opening bracket
   * ({@link NO_BREAK_AFTER}) and before closing punctuation ({@link NO_BREAK_BEFORE}), and not
   * around spaces at the line edges. Null when no gap qualifies.
   * @param {Line} line @param {FlowOptions} o
   * @returns {(Piece & { after: number })[]|null}
   */
  #spreadCharacters(line, o) {
    /** @type {Piece[]} */
    const units = [];
    for (const p of line.pieces) {
      if (p.odd || TextFlow.#isSpace(p)) { units.push(p); continue; }
      /** @type {number[][]} */
      const clusters = [];
      for (const ch of p.text) {
        const cp = /** @type {number} */ (ch.codePointAt(0));
        if (clusters.length && Bidi.classOf(cp) === 'NSM') clusters[clusters.length - 1].push(cp);
        else clusters.push([cp]);
      }
      for (const c of clusters) {
        const text = String.fromCodePoint(...c);
        units.push({ ...p, text, width: this.#font(p.face).widthOfString(text, o.size) });
      }
    }
    let first = 0;
    let last = units.length - 1;
    while (first <= last && TextFlow.#isSpace(units[first])) first++;
    while (last >= first && TextFlow.#isSpace(units[last])) last--;
    /** @type {Set<number>} gaps by the index of the unit before them */
    const gaps = new Set();
    for (let i = first; i < last; i++) {
      const a = /** @type {number} */ ([...units[i].text].at(-1)?.codePointAt(0));
      const b = /** @type {number} */ (units[i + 1].text.codePointAt(0));
      if (!TextFlow.NO_BREAK_AFTER.has(a) && !TextFlow.NO_BREAK_BEFORE.has(b)) gaps.add(i);
    }
    if (gaps.size === 0) return null;
    const used = units.reduce((s, u) => s + u.width, 0);
    const extra = Math.max(0, o.width - used) / gaps.size;
    return units.map((u, i) => ({ ...u, after: gaps.has(i) ? extra : 0 }));
  }

  /** Total height of the laid-out text. @param {Run[]} runs @param {FlowOptions} o */
  height(runs, o) {
    const { lines, lineHeight } = this.layout(runs, o);
    return lines.length * lineHeight;
  }

  /** @param {Line} line @param {number} x @param {number} y @param {FlowOptions} o */
  #draw(line, x, y, o) {
    if (o.align === 'justify' && !line.last && line.width < o.width) {
      const placed = TextFlow.#cjkLine(line) ? this.#spreadCharacters(line, o) : TextFlow.#spreadWords(line, o.width);
      if (placed) {
        let at = x;
        for (const p of placed) {
          this.doc.font(p.face).fontSize(o.size).fillColor(p.color).text(p.text, at, y + p.shift, { lineBreak: false });
          at += p.width + p.after;
        }
        return;
      }
    }
    const rtl = o.direction === 'rtl';
    const align = o.align === 'center' ? 'center' : o.align === 'right' || (rtl && o.align !== 'left') ? 'right' : 'left';
    let at = align === 'right' ? x + o.width - line.width : align === 'center' ? x + (o.width - line.width) / 2 : x;
    for (const p of line.pieces) {
      this.doc.font(p.face).fontSize(o.size).fillColor(p.color).text(p.text, at, y + p.shift, { lineBreak: false });
      at += p.width;
    }
  }

  /**
   * Draw at a fixed position without page breaks (table cells, key/value columns, header and footer).
   * @param {Run[]} runs @param {FlowOptions & { x: number, y: number, maxLines?: number }} o @returns {number} height drawn
   */
  box(runs, o) {
    const { lines, lineHeight } = this.layout(runs, o);
    const shown = o.maxLines ? lines.slice(0, o.maxLines) : lines;
    shown.forEach((line, i) => this.#draw(line, o.x, o.y + i * lineHeight, o));
    return shown.length * lineHeight;
  }

  /**
   * Draw from the current `doc.y`, starting a new page when a line does not fit; leaves `doc.y` below the text.
   * @param {Run[]} runs @param {FlowOptions & { x: number }} o
   */
  paragraph(runs, o) {
    const doc = this.doc;
    const { lines, lineHeight } = this.layout(runs, o);
    let y = doc.y;
    for (const line of lines) {
      if (y + lineHeight > doc.page.height - doc.page.margins.bottom && y > doc.page.margins.top) { doc.addPage(); y = doc.page.margins.top; }
      this.#draw(line, o.x, y, o);
      y += lineHeight;
    }
    doc.x = doc.page.margins.left;
    doc.y = y;
  }

  /**
   * Draw texts side by side from the current `doc.y`; each continues in its own column on as many pages
   * as it needs. Leaves `doc.y` below the longest one.
   * @param {{ runs: Run[], x: number, width: number }[]} columns @param {Omit<FlowOptions, 'width'>} o
   */
  columns(columns, o) {
    const doc = this.doc;
    const laid = columns.map((c) => ({ ...c, ...this.layout(c.runs, { ...o, width: c.width }) }));
    const lineHeight = Math.max(...laid.map((c) => c.lineHeight));
    const count = Math.max(...laid.map((c) => c.lines.length));
    let y = doc.y;
    for (let i = 0; i < count; i++) {
      if (y + lineHeight > doc.page.height - doc.page.margins.bottom && y > doc.page.margins.top) { doc.addPage(); y = doc.page.margins.top; }
      for (const c of laid) if (i < c.lines.length) this.#draw(c.lines[i], c.x, y, { ...o, width: c.width });
      y += lineHeight;
    }
    doc.x = doc.page.margins.left;
    doc.y = y;
  }
}
