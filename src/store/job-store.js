/** @typedef {import('../db.js').Database} Database */

/**
 * @typedef {object} JobRow
 * @property {string} id
 * @property {string} owner        API key id that submitted it; only that key can read it.
 * @property {string} actor
 * @property {string} template
 * @property {number} version      Pinned at submit time.
 * @property {string} data         JSON.
 * @property {string} filename
 * @property {number} store
 * @property {number} pdfa         1 = PDF/A-2b output.
 * @property {'queued'|'running'|'succeeded'|'failed'|'cancelled'} status
 * @property {string|null} error_code
 * @property {string|null} error_message
 * @property {number|null} pages
 * @property {number|null} bytes
 * @property {Uint8Array|null} [pdf]
 * @property {string|null} file_id
 * @property {string|null} url
 * @property {number|null} url_expires_at
 * @property {number} created_at
 * @property {number|null} started_at
 * @property {number|null} finished_at
 * @property {'pending'|'sent'|'failed'|'disabled'} event_status  Completion event delivery (CompletionEvents.STATUS).
 * @property {number} attempts       Tries that ended in a temporary failure.
 * @property {number} interruptions  Times the process died while the job ran.
 * @property {number|null} retry_at  A queued job waits until then after a failure.
 * @property {number|null} sweep_at  When to look for files a doubtful upload left in media; null = nothing to look for.
 */

/** Persistence of asynchronous render jobs. */
export class JobStore {
  static COLUMNS = 'id, owner, actor, template, version, data, filename, store, pdfa, status, error_code, error_message, pages, bytes, file_id, url, url_expires_at, created_at, started_at, finished_at, event_status, attempts, interruptions, retry_at, sweep_at';
  static FINISHED = "status IN ('succeeded', 'failed', 'cancelled')";

  /** @param {Database} db */
  constructor(db) {
    const c = JobStore.COLUMNS;
    this.stmt = {
      insert: db.prepare('INSERT INTO jobs (id, owner, actor, template, version, data, filename, store, pdfa, status, created_at, event_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, \'queued\', ?, ?)'),
      eventStatus: db.prepare("UPDATE jobs SET event_status = ? WHERE id = ? AND event_status = 'pending'"),
      // A finished job whose announcement a crash interrupted is not going to be delivered.
      lostEvents: db.prepare(`UPDATE jobs SET event_status = 'failed' WHERE event_status = 'pending' AND ${JobStore.FINISHED}`),
      get: db.prepare(`SELECT ${c} FROM jobs WHERE id = ?`),
      pdf: db.prepare('SELECT pdf FROM jobs WHERE id = ?'),
      list: db.prepare(`SELECT ${c} FROM jobs WHERE owner = ? AND (? IS NULL OR status = ?) AND id < ? ORDER BY id DESC LIMIT ?`),
      next: db.prepare(`SELECT ${c} FROM jobs WHERE status = 'queued' AND (retry_at IS NULL OR retry_at <= ?) ORDER BY created_at, id LIMIT 1`),
      nextRetry: db.prepare("SELECT MIN(retry_at) AS at FROM jobs WHERE status = 'queued' AND retry_at IS NOT NULL"),
      claim: db.prepare("UPDATE jobs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'"),
      requeue: db.prepare("UPDATE jobs SET status = 'queued', started_at = NULL WHERE id = ? AND status = 'running'"),
      retry: db.prepare("UPDATE jobs SET status = 'queued', started_at = NULL, attempts = attempts + 1, error_code = ?, error_message = ?, retry_at = ? WHERE id = ? AND status = 'running'"),
      interrupted: db.prepare("SELECT id, interruptions FROM jobs WHERE status = 'running'"),
      recover: db.prepare("UPDATE jobs SET status = 'queued', started_at = NULL, interruptions = interruptions + 1, retry_at = ? WHERE id = ? AND status = 'running'"),
      uploading: db.prepare("UPDATE jobs SET sweep_at = ? WHERE id = ? AND status = 'running'"),
      sweepDue: db.prepare(`SELECT id, file_id FROM jobs WHERE sweep_at <= ? AND ${JobStore.FINISHED} ORDER BY sweep_at, id LIMIT ?`),
      nextSweep: db.prepare(`SELECT MIN(sweep_at) AS at FROM jobs WHERE sweep_at IS NOT NULL AND ${JobStore.FINISHED}`),
      sweepAt: db.prepare('UPDATE jobs SET sweep_at = ? WHERE id = ?'),
      abandonSweeps: db.prepare('UPDATE jobs SET sweep_at = NULL WHERE sweep_at IS NOT NULL AND finished_at < ?'),
      // A job cancelled while it ran keeps its cancelled state: the late outcome of the render is dropped.
      succeed: db.prepare("UPDATE jobs SET status = 'succeeded', pages = ?, bytes = ?, pdf = ?, file_id = ?, url = ?, url_expires_at = ?, data = '{}', error_code = NULL, error_message = NULL, sweep_at = CASE WHEN ? = 1 THEN NULL ELSE sweep_at END, finished_at = ? WHERE id = ? AND status = 'running'"),
      cancel: db.prepare("UPDATE jobs SET status = 'cancelled', data = '{}', error_code = NULL, error_message = NULL, finished_at = ? WHERE id = ? AND status IN ('queued', 'running')"),
      resign: db.prepare('UPDATE jobs SET url = ?, url_expires_at = ? WHERE id = ?'),
      fail: db.prepare("UPDATE jobs SET status = 'failed', error_code = ?, error_message = ?, data = '{}', finished_at = ? WHERE id = ? AND status = 'running'"),
      pending: db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued', 'running')"),
      counts: db.prepare('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status'),
      purge: db.prepare('DELETE FROM jobs WHERE finished_at IS NOT NULL AND finished_at < ? AND sweep_at IS NULL'),
    };
  }

