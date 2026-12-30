import { RenderError } from './errors.js';
import { Renderer } from '../pdf/renderer.js';

/** @typedef {import('../types.js').Layout} Layout */

/**
 * Templates (create, describe, publish versions, delete) and rendering (stored template or an
 * unsaved preview), with the data-size cap and bounded concurrency in front of the renderer.
 */
export class RenderService {
  static NAME = /^[a-z][a-z0-9-]{0,63}$/;

  /**
   * @param {object} deps
   * @param {import('../db.js').Database} deps.db
   * @param {import('../store/template-store.js').TemplateStore} deps.templates
   * @param {import('../store/render-log.js').RenderLog} deps.log
   * @param {import('../pdf/renderer.js').Renderer} deps.renderer
   * @param {import('../net/media-client.js').MediaClient|null} deps.media
   * @param {import('../types.js').Limits} deps.limits
   * @param {() => number} [deps.now]
   */
  constructor({ db, templates, log, renderer, media, limits, now = Date.now }) {
    this.db = db;
    this.templates = templates;
    this.log = log;
    this.renderer = renderer;
    this.media = media;
    this.limits = limits;
    this.now = now;
    this.active = 0;
    this.counters = { renders: 0, failed: 0, busy: 0, pages: 0 };
  }

  /** @param {string} name */
  template(name) {
    const t = this.templates.get(name);
    if (!t) throw new RenderError('TEMPLATE_NOT_FOUND', `template "${name}" does not exist`);
    return t;
  }

