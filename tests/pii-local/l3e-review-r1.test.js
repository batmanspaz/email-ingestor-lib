// #2945 L3e — Tier 2 review r1 of lib#143 @ 6ab24af (FIX-FIRST 1-4, SHOULD 5). Each reproduction from the review is
// pinned here, written RED before the fix (dev-rules §4). Run through the real pipeline (rules -> model spans ->
// post-filter -> mask) and the real verifier (verifyRedactedText, D10). SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { createLocalPipeline } from '../../ocr-local-first.js';
import { maskText } from '../../pii-rules.js';
import { verifyRedactedText, hasPersonStreetLine } from '../../pii-local-verify.js';

async function run(ocrText, modelTexts, docClass = 'receipt') {
  const pipe = createLocalPipeline({
    localOcr: async () => ({ ok: true, engine: 'vision', text: ocrText, pages: [{ page: 1 }], osBuild: '25G342' }),
    rules: (t) => maskText(t),
    model: {
      detect: async (t) => {
        const spans = [];
        for (const [kind, s] of modelTexts) for (let i = t.indexOf(s); i >= 0; i = t.indexOf(s, i + 1)) spans.push({ kind, start: i, end: i + s.length });
        return { ok: true, spans, docClass, confidence: 0.95, unresolved: 0 };
      },
    },
    verify: async ({ redactedText }) => verifyRedactedText(redactedText),
  });
  return pipe(Buffer.from('synthetic'), { kind: 'image' });
}
/** never leaves the street readable on a page that is not held */
const noEscape = (r, street) => { if (r.ok) expect(r.text).not.toContain(street); };

describe('r1 #1/#3 (F6 removed): a street on the first line is masked and verified as before, whatever is under it', () => {
  it.each([
    ['Medical Statement', '12 Elm St\nMedical Statement\nTotal $5.00\n', '12 Elm St', 'receipt'],
    ['Health Insurance Services', '12 Elm St\nHealth Insurance Services\nTotal $5.00\n', '12 Elm St', 'receipt'],
    ['Invoice for Services', '670 Elm St, Greenville, SC 29601\nInvoice for Services\nAmount due $120.00\n', '670 Elm St', 'invoice'],
    ['name on the same line', 'Taylor Example 670 Elm St\nInvoice for Consulting Services\n', '670 Elm St', 'invoice'],
    ['Health Insurance Premium Receipt', '670 Elm St\nHealth Insurance Premium Receipt\n', '670 Elm St', 'receipt'],
    ['Denver, Co', '670 Elm St\nDenver, Co\n', '670 Elm St', 'receipt'],
    ['Driver Lic on file', '670 Elm St\nDriver Lic on file\n', '670 Elm St', 'receipt'],
    ['a right-column vendor', '670 Elm St\nGreenville, SC 29601    Sample Consulting LLC\n', '670 Elm St', 'invoice'],
    ['a real vendor line (exemption gone: over-masking costs keep %, not privacy)', '670 Commerce Pkwy, Suite 190\nSample Consulting LLC EIN 98-2072676\n', '670 Commerce Pkwy', 'invoice'],
  ])('%s', async (_n, t, street, cls) => {
    const r = await run(t, [['address', street]], cls);
    noEscape(r, street);
    expect(r.ok && r.text.includes(street)).toBe(false);
    expect(hasPersonStreetLine(t)).toBe(true);
  });
});

