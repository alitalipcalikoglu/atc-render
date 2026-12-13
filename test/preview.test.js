import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { Config } from '../src/config.js';
import { Database } from '../src/db.js';
import { PdfText } from './pdf-text.js';
import { READ_KEY, RW_KEY, bearer, buildApp, fakeMedia, testEnv } from './helpers.js';

/** @type {Awaited<ReturnType<typeof fakeMedia>>} */ let media;
before(async () => { media = await fakeMedia(); });
after(() => media.close());
const layout = { blocks: [{ type: 'heading', text: 'Fatura {{no}}' }, { type: 'text', text: 'Müşteri: {{customer}}' }] };

test('config: PREVIEW_RATE_LIMIT_MAX', () => {
  assert.equal(Config.fromEnv(testEnv(media.url)).previewRateLimitMax, 60);
  assert.throws(() => Config.fromEnv(testEnv(media.url, { PREVIEW_RATE_LIMIT_MAX: '0' })), /PREVIEW_RATE_LIMIT_MAX/);
});

test('template preview: stored sampleData or the given data, any version, write role, audited, never stored', async (t) => {
  const audit = new AuditClient({ target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, logger: { warn() {}, error() {} }, fetch: async () => new Response('{}', { status: 200 }) });
  const { app, db, log } = await buildApp(media.url, { MAX_DATA_BYTES: '2048' }, { audit });
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  let res = await app.inject({ method: 'POST', url: '/v1/templates', headers: h, payload: { name: 'invoice', layout, sampleData: { no: 'F-1', customer: 'Ayşe Yılmaz' } } });
  assert.equal(res.statusCode, 201, res.body);
  res = await app.inject({ method: 'POST', url: '/v1/templates/invoice/versions', headers: h, payload: { layout: { blocks: [{ type: 'text', text: 'v2 {{no}}' }] } } });
  assert.equal(res.statusCode, 201, res.body);
  assert.deepEqual((await app.inject({ url: '/v1/templates/invoice/versions/1', headers: h })).json().version.sampleData, { no: 'F-1', customer: 'Ayşe Yılmaz' });
  assert.equal((await app.inject({ url: '/v1/templates/invoice/versions/2', headers: h })).json().version.sampleData, null);
  const uploads = media.state.uploads.length;

  res = await app.inject({ method: 'POST', url: '/v1/templates/invoice/preview', headers: h, payload: { version: 1 } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual([res.headers['content-type'], res.headers['x-render-version'], res.headers['x-render-sample-data']], ['application/pdf', '1', 'true']);
  assert.match(String(res.headers['content-disposition']), /invoice-v1-preview\.pdf/);
  assert.match(PdfText.pages(res.rawPayload)[0], /Fatura F-1[\s\S]*Ayşe Yılmaz/);
  res = await app.inject({ method: 'POST', url: '/v1/templates/invoice/preview', headers: h, payload: { version: 1, data: { no: 'F-9', customer: 'Can' } } });
  assert.match(PdfText.pages(res.rawPayload)[0], /Fatura F-9[\s\S]*Can/);
  assert.equal(res.headers['x-render-sample-data'], 'false');
  res = await app.inject({ method: 'POST', url: '/v1/templates/invoice/preview', headers: h, payload: {} });
  assert.deepEqual([res.statusCode, res.headers['x-render-version']], [200, '2'], 'latest version with an empty body; no sample data renders empty placeholders');
  assert.match(PdfText.pages(res.rawPayload)[0], /v2/);

  assert.equal((await app.inject({ method: 'POST', url: '/v1/templates/invoice/preview', headers: bearer(READ_KEY), payload: {} })).statusCode, 403, 'write role');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/templates/nope/preview', headers: h, payload: {} })).json().error.code, 'TEMPLATE_NOT_FOUND');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/templates/invoice/preview', headers: h, payload: { version: 9 } })).json().error.code, 'VERSION_NOT_FOUND');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/templates/invoice/preview', headers: h, payload: { store: true } })).statusCode, 400, 'no store option: a preview is never stored');
  res = await app.inject({ method: 'POST', url: '/v1/templates/invoice/versions', headers: h, payload: { layout, sampleData: { big: 'x'.repeat(3000) } } });
  assert.deepEqual([res.statusCode, res.json().error.code], [413, 'DATA_TOO_LARGE']);

  assert.equal(media.state.uploads.length, uploads, 'nothing went to media');
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM jobs').get()?.n), 0, 'no job was created');
  assert.equal(log.summary(0).byTemplate.invoice, 3, 'previews are in the render log under the template');
  const previews = audit.buffer.filter((e) => e.action === 'atc-render.template.preview');
  assert.deepEqual(previews.map((e) => [e.outcome, e.target, e.meta]), [
    ['success', { type: 'template', id: 'invoice' }, { version: 1, sampleData: true }],
    ['success', { type: 'template', id: 'invoice' }, { version: 1, sampleData: false }],
    ['success', { type: 'template', id: 'invoice' }, { version: 'latest', sampleData: true }],
    ['denied', { type: 'template', id: 'invoice' }, undefined],
  ]);
  assert.equal(JSON.stringify(previews).includes('F-9'), false, 'audit meta never carries the data');
});

test('template preview: its own rate limit per key (PREVIEW_RATE_LIMIT_MAX)', async (t) => {
  const { app } = await buildApp(media.url, { PREVIEW_RATE_LIMIT_MAX: '2' });
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  await app.inject({ method: 'POST', url: '/v1/templates', headers: h, payload: { name: 'p', layout } });
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push((await app.inject({ method: 'POST', url: '/v1/templates/p/preview', headers: h, payload: {} })).statusCode);
  assert.deepEqual(codes, [200, 200, 429]);
  const res = await app.inject({ method: 'POST', url: '/v1/templates/p/preview', headers: h, payload: {} });
  assert.equal(res.json().error.code, 'RATE_LIMITED');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/render', headers: h, payload: { template: 'p' } })).statusCode, 200, 'other routes keep the general limit');
});

test('migration 4: template versions gain sample_data; existing rows keep working', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-mig-'));
  try {
    const path = join(dir, 'render.db');
    class V3 extends Database { static MIGRATIONS = Database.MIGRATIONS.slice(0, 3); }
    const old = new V3(path);
    old.prepare("INSERT INTO templates (name, description, latest_version, created_by, created_at, updated_at) VALUES ('t', '', 1, 'x', 0, 0)").run();
    old.prepare(`INSERT INTO template_versions (name, version, layout, note, created_by, created_at) VALUES ('t', 1, '${JSON.stringify(layout)}', '', 'x', 0)`).run();
    old.close();
    const db = new Database(path);
    assert.equal(db.schemaVersion, Database.MIGRATIONS.length);
    assert.deepEqual({ ...db.prepare('SELECT version, sample_data FROM template_versions').get() }, { version: 1, sample_data: null });
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
