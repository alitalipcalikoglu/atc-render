import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { NetGuard, Signer } from '@atc-web/atc-service-core/http';
import { Config } from '../src/config.js';
import { JobRunner } from '../src/domain/job-runner.js';
import { CompletionEvents } from '../src/net/completion-events.js';
import { JobStore } from '../src/store/job-store.js';
import { RW_KEY, bearer, buildApp, fakeMedia, testEnv } from './helpers.js';

const SECRET = 's'.repeat(40);
const OUT_KEY = 'o'.repeat(40);
/** @type {Awaited<ReturnType<typeof fakeMedia>>} */ let media;
before(async () => { media = await fakeMedia(); });
after(() => media.close());

/**
 * A receiver for the webhook and a fake atc-webhook-out. `plan` answers status codes in order (then 200); `delayMs` holds each answer.
 * @param {{ plan?: number[], delayMs?: number }} [o]
 */
async function receiver({ plan = [], delayMs = 0 } = {}) {
  /** @type {{ method: string, url: string, headers: import('node:http').IncomingHttpHeaders, body: string }[]} */
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = /** @type {Buffer[]} */ ([]);
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: String(req.method), url: String(req.url), headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      const status = plan.shift() ?? (req.url === '/v1/events' ? 202 : 200);
      setTimeout(() => res.writeHead(status, { 'content-type': 'application/json' }).end('{}'), delayMs);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  return { seen, url, close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r(undefined)); }) };
}

/** App + job runner with completion events from the env. @param {Record<string, string>} env */
async function system(env) {
  const t = await buildApp(media.url, env);
  const events = new CompletionEvents({ webhook: t.config.completionWebhook, webhookOut: t.config.webhookOut, timeoutMs: t.config.completionTimeoutMs });
  /** @type {object[]} */
  const warnings = [];
  const jobs = new JobRunner({ jobs: new JobStore(t.db), service: t.service, events, log: { error: () => {}, warn: (o) => warnings.push(o) }, options: { jobConcurrency: 1, queueMax: 100, jobRetentionMs: 3_600_000, maxDataBytes: t.config.limits.maxDataBytes } });
  await t.app.close();
  const { RenderApi } = await import('../src/http/render-api.js');
  const app = await new RenderApi({ ...t, jobs, events, version: '0.0.0' }).build();
  await app.ready();
  await app.inject({ method: 'POST', url: '/v1/templates', headers: bearer(RW_KEY), payload: { name: 'ok', layout: { blocks: [{ type: 'text', text: 'Merhaba {{n}}' }] } } });
  await app.inject({ method: 'POST', url: '/v1/templates', headers: bearer(RW_KEY), payload: { name: 'bad', layout: { blocks: [{ type: 'table', rows: 'rows', columns: [{ header: 'A', value: '{{a}}' }] }] } } });
  return { ...t, app, jobs: jobs.start(), events, warnings };
}

/** @param {JobRunner} jobs */
const settle = async (jobs) => { for (let i = 0; i < 300 && (jobs.running || jobs.jobs.pending() || jobs.inFlight.size); i++) await new Promise((r) => setTimeout(r, 10)); };
/** @param {import('fastify').FastifyInstance} app @param {object} payload */
const submit = async (app, payload) => (await app.inject({ method: 'POST', url: '/v1/renders', headers: bearer(RW_KEY), payload })).json().job;

