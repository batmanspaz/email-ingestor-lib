// #2945 #3544 lib#120 Tier 2 r1: a change to the rules layer may ADD masking, never drop it. For every input below,
// every original character the contract base (86a7642, frozen in support/pii-rules-base-86a7642.mjs) masked must
// still be masked by the live pii-rules.js. Idempotence and the fuzz pass even when a value is left in clear, so this
// is the guard that catches a fail-open. SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { detectPii } from '../../pii-rules.js';
import { detectPii as baseDetect } from './support/pii-rules-base-86a7642.mjs';
import { generateCorpus } from './support/synthetic-docs.mjs';

/** Original-offset characters base masked that head leaves in clear (non-space only). */
function lost(text) {
  const head = new Uint8Array(text.length);
  for (const f of detectPii(text)) head.fill(1, f.start, f.end);
  const out = [];
  for (const f of baseDetect(text)) for (let i = f.start; i < f.end; i++) if (!head[i] && !/\s/.test(text[i])) out.push(i);
  return out;
}

export const REPROS = [
  // r1 #1: a shape miss in one cell must not unmask the table
  'Routing Number   Account Number\n021000021   123456789012\n021000021   12345678901234\n',
  'Routing Number   Account Number\n021000021   123456789012\n021000021   1234 5678 9012\n',
  'Routing Number   Account Number\n021000021   123456789012\n021000021   see 2 attached\n',
  'SSN   DOB\n987-65-4321   01/02/1980\n123-45-6789   1980-01-02\n',
  // r1 #2: ordinary multi-row tables
  'SSN   DOB\n987654321   01/02/1980\n876543210   02/03/1981\n',
  'Routing Number   Account Number\n021000021   000123456789\n011000015   000987654321\n',
  'SSN   Account\n987654321   000123456789\n876543210   000987654321\n',
  'SSN   DOB\n987-65-4321   01/02/1980\n876-54-3210   02/03/1981\n',
  // r1 #3: labelled SSN values with a dash-glued tail
  'SSN 123-987-65-4321-55',
  'SSN 987-65-4321-987-65-4321-5',
  // r1 #4
  '987-65-4321-987-65-\n4321',
  '987-65-4321-987 - 65 - 4321',
  // the original follow-up 2 row
  'SSN   DOB\n987-65-4321   01/02/1980\n4155550100   2026-11-02\n',
];

describe('#3544 coverage: head masks every character base masked', () => {
  it.each(REPROS)('%j', (t) => { expect(lost(t)).toEqual([]); });
  it('synthetic corpus (2,400 docs, noise 0 and 0.15)', () => {
    let bad = 0;
    for (const noise of [0, 0.15]) for (const d of generateCorpus({ perClass: 200, seed: 31, noise })) if (lost(d.text).length) bad += 1;
    expect(bad).toBe(0);
  });
  it('seeded fuzz: 30,000 mixes of PII atoms and table headers', () => {
    let seed = 4242;
    const r = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const pick = (a) => a[Math.floor(r() * a.length)];
    const atoms = ['4111111111111111', '4111 1111 1111 1111', '378282246310005', '987-65-4321', '987 - 65 - 4321', '987-65-\n4321',
      '987654321', '876543210', 'SSN', 'SSN   DOB', 'Routing Number   Account Number', 'SSN   Account', 'Account', 'DOB',
      '01/02/1980', '1980-01-02', '021000021', '000123456789', '12345678901234', '1234 5678 9012', 'see 2 attached',
      '4155550100', '2026-11-02', '123', '55', '5', 'Qty 2', 'x'];
    const seps = [' ', '   ', '\n', '\t', '-', ' - ', ': '];
    const fails = [];
    for (let i = 0; i < 30000; i++) {
      let t = '';
      const k = 2 + Math.floor(r() * 7);
      for (let j = 0; j < k; j++) t += pick(atoms) + pick(seps);
      if (lost(t).length && fails.length < 5) fails.push(t);
    }
    expect(fails).toEqual([]);
  }, 120_000);
});

describe('#3544 r1: multi-row tables mask every row', () => {
  it.each([
    ['SSN   DOB\n987654321   01/02/1980\n876543210   02/03/1981\n765432109   03/04/1982\n', '987654321|876543210|765432109|1980|1981|1982'],
    ['Routing Number   Account Number\n021000021   000123456789\n011000015   000987654321\n021000021   000555666777\n', '021000021|011000015|000123456789|000987654321|000555666777'],
    ['SSN   Account\n987654321   000123456789\n876543210   000987654321\n765432109   000555666777\n', '987654321|876543210|765432109|000123456789|000987654321|000555666777'],
  ])('%j', (t, values) => {
    const out = maskTextLive(t);
    for (const v of values.split('|')) expect(out).not.toContain(v);
  });
});
import { maskText } from '../../pii-rules.js';
function maskTextLive(t) { return maskText(t).text; }
