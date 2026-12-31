import PDFDocument from 'pdfkit';
import { fileURLToPath } from 'node:url';
import { RenderError } from '../domain/errors.js';
import { TemplateText } from '../domain/template-text.js';
import { ImageLoader } from './images.js';
import { PageNumbers } from './page-numbers.js';
import { PdfA } from './pdfa.js';
import { TextFlow } from './text-flow.js';
import { QrCode, QrTooLongError } from './qr-code.js';

/** @typedef {import('../types.js').Layout} Layout */
/** @typedef {InstanceType<typeof PDFDocument>} Doc */

/**
 * Draws a validated layout with data into a PDF. Fonts are the vendored DejaVu files (Unicode,
 * so Turkish and most European scripts render); images are only ever Buffers that the
 * {@link ImageLoader} fetched and checked, never paths or URLs, so a layout cannot make the PDF
 * writer read files or the network. Rendering is synchronous between cooperative checks of the
 * deadline and the page cap.
 */
export class Renderer {
  /** The built-in family (`GET /v1/fonts` reports it as `default`); naming it in `page.font` keeps the DejaVu faces. */
  static DEFAULT_FONT = 'dejavu';

  static FONTS_DIR = fileURLToPath(new URL('../../fonts/', import.meta.url));
  static FONTS = {
    sans: 'DejaVuSans.ttf',
    'sans-bold': 'DejaVuSans-Bold.ttf',
    'sans-italic': 'DejaVuSans-Oblique.ttf',
    'sans-bolditalic': 'DejaVuSans-BoldOblique.ttf',
    mono: 'DejaVuSansMono.ttf',
  };
  static HEADING = { 1: 2, 2: 1.5, 3: 1.2 };
  static PAD = 4;

  /**
   * @param {{ images: import('./images.js').ImageLoader|null, limits: import('../types.js').Limits, compress?: boolean, now?: () => number, pool?: import('./render-pool.js').RenderPool|null, fonts?: Record<string, import('./font-catalog.js').FontFaces> }} deps
   */
  constructor({ images, limits, compress = true, now = Date.now, pool = null, fonts = {} }) {
    this.fonts = fonts;
    this.images = /** @type {import('./images.js').ImageLoader} */ (images);
    this.pool = pool;
    this.limits = limits;
    this.compress = compress;
    this.now = now;
  }

  /**
   * Blocks that will be drawn (their `if` holds), with their paths.
   * @param {Layout} layout @param {unknown} data
   */
  static visible(layout, data) {
    return layout.blocks.map((block, i) => ({ block, path: `blocks[${i}]` })).filter(({ block }) => !block.if || TemplateText.test(block.if, data));
  }

  /**
   * @param {Layout} layout
   * @param {unknown} data
   * @param {{ title?: string, pdfa?: boolean }} [meta]  `pdfa`: write PDF/A-2b ({@link PdfA}).
   * @param {{ signal?: AbortSignal }} [opts]  `signal`: a job cancel; image fetches stop, a pool worker is killed, an in-thread draw stops at the next block.
   * @returns {Promise<{ pdf: Buffer, pages: number }>}
   */
  async render(layout, data, meta = {}, { signal: cancel } = {}) {
    const deadline = Date.now() + this.limits.renderTimeoutMs;
    const timeout = AbortSignal.timeout(this.limits.renderTimeoutMs);
    const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
    const blocks = Renderer.visible(layout, data);
    // Images come over the network, so they are loaded here; the drawing is CPU work and runs in a worker thread when a pool is configured.
    const images = await this.images.load(blocks.filter(({ block }) => block.type === 'image'), signal);
    if (cancel?.aborted) throw cancel.reason;
    if (this.pool) return this.pool.run({ layout, data, meta, images, deadline }, cancel);
    return this.draw(layout, data, meta, images, cancel);
  }

