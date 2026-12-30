import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Cursor } from '@atc-web/atc-service-core/pagination';
import { Config } from '../src/config.js';
import { JobRunner } from '../src/domain/job-runner.js';
import { FontCatalog } from '../src/pdf/font-catalog.js';
import { RenderPool } from '../src/pdf/render-pool.js';
import { Renderer } from '../src/pdf/renderer.js';
import { JobStore } from '../src/store/job-store.js';
import { READ_KEY, RW_KEY, bearer, buildApp, fakeMedia, testEnv } from './helpers.js';

/** @type {Awaited<ReturnType<typeof fakeMedia>>} */ let media;
const fontsDir = mkdtempSync(join(tmpdir(), 'render-fonts-'));
before(async () => {
  media = await fakeMedia();
  copyFileSync(join(Renderer.FONTS_DIR, 'DejaVuSansMono.ttf'), join(fontsDir, 'Testface-Regular.ttf'));
  copyFileSync(join(Renderer.FONTS_DIR, 'DejaVuSans-Bold.ttf'), join(fontsDir, 'Testface-Bold.ttf'));
  writeFileSync(join(fontsDir, 'README.txt'), 'ignored');
});
after(async () => { await media.close(); rmSync(fontsDir, { recursive: true, force: true }); });

const layout = { blocks: [{ type: 'heading', text: 'Fatura {{no}}' }, { type: 'text', text: 'Şükran çiçek' }] };

/** App with a running job runner. @param {Record<string, string>} [env] @param {{ fonts?: any, now?: () => number }} [o] */
async function system(env = {}, o = {}) {
  const t = await buildApp(media.url, env);
  if (o.fonts) t.renderer.fonts = o.fonts;
  const jobs = new JobRunner({ jobs: new JobStore(t.db), service: t.service, log: { error: () => {} }, ...(o.now ? { now: o.now } : {}), options: { jobConcurrency: t.config.limits.jobConcurrency, queueMax: t.config.limits.queueMax, jobRetentionMs: 3_600_000, maxDataBytes: t.config.limits.maxDataBytes, inlineMaxBytes: t.config.limits.inlineMaxBytes } });
  await t.app.close();
  const { RenderApi } = await import('../src/http/render-api.js');
  const app = await new RenderApi({ ...t, jobs, version: '0.0.0' }).build();
  await app.ready();
  return { ...t, app, jobs: jobs.start() };
}

/** @param {JobRunner} jobs */
const settle = async (jobs) => { for (let i = 0; i < 200 && (jobs.running || jobs.jobs.pending()); i++) await new Promise((r) => setTimeout(r, 10)); };

test('config: job limits and FONTS_DIR', () => {
  const c = Config.fromEnv(testEnv(media.url));
  assert.equal(c.limits.jobConcurrency, 1);
  assert.equal(c.limits.queueMax, 100);
  assert.equal(c.fontsDir, null);
  assert.throws(() => Config.fromEnv(testEnv(media.url, { RENDER_CONCURRENCY: '2', RENDER_JOB_CONCURRENCY: '3' })), /must be lower than RENDER_CONCURRENCY/);
  assert.throws(() => Config.fromEnv(testEnv(media.url, { RENDER_CONCURRENCY: '2', RENDER_JOB_CONCURRENCY: '2' })), /must be lower than RENDER_CONCURRENCY/, 'jobs may not take every slot: synchronous renders keep one');
  assert.equal(c.limits.inlineMaxBytes, 8_388_608);
  assert.throws(() => Config.fromEnv(testEnv(media.url, { RENDER_INLINE_MAX_BYTES: '1000' })), /RENDER_INLINE_MAX_BYTES/);
});

