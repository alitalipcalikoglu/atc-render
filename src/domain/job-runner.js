import { Ids } from '@atc-web/atc-service-core/ids';
import { RenderError } from './errors.js';

/** @typedef {import('../store/job-store.js').JobRow} JobRow */

/**
 * Asynchronous renders: `submit` pins the template version and queues the job; a small in-process
 * pump draws queued jobs through the same {@link RenderService#render} as the synchronous route,
 * at most `jobConcurrency` at a time, so background work never takes every render slot. Finished jobs
 * are purged after `jobRetentionMs`.
 *
 * A job that failed for a passing reason (media down, no free render thread in time) waits and runs
 * again, at most {@link RETRY_DELAYS_MS} times. A job a crash left running runs again as well, until
 * the process has died {@link MAX_INTERRUPTIONS} times while it ran: then the job is the suspect.
 *
 * Uploads carry the job id as a tag. Before one starts, the job notes when to look for leftovers; only
 * a finished job without a doubtful upload clears that note. So a file whose upload was cancelled, timed
 * out or crashed after media had stored it is deleted later, whatever happened to this process.
 */
export class JobRunner {
  static RETRY_BUSY_MS = 1_000;
  /** Wait before each new try of a job that failed for a passing reason. */
  static RETRY_DELAYS_MS = [10_000, 60_000, 300_000, 900_000, 1_800_000];
  static MAX_INTERRUPTIONS = 3;
  /** An upload this service gave up on may still be finished by media; it is over by then. */
  static SWEEP_AFTER_MS = 300_000;
  static SWEEP_RETRY_MS = 900_000;
  static SWEEP_BATCH = 20;
  /** Leftovers media would not let go of for this long stay there. */
  static SWEEP_GIVE_UP_MS = 7 * 86_400_000;

  /**
   * @param {object} deps
   * @param {import('../store/job-store.js').JobStore} deps.jobs
   * @param {import('./render-service.js').RenderService} deps.service
   * @param {{ jobConcurrency: number, queueMax: number, jobRetentionMs: number, maxDataBytes: number, inlineMaxBytes?: number }} deps.options  `inlineMaxBytes`: a bigger PDF goes to media even without `store` (when media is configured).
   * @param {{ error: (obj: object, msg: string) => void, warn?: (obj: object, msg: string) => void }} deps.log
   * @param {() => number} [deps.now]
   * @param {import('../net/completion-events.js').CompletionEvents|null} [deps.events]  Announces succeeded, failed and cancelled jobs.
   */
  constructor({ jobs, service, options, log, now = Date.now, events = null }) {
    this.events = events;
    this.jobs = jobs;
    this.service = service;
    this.options = options;
    this.log = log;
    this.now = now;
    this.running = 0;
    this.stopped = true;
    /** @type {Set<Promise<unknown>>} */
    this.inFlight = new Set();
    /** Running jobs by id, so a cancel can stop the render. @type {Map<string, AbortController>} */
    this.controllers = new Map();
    /** Next pass over the queue, when something waits. @type {{ timer: NodeJS.Timeout, at: number }|null} */
    this.wake = null;
    this.sweeping = false;
    this.counters = { retried: 0, interrupted: 0, swept: 0, sweep_failed: 0 };
  }

  start() {
    this.stopped = false;
    this.#recover();
    this.pump();
    return this;
  }

  /**
   * Stop taking jobs and wait for the running ones (they finish or fail within RENDER_TIMEOUT_MS plus
   * MEDIA_TIMEOUT_MS) and for their completion announcements (COMPLETION_TIMEOUT_MS).
   */
  async stop() {
    this.stopped = true;
    if (this.wake) clearTimeout(this.wake.timer);
    this.wake = null;
    // A render that finishes while we wait starts its announcement, so wait until nothing is left.
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
  }

