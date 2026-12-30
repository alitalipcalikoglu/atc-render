import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { after, before, test } from 'node:test';
import { Database } from '../src/db.js';
import { RenderError } from '../src/domain/errors.js';
import { ImageLoader } from '../src/pdf/images.js';
import { RenderPool } from '../src/pdf/render-pool.js';
import { Renderer } from '../src/pdf/renderer.js';
import { SrgbProfile } from '../src/pdf/srgb-profile.js';
import { PdfText } from './pdf-text.js';
import { PNG, RW_KEY, bearer, buildApp, fakeMedia, testSystem } from './helpers.js';

/** @type {Awaited<ReturnType<typeof fakeMedia>>} */ let media;
before(async () => { media = await fakeMedia(); });
after(() => media.close());
const fails = (/** @type {string} */ code) => (/** @type {unknown} */ e) => e instanceof RenderError && e.code === code;

/** A 2x2 PNG; color type 6 (RGBA) or 2 (RGB). @param {boolean} alpha */
function png(alpha) {
  const ch = alpha ? 4 : 3;
  const row = Buffer.alloc(1 + 2 * ch, 200);
  row[0] = 0;
  const chunk = (/** @type {string} */ t, /** @type {Buffer} */ d) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(d.length);
    const body = Buffer.concat([Buffer.from(t, 'latin1'), d]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = alpha ? 6 : 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat([row, row]))), chunk('IEND', Buffer.alloc(0))]);
}

/** JPEG header with a SOF0 of `n` components. @param {number} n */
function jpeg(n) {
  const sof = Buffer.alloc(19); sof.set([0xff, 0xc0, 0x00, 0x11, 0x08]); sof.writeUInt16BE(8, 5); sof.writeUInt16BE(8, 7); sof[9] = n;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof]);
}

/** Objects of an uncompressed PDF by number: dictionary text and raw stream bytes. @param {Buffer} pdf */
function objects(pdf) {
  const src = pdf.toString('latin1');
  /** @type {Map<number, { dict: string, stream: Buffer|null }>} */
  const out = new Map();
  for (const m of src.matchAll(/(\d+) 0 obj\s*([\s\S]*?)endobj/g)) {
    const at = m[2].indexOf('stream\n');
    out.set(Number(m[1]), at < 0 ? { dict: m[2], stream: null } : { dict: m[2].slice(0, at), stream: Buffer.from(m[2].slice(at + 7, m[2].lastIndexOf('\nendstream')), 'latin1') });
  }
  return out;
}

