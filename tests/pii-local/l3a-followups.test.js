// #2945 L3a follow-ups (tasks.db #3544). Pinned RED from the lib#111 round-3 re-check, which hit the
// dev-rules §10.1 review cap; GREEN since L4a (interval index, linear mask assembly, SSN-dash-SSN, table cell shape). Synthetic only.
import { describe, it, expect } from 'vitest';
import { maskText } from '../../pii-rules.js';
import { cpuGrowth4x, growth4x, LINEAR_4X_MAX } from './support/scaling.mjs';
import { mulberry32 } from './support/rng.mjs';

describe('L3a follow-up 1: masking stays linear on long single lines (292KB)', () => {
  // Growth, not a wall-clock budget: the absolute "under 500 ms" pin was runner-dependent (see support/scaling.mjs).
  it('one long line of spaced cards: 4x the input costs under 8x the time (linear, not quadratic)', () => {
    expect(growth4x(maskText, (n) => '4111 1111 1111 1111 '.repeat(Math.ceil(n / 20)), 73_000)).toBeLessThan(LINEAR_4X_MAX);
  });
  it('SSN lines: 4x the input costs under 8x the time', () => {
    expect(growth4x(maskText, (n) => 'SSN 987-65-4321\n'.repeat(Math.ceil(n / 16)), 73_000)).toBeLessThan(LINEAR_4X_MAX);
  });
});

describe('L3a follow-up 2 (WITHDRAWN in lib#120 r1): a non-table row under an SSN/DOB header', () => {
  // The pinned ask was to leave this row fully in clear. Every way of doing that by a row/cell shape check dropped
  // masking the base applied to real tables (lib#120 r1: rows 2+ of SSN/DOB and routing/account tables leaked). The
  // rules layer fails closed instead: the date under DOB stays masked (over-redaction, accepted), and coverage vs
  // base is pinned in l3a-coverage-vs-base.test.js.
  it('the row is never less masked than base: the date under DOB is masked, the 10-digit phone stays', () => {
    const s = 'SSN   DOB\n987-65-4321   01/02/1980\n4155550100   2026-11-02\n';
    expect(maskText(s).text).toBe('SSN   DOB\nXXX-XX-4321   [REDACTED-DOB]\n4155550100   [REDACTED-DOB]\n');
  });
});

// tasks.db #3558 (closed): a routing/account number glued by a dash to an SSN ('Routing 021000021-987-65-4321') is
// masked on pass 1 now, so the fuzz below has no known-gap filter any more.

