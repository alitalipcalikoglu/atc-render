import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import PDFDocument from 'pdfkit';
import { RenderError } from '../src/domain/errors.js';
import { ArabicShaper } from '../src/pdf/arabic-shaper.js';
import { Bidi } from '../src/pdf/bidi.js';
import { FontCatalog } from '../src/pdf/font-catalog.js';
import { Renderer } from '../src/pdf/renderer.js';
import { TextFlow } from '../src/pdf/text-flow.js';
import { PdfText } from './pdf-text.js';
import { RW_KEY, bearer, buildApp, fakeMedia, testSystem } from './helpers.js';

/** @type {Awaited<ReturnType<typeof fakeMedia>>} */ let media;
const fontsDir = mkdtempSync(join(tmpdir(), 'render-rtl-fonts-'));
before(async () => {
  media = await fakeMedia();
  // DejaVu Sans Mono has Latin and Arabic but no Hebrew: a main font that needs a fallback.
  copyFileSync(join(Renderer.FONTS_DIR, 'DejaVuSansMono.ttf'), join(fontsDir, 'Monox.ttf'));
});
after(async () => { await media.close(); rmSync(fontsDir, { recursive: true, force: true }); });

const rev = (/** @type {string} */ s) => [...s].reverse().join('');

test('Bidi: right-to-left runs, numbers, mirrored brackets, Arabic digits, mixed paragraphs', () => {
  assert.equal(Bidi.visual('abc def', 0), 'abc def', 'left-to-right text is untouched');
  assert.equal(Bidi.visual('שלום עולם', 1), rev('שלום עולם'));
  assert.equal(Bidi.visual('שלום עולם', 0), rev('שלום עולם'), 'a right-to-left run inside an ltr paragraph');
  assert.equal(Bidi.visual('מחיר 120.50 ש"ח', 1), `ח"ש 120.50 ריחמ`, 'numbers keep their order');
  assert.equal(Bidi.visual('abc (שלום) def', 0), 'abc (םולש) def', 'brackets around rtl text in an ltr paragraph');
  assert.equal(Bidi.visual('(שלום)', 1), '(םולש)', 'mirrored on odd levels');
  assert.equal(Bidi.visual('א (b) ג', 1), 'ג (b) א', 'N0: brackets around ltr text in an rtl paragraph take rtl');
  assert.equal(Bidi.visual('سلام ١٢٣ abc', 1), 'abc ١٢٣ مالس', 'Arabic-Indic digits stay left to right');
  assert.equal(Bidi.visual('he said "שלום עולם" ok', 0), `he said "${rev('שלום עולם')}" ok`);
  assert.equal(Bidi.visual('a‫ב‬c', 0), 'abc'.replace('b', 'ב'), 'explicit embeddings are dropped (X9), not honoured');
  assert.deepEqual(Bidi.levels([...'אב 12'].map((c) => /** @type {number} */ (c.codePointAt(0))), 1), [1, 1, 1, 2, 2]);
  assert.deepEqual(Bidi.order([0, 1, 1, 0]), [0, 2, 1, 3]);
  assert.deepEqual(['a', 'א', 'ب', '5', '٣', ' ', ',', '+', '$', '́'].map((c) => Bidi.classOf(/** @type {number} */ (c.codePointAt(0)))), ['L', 'R', 'AL', 'EN', 'AN', 'WS', 'CS', 'ES', 'ET', 'NSM']);
  assert.ok(Bidi.hasRtl('abc ש') && !Bidi.hasRtl('Şükran çiçek'));
});

test('ArabicShaper: contextual forms, right-joining letters, lam-alef, tatweel, marks', () => {
  const shape = (/** @type {string} */ s) => ArabicShaper.shape([...s].map((c) => /** @type {number} */ (c.codePointAt(0)))).map((cp) => (cp === null ? null : cp.toString(16)));
  // beh (initial), yeh (medial), teh (final).
  assert.deepEqual(shape('بيت'), ['fe91', 'fef4', 'fe96']);
  // dal is right-joining: the beh after it starts a new joined group (initial), meem isolated after alef.
  assert.deepEqual(shape('دبا م'), ['fea9', 'fe91', 'fe8e', '20', 'fee1']);
  assert.deepEqual(shape('سلام'), ['feb3', 'fefc', null, 'fee1'], 'seen, lam-alef final ligature, isolated meem');
  assert.deepEqual(shape('لا'), ['fefb', null], 'lam + alef: isolated ligature, the alef absorbed');
  assert.deepEqual(shape('سلا'), ['feb3', 'fefc', null], 'joined from the right: final ligature');
  assert.deepEqual(shape('بـب'), ['fe91', '640', 'fe90'], 'tatweel joins');
  assert.deepEqual(shape('بَب'), ['fe91', '64e', 'fe90'], 'marks are transparent');
  assert.equal(ArabicShaper.applies([0x41]), false);
});

