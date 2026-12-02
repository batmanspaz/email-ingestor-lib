// #2945 L1 — sanity of the SYNTHETIC document generator (green: this is test infrastructure, not the feature).
// If the ground truth is wrong, every RED that uses it is wrong, so the generator gets its own checks — each with a
// negative control proving the check can fail (dev-rules §4 "a check that cannot fail is a defect").
import { describe, it, expect } from 'vitest';
import {
  generateDoc, generateCorpus, idealRedaction, ocrNoise, KINDS, DOC_CLASSES, COUNT_KEYS_2945, TEST_CARDS,
  luhnValid, abaValid, npiValid, mbiValid, ssnInAdvertisingRange, SSN_ADVERTISING_RANGE,
} from './support/synthetic-docs.mjs';

const corpus = generateCorpus({ perClass: 40, seed: 1 });
const digitsOf = (s) => s.replace(/\D/g, '');

describe('checksum helpers (with negative controls)', () => {
  it('luhn: every published test card passes; a one-digit change fails', () => {
    for (const { pan } of TEST_CARDS) {
      expect(luhnValid(pan), pan).toBe(true);
      const bad = pan.slice(0, -1) + ((Number(pan.at(-1)) + 1) % 10);
      expect(luhnValid(bad), bad).toBe(false);
    }
  });
  it('aba: a known-valid public routing number passes; a one-digit change fails', () => {
    expect(abaValid('021000021')).toBe(true);
    expect(abaValid('021000022')).toBe(false);
    expect(abaValid('12345678')).toBe(false);
  });
  it('npi / mbi / ssn-range validators reject near misses', () => {
    expect(npiValid('1234567893')).toBe(true); // CMS's own published NPI check-digit example
    expect(npiValid('1234567890')).toBe(false);
    expect(mbiValid('1EG4-TE5-MK73')).toBe(true); // CMS's published example format
    expect(mbiValid('1SG4-TE5-MK73')).toBe(false); // S is excluded
    expect(mbiValid('0EG4-TE5-MK73')).toBe(false);
    expect(ssnInAdvertisingRange('987-65-4325')).toBe(true);
    expect(ssnInAdvertisingRange('987-65-4330')).toBe(false);
  });
});

describe('generator: determinism and coverage', () => {
  it('the same (kind, seed) yields the same document; a different seed differs', () => {
    for (const k of KINDS) {
      expect(generateDoc(k, 7)).toEqual(generateDoc(k, 7));
      expect(generateDoc(k, 7).text).not.toBe(generateDoc(k, 8).text);
    }
  });
  it('covers every routing class and every 2945 count key', () => {
    expect(new Set(corpus.map((d) => d.docClass))).toEqual(new Set(DOC_CLASSES));
    const keys = new Set(corpus.flatMap((d) => d.spans.map((s) => s.countKey)));
    for (const k of COUNT_KEYS_2945) expect(keys.has(k), k).toBe(true);
  });
  it('rejects an unknown kind', () => {
    expect(() => generateDoc('passport_scan', 1)).toThrow(/unknown synthetic kind/);
  });
});

describe('generator: every fake value is from a documented never-real range', () => {
  const values = (kind) => corpus.flatMap((d) => d.spans.filter((s) => s.kind === kind).map((s) => s.value));
  it('SSNs are only from the SSA advertising range', () => {
    const ssns = values('ssn');
    expect(ssns.length).toBeGreaterThan(0);
    for (const s of ssns) expect(SSN_ADVERTISING_RANGE).toContain(s);
  });
  it('card numbers are only published network test numbers and pass Luhn', () => {
    const pans = TEST_CARDS.map((c) => c.pan);
    for (const v of values('card')) {
      expect(pans).toContain(digitsOf(v));
      expect(luhnValid(v)).toBe(true);
    }
  });
  it('routing numbers pass the ABA checksum; NPIs and MBIs are well-formed', () => {
    for (const v of values('routing')) expect(abaValid(v), v).toBe(true);
    for (const d of corpus.filter((x) => x.docClass === 'medical')) {
      const npi = /Provider NPI (\d{10})/.exec(d.text)[1];
      expect(npiValid(npi), npi).toBe(true);
    }
    const mbis = values('medical_id').filter((v) => /^\d[A-Z0-9]{3}-/.test(v));
    expect(mbis.length).toBeGreaterThan(0);
    for (const m of mbis) expect(mbiValid(m), m).toBe(true);
  });
  it('person streets are only on fictional street names', () => {
    for (const v of values('address')) expect(v).toMatch(/ (Example St|Sample Ave|Placeholder Rd|Fictional Blvd|Testing Ln|Mockup Way)( Apt \d+)?$/);
  });
});

describe('generator: ground truth is exact', () => {
  it('every span offset points at its value', () => {
    for (const d of corpus) for (const s of d.spans) expect(d.text.slice(s.start, s.end), d.id).toBe(s.value);
  });
  it('spans do not overlap', () => {
    for (const d of corpus) {
      const ss = [...d.spans].sort((a, b) => a.start - b.start);
      for (let i = 1; i < ss.length; i++) expect(ss[i].start, d.id).toBeGreaterThanOrEqual(ss[i - 1].end);
    }
  });
  it('the ideal redaction removes every private value and keeps every mustKeep string', () => {
    for (const d of corpus) {
      const out = idealRedaction(d);
      for (const s of d.spans) expect(out.includes(s.value), `${d.id} leaks ${s.kind}`).toBe(false);
      for (const k of d.mustKeep) expect(out.includes(k), `${d.id} lost keep "${k}"`).toBe(true);
    }
  });
  it('negative control: a redactor that skips one span is caught by the same check', () => {
    const d = corpus.find((x) => x.spans.length > 1);
    const partial = { ...d, spans: d.spans.slice(1) };
    const out = idealRedaction(partial);
    expect(out.includes(d.spans[0].value)).toBe(true);
  });
  it('receipts and invoices carry matcher fields that appear in the text', () => {
    for (const d of corpus.filter((x) => x.docClass === 'receipt' || x.docClass === 'invoice')) {
      expect(d.text).toContain(d.fields.vendor);
      expect(d.text).toContain(d.fields.receipt_date);
      expect(d.text).toContain((d.fields.amount_cents / 100).toFixed(2));
    }
  });
  it('no document mentions a real-looking 9-digit SSN outside the advertising range', () => {
    for (const d of corpus) {
      for (const m of d.text.matchAll(/(?<!\d)(\d{3})-(\d{2})-(\d{4})(?!\d)/g)) expect(SSN_ADVERTISING_RANGE, d.id).toContain(m[0]);
    }
  });
});

describe('ocrNoise keeps offsets valid', () => {
  it('only characters inside PII spans change, and the length is unchanged', () => {
    const d = generateDoc('medical', 3);
    const n = ocrNoise(d, 1, 3);
    expect(n.text.length).toBe(d.text.length);
    let outside = '';
    let outsideN = '';
    for (let i = 0; i < d.text.length; i++) {
      if (!d.spans.some((s) => i >= s.start && i < s.end)) { outside += d.text[i]; outsideN += n.text[i]; }
    }
    expect(outsideN).toBe(outside);
    expect(n.text).not.toBe(d.text);
    for (const s of n.spans) expect(n.text.slice(s.start, s.end)).toBe(s.observed);
  });
  it('noise 0 returns the document unchanged', () => {
    const d = generateDoc('receipt', 3);
    expect(ocrNoise(d, 0, 3)).toBe(d);
  });
});