  /** @param {{ id: string, owner: string, actor: string, template: string, version: number, data: string, filename: string, store: boolean, pdfa?: boolean, eventStatus: 'pending'|'disabled' }} j @param {number} now */
  insert(j, now) { this.stmt.insert.run(j.id, j.owner, j.actor, j.template, j.version, j.data, j.filename, j.store ? 1 : 0, j.pdfa ? 1 : 0, now, j.eventStatus); }
  /** Outcome of a pending announcement. @param {string} id @param {'sent'|'failed'} status */
  eventStatus(id, status) { this.stmt.eventStatus.run(status, id); }
  /** @param {string} id @returns {JobRow|undefined} */
  get(id) { return /** @type {any} */ (this.stmt.get.get(id)); }
  /** @param {string} id @returns {Buffer|null} */
  pdf(id) { const r = /** @type {{ pdf: Uint8Array|null }|undefined} */ (this.stmt.pdf.get(id)); return r?.pdf ? Buffer.from(r.pdf) : null; }
  /** A queued or running job becomes cancelled; false once it has finished. @param {string} id @param {number} now @returns {boolean} */
  cancel(id, now) { return Number(this.stmt.cancel.run(now, id).changes) === 1; }

  /** Newest first; ids sort by creation time, so `before` (an id) is the keyset cursor. @param {string} owner @param {{ status?: string, before?: string, limit: number }} q @returns {JobRow[]} */
  list(owner, q) { return /** @type {any} */ (this.stmt.list.all(owner, q.status ?? null, q.status ?? null, q.before ?? '~', q.limit)); }
  /** Oldest queued job that may run now, claimed as running; undefined when there is none. @param {number} now @returns {JobRow|undefined} */
  claimNext(now) {
    for (;;) {
      const j = /** @type {JobRow|undefined} */ (this.stmt.next.get(now));
      if (!j) return undefined;
      if (Number(this.stmt.claim.run(now, j.id).changes) === 1) return { ...j, status: 'running', started_at: now };
    }
  }
  /** @param {string} id */
  requeue(id) { this.stmt.requeue.run(id); }
  /** Announcements a crash cut off count as failed. */
  loseEvents() { this.stmt.lostEvents.run(); }
  /** Jobs a crash left running, with how often that happened before. @returns {{ id: string, interruptions: number }[]} */
  interrupted() { return /** @type {any} */ (this.stmt.interrupted.all()); }
  /** An interrupted job goes back to the queue. @param {string} id @param {number} at Not before then. */
  recover(id, at) { this.stmt.recover.run(at, id); }
  /** Back to the queue after a temporary failure; false when the job is no longer running. @param {string} id @param {string} code @param {string} message @param {number} at Not before then. */
  retry(id, code, message, at) { return Number(this.stmt.retry.run(code, message.slice(0, 500), at, id).changes) === 1; }
  /** An upload of the job starts: unless `succeed` settles it, look for leftovers from `at` on. @param {string} id @param {number} at */
  uploading(id, at) { this.stmt.uploading.run(at, id); }
  /** Finished jobs whose leftovers in media are due for removal. @param {number} now @param {number} limit @returns {{ id: string, file_id: string|null }[]} */
  sweepDue(now, limit) { return /** @type {any} */ (this.stmt.sweepDue.all(now, limit)); }
  /** @param {string} id @param {number|null} at null = done. */
  sweepAt(id, at) { this.stmt.sweepAt.run(at, id); }
  /** Stop looking for the leftovers of jobs that finished before `before`. @param {number} before */
  abandonSweeps(before) { return Number(this.stmt.abandonSweeps.run(before).changes); }
  /** When the next waiting retry or removal of leftovers is due; null = nothing waits. */
  nextDue() {
    const at = [this.stmt.nextRetry.get(), this.stmt.nextSweep.get()].map((r) => /** @type {{ at: number|null }} */ (r).at).filter((t) => t !== null);
    return at.length ? Math.min(...at.map(Number)) : null;
  }
  /** False when the job is no longer running (cancelled meanwhile). @param {string} id @param {{ pages: number, bytes: number, pdf: Buffer|null, fileId: string|null, url: string|null, urlExpiresAt: number|null, settled?: boolean }} r `settled`: no upload of this job has an uncertain outcome. @param {number} now */
  succeed(id, r, now) { return Number(this.stmt.succeed.run(r.pages, r.bytes, r.pdf, r.fileId, r.url, r.urlExpiresAt, r.settled ? 1 : 0, now, id).changes) === 1; }
  /** A newly signed media URL. @param {string} id @param {string} url @param {number|null} expiresAt */
  resign(id, url, expiresAt) { this.stmt.resign.run(url, expiresAt, id); }
  /** False when the job is no longer running. @param {string} id @param {string} code @param {string} message @param {number} now */
  fail(id, code, message, now) { return Number(this.stmt.fail.run(code, message.slice(0, 500), now, id).changes) === 1; }
  pending() { return Number(/** @type {{ n: number }} */ (this.stmt.pending.get()).n); }
  /** @returns {Record<string, number>} */
  counts() { return Object.fromEntries(/** @type {{ status: string, n: number }[]} */ (this.stmt.counts.all()).map((r) => [r.status, Number(r.n)])); }
  /** @param {number} before */
  purge(before) { return Number(this.stmt.purge.run(before).changes); }
}