test('FontCatalog: families, fallbacks, reserved names, broken files', () => {
  const fonts = FontCatalog.scan(fontsDir);
  assert.deepEqual(Object.keys(fonts), ['testface']);
  assert.match(fonts.testface.bold, /Testface-Bold\.ttf$/);
  assert.equal(fonts.testface.italic, fonts.testface.regular, 'missing italic falls back to regular');
  const bad = mkdtempSync(join(tmpdir(), 'render-fonts-bad-'));
  try {
    writeFileSync(join(bad, 'Broken.ttf'), 'not a font');
    assert.throws(() => FontCatalog.scan(bad), /not a usable font/);
    rmSync(join(bad, 'Broken.ttf'));
    writeFileSync(join(bad, 'Only-Bold.ttf'), 'x');
    assert.throws(() => FontCatalog.scan(bad), /no regular face/);
    rmSync(join(bad, 'Only-Bold.ttf'));
    copyFileSync(join(Renderer.FONTS_DIR, 'DejaVuSans.ttf'), join(bad, 'Sans.ttf'));
    assert.throws(() => FontCatalog.scan(bad), /reserved/);
  } finally { rmSync(bad, { recursive: true, force: true }); }
  assert.throws(() => FontCatalog.scan(join(fontsDir, 'missing')), /cannot be read/);
  assert.deepEqual(FontCatalog.scan(null), {});
});

test('page.font selects a FONTS_DIR family; unknown fonts are refused at save and preview', async () => {
  const { app } = await system({}, { fonts: FontCatalog.scan(fontsDir) });
  assert.deepEqual((await app.inject({ url: '/v1/fonts', headers: bearer(READ_KEY) })).json(), { default: 'dejavu', items: ['testface'], nextCursor: null });
  const res = await app.inject({ method: 'POST', url: '/v1/render/preview', headers: bearer(RW_KEY), payload: { layout: { ...layout, page: { font: 'testface' } }, data: { no: 1 } } });
  assert.equal(res.statusCode, 200, res.body);
  const pdf = res.rawPayload.toString('latin1');
  assert.match(pdf, /DejaVuSansMono/, 'the family replaced the sans faces');
  assert.match(pdf, /DejaVuSans-Bold/, 'headings use the family bold face');
  const unknown = await app.inject({ method: 'POST', url: '/v1/templates', headers: bearer(RW_KEY), payload: { name: 'f', layout: { ...layout, page: { font: 'nope' } } } });
  assert.equal(unknown.statusCode, 400);
  assert.equal(unknown.json().error.code, 'UNKNOWN_FONT');
  assert.ok((await app.inject({ url: '/v1/info' })).json().capabilities.includes('custom-fonts'));
  await app.close();
});