describe('r1 #2 (F5): a line-3 street is kept only under a positive business line, never merely a non-name line', () => {
  it.each([
    ['comma-form name', 'CVS PHARMACY #1234\nSmith, Taylor\n918 Elm Ln\nSalem, MA 01970\n'],
    ['name followed by a phone', 'SAMPLE STORE #12\nTaylor Example (217) 555-0199\n918 Elm Ln\n'],
    ['name with "2nd"', 'SAMPLE STORE #12\nTaylor Example 2nd\n918 Elm Ln\n'],
    ['a 5-word name', 'SAMPLE STORE #12\nMary Ann Van Der Berg\n918 Elm Ln\n'],
  ])('%s', async (_n, t) => {
    const r = await run(t, [['address', '918 Elm Ln']]);
    noEscape(r, '918 Elm Ln');
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain('918 Elm Ln');
  });
  it.each([
    ['a Tel line', 'PLACEHOLDER CAFE #8166\nTel (217) 555-0105\n918 Market Ave, Salem, MA 01970\n'],
    ['a store-number line', 'PLACEHOLDER CAFE\nStore #8166\n918 Market Ave, Salem, MA 01970\n'],
    ['a company-suffix line', 'PLACEHOLDER\nSample Goods LLC\n918 Market Ave, Salem, MA 01970\n'],
  // lib#143 T2 r3 (Paul, 2026-12-14): FLIPPED — no line-3 header keep; masked under any line (keep-list loss accepted).
  ])('masked even under %s', async (_n, t) => {
    const r = await run(t, [['address', '918 Market Ave, Salem, MA 01970']]);
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain('918 Market Ave');
  });
});

describe('r1 #4 (F2): a confused-suffix match never takes the 3f claim from a real street', () => {
  it.each([
    ['Ship to: Taylor Example\nBldg 200 Tower 1N\n5214 Testing Ln\nGreenville, SC 29601', '5214 Testing Ln'],
    ['Ship to: Taylor Example, 2 Bags In\n5214 Testing Ln Apt 10', '5214 Testing Ln'],
    ['Ship to: Taylor Example\nOrder 12 Items In\n5214 Testing Ln', '5214 Testing Ln'],
    ['Ship to: Taylor Example\nGate 4 Dock P1\n5214 Testing Rd', '5214 Testing Rd'],
  ])('%s', (t, street) => {
    expect(maskText(t).text).not.toContain(street);
  });
  it('a confused suffix alone is still masked (F2 holds)', () => {
    expect(maskText('Ship to: Taylor Example, 5214 Testing In Apt 10, Greenville, SC 29601').text).not.toContain('5214 Testing');
  });
});

describe('r1 #5 (F4): only a plain 1-4 digit value is a last 4', () => {
  it('an OCR-garbled full card is still a card span (masked, not held)', async () => {
    const r = await run('SAMPLE GROCERY #1234\nCard 4OOO OOOO OOOO OOO2\nTOTAL $5.00\n', [['card', '4OOO OOOO OOOO OOO2']]);
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain('4OOO');
  });
  it('dot-separated card groups stay card spans (the BIN is masked too)', async () => {
    const t = 'SAMPLE GROCERY #1234\nCard 4111.1111.1111.1111\nTOTAL $5.00\n';
    const pipe = createLocalPipeline({
      localOcr: async () => ({ ok: true, engine: 'vision', text: t, pages: [{ page: 1 }], osBuild: '25G342' }),
      rules: (x) => ({ text: x, counts: {} }), // isolate the post-filter: no rule sees the card
      model: { detect: async (x) => { const s = []; const i = x.indexOf('4111.'); for (let k = 0; k < 4; k++) s.push({ kind: 'card', start: i + 5 * k, end: i + 5 * k + 4 }); return { ok: true, spans: s, docClass: 'receipt', confidence: 0.95, unresolved: 0 }; } },
      verify: async () => ({ ok: true, residual: [] }),
    });
    const r = await pipe(Buffer.from('synthetic'), { kind: 'image' });
    expect(r.text).not.toMatch(/4111[./]/);
  });
  // lib#143 extra review @ 52e453b (Paul, fail closed): FLIPPED — no last-4 drop (as base b2f1da0); every model card span is masked.
  it('"ending in 5100" is masked (no last-4 drop)', async () => {
    const r = await run('SAMPLE GROCERY #1234\nPayment: MASTERCARD ending in 5100\n', [['card', '5100']], 'order_confirmation');
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain('ending in 5100');
  });
});