test('SrgbProfile: a well-formed ICC v2 display profile whose colorants are the D50-adapted sRGB primaries', () => {
  const b = SrgbProfile.bytes();
  assert.equal(b.readUInt32BE(0), b.length, 'declared size');
  assert.deepEqual([b.readUInt32BE(8).toString(16), b.toString('latin1', 12, 16), b.toString('latin1', 16, 20), b.toString('latin1', 20, 24), b.toString('latin1', 36, 40)], ['2100000', 'mntr', 'RGB ', 'XYZ ', 'acsp']);
  const s15 = (/** @type {number} */ at) => b.readInt32BE(at) / 65536;
  assert.deepEqual([68, 72, 76].map((o) => Number(s15(o).toFixed(4))), [0.9642, 1, 0.8249], 'PCS illuminant D50');
  const count = b.readUInt32BE(128);
  /** @type {Record<string, { at: number, size: number }>} */
  const tags = {};
  for (let i = 0; i < count; i++) {
    const at = b.readUInt32BE(136 + i * 12);
    const size = b.readUInt32BE(140 + i * 12);
    assert.ok(at % 4 === 0 && at + size <= b.length, 'tag data aligned and inside the profile');
    tags[b.toString('latin1', 132 + i * 12, 136 + i * 12)] = { at, size };
  }
  assert.deepEqual(Object.keys(tags).sort(), ['bTRC', 'bXYZ', 'cprt', 'desc', 'gTRC', 'gXYZ', 'rTRC', 'rXYZ', 'wtpt']);
  const xyz = (/** @type {string} */ t) => { assert.equal(b.toString('latin1', tags[t].at, tags[t].at + 4), 'XYZ '); return [0, 1, 2].map((k) => s15(tags[t].at + 8 + k * 4)); };
  const [r, g, bl] = [xyz('rXYZ'), xyz('gXYZ'), xyz('bXYZ')];
  const close = (/** @type {number[]} */ got, /** @type {number[]} */ want) => got.forEach((v, k) => assert.ok(Math.abs(v - want[k]) < 1e-3, `${got} vs ${want}`));
  close(r, [0.4361, 0.2225, 0.0139]);
  close(g, [0.3851, 0.7169, 0.0971]);
  close(bl, [0.1431, 0.0606, 0.7141]);
  close([0, 1, 2].map((k) => r[k] + g[k] + bl[k]), [0.9642, 1, 0.8249]);
  close(xyz('wtpt'), [0.9505, 1, 1.0891]);
  assert.equal(tags.rTRC.at, tags.gTRC.at, 'one shared curve');
  const curve = tags.rTRC.at;
  assert.equal(b.toString('latin1', curve, curve + 4), 'curv');
  const n = b.readUInt32BE(curve + 8);
  const point = (/** @type {number} */ i) => b.readUInt16BE(curve + 12 + i * 2) / 65535;
  assert.equal(n, 1024);
  assert.deepEqual([point(0), point(n - 1)], [0, 1]);
  assert.ok(Math.abs(point(Math.round((n - 1) / 2)) - 0.2140) < 2e-3, 'sRGB transfer at mid grey');
  for (let i = 1; i < n; i++) assert.ok(point(i) >= point(i - 1), 'monotonic');
  assert.match(b.toString('latin1', tags.desc.at, tags.desc.at + tags.desc.size), /sRGB IEC61966-2\.1/);
  assert.match(b.toString('latin1', tags.cprt.at, tags.cprt.at + tags.cprt.size), /No copyright/);
  assert.deepEqual(SrgbProfile.build(), b, 'deterministic');
});

test('ImageLoader.colour: PNG alpha and tRNS, CMYK JPEG', () => {
  assert.deepEqual(ImageLoader.colour(png(true)), { alpha: true, cmyk: false });
  assert.deepEqual(ImageLoader.colour(png(false)), { alpha: false, cmyk: false });
  assert.deepEqual(ImageLoader.colour(jpeg(4)), { alpha: false, cmyk: true });
  assert.deepEqual(ImageLoader.colour(jpeg(3)), { alpha: false, cmyk: false });
});