  /**
   * The synchronous drawing step: nothing but CPU, so it can run in a worker thread. The deadline is checked
   * between blocks; with a pool the worker is also killed from outside when the time is up.
   * @param {Layout} layout @param {unknown} data @param {{ title?: string, pdfa?: boolean }} meta @param {Map<string, Buffer>} images
   * @param {AbortSignal} [cancel]  Checked with the deadline between blocks (in-thread drawing; a pool kills its worker instead).
   * @returns {Promise<{ pdf: Buffer, pages: number }>}
   */
  async draw(layout, data, meta, images, cancel) {
    const startedAt = this.now();
    const deadline = startedAt + this.limits.renderTimeoutMs;
    const blocks = Renderer.visible(layout, data);
    const page = layout.page ?? {};
    const m = { top: 56, right: 56, bottom: 56, left: 56, ...(page.margins ?? {}) };
    const pdfa = meta.pdfa === true;
    const doc = new PDFDocument({
      size: page.size ?? 'A4', layout: page.orientation ?? 'portrait', margins: m, bufferPages: true, compress: this.compress,
      info: { Title: meta.title ?? 'Document', Producer: 'atc-render', Creator: 'atc-render', CreationDate: new Date(startedAt) },
      ...(pdfa ? PdfA.options(`${Renderer.FONTS_DIR}${Renderer.FONTS.sans}`) : {}),
    });
    if (pdfa) PdfA.apply(doc);
    for (const [name, file] of Object.entries(Renderer.FONTS)) doc.registerFont(name, `${Renderer.FONTS_DIR}${file}`);
    if (page.font && page.font !== Renderer.DEFAULT_FONT) {
      // A FONTS_DIR family replaces the sans faces for the whole document; mono stays DejaVu.
      const f = Object.hasOwn(this.fonts, page.font) ? this.fonts[page.font] : null;
      if (!f) throw new RenderError('UNKNOWN_FONT', `font "${page.font}" is not installed (FONTS_DIR)`, { font: page.font });
      doc.registerFont('sans', f.regular).registerFont('sans-bold', f.bold).registerFont('sans-italic', f.italic).registerFont('sans-bolditalic', f.bolditalic);
    }
    const fallback = layout.fonts?.fallback;
    if (fallback) {
      // The per-document fallback family draws what the main faces lack (CJK, scripts outside the main font).
      const f = this.#family(fallback);
      doc.registerFont('fb', f.regular).registerFont('fb-bold', f.bold).registerFont('fb-italic', f.italic).registerFont('fb-bolditalic', f.bolditalic);
    }
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    doc.on('data', (c) => { size += c.length; chunks.push(c); });
    const ended = new Promise((resolve) => doc.on('end', resolve));
    let pages = 1;
    doc.on('pageAdded', () => {
      pages++;
      if (pages > this.limits.maxPages) throw new RenderError('TOO_MANY_PAGES', `the document would exceed MAX_PAGES (${this.limits.maxPages})`, { block: ctx.path });
    });
    const base = page.fontSize ?? 10;
    const ctx = {
      doc, data, base, path: '', images, pdfa,
      flow: new TextFlow(doc, { fallback: Boolean(fallback) }),
      dir: page.direction ?? 'ltr',
      check: () => {
        if (cancel?.aborted) throw cancel.reason;
        if (this.now() > deadline) throw new RenderError('RENDER_TIMEOUT', `render exceeded RENDER_TIMEOUT_MS (${this.limits.renderTimeoutMs})`, { block: ctx.path });
      },
    };
    doc.font('sans').fontSize(base).fillColor('#111111');
    for (const { block, path } of blocks) {
      ctx.path = path;
      ctx.check();
      try {
        this.#block(ctx, block);
      } catch (err) {
        if (err instanceof RenderError) throw err;
        throw new RenderError('RENDER_FAILED', err instanceof Error ? err.message : String(err), { block: path });
      }
    }
    ctx.path = 'header/footer';
    Renderer.#bands(ctx, layout, m);
    doc.end();
    await ended;
    if (size > this.limits.maxPdfBytes) throw new RenderError('PDF_TOO_LARGE', `the PDF exceeds MAX_PDF_BYTES (${this.limits.maxPdfBytes})`);
    return { pdf: Buffer.concat(chunks), pages };
  }

