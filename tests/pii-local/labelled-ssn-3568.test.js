// #2945 / tasks.db #3568 — the LABELLED-SSN canonicaliser moves from Intake's pii-guard into the lib, so the lib is the
// single detector and Intake calls countLabelledSsn instead of keeping its own copy. RED first (stub returns 0).
// Corpus: every leak / false positive the Tier 2 rounds of intake#412, #415 and #416 reported (support file header).
// SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { countLabelledSsn } from '../../pii-labelled-ssn.js';
import { LABELLED_LEAKS, CLEAN, R3_F1, R3_F2, R3_F3 } from './support/labelled-ssn-corpus-3568.mjs';

describe('countLabelledSsn: every labelled leak from intake#412 / #415 / #416 counts', () => {
  it.each(LABELLED_LEAKS)('%j', (t) => {
    expect(countLabelledSsn(t), t).toBeGreaterThan(0);
  });
});

describe('countLabelledSsn: every reported false positive stays at 0', () => {
  it.each(CLEAN)('%j', (t) => {
    expect(countLabelledSsn(t), t).toBe(0);
  });
});

describe('#3568 r3 findings', () => {
  it.each(R3_F1)('F1 EIN 2-7 is excused after a bare TIN only, not after %j', (t) => expect(countLabelledSsn(t)).toBeGreaterThan(0));
  it.each(R3_F2)('F2 # / * marker before the value: %j', (t) => expect(countLabelledSsn(t)).toBeGreaterThan(0));
  it.each(R3_F3)('F3 date + hour / last-4 + ref never sums: %j', (t) => expect(countLabelledSsn(t)).toBe(0));
});

describe('countLabelledSsn: contract', () => {
  it('counts one per labelled value and never throws on odd input', () => {
    expect(countLabelledSsn('SSN 123-45-678X and ITIN 912-70-123X')).toBe(2);
    for (const v of [undefined, null, '', 0, {}, 'SSN', 'SSN #:', '**SSN:**', 'x'.repeat(200_000)]) {
      expect(countLabelledSsn(v)).toBe(0);
    }
  });
  it('a label with no value nearby, or a value too far away, is not a hit', () => {
    expect(countLabelledSsn('SSN on file. Thank you for your order 123456789')).toBe(0);
  });
  it('stays linear on a long run of labels', () => {
    const t = 'SSN '.repeat(200_000);
    const t0 = Date.now();
    expect(countLabelledSsn(t)).toBe(0);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});