test('PDF/A-2b: 1.7 header, XMP with pdfaid and escaped info, sRGB output intent, embedded fonts only, MarkInfo, flagged transparency, no encryption', async () => {
  const { renderer } = testSystem(media.url);
  const layout = { footer: { text: 'Sayfa {{page}}' }, blocks: [
    { type: 'heading', text: 'Arşiv belgesi' },
    { type: 'text', text: '**Kalın** ve _italik_ Türkçe: ğüşıöç' },
    { type: 'image', data: png(true).toString('base64'), width: 20 },
    { type: 'pageBreak' },
    { type: 'image', data: png(false).toString('base64'), width: 20 },
    { type: 'table', rows: 'rows', columns: [{ header: 'A', value: '{{a}}' }] },
  ] };
  const { pdf } = await renderer.render(layout, { rows: [{ a: 1 }] }, { title: 'Fatura <A&B> "x"', pdfa: true });
  assert.equal(pdf.toString('latin1', 0, 8), '%PDF-1.7');
  assert.ok([...pdf.subarray(10, 14)].every((c) => c >= 128), 'binary comment line');
  const src = pdf.toString('latin1');
  const objs = objects(pdf);
  const ref = (/** @type {string} */ s, /** @type {string} */ key) => Number(new RegExp(`/${key}\\s+(\\d+) 0 R`).exec(s)?.[1]);
  const catalog = [...objs.values()].find((o) => /\/Type \/Catalog/.test(o.dict));
  assert.ok(catalog);
  const intentNo = Number(/\/OutputIntents \[(\d+) 0 R\]/.exec(catalog.dict)?.[1]);
  const intent = objs.get(intentNo)?.dict ?? '';
  assert.match(intent, /\/S \/GTS_PDFA1/);
  assert.match(intent, /\/OutputConditionIdentifier \(sRGB IEC61966-2\.1\)/);
  const profile = objs.get(ref(intent, 'DestOutputProfile'));
  assert.match(profile?.dict ?? '', /\/N 3/);
  assert.deepEqual(profile?.stream, SrgbProfile.bytes(), 'the generated profile is embedded');
  assert.match(objs.get(ref(catalog.dict, 'MarkInfo'))?.dict ?? '', /\/Marked false/);
  const meta = objs.get(ref(catalog.dict, 'Metadata'));
  assert.match(meta?.dict ?? '', /\/Type \/Metadata/);
  assert.doesNotMatch(meta?.dict ?? '', /\/Filter/, 'the XMP stream is not filtered');
  const xmp = meta?.stream?.toString('utf8') ?? '';
  assert.match(xmp, /^\uFEFF?<\?xpacket begin=/);
  assert.match(xmp, /<pdfaid:part>2<\/pdfaid:part><pdfaid:conformance>B<\/pdfaid:conformance>/);
  assert.match(xmp, /<pdf:Producer>atc-render<\/pdf:Producer>/);
  assert.match(xmp, /<xmp:CreatorTool>atc-render<\/xmp:CreatorTool>/);
  assert.match(xmp, /<rdf:li xml:lang="x-default">Fatura &lt;A&amp;B&gt; &quot;x&quot;<\/rdf:li>/, 'the title is XML-escaped');
  const info = objs.get(Number(/\/Info (\d+) 0 R/.exec(src)?.[1]))?.dict ?? '';
  const created = /\/CreationDate (\d+) 0 R/.exec(info) ? objs.get(ref(info, 'CreationDate'))?.dict : info;
  const d = /D:(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z/.exec(String(created) + src);
  assert.ok(d, 'info CreationDate');
  assert.match(xmp, new RegExp(`<xmp:CreateDate>${d[1]}-${d[2]}-${d[3]}T${d[4]}:${d[5]}:${d[6]}Z</xmp:CreateDate>`), 'XMP CreateDate equals the info CreationDate');
  for (const forbidden of ['/Encrypt', '/JavaScript', '/Annots', '/EmbeddedFiles', 'Helvetica', '/CA ', '/ca ']) assert.equal(src.includes(forbidden), false, `${forbidden} must not appear`);
  const descriptors = [...objs.values()].filter((o) => /\/Type \/FontDescriptor/.test(o.dict));
  assert.ok(descriptors.length >= 3, 'regular, bold and italic faces');
  assert.ok(descriptors.every((o) => /\/FontFile2 \d+ 0 R/.test(o.dict)), 'every font program is embedded');
  const pages = [...objs.values()].filter((o) => /\/Type \/Page\b/.test(o.dict));
  assert.equal(pages.length, 2);
  assert.match(pages[0].dict, /\/Group <<\s*\/Type \/Group\s*\/S \/Transparency\s*\/CS \/DeviceRGB\s*>>/, 'the page with an alpha image carries a transparency group');
  assert.doesNotMatch(pages[1].dict, /\/Group/, 'an opaque page needs none');
  assert.match(PdfText.pages(pdf)[0], /Türkçe: ğüşıöç/);
  const plain = (await renderer.render(layout, { rows: [] })).pdf.toString('latin1');
  assert.equal(plain.includes('/OutputIntents'), false, 'without pdfa nothing changes');
  assert.ok(plain.startsWith('%PDF-1.3'));
});

test('PDF/A-2b: a CMYK JPEG is refused; a worker thread writes PDF/A too', async () => {
  const { renderer, config } = testSystem(media.url);
  const cmyk = { blocks: [{ type: 'image', data: jpeg(4).toString('base64') }] };
  await assert.rejects(renderer.render(cmyk, {}, { pdfa: true }), (e) => fails('IMAGE_UNSUPPORTED')(e) && /** @type {any} */ (e).details.block === 'blocks[0]');
  const pool = new RenderPool({ size: 1, limits: config.limits, compress: false }).start();
  try {
    const pooled = new Renderer({ images: renderer.images, limits: config.limits, compress: false, pool });
    const { pdf } = await pooled.render({ blocks: [{ type: 'image', data: PNG.toString('base64') }, { type: 'text', text: 'x' }] }, {}, { pdfa: true });
    assert.match(pdf.toString('latin1'), /<pdfaid:part>2<\/pdfaid:part>/);
  } finally { await pool.close(); }
});

test('API: pdfa on renders, previews and jobs; the job view reports it', async (t) => {
  const { app, service } = await buildApp(media.url);
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  await app.inject({ method: 'POST', url: '/v1/templates', headers: h, payload: { name: 'a', layout: { blocks: [{ type: 'text', text: 'x' }] } } });
  for (const [url, payload] of /** @type {[string, object][]} */ ([['/v1/render', { template: 'a', pdfa: true }], ['/v1/render/preview', { layout: { blocks: [{ type: 'text', text: 'x' }] }, pdfa: true }], ['/v1/templates/a/preview', { pdfa: true }]])) {
    const res = await app.inject({ method: 'POST', url, headers: h, payload });
    assert.equal(res.statusCode, 200, `${url} ${res.body}`);
    assert.match(res.rawPayload.toString('latin1'), /\/OutputIntents/, url);
  }
  assert.equal((await app.inject({ method: 'POST', url: '/v1/render', headers: h, payload: { template: 'a', pdfa: 'yes' } })).statusCode, 400);
  const caps = (await app.inject({ url: '/v1/info' })).json().capabilities;
  for (const c of ['pdfa-2b', 'lists', 'page-number-styles', 'rtl-bidi', 'cjk-line-breaking', 'font-fallback']) assert.ok(caps.includes(c), c);
  const { JobRunner } = await import('../src/domain/job-runner.js');
  const { JobStore } = await import('../src/store/job-store.js');
  const jobs = new JobRunner({ jobs: new JobStore(service.db), service, log: { error() {} }, options: { jobConcurrency: 1, queueMax: 10, jobRetentionMs: 60_000, maxDataBytes: 10_000 } });
  const j = jobs.submit({ template: 'a', pdfa: true }, 'console', 'console');
  const { Views } = await import('../src/http/views.js');
  assert.equal(Views.job(j).pdfa, true);
  jobs.start();
  for (let i = 0; i < 200 && jobs.jobs.pending(); i++) await new Promise((r) => setTimeout(r, 10));
  await jobs.stop();
  assert.match(jobs.pdf(j.id, 'console').pdf.toString('latin1'), /\/OutputIntents/, 'the queued job wrote PDF/A');
  assert.equal(Views.job(/** @type {any} */ (jobs.jobs.get(jobs.submit({ template: 'a' }, 'console', 'console').id))).pdfa, false);
});

test('migrations 5 to 7: jobs gain pdfa, event_status and the retry columns; existing jobs read as not PDF/A, event delivery not recorded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-mig5-'));
  try {
    const path = join(dir, 'render.db');
    class V4 extends Database { static MIGRATIONS = Database.MIGRATIONS.slice(0, 4); }
    const old = new V4(path);
    old.prepare("INSERT INTO jobs (id, owner, actor, template, version, data, filename, status, created_at) VALUES ('rnd_x', 'k', 'k', 't', 1, '{}', 'f', 'queued', 0)").run();
    old.close();
    const db = new Database(path);
    assert.equal(db.schemaVersion, 7);
    assert.equal(Number(db.prepare('SELECT pdfa FROM jobs').get()?.pdfa), 0);
    assert.equal(db.prepare('SELECT event_status FROM jobs').get()?.event_status, 'disabled');
    assert.deepEqual({ ...db.prepare('SELECT attempts, interruptions, retry_at, sweep_at FROM jobs').get() }, { attempts: 0, interruptions: 0, retry_at: null, sweep_at: null });
    assert.throws(() => db.prepare("UPDATE jobs SET event_status = 'maybe'").run(), /CHECK constraint/);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
