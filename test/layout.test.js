import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { RenderError } from '../src/domain/errors.js';
import { PageNumbers } from '../src/pdf/page-numbers.js';
import { PdfText } from './pdf-text.js';
import { RW_KEY, bearer, buildApp, fakeMedia, testSystem } from './helpers.js';

/** @type {Awaited<ReturnType<typeof fakeMedia>>} */ let media;
before(async () => { media = await fakeMedia(); });
after(() => media.close());
const fails = (/** @type {string} */ code) => (/** @type {unknown} */ e) => e instanceof RenderError && e.code === code;

test('PageNumbers: decimal, roman and alpha labels, capitals, startAt, the format string', () => {
  assert.deepEqual([1, 4, 9, 14, 40, 90, 400, 1994, 3999].map((n) => PageNumbers.roman(n)), ['i', 'iv', 'ix', 'xiv', 'xl', 'xc', 'cd', 'mcmxciv', 'mmmcmxcix']);
  assert.equal(PageNumbers.roman(4000), '4000', 'no numeral past 3999');
  assert.deepEqual([1, 26, 27, 52, 53, 702, 703].map((n) => PageNumbers.alpha(n)), ['a', 'z', 'aa', 'az', 'ba', 'zz', 'aaa']);
  assert.deepEqual(new PageNumbers().vars(0, 3), { page: '1', pages: '3', pageNumber: 'Page 1 of 3' });
  assert.deepEqual(new PageNumbers({ style: 'roman', uppercase: true, startAt: 3, format: '{n}/{total}' }).vars(1, 2), { page: 'IV', pages: 'IV', pageNumber: 'IV/IV' });
  assert.deepEqual(new PageNumbers({ style: 'alpha' }).vars(1, 3).pageNumber, 'Page b of c');
});

test('page numbers: the footer prints {{page}}, {{pages}} and {{pageNumber}} in the pageNumbers style', async () => {
  const { renderer } = testSystem(media.url);
  const layout = /** @type {any} */ ({
    pageNumbers: { style: 'roman', startAt: 2, format: 'Sayfa {n} / {total}' },
    header: { text: '{{page}}-{{pages}}' },
    footer: { text: '{{pageNumber}}' },
    blocks: [{ type: 'text', text: 'bir' }, { type: 'pageBreak' }, { type: 'text', text: 'iki' }, { type: 'pageBreak' }, { type: 'text', text: 'üç' }],
  });
  const pages = PdfText.pages((await renderer.render(layout, {})).pdf);
  assert.equal(pages.length, 3);
  assert.match(pages[0], /ii-iv/);
  assert.match(pages[0], /Sayfa ii \/ iv/);
  assert.match(pages[2], /Sayfa iv \/ iv/);
  const plain = PdfText.pages((await renderer.render({ footer: { text: '{{page}}/{{pages}} {{pageNumber}}' }, blocks: [{ type: 'text', text: 'x' }] }, {})).pdf);
  assert.match(plain[0], /1\/1 Page 1 of 1/, 'decimal from 1 and the default format without pageNumbers');
});

test('tables: header and footer rows with colspan; spans must add up to the columns', async () => {
  const { renderer } = testSystem(media.url, { MAX_PAGES: '10' });
  const table = {
    type: 'table', rows: 'items',
    columns: [{ header: 'Ürün', value: '{{name}}' }, { header: 'Adet', value: '{{qty}}' }, { header: 'Tutar', value: '{{total}}', align: 'right' }],
    headerRows: [{ cells: [{ text: 'Sipariş {{no}}', colspan: 2 }, { text: 'TL', align: 'right' }] }],
    footerRows: [{ cells: [{ text: 'Toplam', colspan: 2, bold: true }, { text: '{{sum}}', align: 'right', bold: true }] }],
  };
  const items = Array.from({ length: 120 }, (_, i) => ({ name: `Ürün ${i}`, qty: '1', total: '10,00' }));
  const pages = PdfText.pages((await renderer.render({ blocks: [table] }, { items, no: 'S-9', sum: '1.200,00' })).pdf);
  assert.ok(pages.length >= 2, `${pages.length} pages`);
  assert.ok(pages.every((p) => p.includes('Sipariş S-9') && p.includes('Ürün')), 'the spanning header row repeats on every page');
  assert.ok(pages.at(-1)?.includes('Toplam') && pages.at(-1)?.includes('1.200,00'), 'the footer row closes the table');
  assert.equal(pages.slice(0, -1).some((p) => p.includes('Toplam')), false);
  const wrong = { blocks: [{ ...table, footerRows: [{ cells: [{ text: 'x', colspan: 2 }] }] }] };
  await assert.rejects(renderer.render(wrong, { items: [] }), (e) => fails('RENDER_FAILED')(e) && /** @type {any} */ (e).details.block === 'blocks[0].footerRows[0]');
  const { app } = await buildApp(media.url);
  try {
    const res = await app.inject({ method: 'POST', url: '/v1/templates', headers: bearer(RW_KEY), payload: { name: 'spans', layout: wrong } });
    assert.deepEqual([res.statusCode, res.json().error.code, res.json().error.details.block], [400, 'INVALID_LAYOUT', 'blocks[0].footerRows[0]'], 'refused when saved');
  } finally { await app.close(); }
});

test('lists: bullets and numbers nested four levels deep, placeholders, markup and if; a fifth level is refused', async () => {
  const { renderer } = testSystem(media.url);
  const list = {
    type: 'list', ordered: true,
    items: [
      'Birinci {{who}}',
      { text: '**İkinci**', items: [{ text: 'alt a', items: [{ text: 'derin i', items: ['en derin', 'en derin iki'] }] }, 'alt b'] },
      { text: 'gizli', if: 'hidden' },
      { text: 'Üçüncü', ordered: false, items: ['madde', 'madde iki'] },
    ],
  };
  const text = PdfText.pages((await renderer.render({ blocks: [list] }, { who: 'Ada' })).pdf)[0];
  for (const s of ['1.', 'Birinci Ada', '2.', 'İkinci', 'a.', 'alt a', 'i.', 'derin i', '1)', 'en derin', '2)', 'b.', 'alt b', '3.', 'Üçüncü', '\u25E6', 'madde']) assert.ok(text.includes(s), `${s} in ${text}`);
  assert.equal(text.includes('gizli'), false, 'an item behind a false if is skipped and not numbered');
  assert.equal(text.includes('4.'), false);
  assert.equal(text.includes('**'), false);
  const { app } = await buildApp(media.url);
  try {
    const deep = { type: 'list', items: [{ text: '1', items: [{ text: '2', items: [{ text: '3', items: [{ text: '4', items: ['5'] }] }] }] }] };
    const res = await app.inject({ method: 'POST', url: '/v1/render/preview', headers: bearer(RW_KEY), payload: { layout: { blocks: [deep] } } });
    assert.deepEqual([res.statusCode, res.json().error.code], [400, 'VALIDATION_FAILED']);
  } finally { await app.close(); }
});