describe('L3a follow-up 3: masking is idempotent', () => {
  it('#3558: "Routing Number - 021000021-987-65-4321" masks the routing number on pass 1', () => {
    const once = maskText('Routing Number - 021000021-987-65-4321').text;
    expect(once).toBe('Routing Number - [REDACTED-ROUTING]-XXX-XX-4321');
    expect(maskText(once).findings).toEqual([]);
  });

  it.each([
    '5555-5555-5555-4444 4111 1111 1111 1111\t',
    '987-65-4321-987-65-\n4321', // r1 #4: the second SSN wrapped or spaced
    '987-65-4321-987 - 65 - 4321',
    'SSN 123-987-65-4321-55', // r1 #3
    'SSN 987-65-4321-987-65-4321-5',
    '94105\rXXX-XX-4321\t987-65-4321-987-65-4321  2026-11-02\r',
    'x - 5555-5555-5555-4444 021000021-987-65-4321-987-65-4321  378282246310005 - ',
    'Card  Account\nShip to:\n5555-5555-5555-4444\t5555-5555-5555-4444 01/02/1980\tQty 2\t',
    // #4225 (it.fails until then): a value read only once the one beside it is a mask
    'PIN 12345-4111 1111 1111 1111', // a full card dash-joined to a PIN
    'DOB 01/02/1980-4111 1111 1111 1111', // ... or to a date of birth
    'Account 000123456789 4111 1111 1111 1111', // an account number right before a card
    'SSN 000123456789 987-65-4321', // a 12-digit number after an SSN label, before another number
    'Ship to:\n12 Main St\n12 Main St', // the second street line under one address label
    'Ship to:-4111111111111111 94105\t5555-5555-5555-4444  12 Main St-', // a street whose match began before a mask
  ])('%j', (s) => {
    const once = maskText(s).text;
    expect(maskText(once).findings).toEqual([]);
  });
  // #4225: nothing of the value is left, not only that a second pass agrees.
  it.each([
    ['PIN 12345-4111 1111 1111 1111', 'PIN [REDACTED-PIN]-XXXX-XXXX-XXXX-1111'],
    ['DOB 01/02/1980-4111 1111 1111 1111', 'DOB [REDACTED-DOB]-XXXX-XXXX-XXXX-1111'],
    ['Account 000123456789 4111 1111 1111 1111', 'Account [REDACTED-BANK] XXXX-XXXX-XXXX-1111'],
    ['SSN 000123456789 987-65-4321', 'SSN XXX-XX-6789 XXX-XX-4321'],
    ['Ship to:\n12 Main St\n12 Main St', 'Ship to:\n[REDACTED-ADDRESS]\n[REDACTED-ADDRESS]'],
  ])('#4225 one pass: %j', (s, want) => { expect(maskText(s).text).toBe(want); });
  it('#4225: the re-read is linear in CPU time (4x the input costs under 8x)', () => {
    for (const unit of ['PIN 12345-4111 1111 1111 1111\n', 'Account 000123456789 4111 1111 1111 1111 ', 'Ship to:\n12 Main St\n12 Main St\n',
      'SSN   Account\n987654321-1234 5678 9012\n\n', 'Ship to: 94105 4111 1111 1111 1111 12 Main St\n', '94105\t4111 1111 1111 1111 ']) {
      expect(cpuGrowth4x(maskText, (n) => unit.repeat(Math.ceil(n / unit.length)), 20_000), unit).toBeLessThan(LINEAR_4X_MAX);
    }
  }, 60_000);
  // #4194 / #4225: 121 of 59,205 distinct inputs until #4225, now 11, all on purpose. ssn, bank_account: the second call pairs a
  // table header ('Routing Number: SSN', 'PIN - Account') with a line under the table (an order or phone line there must
  // stay). address: a second street on the same line as the masked one or past a blank line is not claimed (r1: item lines and
  // a seller's street are there).
  const KNOWN_MISSED = { address: 9, ssn: 1, bank_account: 1 };
  it('seeded fuzz: 60,000 mixes of PII atoms, second-pass findings only on the two known shapes', () => {
    const r = mulberry32(12345);
    const pick = (a) => a[Math.floor(r() * a.length)];
    const atoms = ['4111111111111111', '4111 1111 1111 1111', '5555-5555-5555-4444', '378282246310005', '987-65-4321',
      '987 65 4320', 'SSN', 'Account', 'Routing Number', 'DOB', 'PIN', '01/02/1980', '12345', '123', '1228', '2026-11-02',
      '021000021', '000123456789', 'Card', 'Qty 2', 'Ship to:', '12 Main St', 'XXXX-XXXX-XXXX-1111', 'XXX-XX-4321',
      '94105', '415-555-0100', 'x'];
    const seps = [' ', '  ', '\n', '\t', '-', ' - ', ': ', '\r', '\n\n'];
    const missed = {}; // kinds the second pass still finds: count of inputs
    const seen = new Set();
    for (let i = 0; i < 60000; i++) {
      let t = '';
      const k = 2 + Math.floor(r() * 6);
      for (let j = 0; j < k; j++) t += pick(atoms) + pick(seps);
      seen.add(t);
      const once = maskText(t).text;
      const kinds = [...new Set(maskText(once).findings.map((f) => f.kind))].join('+');
      if (kinds) missed[kinds] = (missed[kinds] ?? 0) + 1;
    }
    expect(seen.size, 'distinct inputs').toBeGreaterThan(59_000);
    // Exact on purpose (fixed seed): more is a new miss; if fewer, lower the numbers.
    expect(missed).toEqual(KNOWN_MISSED);
  }, 120000);
});