  /**
   * Faces of a family by id: `dejavu` (built in) or a FONTS_DIR family.
   * @param {string} id @returns {import('./font-catalog.js').FontFaces}
   */
  #family(id) {
    if (id === Renderer.DEFAULT_FONT) {
      const d = Renderer.FONTS_DIR;
      return { regular: `${d}${Renderer.FONTS.sans}`, bold: `${d}${Renderer.FONTS['sans-bold']}`, italic: `${d}${Renderer.FONTS['sans-italic']}`, bolditalic: `${d}${Renderer.FONTS['sans-bolditalic']}` };
    }
    if (!Object.hasOwn(this.fonts, id)) throw new RenderError('UNKNOWN_FONT', `font "${id}" is not installed (FONTS_DIR)`, { font: id });
    return this.fonts[id];
  }

  /**
   * Whether a block's text goes through {@link TextFlow} (right-to-left, CJK, fallback glyphs) instead of pdfkit's layout.
   * @param {any} ctx @param {'ltr'|'rtl'} dir @param {{ text: string, face?: string }[]} parts
   */
  static #complex(ctx, dir, parts) {
    return dir === 'rtl' || parts.some((p) => ctx.flow.needed(p.text, dir, p.face ?? 'sans'));
  }

  /** @param {any} ctx @param {Record<string, any>} b */
  #block(ctx, b) {
    const { doc, data, base } = ctx;
    const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    /** @type {'ltr'|'rtl'} */
    const dir = b.direction ?? ctx.dir;
    switch (b.type) {
      case 'heading': {
        const size = base * Renderer.HEADING[/** @type {1|2|3} */ (b.level ?? 1)];
        const text = TemplateText.fill(b.text, [data]);
        Renderer.#ensure(doc, size * 1.6);
        if (Renderer.#complex(ctx, dir, [{ text, face: 'sans-bold' }])) {
          doc.fontSize(size);
          ctx.flow.paragraph([{ text, face: 'sans-bold', color: b.color ?? '#111111' }], { x: doc.page.margins.left, width, size, direction: dir, align: b.align });
          doc.font('sans-bold').fontSize(size);
        } else doc.font('sans-bold').fontSize(size).fillColor(b.color ?? '#111111').text(text, doc.page.margins.left, doc.y, { width, align: b.align ?? 'left' });
        doc.moveDown(0.4).font('sans').fontSize(base).fillColor('#111111');
        break;
      }
      case 'text': {
        const runs = b.runs ? b.runs.map((/** @type {any} */ r) => ({ ...r, text: TemplateText.fill(r.text, [data]) })).filter((/** @type {any} */ r) => r.text !== '') : TemplateText.runs(b.text, [data]);
        if (!runs.length) break;
        doc.fontSize(b.fontSize ?? base);
        const styled = runs.map((/** @type {any} */ r) => ({ text: r.text, face: Renderer.#face(r), color: r.color ?? b.color ?? '#111111' }));
        if (Renderer.#complex(ctx, dir, styled)) {
          ctx.flow.paragraph(styled, { x: doc.page.margins.left, width, size: b.fontSize ?? base, direction: dir, align: b.align });
          doc.font('sans').fontSize(b.fontSize ?? base);
          doc.font('sans').fontSize(base).fillColor('#111111').moveDown(0.6);
          break;
        }
        runs.forEach((/** @type {any} */ r, /** @type {number} */ i) => {
          doc.font(Renderer.#face(r)).fillColor(r.color ?? b.color ?? '#111111');
          // pdfkit continues a line only when follow-up runs pass options alone (no position, no width).
          if (i === 0) doc.text(r.text, doc.page.margins.left, doc.y, { width, align: b.align ?? 'left', continued: runs.length > 1 });
          else doc.text(r.text, { continued: i < runs.length - 1 });
        });
        doc.font('sans').fontSize(base).fillColor('#111111').moveDown(0.6);
        break;
      }
      case 'keyValue': {
        const lw = width * (b.labelWidth ?? 0.35);
        const vw = width - lw - Renderer.PAD * 2;
        for (const item of b.items) {
          if (item.if && !TemplateText.test(item.if, data)) continue;
          const label = TemplateText.fill(item.label, [data]);
          const value = TemplateText.fill(item.value, [data]);
          doc.fontSize(base);
          const left = doc.page.margins.left;
          const pageHeight = doc.page.height - doc.page.margins.top - doc.page.margins.bottom;
          // Right-to-left: the label column sits on the right.
          const lx = dir === 'rtl' ? left + width - lw : left;
          const vx = dir === 'rtl' ? left : left + lw + Renderer.PAD * 2;
          const lr = [{ text: label, face: 'sans-bold', color: '#444444' }];
          const vr = [{ text: value || ' ', face: 'sans', color: '#111111' }];
          // Taller than a page: it starts right here and goes on in its columns, page after page.
          const long = () => {
            ctx.flow.columns([{ runs: lr, x: lx, width: lw }, { runs: vr, x: vx, width: vw }], { size: base, direction: dir });
            doc.y += 4;
          };
          if (Renderer.#complex(ctx, dir, [{ text: label, face: 'sans-bold' }, { text: value }])) {
            const h = Math.max(ctx.flow.height(lr, { width: lw, size: base, direction: dir }), ctx.flow.height(vr, { width: vw, size: base, direction: dir }));
            if (h > pageHeight) { long(); continue; }
            Renderer.#ensure(doc, h + 4);
            const y = doc.y;
            ctx.flow.box(lr, { x: lx, y, width: lw, size: base, direction: dir });
            ctx.flow.box(vr, { x: vx, y, width: vw, size: base, direction: dir });
            doc.y = y + h + 4;
            continue;
          }
          const h = Math.max(doc.font('sans-bold').heightOfString(label, { width: lw }), doc.font('sans').heightOfString(value || ' ', { width: vw }));
          if (h > pageHeight) { long(); continue; }
          Renderer.#ensure(doc, h + 4);
          const y = doc.y;
          doc.font('sans-bold').fillColor('#444444').text(label, left, y, { width: lw });
          doc.font('sans').fillColor('#111111').text(value, left + lw + Renderer.PAD * 2, y, { width: vw });
          doc.y = y + h + 4;
        }
        doc.x = doc.page.margins.left;
        doc.moveDown(0.4);
        break;
      }
      case 'table': this.#table(ctx, b, width, dir); break;
      case 'image': {
        const bytes = /** @type {Buffer} */ (ctx.images.get(ctx.path));
        const colour = ctx.pdfa ? ImageLoader.colour(bytes) : null;
        if (colour?.cmyk) throw new RenderError('IMAGE_UNSUPPORTED', 'PDF/A output takes RGB or grayscale images; this JPEG is CMYK', { block: ctx.path });
        const img = doc.openImage(bytes);
        let w = b.width ?? Math.min(img.width * 0.75, width);
        let h = b.height ?? (w * img.height) / img.width;
        if (b.width && !b.height) h = (b.width * img.height) / img.width;
        if (b.height && !b.width) w = (b.height * img.width) / img.height;
        w = Math.min(w, width);
        Renderer.#ensure(doc, h + 6);
        const x = Renderer.#x(doc, width, w, b.align);
        doc.image(img, x, doc.y, { width: w, height: h });
        if (colour?.alpha) PdfA.flagTransparency(doc);
        doc.y += h + 6;
        doc.x = doc.page.margins.left;
        break;
      }
      case 'qr': {
        let qr;
        try { qr = new QrCode(TemplateText.fill(b.value, [data])); } catch (err) {
          if (err instanceof QrTooLongError) throw new RenderError('RENDER_FAILED', err.message, { block: ctx.path });
          throw err;
        }
        const size = Math.min(b.size ?? 96, width);
        const margin = 2;
        const cell = size / (qr.size + margin * 2);
        Renderer.#ensure(doc, size + 6);
        const x0 = Renderer.#x(doc, width, size, b.align);
        const y0 = doc.y;
        doc.save().rect(x0, y0, size, size).fill('#ffffff');
        for (let r = 0; r < qr.size; r++) for (let c = 0; c < qr.size; c++) if (qr.modules[r][c]) doc.rect(x0 + (c + margin) * cell, y0 + (r + margin) * cell, cell + 0.01, cell + 0.01);
        doc.fill('#000000').restore();
        doc.y = y0 + size + 6;
        doc.x = doc.page.margins.left;
        break;
      }
      case 'divider': {
        Renderer.#ensure(doc, 10);
        const y = doc.y + 4;
        doc.save().moveTo(doc.page.margins.left, y).lineTo(doc.page.margins.left + width, y).lineWidth(0.6).strokeColor(b.color ?? '#cccccc').stroke().restore();
        doc.y = y + 6;
        break;
      }
      case 'spacer': {
        if (doc.y + b.height > doc.page.height - doc.page.margins.bottom) doc.addPage();
        else doc.y += b.height;
        break;
      }
      case 'pageBreak': doc.addPage(); break;
      case 'list': this.#list(ctx, b, width, dir); break;
      default: throw new RenderError('RENDER_FAILED', `unknown block type ${b.type}`, { block: ctx.path });
    }
  }

  /**
   * Static header and footer rows must span exactly the table's columns. Checked when a layout is saved
   * or previewed (`INVALID_LAYOUT` naming the row) and again before drawing.
   * @param {Layout} layout
   * @param {'INVALID_LAYOUT'|'RENDER_FAILED'} [code]
   */
  static checkSpans(layout, code = 'INVALID_LAYOUT') {
    layout.blocks.forEach((b, i) => {
      if (b.type !== 'table') return;
      for (const key of /** @type {const} */ (['headerRows', 'footerRows'])) {
        (b[key] ?? []).forEach((/** @type {{ cells: { colspan?: number }[] }} */ row, /** @type {number} */ r) => {
          const span = row.cells.reduce((a, c) => a + (c.colspan ?? 1), 0);
          if (span !== b.columns.length) throw new RenderError(code, `the cells of this row span ${span} columns; the table has ${b.columns.length}`, { block: `blocks[${i}].${key}[${r}]` });
        });
      }
    });
  }

  /**
   * Right-to-left tables put the first column on the right; cells needing {@link TextFlow} use it.
   * @param {any} ctx @param {Record<string, any>} b @param {number} width @param {'ltr'|'rtl'} dir
   */
  #table(ctx, b, width, dir) {
    const { doc, data, base } = ctx;
    const rows = TemplateText.get(data, b.rows);
    if (!Array.isArray(rows)) throw new RenderError('RENDER_FAILED', `"${b.rows}" is not an array in data`, { block: `${ctx.path}.rows` });
    if (rows.length > this.limits.maxTableRows) throw new RenderError('RENDER_FAILED', `table has more than MAX_TABLE_ROWS (${this.limits.maxTableRows}) rows`, { block: `${ctx.path}.rows` });
    const fs = b.fontSize ?? base * 0.9;
    const total = b.columns.reduce((/** @type {number} */ a, /** @type {any} */ c) => a + (c.width ?? 1), 0);
    const widths = b.columns.map((/** @type {any} */ c) => (width * (c.width ?? 1)) / total);
    const P = Renderer.PAD;
    const left = doc.page.margins.left;
    const bottom = () => doc.page.height - doc.page.margins.bottom;
    const usable = doc.page.height - doc.page.margins.top - doc.page.margins.bottom;
    const rtl = dir === 'rtl';
    const start = rtl ? 'right' : 'left';
    /** @typedef {{ text: string, w: number, align: string, font: string }} Cell */
    /** One cell per column. @param {string[]} texts @param {string} font @returns {Cell[]} */
    const byColumn = (texts, font) => texts.map((text, i) => ({ text, w: widths[i], align: b.columns[i].align ?? start, font }));
    /** Cells of a static row, each `colspan` columns wide. @param {{ cells: { text: string, colspan?: number, align?: string, bold?: boolean }[] }} row @param {boolean} bold @returns {Cell[]} */
    const spanned = (row, bold) => {
      let col = 0;
      return row.cells.map((c) => {
        const span = c.colspan ?? 1;
        const w = widths.slice(col, col + span).reduce((/** @type {number} */ a, /** @type {number} */ x) => a + x, 0);
        col += span;
        return { text: TemplateText.fill(c.text, [data]), w, align: c.align ?? start, font: (c.bold ?? bold) ? 'sans-bold' : 'sans' };
      });
    };
    /** @param {Cell} c */
    const flowed = (c) => Renderer.#complex(ctx, dir, [{ text: c.text, face: c.font }]);
    /** @param {Cell} c */
    const runs = (c) => [{ text: c.text || ' ', face: c.font, color: '#111111' }];
    /** @param {Cell[]} cells */
    const height = (cells) => Math.max(...cells.map((c) => {
      doc.font(c.font).fontSize(fs);
      return flowed(c) ? ctx.flow.height(runs(c), { width: c.w - P * 2, size: fs, direction: dir }) : doc.heightOfString(c.text || ' ', { width: c.w - P * 2 });
    })) + P * 2;
    /** @param {Cell[]} cells @param {string|null} fill */
    const draw = (cells, fill) => {
      const h = height(cells);
      const y = doc.y;
      if (fill) doc.save().rect(left, y, width, h).fill(fill).restore();
      let x = rtl ? left + width : left;
      doc.fontSize(fs).fillColor('#111111');
      for (const c of cells) {
        const cx = rtl ? x - c.w : x;
        if (flowed(c)) ctx.flow.box(runs(c), { x: cx + P, y: y + P, width: c.w - P * 2, size: fs, direction: dir, align: c.align });
        else doc.font(c.font).fillColor('#111111').text(c.text, cx + P, y + P, { width: c.w - P * 2, align: c.align, lineBreak: true });
        x = rtl ? x - c.w : x + c.w;
      }
      doc.save().moveTo(left, y + h).lineTo(left + width, y + h).lineWidth(0.4).strokeColor('#dddddd').stroke().restore();
      doc.y = y + h;
    };
    Renderer.checkSpans({ blocks: [b] }, 'RENDER_FAILED');
    const extraHead = (b.headerRows ?? []).map((/** @type {any} */ r) => spanned(r, true));
    const headers = byColumn(b.columns.map((/** @type {any} */ c) => TemplateText.fill(c.header, [data])), 'sans-bold');
    const headH = height(headers) + extraHead.reduce((/** @type {number} */ a, /** @type {Cell[]} */ r) => a + height(r), 0);
    const header = () => { for (const r of extraHead) draw(r, '#eeeeee'); draw(headers, '#eeeeee'); };
    if (doc.y + headH * 2 > bottom()) doc.addPage();
    header();
    if (!rows.length && b.empty) draw(byColumn([TemplateText.fill(b.empty, [data]), ...headers.slice(1).map(() => '')], 'sans-italic'), null);
    rows.forEach((row, n) => {
      if (n % 50 === 0) ctx.check();
      const cells = byColumn(b.columns.map((/** @type {any} */ c) => TemplateText.fill(c.value, [row, data])), 'sans');
      const h = height(cells);
      if (h > usable - headH) throw new RenderError('RENDER_FAILED', `row ${n} is taller than a page`, { block: `${ctx.path}.rows[${n}]` });
      if (doc.y + h > bottom()) { doc.addPage(); header(); }
      draw(cells, b.zebra && n % 2 === 1 ? '#f6f6f6' : null);
    });
    for (const r of (b.footerRows ?? []).map((/** @type {any} */ f) => spanned(f, false))) {
      const h = height(r);
      if (doc.y + h > bottom()) doc.addPage();
      draw(r, null);
    }
    doc.x = left;
    doc.font('sans').fontSize(base).moveDown(0.8);
  }

  /**
   * Bulleted or numbered list, nested up to four levels. Markers per level: `•` `◦` `▪` `–`, or
   * `1.` `a.` `i.` `1)` when ordered. Item text takes placeholders and inline markup.
   * Right-to-left lists put the markers on the right and indent from the right.
   * @param {any} ctx @param {Record<string, any>} b @param {number} width @param {'ltr'|'rtl'} dir
   */
  #list(ctx, b, width, dir) {
    const { doc, data } = ctx;
    const size = b.fontSize ?? ctx.base;
    const indent = size * 1.4;
    const color = b.color ?? '#111111';
    /** @param {any[]} items @param {number} depth 0-based @param {boolean} ordered */
    const walk = (items, depth, ordered) => {
      let n = 0;
      for (const raw of items) {
        const item = typeof raw === 'string' ? { text: raw } : raw;
        if (item.if && !TemplateText.test(item.if, data)) continue;
        n += 1;
        ctx.check();
        const marker = ordered ? Renderer.#ordinal(n, depth) : Renderer.BULLETS[depth];
        const x = doc.page.margins.left + depth * indent;
        const runs = TemplateText.runs(item.text, [data]);
        doc.font('sans').fontSize(size);
        Renderer.#ensure(doc, doc.currentLineHeight(true));
        const y = doc.y;
        const styled = runs.map((r) => ({ text: r.text, face: Renderer.#face(r), color }));
        if (Renderer.#complex(ctx, dir, styled)) {
          const tw = Math.max(width - depth * indent - indent - 2, size * 4);
          const rtl = dir === 'rtl';
          const mx = rtl ? doc.page.margins.left + width - depth * indent - indent : x;
          ctx.flow.box([{ text: marker, face: 'sans', color }], { x: mx, y, width: indent - 2, size, direction: dir, align: rtl ? 'left' : 'right', maxLines: 1 });
          doc.y = y;
          ctx.flow.paragraph(styled.length ? styled : [{ text: ' ', face: 'sans', color }], { x: rtl ? doc.page.margins.left : x + indent + 2, width: tw, size, direction: dir });
          doc.font('sans').fontSize(size).moveDown(0.15);
          if (item.items) walk(item.items, depth + 1, item.ordered ?? ordered);
          continue;
        }
        doc.fillColor(color).text(marker, x, y, { width: indent - 2, align: 'right', lineBreak: false });
        const tx = x + indent + 2;
        const tw = Math.max(width - (tx - doc.page.margins.left), size * 4);
        if (!runs.length) doc.text(' ', tx, y, { width: tw });
        runs.forEach((r, i) => {
          doc.font(Renderer.#face(r)).fillColor(color);
          if (i === 0) doc.text(r.text, tx, y, { width: tw, continued: runs.length > 1 });
          else doc.text(r.text, { continued: i < runs.length - 1 });
        });
        doc.font('sans').moveDown(0.15);
        if (item.items) walk(item.items, depth + 1, item.ordered ?? ordered);
      }
    };
    walk(b.items, 0, Boolean(b.ordered));
    doc.x = doc.page.margins.left;
    doc.font('sans').fontSize(ctx.base).fillColor('#111111').moveDown(0.5);
  }

  static BULLETS = ['\u2022', '\u25E6', '\u25AA', '\u2013'];

  /** Ordered-list marker of the n-th item at a depth: 1. a. i. 1) @param {number} n @param {number} depth */
  static #ordinal(n, depth) {
    switch (depth % 4) {
      case 1: return `${PageNumbers.alpha(n)}.`;
      case 2: return `${PageNumbers.roman(n)}.`;
      case 3: return `${n})`;
      default: return `${n}.`;
    }
  }

  /** @param {{ bold?: boolean, italic?: boolean, mono?: boolean }} r */
  static #face(r) {
    if (r.mono) return 'mono';
    if (r.bold && r.italic) return 'sans-bolditalic';
    if (r.bold) return 'sans-bold';
    if (r.italic) return 'sans-italic';
    return 'sans';
  }

  /** Start a new page unless `h` points fit below the cursor. @param {Doc} doc @param {number} h */
  static #ensure(doc, h) {
    if (doc.y + h > doc.page.height - doc.page.margins.bottom) doc.addPage();
  }

  /** @param {Doc} doc @param {number} width @param {number} w @param {string|undefined} align */
  static #x(doc, width, w, align) {
    const left = doc.page.margins.left;
    return align === 'center' ? left + (width - w) / 2 : align === 'right' ? left + width - w : left;
  }

  /**
   * Header and footer on every page, with `{{page}}` / `{{pages}}` / `{{pageNumber}}` in the `pageNumbers` style. Drawn last (pages are
   * buffered) into the margins, with the bottom margin lifted so pdfkit does not add a page.
   * @param {any} ctx @param {Layout} layout @param {{ top: number, bottom: number }} m
   */
  static #bands(ctx, layout, m) {
    const { doc, data, base } = ctx;
    if (!layout.header && !layout.footer) return;
    const range = doc.bufferedPageRange();
    const numbers = new PageNumbers(layout.pageNumbers);
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const vars = numbers.vars(i - range.start, range.count);
      const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
      const keep = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.font('sans').fontSize(base * 0.8).fillColor('#666666');
      const bands = /** @type {const} */ ([[layout.header, Math.max(12, m.top / 2 - base / 2), ctx.dir === 'rtl' ? 'right' : 'left'], [layout.footer, doc.page.height - Math.max(12, m.bottom / 2 + base / 2), 'center']]);
      for (const [band, y, align] of bands) {
        if (!band) continue;
        const text = TemplateText.fill(band.text, [vars, data]);
        if (Renderer.#complex(ctx, ctx.dir, [{ text }])) ctx.flow.box([{ text, face: 'sans', color: '#666666' }], { x: doc.page.margins.left, y, width, size: base * 0.8, direction: ctx.dir, align: band.align ?? align, maxLines: 1 });
        else doc.font('sans').fontSize(base * 0.8).fillColor('#666666').text(text, doc.page.margins.left, y, { width, align: band.align ?? align, lineBreak: false });
      }
      doc.page.margins.bottom = keep;
    }
  }
}