test('async renders: queued, drawn in the background, owner-scoped, PDF downloadable', async () => {
  const { app, jobs } = await system();
  await app.inject({ method: 'POST', url: '/v1/templates', headers: bearer(RW_KEY), payload: { name: 'invoice', layout } });
  const res = await app.inject({ method: 'POST', url: '/v1/renders', headers: bearer(RW_KEY), payload: { template: 'invoice', data: { no: 7 }, filename: 'inv 7' } });
  assert.equal(res.statusCode, 202, res.body);
  const job = res.json().job;
  assert.equal(res.headers.location, `/v1/renders/${job.id}`);
  assert.equal(job.version, 1, 'version pinned at submit');
  assert.ok(['queued', 'running'].includes(job.status));
  // A version published after submit does not change the job.
  await app.inject({ method: 'POST', url: '/v1/templates/invoice/versions', headers: bearer(RW_KEY), payload: { layout: { blocks: [{ type: 'text', text: 'v2' }] } } });
  await settle(jobs);
  const done = (await app.inject({ url: `/v1/renders/${job.id}`, headers: bearer(RW_KEY) })).json().job;
  assert.equal(done.status, 'succeeded', JSON.stringify(done));
  assert.equal(done.version, 1);
  assert.deepEqual(done.result, { download: `/v1/renders/${job.id}/pdf` });
  assert.ok(done.pages >= 1);
  const pdf = await app.inject({ url: `/v1/renders/${job.id}/pdf`, headers: bearer(RW_KEY) });
  assert.equal(pdf.statusCode, 200);
  assert.equal(pdf.headers['content-type'], 'application/pdf');
  assert.match(String(pdf.headers['content-disposition']), /inv-7\.pdf/);
  assert.equal((await app.inject({ url: `/v1/renders/${job.id}`, headers: bearer(READ_KEY) })).statusCode, 404, 'another key cannot see it');
  const list = (await app.inject({ url: '/v1/renders?status=succeeded', headers: bearer(RW_KEY) })).json().items;
  assert.equal(list.length, 1);
  const idem = { ...bearer(RW_KEY), 'idempotency-key': 'render-inv-8' };
  const second = (await app.inject({ method: 'POST', url: '/v1/renders', headers: idem, payload: { template: 'invoice', data: { no: 8 } } })).json().job;
  const replay = await app.inject({ method: 'POST', url: '/v1/renders', headers: idem, payload: { template: 'invoice', data: { no: 8 } } });
  assert.deepEqual([replay.statusCode, replay.headers['idempotent-replayed'], replay.json().job.id], [202, 'true', second.id], 'a repeated submit replays instead of queueing again');
  await settle(jobs);
  const p1 = (await app.inject({ url: '/v1/renders?limit=1', headers: bearer(RW_KEY) })).json();
  assert.deepEqual([p1.items[0].id, p1.nextCursor], [second.id, Cursor.encode({ id: second.id })], 'an opaque cursor');
  const p2 = (await app.inject({ url: `/v1/renders?limit=1&cursor=${p1.nextCursor}`, headers: bearer(RW_KEY) })).json();
  assert.deepEqual([p2.items.map((/** @type {any} */ j) => j.id), p2.nextCursor], [[job.id], null], 'newest first, last page has no cursor');
  for (const bad of [second.id, 'not-base64!', Cursor.encode({ id: 'exp_x' }), Cursor.encode({ n: 1 })]) {
    const r = await app.inject({ url: `/v1/renders?cursor=${encodeURIComponent(bad)}`, headers: bearer(RW_KEY) });
    assert.deepEqual([r.statusCode, r.json().error.code], [400, 'INVALID_CURSOR'], `cursor ${bad}`);
  }
  assert.equal((await app.inject({ url: '/v1/stats', headers: bearer(RW_KEY) })).json().jobs.succeeded, 2);
  assert.match((await app.inject({ url: '/metrics', headers: bearer(RW_KEY) })).body, /render_jobs\{status="succeeded"\} 2/);
  await jobs.stop(); // the runner is stopped, so the next submit stays queued and can be cancelled
  const queued = (await app.inject({ method: 'POST', url: '/v1/renders', headers: bearer(RW_KEY), payload: { template: 'invoice', data: { no: 9 } } })).json().job;
  assert.equal((await app.inject({ method: 'POST', url: `/v1/renders/${queued.id}/cancel`, headers: bearer(READ_KEY) })).statusCode, 403, 'cancel needs the write role');
  const cancelled = await app.inject({ method: 'POST', url: `/v1/renders/${queued.id}/cancel`, headers: bearer(RW_KEY) });
  const finishedCancel = await app.inject({ method: 'POST', url: `/v1/renders/${job.id}/cancel`, headers: bearer(RW_KEY) });
  assert.deepEqual([cancelled.statusCode, cancelled.json().job.status, finishedCancel.statusCode, finishedCancel.json().error.code], [200, 'cancelled', 409, 'INVALID_STATE'], 'a queued job cancels; a finished one refuses');
  assert.equal((await app.inject({ method: 'POST', url: `/v1/renders/${queued.id}/cancel`, headers: bearer(RW_KEY) })).json().error.code, 'INVALID_STATE', 'a cancelled job cannot be cancelled again');
  assert.equal((await app.inject({ url: '/v1/renders?status=cancelled', headers: bearer(RW_KEY) })).json().items[0]?.id, queued.id);
  await app.close();
});

