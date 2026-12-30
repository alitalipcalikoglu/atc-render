import { Worker } from 'node:worker_threads';
import { RenderError } from '../domain/errors.js';

/**
 * A fixed set of worker threads that draw PDFs, so a heavy document blocks one worker, never the
 * HTTP event loop (health, other requests). Jobs beyond the number of workers wait in a queue (the
 * service's concurrency limit bounds how many exist). When a job outlives its time the worker is killed
 * and replaced, which also stops a single huge block that no cooperative check could interrupt.
 */
export class RenderPool {
  static GRACE_MS = 1_000;

  /** @param {{ size: number, limits: import('../types.js').Limits, compress?: boolean, workerUrl?: URL, fonts?: Record<string, import('./font-catalog.js').FontFaces> }} o  `workerUrl` is for tests. */
  constructor({ size, limits, compress = true, workerUrl = new URL('./render-worker.js', import.meta.url), fonts = {} }) {
    this.fonts = fonts;
    this.size = size;
    this.limits = limits;
    this.compress = compress;
    this.url = workerUrl;
    /** @type {{ worker: Worker, job: { id: number, resolve: Function, reject: Function, timer: NodeJS.Timeout, signal?: AbortSignal, onAbort?: () => void }|null }[]} */
    this.slots = [];
    /** @type {{ payload: any, resolve: Function, reject: Function, signal?: AbortSignal, onAbort?: () => void }[]} */
    this.queue = [];
    this.nextId = 1;
    this.closed = false;
    this.stats = { runs: 0, killed: 0, crashed: 0, expired: 0, cancelled: 0 };
  }

  /** Start the threads. */
  start() {
    for (let i = 0; i < this.size; i += 1) {
      const slot = { worker: /** @type {Worker} */ (/** @type {unknown} */ (null)), job: /** @type {any} */ (null) };
      this.#attach(slot);
      this.slots.push(slot);
    }
    return this;
  }

  /** Give a slot a fresh worker. @param {{ worker: Worker, job: any }} slot */
  #attach(slot) {
    const w = new Worker(this.url, { workerData: { limits: this.limits, compress: this.compress, fonts: this.fonts } });
    slot.worker = w;
    w.on('message', (msg) => { if (slot.worker === w) this.#done(slot, msg); });
    w.on('error', (err) => { if (slot.worker === w) this.#died(slot, err); });
    w.on('exit', (code) => { if (!this.closed && slot.worker === w) this.#died(slot, new Error(`render worker exited with code ${code}`)); });
    w.unref();
  }

  /**
   * @param {{ layout: any, data: unknown, meta: { title?: string, pdfa?: boolean }, images: Map<string, Buffer>, deadline?: number }} payload  `deadline`: epoch ms the whole render must finish by (default now + RENDER_TIMEOUT_MS).
   * @param {AbortSignal} [signal]  Aborting it (a job cancel) drops a waiting render, or kills the worker drawing it and starts a fresh one; the promise rejects with the signal's reason.
   * @returns {Promise<{ pdf: Buffer, pages: number }>}
   */
  run(payload, signal) {
    if (this.closed) return Promise.reject(new RenderError('RENDER_FAILED', 'the render pool is closed'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    // One deadline for the whole render: time spent waiting for a free thread counts against it too.
    payload.deadline ??= Date.now() + this.limits.renderTimeoutMs;
    return new Promise((resolve, reject) => {
      /** @type {{ payload: any, resolve: Function, reject: Function, signal?: AbortSignal, onAbort?: () => void }} */
      const entry = { payload, resolve, reject, signal };
      if (signal) {
        entry.onAbort = () => this.#abort(entry, /** @type {AbortSignal} */ (signal).reason);
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this.queue.push(entry);
      this.#pump();
    });
  }

  /**
   * A cancelled render: out of the queue if it waits, otherwise its worker is terminated (the only way to stop a
   * synchronous draw) and replaced, so the slot serves the next render.
   * @param {{ reject: Function }} entry @param {unknown} reason
   */
  #abort(entry, reason) {
    const queued = this.queue.indexOf(/** @type {any} */ (entry));
    if (queued >= 0) {
      this.queue.splice(queued, 1);
      this.stats.cancelled += 1;
      entry.reject(reason);
      return;
    }
    const slot = this.slots.find((s) => s.job?.reject === entry.reject);
    if (!slot || !slot.job) return;
    const job = slot.job;
    clearTimeout(job.timer);
    this.stats.cancelled += 1;
    this.#replace(slot);
    job.reject(reason);
  }

  /** @param {{ signal?: AbortSignal, onAbort?: () => void }} job */
  static #release(job) {
    if (job.signal && job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
  }

  #pump() {
    // A refused entry leaves its slot free, so the search starts over until the slots or the queue run out.
    for (;;) {
      const slot = this.slots.find((s) => !s.job);
      const next = slot && this.queue.shift();
      if (!next) return;
      const left = next.payload.deadline - Date.now();
      if (left <= 0) {
        this.stats.expired += 1;
        RenderPool.#release(next);
        next.reject(new RenderError('RENDER_TIMEOUT', `render waited for a free thread past RENDER_TIMEOUT_MS (${this.limits.renderTimeoutMs})`, undefined, { transient: true }));
        continue;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.stats.killed += 1;
        RenderPool.#release(next);
        this.#replace(slot);
        next.reject(new RenderError('RENDER_TIMEOUT', `render exceeded RENDER_TIMEOUT_MS (${this.limits.renderTimeoutMs})`));
      }, left + RenderPool.GRACE_MS);
      timer.unref();
      slot.job = { id, resolve: next.resolve, reject: next.reject, timer, signal: next.signal, onAbort: next.onAbort };
      this.stats.runs += 1;
      slot.worker.postMessage({ id, layout: next.payload.layout, data: next.payload.data, meta: next.payload.meta, images: [...next.payload.images].map(([p, b]) => [p, new Uint8Array(b)]) });
    }
  }

  /** @param {{ worker: Worker, job: any }} slot @param {any} msg */
  #done(slot, msg) {
    const job = slot.job;
    if (!job || job.id !== msg.id) return;
    clearTimeout(job.timer);
    RenderPool.#release(job);
    slot.job = null;
    if (msg.ok) job.resolve({ pdf: Buffer.from(msg.pdf), pages: msg.pages });
    else job.reject(new RenderError(msg.code, msg.message, msg.details));
    this.#pump();
  }

  /** @param {{ worker: Worker, job: any }} slot @param {Error} err */
  #died(slot, err) {
    const job = slot.job;
    this.#replace(slot);
    if (!job) return;
    clearTimeout(job.timer);
    RenderPool.#release(job);
    this.stats.crashed += 1;
    job.reject(new RenderError('RENDER_FAILED', `render worker failed: ${err.message}`));
  }

  /** Replace a killed or crashed worker by a fresh one in the same slot. @param {{ worker: Worker, job: any }} slot */
  #replace(slot) {
    const old = slot.worker;
    slot.job = null;
    if (!this.closed) this.#attach(slot);
    void old.terminate();
    this.#pump();
  }

  /** Stop the threads; queued and running jobs fail. */
  async close() {
    this.closed = true;
    for (const q of this.queue.splice(0)) { RenderPool.#release(q); q.reject(new RenderError('RENDER_FAILED', 'the render pool is closed')); }
    await Promise.all(this.slots.map((s) => { if (s.job) { clearTimeout(s.job.timer); RenderPool.#release(s.job); s.job.reject(new RenderError('RENDER_FAILED', 'the render pool is closed')); s.job = null; } return s.worker.terminate(); }));
  }
}
