// #2945 #3544 lib#120 Tier 2 r1: a change to the rules layer may ADD masking, never drop it. For every input below,
// every original character the contract base (86a7642, frozen in support/pii-rules-base-86a7642.mjs) masked must
// still be masked by the live pii-rules.js. Idempotence and the fuzz pass even when a value is left in clear, so this
// is the guard that catches a fail-open. SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { detectPii, maskText } from '../../pii-rules.js';
import { detectPii as baseDetect } from './support/pii-rules-base-86a7642.mjs';
import { generateCorpus } from './support/synthetic-docs.mjs';
import { mulberry32 } from './support/rng.mjs';

/** Original-offset characters base masked that head leaves in clear (non-space only). */
function lost(text) {
  const head = new Uint8Array(text.length);
  for (const f of detectPii(text)) head.fill(1, f.start, f.end);
  const out = [];
  for (const f of baseDetect(text)) for (let i = f.start; i < f.end; i++) if (!head[i] && !/\s/.test(text[i])) out.push(i);
  return out;
}

/** Digits base masked that the text maskText writes out leaves in clear (its findings include the SSN chain sweep). */
function lostDigits(text) {
  const head = new Uint8Array(text.length);
  for (const f of maskText(text).findings) head.fill(1, f.start, f.end);
  const out = [];
  for (const f of baseDetect(text)) for (let i = f.start; i < f.end; i++) if (!head[i] && /\d/.test(text[i])) out.push(i);
  return out;
}

