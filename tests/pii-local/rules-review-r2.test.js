// #2945 L3a — Tier 2 re-check (lib#111 @e88a9cc): regressions the round-1 fixes introduced, plus one leak left open.
// SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { maskText } from '../../pii-rules.js';
import { growth4x, LINEAR_4X_MAX } from './support/scaling.mjs';

describe('table-header pass does not mask keep-list values', () => {
  it.each([
    'Your Account Number\nCall 1-800-555-0134 for help',
    'Bank Account Information\nEIN 98-7654321',
    'Customer Account\nOrder 98765432',
    'Account Details\n246813579 Invoice',
    'Account Summary\n123456',
  ])('%j stays', (s) => { expect(maskText(s).text).toBe(s); });
  it('a real two-label header still pairs by column', () => {
    expect(maskText('Routing Number   Account Number\n021000021        000123456789').text)
      .toBe('Routing Number   Account Number\n[REDACTED-ROUTING]        [REDACTED-BANK]');
  });
});

describe('unlabelled spaced 3-2-4 needs SSN context', () => {
  it.each(['Qty 100 12 2026', 'Store 123 45 6789', 'Call 415 55 5013', 'Page 123 of 456 12 3456'])('%j stays', (s) => {
    expect(maskText(s).text).toBe(s);
  });
  it('still masked with a taxpayer/SSN context word on the line', () => {
    expect(maskText('taxpayer 987 65 4321 filed').text).toBe('taxpayer XXX-XX-4321 filed');
  });
});

describe('card prefix scan leaves long tracking numbers alone', () => {
  it('USPS 22-digit tracking stays', () => {
    const s = 'Tracking 9400 1000 0000 0005 1234 56';
    expect(maskText(s).text).toBe(s);
  });
  it('a card + expiry is still masked', () => {
    expect(maskText('Card 4111 1111 1111 1111 12/26').text).toBe('Card XXXX-XXXX-XXXX-1111 12/26');
  });
});

describe('street lines', () => {
  it('ordinary lowercase prose after a label is not an address', () => {
    const s = 'Ship to: Jane Roe\nYour 2 items are on the way';
    expect(maskText(s).text).toBe(s);
  });
  it.each([
    ['Ship to: Jane Roe\nC/O Acme\nFloor 2\n123 Main St', 'Ship to: Jane Roe\nC/O Acme\nFloor 2\n[REDACTED-ADDRESS]'],
    ['Ship to:\nJane Roe\nAcme Corp\n123 Main St', 'Ship to:\nJane Roe\nAcme Corp\n[REDACTED-ADDRESS]'],
  ])('a 4-line block %j', (s, want) => { expect(maskText(s).text).toBe(want); });
});

// Re-check LOW (an unlabelled lowercase MBI-shaped code is over-masked) is NOT taken: it conflicts with the round-1 leak
// fix ('1eg4-te5-mk73' unlabelled must be masked). Privacy wins; the over-mask is rare (strict 11-char CMS shape).
describe('lowercase MBI', () => {
  it('a labelled lowercase MBI is masked', () => { expect(maskText('Medicare MBI 1eg4-te5-mk73').text).toBe('Medicare MBI [REDACTED-MEDICAL-ID]'); });
});

// ── Fable re-check (lib#111 @e88a9cc) ─────────────────────────────────────────────────────────────
describe('cards after a digit-ending token', () => {
  it.each([
    ['Qty 2 4111111111111111', 'Qty 2 XXXX-XXXX-XXXX-1111'],
    ['Total 25.00 4111 1111 1111 1111', 'Total 25.00 XXXX-XXXX-XXXX-1111'],
    ['415-555-0123 4111111111111111', '415-555-0123 XXXX-XXXX-XXXX-1111'],
    ['2026-11-02 4111 1111 1111 1111', '2026-11-02 XXXX-XXXX-XXXX-1111'],
    ['MK72 4111 1111 1111 1111', 'MK72 XXXX-XXXX-XXXX-1111'],
    ['4111 1111 1111 1111 201', 'XXXX-XXXX-XXXX-1111 201'],
  ])('%j', (s, want) => { expect(maskText(s).text).toBe(want); });
});

describe('a lone CR separates like a newline', () => {
  it.each([['SSN\r987654321', 'SSN\rXXX-XX-4321'], ['Account Number\r1234567890', 'Account Number\r[REDACTED-BANK]']])('%j', (s, want) => {
    expect(maskText(s).text).toBe(want);
  });
});

describe('table headers: every row, a second header row, cells by order', () => {
  it('every data row under the header', () => {
    expect(maskText('SSN              DOB\n987654321        01/02/1980\n987654322        03/04/1981').text)
      .toBe('SSN              DOB\nXXX-XX-4321        [REDACTED-DOB]\nXXX-XX-4322        [REDACTED-DOB]');
  });
  it('a digit-free second header row is skipped', () => {
    expect(maskText('Routing Number   Account Number\n(ABA)            (checking)\n021000021        1234567890').text)
      .toBe('Routing Number   Account Number\n(ABA)            (checking)\n[REDACTED-ROUTING]        [REDACTED-BANK]');
  });
  it('ragged columns pair by cell order when the counts match', () => {
    expect(maskText('SSN            DOB\n987654321   01/02/1980').text).toBe('SSN            DOB\nXXX-XX-4321   [REDACTED-DOB]');
  });
});