  /**
   * Announce a finished job in the background; tracked so `stop()` waits for it. Failures are logged, never thrown.
   * @param {string} id
   */
  #announce(id) {
    const events = this.events;
    const job = this.jobs.get(id);
    if (!events?.enabled || !job) return;
    const p = events.publish(job)
      .then((sent) => { if (sent) this.jobs.eventStatus(id, sent); })
      .catch((err) => {
        this.jobs.eventStatus(id, 'failed');
        (this.log.warn ?? this.log.error).call(this.log, { err, jobId: id, status: job.status }, 'render completion event not delivered');
      })
      .finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
  }

  /**
   * Queue a render of a stored template.
   * @param {{ template: string, version?: number, data?: unknown, filename?: string, store?: boolean, pdfa?: boolean }} input
   * @param {string} owner  API key id.
   * @param {string} actor
   * @returns {JobRow}
   */
  submit(input, owner, actor) {
    const v = this.service.version(input.template, input.version);
    if (input.store && !this.service.media) throw new RenderError('MEDIA_DISABLED', 'store: true needs MEDIA_URL and MEDIA_API_KEY');
    const data = JSON.stringify(input.data ?? {});
    if (Buffer.byteLength(data) > this.options.maxDataBytes) throw new RenderError('DATA_TOO_LARGE', `data exceeds MAX_DATA_BYTES (${this.options.maxDataBytes})`);
    if (this.jobs.pending() >= this.options.queueMax) throw new RenderError('QUEUE_FULL', `${this.options.queueMax} jobs are already waiting (RENDER_QUEUE_MAX); retry later`);
    const id = Ids.create('rnd');
    this.jobs.insert({ id, owner, actor, template: v.name, version: v.version, data, filename: input.filename ?? `${v.name}-v${v.version}`, store: Boolean(input.store), pdfa: Boolean(input.pdfa), eventStatus: this.events?.initialStatus ?? 'disabled' }, this.now());
    this.pump();
    return /** @type {JobRow} */ (this.jobs.get(id));
  }

  /** @param {string} id @param {string} owner @returns {JobRow} */
  get(id, owner) {
    const j = this.jobs.get(id);
    if (!j || j.owner !== owner) throw new RenderError('JOB_NOT_FOUND', 'render job not found');
    return j;
  }

  /**
   * Cancel a queued or running job. A running render is stopped at once: its pool worker is terminated
   * and replaced (or, drawing in the main thread, it stops at the next block), an upload to media is
   * aborted. The job is `cancelled` as soon as this returns; the render's late outcome is dropped.
   * @param {string} id @param {string} owner @returns {JobRow}
   */
  cancel(id, owner) {
    const j = this.get(id, owner);
    if (!this.jobs.cancel(id, this.now())) throw new RenderError('INVALID_STATE', `only a queued or running job can be cancelled; this one is ${j.status}`, { status: j.status });
    this.controllers.get(id)?.abort(new RenderError('CANCELLED', 'the render job was cancelled'));
    this.#announce(id);
    return /** @type {JobRow} */ (this.jobs.get(id));
  }

  /** @param {string} id @param {string} owner */
  pdf(id, owner) {
    const j = this.get(id, owner);
    if (j.status !== 'succeeded') throw new RenderError('JOB_NOT_READY', `the job is ${j.status}`, { status: j.status });
    const pdf = this.jobs.pdf(id);
    if (!pdf) throw new RenderError('JOB_NOT_READY', 'the job stored its PDF in media; use fileId', { fileId: j.file_id });
    return { pdf, filename: j.filename, pages: Number(j.pages) };
  }

  /**
   * A fresh signed URL for a job whose PDF was stored in media: the one kept on the job expires after
   * DOWNLOAD_TTL_SEC. The new URL is kept on the job too.
   * @param {string} id @param {string} owner
   * @returns {Promise<{ fileId: string, url: string, expiresAt: string|null }>}
   */
  async url(id, owner) {
    const j = this.get(id, owner);
    if (j.status !== 'succeeded') throw new RenderError('JOB_NOT_READY', `the job is ${j.status}`, { status: j.status });
    if (!j.file_id) throw new RenderError('INVALID_STATE', 'the PDF is kept by this service; download it from /v1/renders/:id/pdf', { download: `/v1/renders/${j.id}/pdf` });
    const media = this.service.media;
    if (!media) throw new RenderError('MEDIA_DISABLED', 'signing a stored PDF needs MEDIA_URL and MEDIA_API_KEY');
    const signed = await media.signed(j.file_id, this.service.limits.downloadTtlSec);
    this.jobs.resign(j.id, signed.url, signed.expiresAt ? Date.parse(signed.expiresAt) : null);
    return { fileId: j.file_id, url: signed.url, expiresAt: signed.expiresAt };
  }

  /** Jobs a crash left running: again after a pause, or failed once they were there every time the process died. */
  #recover() {
    this.jobs.loseEvents();
    for (const { id, interruptions } of this.jobs.interrupted()) {
      if (interruptions + 1 < JobRunner.MAX_INTERRUPTIONS) {
        this.jobs.recover(id, this.now() + JobRunner.RETRY_DELAYS_MS[interruptions]);
        continue;
      }
      this.counters.interrupted++;
      this.log.error({ jobId: id, interruptions: interruptions + 1 }, 'render job given up: the process died every time it ran');
      if (this.jobs.fail(id, 'INTERRUPTED', `the service stopped ${interruptions + 1} times while this job ran`, this.now())) this.#announce(id);
    }
  }

  /** Run {@link pump} in `ms`, unless it runs sooner anyway. @param {number} ms */
  #wakeIn(ms) {
    if (this.stopped) return;
    const at = Date.now() + Math.max(0, ms);
    if (this.wake) {
      if (this.wake.at <= at) return;
      clearTimeout(this.wake.timer);
    }
    this.wake = { at, timer: setTimeout(() => { this.wake = null; this.pump(); }, Math.max(0, ms)).unref() };
  }

  /** Start queued jobs while there is room, remove leftovers that are due, and come back when the next one is. */
  pump() {
    if (this.stopped) return;
    this.#sweep();
    this.#claim();
    const due = this.jobs.nextDue();
    // What is due already waits for a free slot or the running sweep; both pump again when they end.
    if (due !== null && due > this.now()) this.#wakeIn(due - this.now());
  }

  /** Delete what doubtful uploads of finished jobs left in media. */
  #sweep() {
    const media = this.service.media;
    if (!media || this.sweeping) return;
    const due = this.jobs.sweepDue(this.now(), JobRunner.SWEEP_BATCH);
    if (!due.length) return;
    this.sweeping = true;
    const p = (async () => {
      for (const job of due) {
        if (this.stopped) return;
        try {
          this.counters.swept += await media.discard(job.id, job.file_id);
          this.jobs.sweepAt(job.id, null);
        } catch (err) {
          this.counters.sweep_failed++;
          this.jobs.sweepAt(job.id, this.now() + JobRunner.SWEEP_RETRY_MS);
          (this.log.warn ?? this.log.error).call(this.log, { err, jobId: job.id }, 'files left in media by a render job not removed yet');
        }
      }
    })().finally(() => {
      this.sweeping = false;
      this.inFlight.delete(p);
      this.pump();
    });
    this.inFlight.add(p);
  }

  #claim() {
    while (!this.stopped && this.running < this.options.jobConcurrency) {
      const job = this.jobs.claimNext(this.now());
      if (!job) return;
      this.running++;
      const controller = new AbortController();
      this.controllers.set(job.id, controller);
      const p = this.#run(job, controller.signal).then((busy) => {
        this.running--;
        this.controllers.delete(job.id);
        this.inFlight.delete(p);
        // BUSY: every render slot is held by synchronous requests; try again shortly, not in a loop.
        if (!busy) this.pump();
        else this.#wakeIn(JobRunner.RETRY_BUSY_MS);
      });
      this.inFlight.add(p);
    }
  }

  /** @param {JobRow} job @param {AbortSignal} signal @returns {Promise<boolean>} true when the job went back to the queue because no render slot was free. */
  async #run(job, signal) {
    try {
      const r = await this.service.render({ template: job.template, version: job.version, data: JSON.parse(job.data), filename: job.filename, store: job.store === 1, pdfa: job.pdfa === 1 }, job.actor, {
        storeAbove: this.options.inlineMaxBytes, signal, tag: job.id,
        onUpload: () => this.jobs.uploading(job.id, this.now() + JobRunner.SWEEP_AFTER_MS),
      });
      const done = this.jobs.succeed(job.id, {
        pages: r.pages, bytes: r.pdf.length, pdf: r.stored ? null : r.pdf,
        fileId: r.stored?.fileId ?? null, url: r.stored?.url ?? null, urlExpiresAt: r.stored?.expiresAt ? Date.parse(r.stored.expiresAt) : null,
        settled: job.sweep_at === null,
      }, this.now());
      if (done) this.#announce(job.id);
    } catch (err) {
      if (err instanceof RenderError && err.code === 'BUSY') {
        this.jobs.requeue(job.id);
        return true;
      }
      if (signal.aborted) return false; // cancelled: the job row already says so
      const delay = JobRunner.RETRY_DELAYS_MS[Number(job.attempts)];
      if (err instanceof RenderError && err.transient && delay !== undefined) {
        if (this.jobs.retry(job.id, err.code, err.message, this.now() + delay)) this.counters.retried++;
        return false;
      }
      if (!(err instanceof RenderError)) this.log.error({ err, jobId: job.id }, 'render job failed');
      if (this.jobs.fail(job.id, err instanceof RenderError ? err.code : 'INTERNAL_ERROR', err instanceof Error ? err.message : String(err), this.now())) this.#announce(job.id);
    }
    return false;
  }

  /** Drop finished jobs past retention; one with leftovers in media stays until they are gone or given up. */
  purge() {
    const abandoned = this.jobs.abandonSweeps(this.now() - JobRunner.SWEEP_GIVE_UP_MS);
    if (abandoned) this.log.error({ jobs: abandoned }, 'files render jobs may have left in media could not be removed; look for files tagged with a job id');
    return this.jobs.purge(this.now() - this.options.jobRetentionMs);
  }
}