test('async renders: failures, store in media, queue limit, not-ready, unknown template', async () => {
  const { app, jobs, config } = await system({ RENDER_QUEUE_MAX: '2', MAX_TABLE_ROWS: '1' });
  await app.inject({ method: 'POST', url: '/v1/templates', headers: bearer(RW_KEY), payload: { name: 'inv', layout: { blocks: [{ type: 'table', columns: [{ header: 'A', value: '{{a}}' }], rows: 'rows' }] } } });
  assert.equal((await app.inject({ method: 'POST', url: '/v1/renders', headers: bearer(RW_KEY), payload: { template: 'missing' } })).json().error.code, 'TEMPLATE_NOT_FOUND');
  jobs.stopped = true; // hold the queue to test the limit
  const a = (await app.inject({ method: 'POST', url: '/v1/renders', headers: bearer(RW_KEY), payload: { template: 'inv', data: { rows: [{ a: 1 }] }, store: true } })).json().job;
  const b = (await app.inject({ method: 'POST', url: '/v1/renders', headers: bearer(RW_KEY), payload: { template: 'inv', data: { rows: [{ a: 1 }, { a: 2 }] } } })).json().job;
  const full = await app.inject({ method: 'POST', url: '/v1/renders', headers: bearer(RW_KEY), payload: { template: 'inv' } });
  assert.equal(full.statusCode, 429);
  assert.equal(full.json().error.code, 'QUEUE_FULL');
  const early = await app.inject({ url: `/v1/renders/${a.id}/pdf`, headers: bearer(RW_KEY) });
  assert.equal(early.statusCode, 409);
  assert.equal(early.json().error.code, 'JOB_NOT_READY');
  jobs.stopped = false;
  jobs.pump();
  await settle(jobs);
  const sa = (await app.inject({ url: `/v1/renders/${a.id}`, headers: bearer(RW_KEY) })).json().job;
  assert.equal(sa.status, 'succeeded', JSON.stringify(sa));
  assert.match(sa.result.fileId, /^up/);
  assert.match(sa.result.url, /^https:\/\/media\.public\.example\//);
  assert.equal((await app.inject({ url: `/v1/renders/${a.id}/pdf`, headers: bearer(RW_KEY) })).json().error.code, 'JOB_NOT_READY');
  const sb = (await app.inject({ url: `/v1/renders/${b.id}`, headers: bearer(RW_KEY) })).json().job;
  assert.equal(sb.status, 'failed');
  assert.ok(sb.error.code, JSON.stringify(sb));
  assert.notEqual(sb.error.code, 'INTERNAL_ERROR');
  assert.equal(config.limits.queueMax, 2);
  await jobs.stop();
  await app.close();
});

test('JobRunner: crash recovery requeues running jobs; BUSY requeues instead of failing; purge', async () => {
  const { app, jobs, service, db } = await system();
  await app.inject({ method: 'POST', url: '/v1/templates', headers: bearer(RW_KEY), payload: { name: 'r', layout } });
  await jobs.stop();
  const store = jobs.jobs;
  const j = jobs.submit({ template: 'r' }, 'console', 'console');
  store.claimNext(Date.now());
  assert.equal(store.get(j.id)?.status, 'running');
  assert.deepEqual(store.interrupted().map((r) => [r.id, r.interruptions]), [[j.id, 0]]);
  store.recover(j.id, Date.now());
  assert.equal(store.get(j.id)?.status, 'queued');
  service.active = service.limits.concurrency; // every slot taken by synchronous renders
  jobs.start();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(store.get(j.id)?.status, 'queued', 'BUSY puts the job back');
  service.active = 0;
  await settle(jobs);
  await new Promise((r) => setTimeout(r, 1_200));
  await settle(jobs);
  assert.equal(store.get(j.id)?.status, 'succeeded');
  jobs.now = () => Date.now() + 2 * 3_600_000;
  assert.equal(jobs.purge(), 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get()?.n, 0);
  await jobs.stop();
  await app.close();
});

test('async renders: a stored PDF gets a fresh signed URL on demand; a PDF over RENDER_INLINE_MAX_BYTES goes to media without store', async () => {
  const { app, jobs } = await system({ RENDER_INLINE_MAX_BYTES: '65536' });
  const rows = Array.from({ length: 600 }, (_, i) => ({ a: `row ${i} Çağrı Öztürk İzmir` }));
  await app.inject({ method: 'POST', url: '/v1/templates', headers: bearer(RW_KEY), payload: { name: 'big', layout: { blocks: [{ type: 'table', columns: [{ header: 'A', value: '{{a}}' }], rows: 'rows' }] } } });
  await app.inject({ method: 'POST', url: '/v1/templates', headers: bearer(RW_KEY), payload: { name: 'small', layout } });
  const big = (await app.inject({ method: 'POST', url: '/v1/renders', headers: bearer(RW_KEY), payload: { template: 'big', data: { rows } } })).json().job;
  const small = (await app.inject({ method: 'POST', url: '/v1/renders', headers: bearer(RW_KEY), payload: { template: 'small', data: { no: 1 } } })).json().job;
  await settle(jobs);
  const doneBig = (await app.inject({ url: `/v1/renders/${big.id}`, headers: bearer(RW_KEY) })).json().job;
  assert.equal(doneBig.status, 'succeeded', JSON.stringify(doneBig));
  assert.ok(doneBig.bytes > 65_536, `${doneBig.bytes} bytes`);
  assert.match(doneBig.result.fileId, /^up/, 'stored in media although store was false');
  const doneSmall = (await app.inject({ url: `/v1/renders/${small.id}`, headers: bearer(RW_KEY) })).json().job;
  assert.deepEqual(doneSmall.result, { download: `/v1/renders/${small.id}/pdf` }, 'a small PDF stays inline');
  const seen = media.state.seen.length;
  const url = await app.inject({ url: `/v1/renders/${big.id}/url`, headers: bearer(READ_KEY) });
  assert.equal(url.statusCode, 404, 'another key cannot sign it');
  const fresh = await app.inject({ url: `/v1/renders/${big.id}/url`, headers: bearer(RW_KEY) });
  assert.equal(fresh.statusCode, 200, fresh.body);
  assert.deepEqual(Object.keys(fresh.json()), ['fileId', 'url', 'expiresAt']);
  assert.equal(fresh.json().fileId, doneBig.result.fileId);
  assert.ok(media.state.seen.slice(seen).some((l) => l.startsWith(`POST /v1/files/${doneBig.result.fileId}/urls`)), 'signed again in media');
  const inline = await app.inject({ url: `/v1/renders/${small.id}/url`, headers: bearer(RW_KEY) });
  assert.deepEqual([inline.statusCode, inline.json().error.code], [409, 'INVALID_STATE']);
  await jobs.stop();
  const waiting = (await app.inject({ method: 'POST', url: '/v1/renders', headers: bearer(RW_KEY), payload: { template: 'small' } })).json().job;
  const notReady = await app.inject({ url: `/v1/renders/${waiting.id}/url`, headers: bearer(RW_KEY) });
  assert.deepEqual([notReady.statusCode, notReady.json().error.code], [409, 'JOB_NOT_READY']);
  await app.close();
});

test('async renders: a running job is cancelled at once; its worker is replaced and the late outcome never overwrites the cancel', async () => {
  const { app, jobs, renderer, config, log } = await system();
  const pool = new RenderPool({ size: 1, limits: config.limits, workerUrl: new URL('./hang-worker.js', import.meta.url) }).start();
  renderer.pool = pool;
  try {
    await app.inject({ method: 'POST', url: '/v1/templates', headers: bearer(RW_KEY), payload: { name: 'stuck', layout: { blocks: [{ type: 'text', text: 'hang' }] } } });
    await app.inject({ method: 'POST', url: '/v1/templates', headers: bearer(RW_KEY), payload: { name: 'quick', layout: { blocks: [{ type: 'text', text: 'ok' }] } } });
    const stuck = (await app.inject({ method: 'POST', url: '/v1/renders', headers: bearer(RW_KEY), payload: { template: 'stuck' } })).json().job;
    for (let i = 0; i < 100 && pool.stats.runs === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal((await app.inject({ url: `/v1/renders/${stuck.id}`, headers: bearer(RW_KEY) })).json().job.status, 'running');
    const res = await app.inject({ method: 'POST', url: `/v1/renders/${stuck.id}/cancel`, headers: bearer(RW_KEY) });
    assert.deepEqual([res.statusCode, res.json().job.status, res.json().job.error], [200, 'cancelled', null]);
    await settle(jobs);
    assert.deepEqual([pool.stats.cancelled, jobs.running, jobs.controllers.size], [1, 0, 0], 'the worker was terminated, the runner is free');
    assert.equal((await app.inject({ url: `/v1/renders/${stuck.id}`, headers: bearer(RW_KEY) })).json().job.status, 'cancelled', 'not overwritten as failed');
    assert.deepEqual(log.summary(0).errors, { CANCELLED: 1 }, 'the render log records the cancel');
    const { RenderApi } = await import('../src/http/render-api.js');
    const withPool = await new RenderApi({ config, service: jobs.service, templates: jobs.service.templates, db: jobs.service.db, version: '0', pool, jobs }).build();
    assert.match((await withPool.inject({ url: '/metrics', headers: bearer(RW_KEY) })).body, /render_worker_events_total\{event="cancelled"\} 1/);
    await withPool.close();
    const quick = (await app.inject({ method: 'POST', url: '/v1/renders', headers: bearer(RW_KEY), payload: { template: 'quick' } })).json().job;
    await settle(jobs);
    assert.equal((await app.inject({ url: `/v1/renders/${quick.id}`, headers: bearer(RW_KEY) })).json().job.status, 'succeeded', 'the replaced worker serves the next job');
  } finally {
    await jobs.stop();
    await pool.close();
    await app.close();
  }
});

test('JobStore: a late success or failure never overwrites a cancelled job', async () => {
  const { app, jobs } = await system();
  await app.inject({ method: 'POST', url: '/v1/templates', headers: bearer(RW_KEY), payload: { name: 'r', layout } });
  await jobs.stop();
  const store = jobs.jobs;
  const j = jobs.submit({ template: 'r' }, 'console', 'console');
  store.claimNext(Date.now());
  assert.equal(store.cancel(j.id, Date.now()), true, 'a running job can be cancelled');
  store.succeed(j.id, { pages: 1, bytes: 1, pdf: Buffer.from('x'), fileId: null, url: null, urlExpiresAt: null }, Date.now());
  store.fail(j.id, 'RENDER_FAILED', 'late', Date.now());
  store.requeue(j.id);
  assert.equal(store.get(j.id)?.status, 'cancelled');
  assert.equal(store.cancel(j.id, Date.now()), false, 'a finished job is not cancelled again');
  await app.close();
});

/** A runner with a clock the test moves, a media fake of its own and one template. @param {Record<string, string>} [env] */
async function moved(env = {}) {
  const own = await fakeMedia();
  const clock = { t: 1_800_000_000_000 };
  const s = await system({ MEDIA_URL: own.url, ...env }, { now: () => clock.t });
  s.service.create({ name: 'r', layout: /** @type {any} */ (layout) }, 'console');
  return { ...s, own, clock, store: s.jobs.jobs, close: async () => { await s.jobs.stop(); await s.app.close(); await own.close(); } };
}
/** Until no job runs and no sweep is under way. @param {JobRunner} jobs */
const idle = async (jobs) => { while (jobs.inFlight.size) await Promise.allSettled([...jobs.inFlight]); };

test('regression: a job waits and runs again when media fails for the moment, and gives up after the last delay', async () => {
  const s = await moved();
  try {
    s.own.state.uploadStatus = 503;
    const j = s.jobs.submit({ template: 'r', store: true }, 'console', 'console');
    await idle(s.jobs);
    let view = (await s.app.inject({ url: `/v1/renders/${j.id}`, headers: bearer(RW_KEY) })).json().job;
    assert.deepEqual([view.status, view.attempts, view.retryAt, view.error.code], ['queued', 1, new Date(s.clock.t + 10_000).toISOString(), 'MEDIA_ERROR']);
    s.jobs.pump();
    await idle(s.jobs);
    assert.equal(s.store.get(j.id)?.attempts, 1, 'not before its time');
    s.own.state.uploadStatus = 0;
    s.clock.t += 10_000;
    s.jobs.pump();
    await idle(s.jobs);
    view = (await s.app.inject({ url: `/v1/renders/${j.id}`, headers: bearer(RW_KEY) })).json().job;
    assert.deepEqual([view.status, view.error, view.retryAt], ['succeeded', null, null]);

    s.own.state.uploadStatus = 503;
    const dead = s.jobs.submit({ template: 'r', store: true }, 'console', 'console');
    await idle(s.jobs);
    let tries = 1;
    for (; tries < 20 && s.store.get(dead.id)?.status === 'queued'; tries++) {
      s.clock.t = Number(s.store.get(dead.id)?.retry_at);
      s.jobs.pump();
      await idle(s.jobs);
    }
    assert.deepEqual([s.store.get(dead.id)?.status, tries, s.jobs.counters.retried], ['failed', 6, 6]);

    s.own.state.uploadStatus = 413;
    const refused = s.jobs.submit({ template: 'r', store: true }, 'console', 'console');
    await idle(s.jobs);
    assert.equal(s.store.get(refused.id)?.status, 'failed', 'a refusal is final');
  } finally { await s.close(); }
});

test('regression: a job that is running every time the process dies is given up instead of queued for ever', async () => {
  const s = await moved();
  try {
    await s.jobs.stop();
    const j = s.jobs.submit({ template: 'r' }, 'console', 'console');
    const starts = [];
    for (let i = 0; i < 5; i++) {
      s.clock.t += 3_600_000;
      s.store.claimNext(s.clock.t); // the process dies while it runs
      s.jobs.start();
      const row = s.store.get(j.id);
      starts.push([row?.status, row?.interruptions]);
      await s.jobs.stop();
    }
    assert.deepEqual(starts.slice(0, 3), [['queued', 1], ['queued', 2], ['failed', 2]], 'queued after a pause, not at once');
    assert.deepEqual([s.store.get(j.id)?.error_code, s.jobs.counters.interrupted], ['INTERRUPTED', 1]);
  } finally { await s.close(); }
});

test('regression: a file media stored for a cancelled, timed out or crashed upload is deleted; the result of the job is not', async () => {
  const s = await moved({ MEDIA_TIMEOUT_MS: '500' });
  const later = async () => { s.clock.t += JobRunner.SWEEP_AFTER_MS; s.jobs.pump(); await idle(s.jobs); };
  try {
    // Cancelled while media has the file but has not answered yet.
    s.own.state.silent = true;
    const cancelled = s.jobs.submit({ template: 'r', store: true }, 'console', 'console');
    for (let i = 0; i < 200 && s.own.state.stored.size === 0; i++) await new Promise((r) => setTimeout(r, 5));
    s.jobs.cancel(cancelled.id, 'console');
    await idle(s.jobs);
    assert.deepEqual([...s.own.state.stored.values()], [[cancelled.id]], 'media kept it');
    s.own.state.listStatus = 503;
    await later();
    assert.deepEqual([s.own.state.stored.size, s.jobs.counters.sweep_failed], [1, 1]);
    assert.equal(s.jobs.purge(), 0);
    s.clock.t += 2 * 3_600_000;
    assert.equal(s.jobs.purge(), 0, 'the job outlives its retention until media let go');
    s.own.state.listStatus = 0;
    await later();
    assert.equal(s.own.state.stored.size, 0);
    assert.equal(s.jobs.purge(), 1);

    // Timed out, stored all the same, and successful at the second try.
    const twice = s.jobs.submit({ template: 'r', store: true }, 'console', 'console');
    await idle(s.jobs);
    assert.deepEqual([s.store.get(twice.id)?.status, s.own.state.stored.size], ['queued', 1]);
    s.own.state.silent = false;
    s.clock.t += 10_000;
    s.jobs.pump();
    await idle(s.jobs);
    assert.equal(s.own.state.stored.size, 2);
    await later();
    assert.deepEqual([...s.own.state.stored.keys()], [s.store.get(twice.id)?.file_id], 'only the result is left');

    // The process died between the upload and the end of the job.
    const crashed = s.jobs.submit({ template: 'r', store: true }, 'console', 'console');
    await idle(s.jobs);
    assert.equal(s.store.get(crashed.id)?.sweep_at, null, 'a clean upload leaves nothing to look for');
    s.db.prepare("UPDATE jobs SET status = 'running', file_id = NULL, sweep_at = ? WHERE id = ?").run(s.clock.t, crashed.id);
    await s.jobs.stop();
    s.jobs.start();
    s.clock.t += 10_000;
    s.jobs.pump();
    await idle(s.jobs);
    await later();
    assert.deepEqual([...s.own.state.stored.keys()], [s.store.get(twice.id)?.file_id, s.store.get(crashed.id)?.file_id]);
  } finally { await s.close(); }
});

test('regression: a stored file that cannot be signed does not stay in media, for a synchronous render too', async () => {
  const s = await moved();
  try {
    s.own.state.signStatus = 503;
    const res = await s.app.inject({ method: 'POST', url: '/v1/render', headers: bearer(RW_KEY), payload: { template: 'r', store: true } });
    assert.deepEqual([res.statusCode, res.json().error.code, s.own.state.uploads.length, s.own.state.stored.size], [502, 'MEDIA_ERROR', 1, 0]);
  } finally { await s.close(); }
});
