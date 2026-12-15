// #2945 L3e — Tier 2 re-check r3 (final) of lib#143 @ 2be3203. Every reproduction pinned RED before the fix (dev-rules §4),
// through the real pipeline: rules (maskText) -> model span -> postFilterSpans -> mask -> verifyRedactedText (D10).
// Paul (2026-12-14): stop adding "keep" exemptions — a street in a header is masked, period; over-masking vendor
// addresses is fine. A case passes when the value is masked OR the page is held. SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { createLocalPipeline } from '../../ocr-local-first.js';
import { maskText } from '../../pii-rules.js';
import { verifyRedactedText, hasPersonStreetLine } from '../../pii-local-verify.js';

const byText = (modelTexts) => (t) => {
  const spans = [];
  for (const [kind, s] of modelTexts) for (let i = t.indexOf(s); i >= 0; i = t.indexOf(s, i + 1)) spans.push({ kind, start: i, end: i + s.length });
  return spans;
};
/** every 4-digit run after 'Card' reported as its own card span (the model reporting a card in groups) */
const cardGroups = (t) => {
  const from = t.indexOf('Card');
  return [...t.slice(from).matchAll(/\d{4}/g)].map((m) => ({ kind: 'card', start: from + m.index, end: from + m.index + 4 }));
};
async function run(ocrText, findSpans, docClass = 'receipt') {
  const pipe = createLocalPipeline({
    localOcr: async () => ({ ok: true, engine: 'vision', text: ocrText, pages: [{ page: 1 }], osBuild: '25G342' }),
    rules: (t) => maskText(t),
    model: { detect: async (t) => ({ ok: true, spans: findSpans(t), docClass, confidence: 0.95, unresolved: 0 }) },
    verify: async ({ redactedText }) => verifyRedactedText(redactedText),
  });
  return pipe(Buffer.from('synthetic'), { kind: 'image' });
}
const noEscape = (r, value) => expect(r.ok === true && r.text.includes(value)).toBe(false);

describe('r3 #1 (F5): a model-reported header street is masked whatever the header looks like', () => {
  it.each([
    ['Fax + single-space name', 'SAMPLE CLINIC\nFax 217 555 0100 Taylor Example\n918 Elm Ln\n'],
    ['#n + caps name', 'SAMPLE PHARMACY\n#12345 TAYLOR EXAMPLE\n918 Elm Ln\n'],
    ['Tel + single-space name', 'SAMPLE STORE\nTel (217) 555-0105 Taylor Example\n918 Elm Ln\n'],
    ['name on the street line', 'SAMPLE STORE\nTel (217) 555-0105\nTaylor Example 918 Elm Ln\n'],
    ['name column after the street', 'SAMPLE STORE\nTel (217) 555-0105\n918 Elm Ln    Taylor Example\n'],
  ])('%s', async (_n, t) => {
    noEscape(await run(t, byText([['address', '918 Elm Ln']])), '918 Elm Ln');
  });
});

describe('r3 #2 (D10): a name split by OCR double spaces is still a name (whole-line check, as base)', () => {
  it.each([
    ['caps', 'SAMPLE STORE #12\nTAYLOR  EXAMPLE\n918 Elm Ln\n'],
    ['lowercase', 'Sample Clinic\nexample  taylor\n918 Elm Ln\n'],
  ])('%s, no model span: held', async (_n, t) => {
    expect(hasPersonStreetLine(t)).toBe(true);
    noEscape(await run(t, () => []), '918 Elm Ln');
  });
});

describe('r3 #3 (F4): card groups far apart or split by a letter stay card spans', () => {
  it.each([
    ['padded table cells', 'SAMPLE GROCERY #1234\nCard  |  4111  |  1111  |  1111  |  1111  |\nTOTAL $5.00\n'],
    ['"[ ]" separators', 'SAMPLE GROCERY #1234\nCard 4111 [ ] 1111 [ ] 1111 [ ] 1111\nTOTAL $5.00\n'],
    ['" x " separators', 'SAMPLE GROCERY #1234\nCard 4111 x 1111 x 1111 x 1111\nTOTAL $5.00\n'],
    ['one group per line, blank lines between', 'SAMPLE GROCERY #1234\nCard 4111\n\n\n\n1111\n\n\n\n1111\n\n\n\n1111\nTOTAL $5.00\n'],
  ])('%s', async (_n, t) => {
    const r = await run(t, cardGroups);
    if (r.ok) {
      expect(r.text).not.toContain('4111');
      expect(r.text).not.toContain('1111');
    }
  });
  // lib#143 extra review @ 52e453b (Paul, fail closed): FLIPPED — no last-4 drop (as base b2f1da0); every model card span is masked.
  it.each([
    ['ending in', 'Payment: MASTERCARD ending in 5100\n', 'ending in 5100'],
    ['last 4', 'Card last 4: 5100\n', 'last 4: 5100'],
    ['mask run', 'VISA **** 5100\n', '**** 5100'],
    ['x1234', 'VISA x5100\n', 'x5100'],
  ])('a last 4 after a cue (%s) is masked too (no last-4 drop)', async (_n, line, kept) => {
    const r = await run(`SAMPLE GROCERY #1234\n${line}`, byText([['card', '5100']]), 'order_confirmation');
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain(kept);
  });
});

describe('r3 #4 (F2 residuals): confused-suffix streets with the city glued on, or behind another confused match', () => {
  it.each([
    ['city with no comma', 'Ship to: Taylor Example\n5214 Testing In Greenville, SC 29601\n'],
    ['semicolon', 'Ship to: Taylor Example, 5214 Testing In; Greenville\n'],
    ['behind Apt 3 Tower 1N', 'Ship to:\nTaylor Example\nApt 3 Tower 1N\n5214 Testing In\n'],
  ])('%s (no model span)', async (_n, t) => {
    expect(maskText(t).text).not.toContain('5214 Testing');
    noEscape(await run(t, () => []), '5214 Testing');
  });
});