describe('performance: no quadratic paths', () => {
  it.each([
    ['Account + 60000 single digits', () => `Account ${'1 '.repeat(60000)}`],
    ['SSN + 15000 single digits', () => `SSN ${'1 '.repeat(15000)}`],
    ['37500 pin labels over 75000 tokens', () => `${'pin '.repeat(37500)}\n${'1 '.repeat(75000)}`],
  ])('%s under 1 s', (_, make) => {
    const input = make();
    const t0 = Date.now();
    maskText(input);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe('idempotency on masked output', () => {
  it.each([
    'PIN: 12345\n54321 widgets',
    'Account: 12345678\n54321 widgets',
    'DOB: 01/02/1980\n12345 items',
    '987-65-4320 987654322',
  ])('%j', (s) => {
    const once = maskText(s).text;
    expect(maskText(once).text).toBe(once);
  });
});

describe('mathematical digits fold', () => {
  it('SSN in U+1D7D8 double-struck digits', () => {
    const r = maskText('SSN \u{1D7E1}\u{1D7E0}\u{1D7DF}-\u{1D7DE}\u{1D7DD}-\u{1D7DC}\u{1D7DB}\u{1D7DA}\u{1D7D8}');
    expect(r.counts.ssn).toBe(1);
  });
});

describe('address retry after an overlapping claim', () => {
  it('a later street line is still found', () => {
    // the first street-shaped match ('1111 Main St') overlaps the card claim; the search must go on to the real one
    expect(maskText('Ship to: VISA 4111 1111 1111 1111 Main St\n77 Sample Ave').text).not.toContain('77 Sample Ave');
  });
});

// ── Final re-check (lib#111 @dcc1ade, Opus): regressions from the round-3 fixes ──────────────────
describe('r3 regressions: cards', () => {
  it.each([
    ['**Card:** 4111 1111 1111 1111', '**Card:** XXXX-XXXX-XXXX-1111'],
    ['Card XX 4111111111111111', 'Card XX XXXX-XXXX-XXXX-1111'],
    ['4111111111111111 2 2026-11-02', 'XXXX-XXXX-XXXX-1111 2 2026-11-02'],
    ['4111 1111 1111 1111 123 0526', 'XXXX-XXXX-XXXX-1111 123 0526'],
    ['Card 4111111111111111 1 12 2026', 'Card XXXX-XXXX-XXXX-1111 1 12 2026'],
  ])('%j', (s, want) => { expect(maskText(s).text).toBe(want); });
  it('USPS tracking still left whole', () => {
    const s = 'Tracking 9400 1000 0000 0005 1234 56';
    expect(maskText(s).text).toBe(s);
  });
});

describe('r3 regressions: lowercase street lines after a label', () => {
  it.each([
    ['Ship to: Jane Roe\n123 main street', 'Ship to: Jane Roe\n[REDACTED-ADDRESS]'],
    ['Ship to: Jane Roe\n123 Main street', 'Ship to: Jane Roe\n[REDACTED-ADDRESS]'],
    ['Ship to: Jane Roe\n123 elm ave apt 4', 'Ship to: Jane Roe\n[REDACTED-ADDRESS]'],
  ])('%j', (s, want) => { expect(maskText(s).text).toBe(want); });
  it('everyday-word suffixes stay case-sensitive (prose is not an address)', () => {
    const s = 'Ship to: Jane Roe\nYour 2 items are on the way';
    expect(maskText(s).text).toBe(s);
  });
});

describe('r3 regressions: table rows stop at a non-table line', () => {
  it('an order/phone line under the table stays', () => {
    expect(maskText('Routing Number   Account Number\n021000021        000123456789\nOrder #  2468135790   Phone 4155550134').text)
      .toBe('Routing Number   Account Number\n[REDACTED-ROUTING]        [REDACTED-BANK]\nOrder #  2468135790   Phone 4155550134');
  });
});

describe('r3 final (Fable): spaced cards followed by more 4-digit groups', () => {
  it.each([
    ['4111 1111 1111 1111 1228 123', 'XXXX-XXXX-XXXX-1111 1228 123'],
    ['4111 1111 1111 1111 5555 5555 5555 4444', 'XXXX-XXXX-XXXX-1111 XXXX-XXXX-XXXX-4444'],
  ])('%j', (s, want) => { expect(maskText(s).text).toBe(want); });
  it('USPS/FedEx 4-digit-group tracking (starts 9 or 1) still left whole', () => {
    for (const s of ['Tracking 9400 1000 0000 0005 1234 56', 'Tracking 1234 5678 9012 3456 7890 12']) {
      expect(maskText(s).text).toBe(s);
    }
  });
});

describe('r3 final (Fable): stacked header lines stay linear', () => {
  // Was "~290KB under 2s": runner-dependent (6.7 s on the CI runner, 1.1 s on pc-server, both quadratic). #2945 L4a
  // pins the growth instead (support/scaling.mjs): 4x the input must cost under 8x the time.
  it('100 header lines over 100 rows, repeated: 73KB -> 292KB grows linearly', () => {
    const block = 'SSN   DOB\n'.repeat(100) + '987-65-4321   01/02/1980\n'.repeat(100) + '\n';
    expect(growth4x(maskText, (n) => block.repeat(Math.ceil(n / block.length)), 73_000)).toBeLessThan(LINEAR_4X_MAX);
  }, 60_000); // the assertion is the growth; the default 5 s limit was a wall-clock budget (main used 4.2 s of it on CI)
});