test('config: completion webhook and atc-webhook-out pairs, secret length, host allowlist, private addresses, timeout; off by default', () => {
  const ok = (/** @type {Record<string, string>} */ o) => Config.fromEnv(testEnv(media.url, o));
  const bad = (/** @type {Record<string, string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => ok(o), re);
  const off = ok({});
  assert.deepEqual([off.completionWebhook, off.webhookOut, off.completionTimeoutMs, off.completionEnabled], [null, null, 5_000, false]);
  const on = ok({ COMPLETION_WEBHOOK_URL: 'https://hooks.example.com/render?x=1', COMPLETION_WEBHOOK_SECRET: SECRET });
  assert.deepEqual(on.completionWebhook, { url: 'https://hooks.example.com/render?x=1', secret: SECRET, allowedHosts: ['hooks.example.com'], allowPrivate: false, allowHttp: false });
  assert.equal(ok({ COMPLETION_WEBHOOK_URL: 'https://a.hooks.example.com/r', COMPLETION_WEBHOOK_SECRET: SECRET, COMPLETION_WEBHOOK_ALLOWED_HOSTS: 'example.com' }).completionWebhook?.allowedHosts[0], 'example.com');
  bad({ COMPLETION_WEBHOOK_URL: 'https://hooks.example.com/r' }, /must be set together/);
  bad({ COMPLETION_WEBHOOK_URL: 'https://hooks.example.com/r', COMPLETION_WEBHOOK_SECRET: 'short' }, /at least 32/);
  bad({ COMPLETION_WEBHOOK_URL: 'https://evil.test/r', COMPLETION_WEBHOOK_SECRET: SECRET, COMPLETION_WEBHOOK_ALLOWED_HOSTS: 'example.com' }, /not in COMPLETION_WEBHOOK_ALLOWED_HOSTS/);
  bad({ COMPLETION_WEBHOOK_ALLOW_PRIVATE: 'true' }, /need COMPLETION_WEBHOOK_URL/);
  bad({ COMPLETION_WEBHOOK_URL: 'http://hooks.example.com/r', COMPLETION_WEBHOOK_SECRET: SECRET, ALLOW_INSECURE_URLS: '' }, /must use https/);
  bad({ COMPLETION_WEBHOOK_URL: 'https://u:p@hooks.example.com/r', COMPLETION_WEBHOOK_SECRET: SECRET }, /credentials/);
  bad({ WEBHOOK_OUT_URL: 'https://out.example.com' }, /must be set together/);
  bad({ WEBHOOK_OUT_URL: 'https://out.example.com', WEBHOOK_OUT_API_KEY: 'x' }, /at least 32/);
  bad({ COMPLETION_TIMEOUT_MS: '100' }, /COMPLETION_TIMEOUT_MS/);
  assert.equal(ok({ COMPLETION_TIMEOUT_MS: '10s' }).completionTimeoutMs, 10_000);
  assert.equal(ok({ WEBHOOK_OUT_URL: 'https://out.example.com', WEBHOOK_OUT_API_KEY: OUT_KEY }).completionEnabled, true);
});

test('completion events: completed, failed and cancelled jobs are announced to the signed webhook and to atc-webhook-out', async () => {
  const hook = await receiver();
  const out = await receiver();
  const { app, jobs, events } = await system({ COMPLETION_WEBHOOK_URL: `${hook.url}/hooks/render?src=atc`, COMPLETION_WEBHOOK_SECRET: SECRET, COMPLETION_WEBHOOK_ALLOW_PRIVATE: 'true', WEBHOOK_OUT_URL: out.url, WEBHOOK_OUT_API_KEY: OUT_KEY });
  try {
    assert.ok((await app.inject({ url: '/v1/info' })).json().capabilities.includes('completion-events'));
    const done = await submit(app, { template: 'ok', data: { n: 1 } });
    const stored = await submit(app, { template: 'ok', data: { n: 2 }, store: true });
    const failed = await submit(app, { template: 'bad', data: { rows: 'not an array' } });
    await settle(jobs);
    await jobs.stop();
    const cancelled = await submit(app, { template: 'ok' });
    await app.inject({ method: 'POST', url: `/v1/renders/${cancelled.id}/cancel`, headers: bearer(RW_KEY) });
    await jobs.stop();
    const bodies = hook.seen.map((r) => JSON.parse(r.body));
    const byJob = new Map(bodies.map((b) => [b.data.id, b]));
    assert.equal(hook.seen.length, 4);
    assert.deepEqual([byJob.get(done.id)?.type, byJob.get(stored.id)?.type, byJob.get(failed.id)?.type, byJob.get(cancelled.id)?.type], ['render.completed', 'render.completed', 'render.failed', 'render.cancelled']);
    const c = byJob.get(done.id);
    assert.deepEqual(Object.keys(c.data), ['id', 'status', 'template', 'version', 'pages', 'bytes', 'mediaId', 'error', 'finishedAt']);
    assert.deepEqual([c.id, c.data.template, c.data.version, c.data.pages, c.data.mediaId, c.data.error], [`atc-render:${done.id}:succeeded`, 'ok', 1, 1, null, null]);
    assert.ok(c.data.bytes > 0);
    assert.match(byJob.get(stored.id)?.data.mediaId, /^up/, 'a stored PDF names its media file');
    assert.equal(byJob.get(failed.id)?.data.error.code, 'RENDER_FAILED');
    assert.deepEqual([byJob.get(cancelled.id)?.data.pages, byJob.get(cancelled.id)?.data.mediaId], [null, null]);
    for (const r of hook.seen) {
      assert.equal(r.url, '/hooks/render?src=atc');
      assert.equal(r.headers['x-render-event'], JSON.parse(r.body).type);
      assert.equal(r.headers['x-render-delivery'], JSON.parse(r.body).id);
      const sig = String(r.headers['x-render-signature']);
      assert.match(sig, /^t=\d+,v2=[0-9a-f]{64}$/);
      assert.ok(Signer.verify([SECRET], r.body, sig, { scope: { method: 'POST', path: '/hooks/render?src=atc' } }), 'v2 signature over t.POST\\npath?query\\nbody');
      assert.equal(Signer.verify([SECRET], r.body, sig, { scope: { method: 'POST', path: '/other' } }), false, 'bound to the path');
    }
    assert.equal(out.seen.length, 4);
    for (const r of out.seen) {
      assert.deepEqual([r.method, r.url, r.headers.authorization], ['POST', '/v1/events', `Bearer ${OUT_KEY}`]);
      const b = JSON.parse(r.body);
      assert.deepEqual(Object.keys(b), ['type', 'data']);
      assert.equal(r.headers['idempotency-key'], `atc-render:${b.data.id}:${b.data.status}`);
    }
    assert.deepEqual(events.stats, { sent: 4, failed: 0 });
    assert.match((await app.inject({ url: '/metrics', headers: bearer(RW_KEY) })).body, /render_completion_events_total\{result="sent"\} 4/);
    for (const j of [done, stored, failed, cancelled]) {
      assert.equal((await app.inject({ url: `/v1/renders/${j.id}`, headers: bearer(RW_KEY) })).json().job.eventStatus, 'sent', `${j.id} eventStatus`);
    }
  } finally {
    await app.close();
    await hook.close();
    await out.close();
  }
});

test('completion events: transient failures are retried; a refused target is logged and counted, the job is unchanged', async () => {
  const hook = await receiver({ plan: [503] });
  const { app, jobs, events } = await system({ COMPLETION_WEBHOOK_URL: `${hook.url}/r`, COMPLETION_WEBHOOK_SECRET: SECRET, COMPLETION_WEBHOOK_ALLOW_PRIVATE: 'true' });
  try {
    await submit(app, { template: 'ok' });
    await settle(jobs);
    assert.equal(hook.seen.length, 2, 'one 503, then delivered');
    assert.deepEqual(events.stats, { sent: 1, failed: 0 });
  } finally {
    await jobs.stop();
    await app.close();
    await hook.close();
  }
  // Without COMPLETION_WEBHOOK_ALLOW_PRIVATE the loopback receiver is refused before any connection.
  const blocked = await receiver();
  const s = await system({ COMPLETION_WEBHOOK_URL: `${blocked.url}/r`, COMPLETION_WEBHOOK_SECRET: SECRET });
  try {
    const job = await submit(s.app, { template: 'ok' });
    await settle(s.jobs);
    assert.deepEqual([blocked.seen.length, s.events.stats.failed], [0, 1]);
    assert.match(String(/** @type {any} */ (s.warnings[0])?.err?.message), /non-public address/);
    const view = (await s.app.inject({ url: `/v1/renders/${job.id}`, headers: bearer(RW_KEY) })).json().job;
    assert.deepEqual([view.status, view.eventStatus], ['succeeded', 'failed'], 'delivery never changes the job; its outcome is eventStatus');
  } finally {
    await s.jobs.stop();
    await s.app.close();
    await blocked.close();
  }
});

