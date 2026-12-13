/**
 * Page number styles for the header and footer: `decimal` (1, 2, 3), `roman` (i, ii, iii) and
 * `alpha` (a … z, aa, ab …), optionally in capitals, counted from `startAt`, and the `format`
 * string behind `{{pageNumber}}` (`Page {n} of {total}`).
 */
export class PageNumbers {
  static DEFAULT_FORMAT = 'Page {n} of {total}';
  static ROMAN = /** @type {const} */ ([[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]);

  /** @param {{ style?: 'decimal'|'roman'|'alpha', startAt?: number, format?: string, uppercase?: boolean }} [o] */
  constructor({ style = 'decimal', startAt = 1, format = PageNumbers.DEFAULT_FORMAT, uppercase = false } = {}) {
    this.style = style;
    this.startAt = startAt;
    this.format = format;
    this.uppercase = uppercase;
  }

  /** Roman numeral; numbers above 3999 have none and stay decimal. @param {number} n */
  static roman(n) {
    if (n < 1 || n > 3999) return String(n);
    let out = '';
    let left = n;
    for (const [value, sym] of PageNumbers.ROMAN) while (left >= value) { out += sym; left -= value; }
    return out;
  }

  /** Spreadsheet-style letters: 1 a, 26 z, 27 aa. @param {number} n */
  static alpha(n) {
    let out = '';
    for (let left = n; left > 0; left = Math.floor((left - 1) / 26)) out = String.fromCharCode(97 + ((left - 1) % 26)) + out;
    return out;
  }

  /** The label of a counted number in this style. @param {number} n */
  label(n) {
    const raw = this.style === 'roman' ? PageNumbers.roman(n) : this.style === 'alpha' ? PageNumbers.alpha(n) : String(n);
    return this.uppercase ? raw.toUpperCase() : raw;
  }

  /**
   * Placeholder values for one page.
   * @param {number} index 0-based page index @param {number} count pages in the document
   * @returns {{ page: string, pages: string, pageNumber: string }}
   */
  vars(index, count) {
    const page = this.label(this.startAt + index);
    const pages = this.label(this.startAt + count - 1);
    return { page, pages, pageNumber: this.format.replaceAll('{n}', page).replaceAll('{total}', pages) };
  }
}