  /** @param {unknown} layout */
  #layoutJson(layout) {
    const l = /** @type {Layout} */ (layout);
    for (const font of [l.page?.font, l.fonts?.fallback]) {
      if (font !== undefined && font !== Renderer.DEFAULT_FONT && !Object.hasOwn(this.renderer.fonts, font)) throw new RenderError('UNKNOWN_FONT', `font "${font}" is not installed (FONTS_DIR)`, { font, installed: Object.keys(this.renderer.fonts) });
    }
    Renderer.checkSpans(/** @type {Layout} */ (layout));
    const json = JSON.stringify(layout);
    if (Buffer.byteLength(json) > this.limits.maxLayoutBytes) throw new RenderError('LAYOUT_TOO_LARGE', `layout exceeds MAX_LAYOUT_BYTES (${this.limits.maxLayoutBytes})`);
    return json;
  }

  /** Sample data as stored JSON, under the data cap; null when absent. @param {unknown} sample */
  #sampleJson(sample) {
    if (sample === undefined) return null;
    const json = JSON.stringify(sample);
    if (Buffer.byteLength(json) > this.limits.maxDataBytes) throw new RenderError('DATA_TOO_LARGE', `sampleData exceeds MAX_DATA_BYTES (${this.limits.maxDataBytes})`);
    return json;
  }

  /** @param {{ name: string, description?: string, layout: Layout, note?: string, sampleData?: object }} input @param {string} actor */
  create(input, actor) {
    if (!RenderService.NAME.test(input.name)) throw new RenderError('INVALID_LAYOUT', 'template name must match [a-z][a-z0-9-]{0,63}');
    const json = this.#layoutJson(input.layout);
    const sample = this.#sampleJson(input.sampleData);
    return this.db.transaction(() => {
      if (this.templates.get(input.name)) throw new RenderError('TEMPLATE_EXISTS', `template "${input.name}" already exists`);
      const now = this.now();
      this.templates.insert(input.name, input.description ?? '', actor, now);
      this.templates.addVersion(input.name, json, input.note ?? '', actor, now, this.limits.maxVersions, sample);
      return this.template(input.name);
    });
  }

  /** @param {string} name @param {{ layout: Layout, note?: string, sampleData?: object }} input @param {string} actor */
  publish(name, input, actor) {
    const json = this.#layoutJson(input.layout);
    const sample = this.#sampleJson(input.sampleData);
    return this.db.transaction(() => {
      this.template(name);
      const version = this.templates.addVersion(name, json, input.note ?? '', actor, this.now(), this.limits.maxVersions, sample);
      return /** @type {import('../types.js').VersionRow} */ (this.templates.version(name, version));
    });
  }

  /** @param {string} name @param {{ description: string }} patch */
  describe(name, patch) {
    this.template(name);
    this.templates.describe(name, patch.description, this.now());
    return this.template(name);
  }

  /** @param {string} name */
  delete(name) {
    this.template(name);
    this.templates.delete(name);
  }

  /** @param {string} name @param {number} [version] Latest when omitted. */
  version(name, version) {
    const t = this.template(name);
    const v = this.templates.version(name, version ?? t.latest_version);
    if (!v) throw new RenderError('VERSION_NOT_FOUND', `template "${name}" has no version ${version}`);
    return v;
  }

  /**
   * Render a stored template; `store` writes a private media file instead of returning bytes.
   * `opts.storeAbove`: a PDF larger than this many bytes is stored in media even without `store`
   * (asynchronous jobs, so big PDFs do not pile up inline in SQLite); ignored without media.
   * @param {{ template: string, version?: number, data?: unknown, filename?: string, store?: boolean, pdfa?: boolean }} input  `pdfa`: PDF/A-2b output.
   * @param {string} actor
   * @param {{ storeAbove?: number, signal?: AbortSignal, tag?: string, onUpload?: () => void }} [opts]  `signal`: a job cancel (the render and the upload stop; rejects with CANCELLED). `tag`: put on the stored file. `onUpload`: called right before the upload starts.
   */
  async render(input, actor, opts = {}) {
    const v = this.version(input.template, input.version);
    if (input.store && !this.media) throw new RenderError('MEDIA_DISABLED', 'store: true needs MEDIA_URL and MEDIA_API_KEY');
    const meta = { template: v.name, version: v.version, actor };
    const result = await this.#run(JSON.parse(v.layout), input.data ?? {}, { ...meta, title: input.filename ?? v.name, pdfa: input.pdfa === true }, opts.signal);
    const filename = RenderService.filename(input.filename ?? `${v.name}-v${v.version}`);
    const store = Boolean(input.store) || (this.media !== null && opts.storeAbove !== undefined && result.pdf.length > opts.storeAbove);
    if (!store) {
      this.#succeeded(meta, result, false);
      return { ...result, filename, version: v.version, stored: null };
    }
    // The log line for a stored render is written after the upload, so that a failed upload is
    // recorded as a failure (MEDIA_ERROR) and never as a stored success.
    try {
      opts.onUpload?.();
      const stored = await /** @type {import('../net/media-client.js').MediaClient} */ (this.media).store(result.pdf, filename, this.limits.downloadTtlSec, { signal: opts.signal, tag: opts.tag });
      this.#succeeded(meta, result, true);
      return { ...result, filename, version: v.version, stored };
    } catch (err) {
      this.counters.failed++;
      this.log.record({ ...meta, ok: false, errorCode: err instanceof RenderError ? err.code : 'MEDIA_ERROR', ms: result.ms }, this.now());
      throw err;
    }
  }

  /** Unsaved layout (already schema-validated by the route). @param {{ layout: Layout, data?: unknown, pdfa?: boolean }} input @param {string} actor */
  async preview(input, actor) {
    this.#layoutJson(input.layout);
    const meta = { template: null, version: null, actor };
    const result = await this.#run(input.layout, input.data ?? {}, { ...meta, title: 'preview', pdfa: input.pdfa === true });
    this.#succeeded(meta, result, false);
    return { ...result, filename: 'preview.pdf' };
  }

  /**
   * Preview a stored template version with the given data or, without data, the version's `sampleData`.
   * Nothing is stored (no job, no media file); the render log records it under the template.
   * @param {string} name @param {{ version?: number, data?: unknown, pdfa?: boolean }} input @param {string} actor
   */
  async previewTemplate(name, input, actor) {
    const v = this.version(name, input.version);
    const data = input.data ?? (v.sample_data ? JSON.parse(v.sample_data) : {});
    const meta = { template: v.name, version: v.version, actor };
    const result = await this.#run(JSON.parse(v.layout), data, { ...meta, title: `${v.name} preview`, pdfa: input.pdfa === true });
    this.#succeeded(meta, result, false);
    return { ...result, filename: RenderService.filename(`${v.name}-v${v.version}-preview`), version: v.version, sampleData: input.data === undefined };
  }

  /**
   * Count and log a finished render.
   * @param {{ template: string|null, version: number|null, actor: string }} meta @param {{ pdf: Buffer, pages: number, ms: number }} result @param {boolean} stored
   */
  #succeeded(meta, result, stored) {
    this.log.record({ ...meta, ok: true, ms: result.ms, pages: result.pages, bytes: result.pdf.length, stored }, this.now());
    this.counters.renders++;
    this.counters.pages += result.pages;
  }

  /**
   * Draw under the data cap and a render slot. Failures are counted and logged here; a success is
   * logged by the caller once it knows whether the PDF was stored.
   * @param {Layout} layout @param {unknown} data
   * @param {{ template: string|null, version: number|null, title: string, actor: string, pdfa?: boolean }} meta
   * @param {AbortSignal} [signal]
   */
  async #run(layout, data, meta, signal) {
    if (Buffer.byteLength(JSON.stringify(data)) > this.limits.maxDataBytes) {
      this.counters.failed++;
      this.log.record({ template: meta.template, version: meta.version, ok: false, errorCode: 'DATA_TOO_LARGE', ms: 0, actor: meta.actor }, this.now());
      throw new RenderError('DATA_TOO_LARGE', `data exceeds MAX_DATA_BYTES (${this.limits.maxDataBytes})`);
    }
    // Refused for capacity, not failed: counted in render_busy_total, not in the render log.
    if (this.active >= this.limits.concurrency) { this.counters.busy++; throw new RenderError('BUSY', `all ${this.limits.concurrency} render slots are busy; retry shortly`); }
    this.active++;
    const started = performance.now();
    try {
      const { pdf, pages } = await this.renderer.render(layout, data, { title: meta.title, ...(meta.pdfa ? { pdfa: true } : {}) }, { signal });
      return { pdf, pages, ms: Math.round(performance.now() - started) };
    } catch (err) {
      this.counters.failed++;
      this.log.record({ template: meta.template, version: meta.version, ok: false, errorCode: err instanceof RenderError ? err.code : 'INTERNAL_ERROR', ms: performance.now() - started, actor: meta.actor }, this.now());
      throw err;
    } finally {
      this.active--;
    }
  }

  /** A safe `.pdf` file name. @param {string} raw */
  static filename(raw) {
    const base = raw.replace(/\.pdf$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 100);
    return `${base || 'document'}.pdf`;
  }

  stats() {
    const since = this.now() - 86_400_000;
    return { templates: this.templates.count(), last24h: this.log.summary(since), active: this.active, concurrency: this.limits.concurrency };
  }

  /** Drop render-log rows past retention. */
  purge() {
    return this.log.purge(this.now() - this.limits.logRetentionDays * 86_400_000);
  }
}
