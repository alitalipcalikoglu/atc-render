import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Bidi } from '../src/pdf/bidi.js';

const LRE = '‪', RLE = '‫', PDF = '‬', LRO = '‭', RLO = '‮', LRI = '⁦', RLI = '⁧', FSI = '⁨', PDI = '⁩';
const cps = (/** @type {string} */ s) => [...s].map((c) => /** @type {number} */ (c.codePointAt(0)));
const hex = (/** @type {string} */ s) => s.split(' ').map((h) => Number.parseInt(h, 16));
/** Levels as UAX #9 test data writes them: `x` for characters removed by X9. @param {number[]} input @param {0|1} base */
const levels = (input, base) => Bidi.levels(input, base).map((l, i) => (Bidi.REMOVED.has(Bidi.classOf(input[i])) ? 'x' : String(l))).join(' ');

test('Bidi X1-X10: explicit formatting characters by class', () => {
  assert.deepEqual([0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069].map((cp) => Bidi.classOf(cp)), ['LRE', 'RLE', 'PDF', 'LRO', 'RLO', 'LRI', 'RLI', 'FSI', 'PDI']);
  for (const c of [LRE, RLE, PDF, LRO, RLO, LRI, RLI, FSI, PDI, '­']) assert.ok(Bidi.hidden(cps(c)[0]), `U+${cps(c)[0].toString(16)} is not drawn`);
  assert.ok(!Bidi.hidden(0x200f), 'RLM is a strong mark, also not drawn by the font, but not an explicit formatting character');
});

test('Bidi X1-X10: levels match the UAX #9 conformance data (BidiCharacterTest lines)', () => {
  // [code points, paragraph level, expected levels] taken from the Unicode conformance file.
  const vectors = /** @type {[string, 0|1, string][]} */ ([
    ['202E 0061 202A 0062 202C 2066 0063 2069 202A 0064 202C 0065 202C', 1, 'x 3 x 4 x 3 4 3 x 4 x 3 x'],
    ['05D0 2066 202D 2069 05D1', 0, '1 1 x 1 1'],
    ['0061 202D 202C 0020 0031 0020 0032 002D 0033', 1, '2 x x 2 2 2 2 2 2'],
    ['0061 202E 0062 202C 0020 0031 0020 0032 002D 0033', 1, '2 x 3 x 1 2 1 2 2 2'],
    ['05D0 202A 0062 202C 0020 0031 0020 0032', 0, '1 x 2 x 0 0 0 0'],
    ['0061 202A 05D1 202C 0020 0031 0020 0032', 0, '0 x 3 x 0 0 0 0'],
    ['05D0 202B 05D1 202C 0020 0031 0020 0032', 1, '1 x 3 x 1 2 1 2'],
    ['0661 202C 0028 05D0 0029', 0, '2 x 1 1 1'],
    ['05D0 2066 202D 2069 0031', 0, '1 1 x 1 2'],
    ['0061 0028 0062 005B 0063 2068 05D0 2069 0064 005D 0065 0029 0066', 1, '2 2 2 2 2 2 3 2 2 2 2 2 2'],
    ['0061 0028 0062 202B 05D0 202C 0029 0020 0031', 1, '2 2 2 x 3 x 1 1 2'],
    ['0061 0028 0062 2067 05D0 005B 05D1 2066 0063 007B 0064 202B 007D 0020 007B 202C 05D2 007D 05D3 2069 0065 005D 0066 2069 05D4 0029 05D5', 0, '0 0 0 0 1 1 1 1 2 2 2 x 3 3 3 x 3 3 3 1 2 1 2 0 1 0 1'],
    ['05D0 0028 05D1 202A 05D2 202C 0029 0020 0031', 0, '1 1 1 x 3 x 0 0 0'],
    ['05D0 0028 05D1 2066 0061 005B 0062 2067 05D2 007B 05D3 202A 007D 0020 007B 202C 0063 007D 0064 2069 05D4 005D 05D5 2069 0065 0029 0066', 1, '1 1 1 1 2 2 2 2 3 3 3 x 4 4 4 x 4 4 4 2 3 2 3 1 2 1 2'],
  ]);
  for (const [input, base, want] of vectors) assert.equal(levels(hex(input), base), want, input);
});

