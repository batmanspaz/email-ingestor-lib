// #2945 / tasks.db #3568 — the LABELLED-SSN canonicaliser moves from Intake's pii-guard into the lib, so the lib is the
// single detector and Intake calls countLabelledSsn instead of keeping its own copy. RED first (stub returns 0).
// Corpus: every leak / false positive the Tier 2 rounds of intake#412, #415 and #416 reported (support file header).
// SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { countLabelledSsn } from '../../pii-labelled-ssn.js';
import {
  LABELLED_LEAKS, CLEAN, R3_F1, R3_F2, R3_F3,
  L129_F1_SSN_AFTER_DATE, L129_F2_DOTTED_LABELS, I418_F1_VALUE_EMPHASIS, I418_F2_LAST4_CLEAN, comboLeaks, comboClean,
  L129R2_F1_LABEL_LINE_BREAK, L129R2_F2_DATE_THEN_PUNCT, L129R2_F3_TAXPAYER_ID_EIN_CLEAN, L129R2_F4_MASK_AND_BOLD_DATE_CLEAN,
  comboLeaksR2, comboCleanR2, L129R3_LONE_MARKER,
} from './support/labelled-ssn-corpus-3568.mjs';
import { SSN_LABEL_ALTERNATION } from '../../pii-rules.js';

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

describe('lib#129 Tier 2 r1', () => {
  it.each(L129_F1_SSN_AFTER_DATE)('F1 a leading date is dropped, the SSN after it still counts: %j', (t) => expect(countLabelledSsn(t)).toBeGreaterThan(0));
  it.each(L129_F2_DOTTED_LABELS)('F2 dotted / abbreviated label: %j', (t) => expect(countLabelledSsn(t)).toBeGreaterThan(0));
  it('F2 one label: pii-rules exports the SSN label alternation and both detectors build from it', async () => {
    expect(typeof SSN_LABEL_ALTERNATION).toBe('string');
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../../pii-labelled-ssn.js', import.meta.url), 'utf8');
    expect(src).toMatch(/SSN_LABEL_ALTERNATION/);
    for (const l of ['S.S.N.', 'S.S. No.', 'Soc. Sec. No.', 'Soc Sec #']) expect(new RegExp(`^(?:${SSN_LABEL_ALTERNATION})$`, 'i').test(l), l).toBe(true);
  });
});

describe('intake#418 Tier 2 r1', () => {
  it.each(I418_F1_VALUE_EMPHASIS)('F1 value emphasis / stray stars after a decorated label: %j', (t) => expect(countLabelledSsn(t)).toBeGreaterThan(0));
  it.each(I418_F2_LAST4_CLEAN)('F2 the last 4 cue sees the digit: %j', (t) => expect(countLabelledSsn(t)).toBe(0));
});

describe('combinatorial corpus: labels x decorations x separators x masks x emphasis (+ leading dates)', () => {
  it('every leak combination counts (failures listed)', () => {
    const all = comboLeaks();
    expect(all.length).toBeGreaterThan(20_000);
    const missed = all.filter((t) => countLabelledSsn(t) === 0);
    expect(missed.slice(0, 25), `${missed.length} of ${all.length} missed`).toEqual([]);
  });
  it('every clean combination stays at 0 (failures listed)', () => {
    const all = comboClean();
    expect(all.length).toBeGreaterThan(3_000);
    const flagged = all.filter((t) => countLabelledSsn(t) !== 0);
    expect(flagged.slice(0, 25), `${flagged.length} of ${all.length} flagged`).toEqual([]);
  });
});

describe('lib#129 Tier 2 round 2', () => {
  it.each(L129R2_F1_LABEL_LINE_BREAK)('F1 a line break between label words: %j', (t) => expect(countLabelledSsn(t)).toBeGreaterThan(0));
  it.each(L129R2_F2_DATE_THEN_PUNCT)('F2 date (+ hour) then , : ; or a short word: %j', (t) => expect(countLabelledSsn(t)).toBeGreaterThan(0));
  it.each(L129R2_F3_TAXPAYER_ID_EIN_CLEAN)('F3 EIN after a taxpayer-id label stays 0: %j', (t) => expect(countLabelledSsn(t)).toBe(0));
  it.each(L129R2_F4_MASK_AND_BOLD_DATE_CLEAN)('F4 mask run / bold date stays 0: %j', (t) => expect(countLabelledSsn(t)).toBe(0));
  it('pii-rules (detectPii) catches the F1 line-break labels too (its scope: all 9 digits visible; a partial mask is the canonicaliser\'s)', async () => {
    const { detectPii } = await import('../../pii-rules.js');
    const full = L129R2_F1_LABEL_LINE_BREAK.filter((t) => (t.match(/\d/g) || []).length >= 9);
    expect(full.length).toBe(2);
    const missed = full.filter((t) => !detectPii(t).some((f) => f.kind === 'ssn' || f.kind === 'itin'));
    expect(missed).toEqual([]);
  });
  it('every round-2 leak combination counts (failures listed)', () => {
    const all = comboLeaksR2();
    expect(all.length).toBeGreaterThan(20_000);
    const missed = all.filter((t) => countLabelledSsn(t) === 0);
    expect(missed.slice(0, 25), `${missed.length} of ${all.length} missed`).toEqual([]);
  });
  it.each(L129R3_LONE_MARKER)('round 3: a lone star / bullet between label and value is a marker: %j', (t) => expect(countLabelledSsn(t)).toBeGreaterThan(0));
  it('every round-2 clean combination stays 0 (failures listed)', () => {
    const all = comboCleanR2();
    expect(all.length).toBeGreaterThan(3_000);
    const flagged = all.filter((t) => countLabelledSsn(t) !== 0);
    expect(flagged.slice(0, 25), `${flagged.length} of ${all.length} flagged`).toEqual([]);
  });
});

describe('intake#419 r2: the compound slash labels come from the lib', () => {
  it('SLASH_LABEL_SOURCES holds SSN/ITIN and a/c, and no other label in pii-rules.js holds a /', async () => {
    const { SLASH_LABEL_SOURCES } = await import('../../pii-rules.js');
    const whole = (src, t) => new RegExp(`^(?:${src})$`, 'i').test(t);
    expect(SLASH_LABEL_SOURCES.some((x) => whole(x, 'SSN/ITIN'))).toBe(true);
    expect(SLASH_LABEL_SOURCES.some((x) => whole(x, 'ssn / itin'))).toBe(true);
    expect(SLASH_LABEL_SOURCES.some((x) => whole(x, 'A/C'))).toBe(true);
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../../pii-rules.js', import.meta.url), 'utf8');
    const labelLines = src.split('\n').filter((l) => /^\s*label:/.test(l));
    expect(labelLines.filter((l) => /\\\//.test(l))).toEqual([]); // a '/' in a label is declared in SLASH_LABEL_SOURCES
  });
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