test('shutdown: stopping the job runner waits for completion announcements in flight', async () => {
  const hook = await receiver({ delayMs: 300 });
  const { app, jobs, events } = await system({ COMPLETION_WEBHOOK_URL: `${hook.url}/r`, COMPLETION_WEBHOOK_SECRET: SECRET, COMPLETION_WEBHOOK_ALLOW_PRIVATE: 'true' });
  try {
    await submit(app, { template: 'ok' });
    for (let i = 0; i < 200 && hook.seen.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(events.stats.sent, 0, 'the receiver has not answered yet');
    await jobs.stop();
    assert.deepEqual([events.stats.sent, jobs.inFlight.size], [1, 0], 'stop() returned only after the announcement settled');
  } finally {
    await app.close();
    await hook.close();
  }
});

test('eventStatus: disabled without targets; pending while queued and on a cut-off announcement, failed after a crash', async () => {
  const off = await system({});
  try {
    const job = await submit(off.app, { template: 'ok' });
    await settle(off.jobs);
    assert.equal((await off.app.inject({ url: `/v1/renders/${job.id}`, headers: bearer(RW_KEY) })).json().job.eventStatus, 'disabled');
  } finally {
    await off.jobs.stop();
    await off.app.close();
  }
  const hook = await receiver({ delayMs: 300 });
  const s = await system({ COMPLETION_WEBHOOK_URL: `${hook.url}/r`, COMPLETION_WEBHOOK_SECRET: SECRET, COMPLETION_WEBHOOK_ALLOW_PRIVATE: 'true' });
  try {
    await s.jobs.stop();
    const queued = await submit(s.app, { template: 'ok' });
    const view = (await s.app.inject({ url: `/v1/renders/${queued.id}`, headers: bearer(RW_KEY) })).json().job;
    assert.deepEqual([view.status, view.eventStatus], ['queued', 'pending']);
    // A process that died after the job finished but before the event was delivered: the next start marks it failed.
    s.db.prepare("UPDATE jobs SET status = 'succeeded', finished_at = 1 WHERE id = ?").run(queued.id);
    const store = new JobStore(s.db);
    store.loseEvents();
    assert.equal(store.get(queued.id)?.event_status, 'failed');
    store.eventStatus(queued.id, 'sent');
    assert.equal(store.get(queued.id)?.event_status, 'failed', 'only a pending status takes an outcome');
  } finally {
    await s.app.close();
    await hook.close();
  }
});

test('completion events: a DNS lookup that outlives COMPLETION_TIMEOUT_MS fails with TIMEOUT at the deadline and sends nothing', async () => {
  const rx = await receiver();
  try {
    const port = new URL(rx.url).port;
    const lookup = /** @type {any} */ (() => new Promise((r) => setTimeout(() => r([{ address: '127.0.0.1', family: 4 }]), 600)));
    const guard = new NetGuard({ allowHttp: true, allowPrivate: true, allowedHosts: ['hooks.example'], lookup });
    const events = new CompletionEvents({ webhook: { url: `http://hooks.example:${port}/hook`, secret: SECRET, allowedHosts: ['hooks.example'], allowPrivate: true, allowHttp: true }, webhookOut: null, timeoutMs: 150, guard });
    const job = /** @type {any} */ ({ id: 'rnd_1', status: 'succeeded', template: 'ok', version: 1, pages: 1, bytes: 10, file_id: null, error_code: null, finished_at: Date.now() });
    const started = performance.now();
    await assert.rejects(events.publish(job), /^Error: completion webhook timed out after 150ms resolving the address$/);
    const took = performance.now() - started;
    assert.ok(took >= 140 && took < 500, `ended at the 150 ms budget, took ${Math.round(took)} ms`);
    await new Promise((r) => setTimeout(r, 650));
    assert.equal(rx.seen.length, 0, 'nothing sent after the lookup finally answered');
    assert.equal(events.stats.failed, 1);
  } finally {
    await rx.close();
  }
});