test('Bidi X2-X5: embeddings raise the level, overrides force the direction; PDF closes them', () => {
  assert.equal(Bidi.visual(`a${RLE}bc${PDF}d`, 0), 'abcd', 'an embedding alone keeps left-to-right text in order');
  assert.equal(Bidi.visual(`a${RLO}bc${PDF}d`, 0), 'acbd', 'RLO reverses Latin');
  assert.equal(Bidi.visual(`אב${LRO}גד${PDF}`, 1), 'גדבא', 'LRO keeps Hebrew left to right inside a right-to-left paragraph');
  assert.equal(Bidi.visual(`a${RLO}(b)${PDF}`, 0), 'a(b)', 'overridden brackets are R: reversed and mirrored, so they still face the right way');
  assert.equal(Bidi.visual(`a${RLO}[b${PDF}`, 0), 'ab]', 'an overridden lone bracket is reversed and mirrored');
  assert.equal(levels(cps(`a${RLE}b${LRE}c${PDF}d${PDF}e`), 0), '0 x 2 x 2 x 2 x 0', 'RLE: 1 (b is L, raised to 2); LRE inside: 2');
  assert.equal(levels(cps(`a${PDF}b`), 0), '0 x 0', 'an unmatched PDF does nothing');
});

test('Bidi X5a-X6a: isolates shield their surroundings; FSI takes the first strong direction inside', () => {
  // The isolate counts as one neutral to the outside: the digits after it stay with the Hebrew run.
  assert.equal(levels(cps(`א ${LRI}abc${PDI} 1`), 1), '1 1 1 2 2 2 1 1 2');
  // The same text in an embedding: its end (sos L of the run after it) turns the digits L (W7).
  assert.equal(levels(cps(`א ${LRE}abc${PDF} 1`), 1), '1 1 x 2 2 2 x 2 2');
  assert.equal(levels(cps(`${FSI}שלום${PDI}`), 0), '0 1 1 1 1 0', 'FSI sees Hebrew first: right to left');
  assert.equal(levels(cps(`${FSI}abc${PDI}`), 1), '1 2 2 2 1', 'FSI sees Latin first: left to right');
  assert.equal(levels(cps(`${FSI}${RLI}א${PDI}b${PDI}`), 1), '1 2 3 2 2 1', 'FSI skips a nested isolate when it looks for the first strong character');
  assert.equal(levels(cps(`a${PDI}b`), 1), '2 2 2', 'an unmatched PDI pops nothing and is a plain neutral: between two L it is L');
  assert.equal(levels(cps(`a${RLI}b`), 0), '0 0 2', 'an isolate without PDI runs to the end of the paragraph');
  assert.equal(levels(cps(`a${RLI}`), 0), '0 0', 'a trailing isolate control takes the paragraph level (L1)');
  assert.equal(levels(cps(`${RLI}\u0301a${PDI}`), 0), '0 1 2 0', 'W1: an NSM opening an isolate takes its sos (R), not the type of the initiator outside it');
  assert.equal(Bidi.visual(`abc ${RLI}אב גד${PDI} def`, 0), `abc ${'דג בא'} def`, 'isolated Hebrew reversed, controls not drawn');
});

test('Bidi BD2/X5: the stack stops at depth 125; overflow embeddings and isolates are counted, not pushed', () => {
  const at = (/** @type {string} */ s) => Bidi.levels(cps(s), 0);
  // Depth exactly 125: an RLE to 125, then L text at 125 resolves to 126 by I2.
  const to125 = `${RLE}${LRE}`.repeat(62) + RLE; // levels 1..124, then 125
  assert.equal(at(`${to125}a`).at(-1), 126, 'L at the odd level 125 is raised to 126');
  assert.equal(at(`${to125}${LRE}a`).at(-1), 126, 'LRE past 125 overflows: a stays at 125 (raised to 126 as L)');
  assert.equal(at(`${to125}${LRE}${PDF}${PDF}a`).at(-1), 124, 'the first PDF matches the overflow, the second pops 125: a back at 124');
  assert.equal(at(`${to125}${RLI}a${PDI}b`).at(-2), 126, 'an overflowing RLI pushes nothing');
  assert.equal(at(`${to125}${RLI}${LRE}${PDF}${PDI}${PDF}a`).at(-1), 124, 'inside an overflowing isolate PDF is ignored; its PDI ends the overflow; the last PDF pops 125');
});

test('Bidi L1: whitespace and isolate controls before the end take the paragraph level', () => {
  assert.equal(levels(cps(`אב ${LRI} ${PDI} `), 0), '1 1 0 0 0 0 0');
  assert.equal(levels(cps(`אב\tגד`), 0), '1 1 0 1 1', 'a segment separator takes the paragraph level');
});
