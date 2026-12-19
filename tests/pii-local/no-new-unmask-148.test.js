// lib#148 r1 + r2 (Tier 2): a false-positive fix must never turn a value base masked into clear text. Property: for every
// leak string the reviews found, and a seeded fuzz over the same shapes, every non-space character base (86a7642) masks
// is still masked on head, unless excusedChars() says it is a date (+ short hour) directly after an SSN-kind label.
// The verifier must still find the value in each leak string's original (no new pass where base held).
import { describe, it, expect } from 'vitest';
import { detectPii } from '../../pii-rules.js';
import { findPrivateValues } from '../../pii-local-verify.js';
import { detectPii as baseDetect } from './support/pii-rules-base-86a7642.mjs';
import { excusedChars } from './support/excused-3566.mjs';

function unmasked(text) {
  const head = new Uint8Array(text.length);
  for (const f of detectPii(text)) head.fill(1, f.start, f.end);
  const ex = excusedChars(text);
  const out = [];
  for (const f of baseDetect(text)) for (let i = f.start; i < f.end; i++) if (!head[i] && !ex[i] && /\S/.test(text[i])) out.push(i);
  return out;
}

export const LEAKS = [
  // r1
  'Ref 9012 4111 1111 1111 1111', 'Order 9876 4111 1111 1111 1111', '9400 4111 1111 1111 1111',
  'Acct 05-01-2019', 'Account 2026-12-03', 'Account 12-03-2026 1234',
  'Account: 888-123-4567', 'Account # 1-877-555-0123', 'Acct 866 555 0199',
  // r2
  'Order 9301 8171 0000 0000 0014', 'Qty 9400 9792 0000 1234 5677', 'Card on file 9205 8171 0000 0000 0014',
  'Invoice 9512 8172 0000 1234 5679', 'Ref 9205 8171 0000 0000 0014 exp 12/28',
  'Account on file: 05-01-2019', 'Account on file: 12-03-2026 1234', 'Account on record # 2026-12-03',
  'Acct (on file) 2026-12-03', 'Acct no. on file 12-03-2026', 'Account Number: on 05-01-2019',
  'Account at Associated Bank: 888-123-4567', 'Savings account, Associated Credit Union 1-877-555-0123',
  'Account for SSN ending 6789: 866 555 0199', 'Direct deposit account, Social Security benefits: 800-123-4567',
  // the SSN date path keeps a real value after the date
  'SSN 01-02-1980 12345678', 'SSN 12-03-2026 123456789', 'SSN: 2026-12-03 98765',
];

describe('lib#148: no character base masked is left clear (leak strings)', () => {
  it.each(LEAKS)('%j', (t) => { expect(unmasked(t)).toEqual([]); });
});

describe('lib#148: the verifier still finds every value base found in these originals', () => {
  it.each([
    ['Account at Associated Bank: 888-123-4567', 'bank_account'],
    ['Savings account, Associated Credit Union 1-877-555-0123', 'bank_account'],
    ['Direct deposit account, Social Security benefits: 800-123-4567', 'bank_account'],
    ['Account on file: 05-01-2019', 'bank_account'],
    ['Order 9301 8171 0000 0000 0014', 'card'],
    ['Qty 9400 9792 0000 1234 5677', 'card'],
  ])('%j -> %s', (t, kind) => { expect(findPrivateValues(t).map((v) => v.kind)).toContain(kind); });
});

describe('lib#148: seeded fuzz over label / date / toll-free / USPS / on-file / card shapes', () => {
  it('60,000 mixes: nothing base masked goes clear outside the SSN-date excuse', () => {
    let seed = 148148;
    const r = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const pick = (a) => a[Math.floor(r() * a.length)];
    const atoms = ['SSN', 'SSN:', 'TIN', 'Account', 'Acct #', 'Account No:', 'Account on file:', 'Acct (on file)', 'on record', 'Routing',
      'Card', 'Order', 'Ref', 'Qty', 'Member ID', 'DOB', '12-03-2026', '2026-12-03', '05/01/2019', '9am', '1234', '98765', '12345678',
      '123456789', '987-65-4321', '1-800-772-1213', '888-123-4567', '866 555 0199', '9400 1000 0000 0000 0000 00',
      '9301 8171 0000 0000 0014', '9400 9792 0000 1234 5677', '9205 8171', '0000 0000 0014', '4111 1111 1111 1111',
      '6200000000000005', '3-45-6789', '12345XXXX', '**Account Number:**', '9876.5432', 'x'];
    const seps = [' ', '  ', '\n', '\t', '-', ' - ', ': ', ''];
    const fails = [];
    for (let i = 0; i < 60000 && fails.length < 5; i++) {
      let t = '';
      const k = 2 + Math.floor(r() * 6);
      for (let j = 0; j < k; j++) t += pick(atoms) + pick(seps);
      if (unmasked(t).length) fails.push(t);
    }
    expect(fails).toEqual([]);
  }, 120_000);
});
