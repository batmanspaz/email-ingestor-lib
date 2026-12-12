// #3743 + #3744 (Paul 2026-12-12): the SSN dash-chain sweep lives HERE (pii-ssn-sweep.js), the single source both
// maskText and Intake's own redactor (intake src/lib/pii-redact.js imports it) apply LAST. SSN_SWEEP_VECTORS is the
// shared vector list; Intake's parity test runs the same list through its redactor, so the two cannot drift.
// SYNTHETIC FIXTURES ONLY.
import { describe, it, expect } from 'vitest';
import { maskText } from '../../pii-rules.js';
import { ssnSweepEdits, SSN_SWEEP_VECTORS, isDateTriple } from '../../pii-ssn-sweep.js';

const apply = (t) => {
  let out = ''; let at = 0;
  for (const e of ssnSweepEdits(t).edits) { out += t.slice(at, e.s) + e.repl; at = e.e; }
  return out + t.slice(at);
};

describe('#3743 the ticket repros (maskText)', () => {
  it.each([
    ['Account 287-52-3518-695-11-5775-123456789', /123456789|5775-1234/],
    ['Routing 021000021-234-56-7891-12345678901', /12345678901|234-56-7891/],
    ['Ref 123-45-6789-12345678', /12345678|123-45-6789/],
  ])('%j hides every long glued run', (input, leak) => {
    const out = maskText(input).text;
    expect(out, out).not.toMatch(leak);
    expect(out).not.toMatch(/\d{5,}/);
    expect(maskText(out).text).toBe(out);
  });
});

const digitsShown = (t) => (t.match(/\p{Nd}/gu) || []).length;
describe('#3744 shared vectors: the sweep alone', () => {
  it('has the vector list', () => { expect(SSN_SWEEP_VECTORS.length).toBeGreaterThanOrEqual(40); });
  it.each(SSN_SWEEP_VECTORS)('%j', (v) => {
    expect(apply(v.input)).toBe(v.want);
    expect(apply(v.want)).toBe(v.want);
  });
  it.each(SSN_SWEEP_VECTORS.filter((v) => v.want !== v.input))('maskText hides at least what the sweep hides: %j', (v) => {
    const out = maskText(v.input).text;
    expect(digitsShown(out), out).toBeLessThanOrEqual(digitsShown(v.want));
    expect(maskText(out).text).toBe(out);
    expect(ssnSweepEdits(out).edits, out).toEqual([]);
  });
  it.each([
    'W-2 XXX-XX-1234 - 2025-01-31', 'SSN 123-45-6789 - 01-31-2025', 'Invoice 2024-12-08', 'EIN 12-3456789', 'ZIP 95020-1234',
    'Order 112-3456789-1234567', 'Call 415-555-1234',
  ])('maskText keeps the readable part: %j', (input) => {
    const out = maskText(input).text;
    expect(apply(out)).toBe(out);
    if (/2025-01-31|01-31-2025/.test(input)) expect(out).toMatch(/2025-01-31|01-31-2025/);
  });
  it('counts sweep finds (ssn / bank)', () => {
    const r = maskText('SSN 234-56-7891 -- 123456789');
    expect(r.text).not.toMatch(/123456789/);
    expect(r.counts.ssn).toBeGreaterThanOrEqual(2);
    for (const f of r.findings) expect(r.text.length).toBeGreaterThan(0) && expect(f.end).toBeGreaterThan(f.start);
  });
});

describe('#3744 dates', () => {
  it('isDateTriple', () => {
    expect(isDateTriple('2025', '01', '31')).toBe(true);
    expect(isDateTriple('01', '31', '2025')).toBe(true);
    expect(isDateTriple('2025', '13', '31')).toBe(false);
    expect(isDateTriple('1234', '01', '31')).toBe(false);
  });
});

describe('#3744 linear', () => {
  it('400KB of near-miss chains', () => {
    const unit = 'xxx-xx-7891-1234 5 234 56 7891 - 12 TAX234-56-789 – ';
    const s = unit.repeat(Math.ceil(400_000 / unit.length));
    const t0 = performance.now();
    ssnSweepEdits(s);
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});