// #4194: what the fuzz found once its generator stopped repeating (59,683 distinct inputs instead of 1,632). detectPii alone
// covers less than base on these four: base claimed the SSN and its tail as one bank value, head claims the SSN and leaves
// the tail to the SSN chain sweep in maskText. No digit is lost in the text maskText writes (lostDigits is empty).
const SWEEP_COVERS_THE_REST = [
  '123-ABCDEFGHIJ1234-\nSSN   Account \n987 - 65 - 4321-987-65-4328-5987-65-4329-55 - SSN   DOB: ',
  'SSN: 987-65-\n4321: 987-65-4328\nSSN   Account\n987-65-4328-51234 5678 9012\nDOB ',
  '4155550100\t5\nRouting Number\nSSN   Account\n987-65-4329-55987 - 65 - 4321 - Member ID -',
  'SSN   Account\n987-65-4328-5 - 021000021   01/02/1980   Member ID -see 2 attached000123456789 - Member ID -',
];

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
  // r2: a dash-before-SSN candidate on a non-SSN label must not steal a value the card rule masked on base
  'Member ID ABCDEFGHIJ1234-987-65-4328-5',
  'Routing Number   Account Number\n021000021   4111-1111-987-65-4329-55\n',
  'Member ID 4111-1111-987-65-4329',
  'Account 4111-1111-987-65-4329',
  'Routing 021000021-987-65-4321',
  'Account 000123456789-987-65-4321-5',
  // r3: a whole-value claim must not stop 3f (the address) that base reached after the card claim
  'Mailing address\nAccount Number   Routing Number\n4111111111117-987-65- 4321 Main St   021000021\n',
  'Ship to:\nAccount   DOB\n4111111111117-987-65- 4321 Oak Ave   01/02/1980\n',
  'Routing Number - 021000021-987-65-4321\nRouting Number\nAccount - ',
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
  it('seeded fuzz: 60,000 mixes of PII atoms and table headers', () => {
    const r = mulberry32(4242);
    const pick = (a) => a[Math.floor(r() * a.length)];
    const atoms = ['4111111111111111', '4111 1111 1111 1111', '378282246310005', '987-65-4321', '987 - 65 - 4321', '987-65-\n4321',
      '987654321', '876543210', 'SSN', 'SSN   DOB', 'Routing Number   Account Number', 'SSN   Account', 'Account', 'DOB',
      '01/02/1980', '1980-01-02', '021000021', '000123456789', '12345678901234', '1234 5678 9012', 'see 2 attached',
      '4155550100', '2026-11-02', '123', '55', '5', 'Qty 2', 'x',
      // r2: Luhn-valid 13-19 digit runs (whole, dashed, split before a 3-2-4), 3-2-4 tails with and without '-digit'
      '4111111111111', '4111-1111-1111-1111', '6011000990139424', '4111111111111111111', '4111-1111-', '1234-',
      '987-65-4328', '987-65-4328-5', '987-65-4329-55', '-987-65-4321', 'ABCDEFGHIJ1234-',
      'Member ID', 'Member ID ', 'Account ', 'Routing ', 'Routing Number', 'Acct #', 'MRN'];
    const seps = [' ', '   ', '\n', '\t', '-', ' - ', ': ', '', ''];
    const fails = [];
    const seen = new Set();
    for (let i = 0; i < 60000; i++) {
      let t = '';
      const k = 2 + Math.floor(r() * 7);
      for (let j = 0; j < k; j++) t += pick(atoms) + pick(seps);
      seen.add(t);
      if (lost(t).length) fails.push(t);
    }
    expect(seen.size, 'distinct inputs').toBeGreaterThan(59_000);
    expect(fails.filter((t) => lostDigits(t).length)).toEqual([]);
    expect(fails).toEqual(SWEEP_COVERS_THE_REST);
  }, 120_000);

  // #4194 KNOWN GAPS, found with other seeds of the fuzz above (14 of 360,000 inputs). it.fails: the test goes red when one is
  // fixed, then move it to REPROS.
  it.fails.each([
    'SSN   Account\n987654321-1234 5678 9012: x\n', // the account digits after the SSN stay in clear
    'SSN   Account\n987-65-4329-55   000123456789\n', // the 1-2 digit tail of the SSN stays in clear
  ])('KNOWN GAP, base masked it: %j', (t) => { expect(lostDigits(t)).toEqual([]); });

  it('structured fuzz: label + prefix + 3-2-4 tail (Luhn-valid across the join or not) + suffix', () => {
    // The r2 leak class: a labelled value whose dash-glued SSN-shaped tail is also part of a Luhn-valid card run.
    // Random atom mixes almost never hit a Luhn-valid join, so this builds them on purpose.
    const r = mulberry32(77);
    const pick = (a) => a[Math.floor(r() * a.length)];
    const dig = (n) => Array.from({ length: n }, () => Math.floor(r() * 10)).join('');
    const luhnOk = (d) => { let sum = 0; for (let k = 0; k < d.length; k++) { let n = +d[d.length - 1 - k]; if (k % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; } return sum % 10 === 0; };
    const labels = ['Member ID ', 'Account ', 'Acct # ', 'Routing ', 'Routing Number ', 'MRN ', 'SSN ', 'DOB ', '', 'Routing Number   Account Number\n021000021   ', 'SSN   Account\n987654321   ', 'Account Number   Routing Number\n', 'Account   DOB\n'];
    const prefixes = ['', 'ABCDEFGHIJ', 'AB', '4111-1111-', '4111-', '1234-', '021000021-', '000123456789-', '41111111-', '601100099-', '411111111111-', '4111111111-', '60110009901-', '4111111111111-', '6011000990139-', '4111-1111-1111-'];
    const suffixes = ['', '-5', '-55', '-1234', ' 2026', '\n', '-\n5', ' 1111', '  1111', '\t1111', ' x', ' Main St', ' Oak Ave   021000021', ' Elm Rd   01/02/1980'];
    const fails = [];
    for (let i = 0; i < 20000; i++) {
      const pre = pick(prefixes);
      const suf = pick(suffixes);
      let tail = `${dig(3)}${pick(['-', '-', ' - ', '-\n'])}${dig(2)}${pick(['-', '-', '- '])}${dig(4)}`;
      if (r() < 0.3) { // or: make prefix digits + the tail's first 5 digits a Luhn-valid card (r3: '4111111111117-987-65- 4321')
        const g = tail.match(/^(\d{3})(\D+)(\d{2})(.*)$/s);
        for (let c = 0; g && c < 10; c++) {
          if (luhnOk(pre.replace(/\D/g, '') + g[1] + g[3].slice(0, 1) + c)) { tail = `${g[1]}${g[2]}${g[3].slice(0, 1)}${c}${g[4]}`; break; }
        }
      } else if (r() < 0.6) { // make prefix digits + tail (+ suffix digits) Luhn-valid by fixing the last tail digit
        const sufD = suf.replace(/\D/g, '');
        for (let c = 0; c < 10; c++) {
          const t = tail.slice(0, -1) + c;
          if (luhnOk(pre.replace(/\D/g, '') + t.replace(/\D/g, '') + (r() < 0.5 ? sufD : ''))) { tail = t; break; }
        }
      }
      const lead = pick(['', '', '4111 ', '4111-', '1234  ']);
      const above = pick(['', '', 'Mailing address\n', 'Ship to:\n', 'Bill to: Pat Example\n', 'Home address\n']);
      const t = `${above}${pick(labels)}${lead}${pre}${pre.endsWith('-') || !pre ? '' : '-'}${tail}${suf}`;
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
function maskTextLive(t) { return maskText(t).text; }