test('TextFlow: CJK breaks between ideographs but not before closing or after opening punctuation', () => {
  const chars = (/** @type {string} */ s) => [...s].map((c) => ({ cp: /** @type {number} */ (c.codePointAt(0)), run: 0, face: 'sans', level: 0, skip: false }));
  assert.deepEqual(TextFlow.breaks(chars('日本語')), [1, 2]);
  assert.deepEqual(TextFlow.breaks(chars('日本。「語')), [1, 3], 'not before 。 and not after 「');
  assert.deepEqual(TextFlow.breaks(chars('ab cd')), [3], 'Latin breaks at spaces only');
  const doc = new PDFDocument();
  doc.registerFont('sans', join(Renderer.FONTS_DIR, 'DejaVuSans.ttf'));
  const flow = new TextFlow(doc);
  const text = '日本語の文章は単語の間に空白がないため、どこでも改行できます。'.repeat(3);
  const { lines } = flow.layout([{ text, face: 'sans', color: '#000' }], { width: 120, size: 10 });
  assert.ok(lines.length > 3, 'a CJK paragraph without spaces wraps');
  for (const line of lines) {
    assert.ok(line.width <= 120.01, `line fits: ${line.width}`);
    assert.doesNotMatch(line.pieces[0].text, /^[。、]/, 'no line starts with closing punctuation');
  }
  assert.equal(flow.needed('Şükran çiçek', 'ltr'), false, 'Latin text keeps pdfkit layout');
  assert.equal(flow.needed('日本', 'ltr'), true);
  assert.equal(flow.needed('abc', 'rtl'), true);
});

/** Tm x positions of a page content stream, in drawing order. @param {Buffer} pdf */
const xs = (pdf) => [...pdf.toString('latin1').matchAll(/1 0 0 1 ([\d.]+) [\d.]+ Tm/g)].map((m) => Number(m[1]));

test('render: rtl page direction right-aligns, orders text visually, mirrors tables and keyValue; ltr layouts are unchanged', async () => {
  const { renderer } = testSystem(media.url);
  const heb = 'שלום עולם';
  const { pdf } = await renderer.render({ page: { direction: 'rtl' }, footer: { text: 'עמוד {{page}}' }, blocks: [{ type: 'text', text: `${heb} 2026` }] }, {});
  const page = PdfText.pages(pdf)[0];
  assert.ok(page.includes(`2026 ${rev(heb)}`) || page.includes(`2026${rev(heb)}`) || page.replace(/\s+/g, ' ').includes(`2026 ${rev(heb)}`), page);
  assert.ok(page.includes(rev('עמוד')), 'the footer is laid out too');
  const pos = xs(pdf);
  assert.ok(pos[0] > 300, `right aligned: first piece starts at ${pos[0]}`);
  const table = { rows: 'r', columns: [{ header: 'אחד', value: '{{a}}' }, { header: 'שתיים', value: '{{b}}' }] };
  const rtlX = xs((await renderer.render({ page: { direction: 'rtl' }, blocks: [{ type: 'table', ...table }] }, { r: [] })).pdf);
  const ltrX = xs((await renderer.render({ blocks: [{ type: 'table', ...table, direction: 'ltr' }] }, { r: [] })).pdf);
  assert.ok(rtlX[0] > rtlX[rtlX.length - 1], 'rtl: the first column is drawn on the right');
  assert.ok(ltrX[0] < ltrX[ltrX.length - 1], 'ltr override: the first column is on the left');
  const kv = xs((await renderer.render({ page: { direction: 'rtl' }, blocks: [{ type: 'keyValue', items: [{ label: 'לקוח', value: 'משה' }] }] }, {})).pdf);
  assert.ok(kv[0] > kv[1], 'rtl keyValue: the label column is on the right');
  const list = PdfText.pages((await renderer.render({ page: { direction: 'rtl' }, blocks: [{ type: 'list', ordered: true, items: ['ראשון'] }] }, {})).pdf)[0];
  assert.ok(list.includes(rev('ראשון')) && list.replace(/\s/g, '').startsWith('.1'), list);
  const latin = { blocks: [{ type: 'heading', text: 'Fatura' }, { type: 'text', text: 'Şükran **çiçek**' }, { type: 'table', rows: 'r', columns: [{ header: 'A', value: 'x' }] }] };
  const fixed = () => 0;
  const a = new Renderer({ images: renderer.images, limits: renderer.limits, compress: false, now: fixed });
  const plain = (await a.render(latin, { r: [] })).pdf.toString('latin1').replace(/\/CreationDate \(D:[^)]*\)/, '').replace(/\/ID \[[^\]]*\]/, '');
  const ltr = (await a.render({ ...latin, page: { direction: 'ltr' } }, { r: [] })).pdf.toString('latin1').replace(/\/CreationDate \(D:[^)]*\)/, '').replace(/\/ID \[[^\]]*\]/, '');
  assert.equal(ltr, plain, 'direction ltr changes nothing for Latin text');
});

