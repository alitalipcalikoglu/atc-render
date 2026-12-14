import { setTimeout as sleep } from 'node:timers/promises';
import { CallError, HttpCaller, NetGuard, NetGuardError, Signer } from '@atc-web/atc-service-core/http';
import { ServiceClient } from '@atc-web/atc-service-core/service-client';

/** @typedef {import('../store/job-store.js').JobRow} JobRow */
/** @typedef {{ url: string, secret: string, allowedHosts: string[], allowPrivate: boolean, allowHttp: boolean }} CompletionWebhook */

/**
 * Announces finished asynchronous renders: `render.completed` (succeeded), `render.failed` and
 * `render.cancelled`, with the job id, template, version, pages, bytes and the atc-media file id when
 * the PDF was stored. Two independent targets, each optional:
 *
 * - a fixed receiver (`COMPLETION_WEBHOOK_URL`): a signed POST (`X-Render-Signature`, the platform's
 *   v2 signature over `t.POST\npath?query\nbody`), https only, its host allowlisted and resolved
 *   through core `NetGuard` (public addresses only unless private ones are allowed), the vetted
 *   address pinned for the connection;
 * - atc-webhook-out (`WEBHOOK_OUT_URL`): `POST /v1/events { type, data }` with an `Idempotency-Key`,
 *   so the platform's subscribers get the event with their own signatures and retries.
 *
 * Delivery is best effort: retried on transient failures inside one budget (`COMPLETION_TIMEOUT_MS`
 * for every target together), never changes the job, and never carries render data or the PDF.
 */
export class CompletionEvents {
  static SIGNATURE_HEADER = 'x-render-signature';
  static TYPES = /** @type {const} */ ({ succeeded: 'render.completed', failed: 'render.failed', cancelled: 'render.cancelled' });
  /**
   * A job's `eventStatus`: `pending` (events are configured; the job has not finished, or its
   * announcement is under way), `sent` (every target accepted it), `failed` (a target refused it, the
   * budget ran out, or the process stopped before it was delivered), `disabled` (no target configured
   * when the job was submitted).
   */
  static STATUS = /** @type {const} */ (['pending', 'sent', 'failed', 'disabled']);

  /**
   * @param {object} o
   * @param {CompletionWebhook|null} o.webhook
   * @param {import('../types.js').Upstream|null} o.webhookOut
   * @param {number} o.timeoutMs  Budget of one announcement, retries included.
   * @param {() => number} [o.now]
   * @param {NetGuard} [o.guard]  Injected in tests; built from `webhook` otherwise.
   * @param {typeof fetch} [o.fetch]  For the atc-webhook-out client (tests).
   * @param {(ms: number, signal?: AbortSignal) => Promise<void>} [o.sleep]
   */
  constructor({ webhook, webhookOut, timeoutMs, now = Date.now, guard, fetch: fetchImpl = fetch, sleep: sleepImpl = (ms, signal) => sleep(ms, undefined, { signal }) }) {
    this.webhook = webhook;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.sleep = sleepImpl;
    this.guard = guard ?? (webhook ? new NetGuard({ allowHttp: webhook.allowHttp, allowPrivate: webhook.allowPrivate, allowedHosts: webhook.allowedHosts }) : null);
    this.webhookOut = webhookOut ? new ServiceClient({ baseUrl: webhookOut.url, apiKey: webhookOut.apiKey, name: 'atc-webhook-out', timeoutMs, deadlineMs: timeoutMs, retries: 2, fetch: fetchImpl, now }) : null;
    this.stats = { sent: 0, failed: 0 };
  }

  get enabled() {
    return this.webhook !== null || this.webhookOut !== null;
  }

  /** `eventStatus` of a job submitted now. @returns {'pending'|'disabled'} */
  get initialStatus() {
    return this.enabled ? 'pending' : 'disabled';
  }

  /**
   * The event of a finished job; null for a job that is not succeeded, failed or cancelled.
   * @param {JobRow} job
   */
  static event(job) {
    if (job.status !== 'succeeded' && job.status !== 'failed' && job.status !== 'cancelled') return null;
    return {
      id: `atc-render:${job.id}:${job.status}`,
      type: CompletionEvents.TYPES[job.status],
      data: {
        id: job.id, status: job.status, template: job.template, version: Number(job.version),
        pages: job.pages === null ? null : Number(job.pages), bytes: job.bytes === null ? null : Number(job.bytes),
        mediaId: job.file_id ?? null,
        error: job.error_code ? { code: job.error_code } : null,
        finishedAt: job.finished_at === null ? null : new Date(Number(job.finished_at)).toISOString(),
      },
    };
  }

  /**
   * Send the event of a finished job to every configured target, within `timeoutMs`.
   * @param {JobRow} job
   * @returns {Promise<'sent'|null>} null when nothing is configured or the job has no event; rejects when a target failed.
   */
  async publish(job) {
    const event = CompletionEvents.event(job);
    if (!event || !this.enabled) return null;
    const deadline = performance.now() + this.timeoutMs;
    const signal = AbortSignal.timeout(this.timeoutMs);
    const results = await Promise.allSettled([
      this.webhook ? this.#post(event, signal, deadline) : Promise.resolve(),
      this.webhookOut ? this.webhookOut.post('/v1/events', { idempotencyKey: event.id, body: { type: event.type, data: event.data } }) : Promise.resolve(),
    ]);
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length) {
      this.stats.failed += 1;
      throw new Error(failed.map((r) => { const e = /** @type {PromiseRejectedResult} */ (r).reason; return e instanceof Error ? e.message : String(e); }).join('; '));
    }
    this.stats.sent += 1;
    return 'sent';
  }

  /**
   * Signed POST to the completion webhook, retried on transient failures until `signal` ends the budget.
   * The address lookup races `signal` too, and each request gets only what is left of the budget.
   * @param {{ id: string, type: string, data: object }} event @param {AbortSignal} signal
   * @param {number} deadline `performance.now()` value at which `signal` aborts.
   */
  async #post(event, signal, deadline) {
    const webhook = /** @type {CompletionWebhook} */ (this.webhook);
    const guard = /** @type {NetGuard} */ (this.guard);
    const body = JSON.stringify({ id: event.id, type: event.type, createdAt: new Date(this.now()).toISOString(), data: event.data });
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        const target = await guard.resolve(webhook.url, { signal });
        const left = Math.floor(deadline - performance.now());
        if (left <= 0) throw new NetGuardError('TIMEOUT', `completion webhook: the address lookup used the ${this.timeoutMs} ms budget`, { retryable: true, statusCode: 504 });
        const t = Math.floor(this.now() / 1000);
        const path = `${target.url.pathname}${target.url.search}`;
        await HttpCaller.send(target, 'POST', {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
          'user-agent': 'atc-render',
          'x-render-event': event.type,
          'x-render-delivery': event.id,
          [CompletionEvents.SIGNATURE_HEADER]: Signer.sign(body, t, [webhook.secret], { method: 'POST', path }),
        }, body, left, 'completion webhook', { signal });
        return;
      } catch (err) {
        const retryable = err instanceof NetGuardError ? err.retryable : err instanceof CallError ? err.retryable : false;
        if (!retryable || signal.aborted) throw err;
        await this.sleep(Math.min(2_000, 250 * 2 ** attempt), signal);
      }
    }
  }
}