test('render: Arabic is shaped by the font and reordered; a mixed paragraph keeps Latin runs left to right', async () => {
  const { renderer } = testSystem(media.url);
  const { pdf } = await renderer.render({ blocks: [{ type: 'text', direction: 'rtl', text: 'مرحبا PDF 2' }] }, {});
  const page = PdfText.pages(pdf)[0].replace(/\s+/g, ' ');
  assert.ok(page.includes('PDF 2'), page);
  assert.ok(page.indexOf('PDF') < page.indexOf('ا'), 'the Latin run sits left of the Arabic word');
});

test('fonts.fallback draws what the main family lacks; unknown fallback families are refused', async (t) => {
  const { renderer, service } = testSystem(media.url);
  renderer.fonts = FontCatalog.scan(fontsDir);
  const layout = { page: { font: 'monox' }, blocks: [{ type: 'text', text: 'Mono שלום' }] };
  const without = (await renderer.render(layout, {})).pdf.toString('latin1');
  const withFb = await renderer.render({ ...layout, fonts: { fallback: 'dejavu' } }, {});
  const src = withFb.pdf.toString('latin1');
  const names = (/** @type {string} */ s) => [...new Set([...s.matchAll(/\/BaseFont \/[A-Z]{6}\+([\w-]+)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(names(without), ['DejaVuSansMono']);
  assert.deepEqual(names(src), ['DejaVuSans', 'DejaVuSansMono'], 'the Hebrew word comes from the fallback family');
  assert.ok(PdfText.pages(withFb.pdf)[0].includes(rev('שלום')));
  await assert.rejects(renderer.render({ blocks: [{ type: 'text', text: 'x' }], fonts: { fallback: 'nope' } }, {}), (e) => e instanceof RenderError && e.code === 'UNKNOWN_FONT');
  const { app } = await buildApp(media.url);
  t.after(() => app.close());
  const h = bearer(RW_KEY);
  const bad = await app.inject({ method: 'POST', url: '/v1/templates', headers: h, payload: { name: 'fb', layout: { fonts: { fallback: 'nope' }, blocks: [{ type: 'text', text: 'x' }] } } });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json().error.code, 'UNKNOWN_FONT');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/render/preview', headers: h, payload: { layout: { page: { direction: 'up' }, blocks: [{ type: 'text', text: 'x' }] } } })).statusCode, 400);
  const ok = await app.inject({ method: 'POST', url: '/v1/render/preview', headers: h, payload: { layout: { page: { direction: 'rtl' }, fonts: { fallback: 'dejavu' }, blocks: [{ type: 'heading', text: 'כותרת', direction: 'rtl' }, { type: 'list', items: ['א'], direction: 'ltr' }] } } });
  assert.equal(ok.statusCode, 200, ok.body);
  void service;
});
