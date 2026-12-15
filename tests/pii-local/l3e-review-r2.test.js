// #2945 L3e — Tier 2 re-check r2 of lib#143 @ e0b9f69 (5 FIX-FIRST, all data leaks). Every reproduction input from the
// re-check is pinned here, written RED before the fix (dev-rules §4), through the real pipeline the reviewers used:
// rules (maskText) -> model span -> postFilterSpans -> mask -> verifyRedactedText (D10). A case passes when the street /
// card is masked OR the page is held; it fails only when the page goes out with the value readable. SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { createLocalPipeline, postFilterSpans } from '../../ocr-local-first.js';
import { maskText } from '../../pii-rules.js';
import { verifyRedactedText, hasPersonStreetLine } from '../../pii-local-verify.js';

/** model reports every exact occurrence of each text (as the real client locates spans) */
const byText = (modelTexts) => (t) => {
  const spans = [];
  for (const [kind, s] of modelTexts) for (let i = t.indexOf(s); i >= 0; i = t.indexOf(s, i + 1)) spans.push({ kind, start: i, end: i + s.length });
  return spans;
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
/** the page is held, or it went out with `value` masked */
const noEscape = (r, value) => expect(r.ok === true && r.text.includes(value)).toBe(false);

describe('r2 #1/#4 (F5): a line-3 street under a phone / fax / #n / store# / inc line is masked when line 1 is a person', () => {
  it.each([
    ['name / Phone / street', 'Taylor Example\nPhone (217) 555-0199\n918 Elm Ln\n'],
    ['name / Fax / street', 'Taylor Example\nFax 217 555 0100\n918 Elm Ln'],
    ['name / #n / street', 'Taylor Example\n#12345\n918 Elm Ln'],
    ['name / Tel / street / city / order', 'Taylor Example\nTel (217) 555-0105\n918 Elm Ln\nSalem, MA 01970\nOrder 1234\nTotal $5.00\n'],
    ['name / Phone: / street', 'Taylor Example\nPhone: (217) 555-0105\n918 Elm Ln\n'],
    ['Mr. name / Phone: / street', 'Mr. Taylor Example\nPhone: (217) 555-0105\n918 Elm Ln\n'],
    ['comma name / Tel / street', 'Example, Taylor\nTel (217) 555-0105\n918 Elm Ln\n'],
    ['all-caps name / Tel / street', 'TAYLOR EXAMPLE\nTEL (217) 555-0105\n918 Elm Ln\n'],
    ['name / #12 Order / street', 'Taylor Example\n#12 Order\n918 Elm Ln\n'],
    ['name / Your store #12 visit / street', 'Taylor Example\nYour store #12 visit\n918 Elm Ln\n'],
    ['name / Total inc tax / street', 'Taylor Example\nTotal inc tax 5.00\n918 Elm Ln\n'],
    ['two-column invoice, customer street in the right column', 'SAMPLE GOODS\nStore #12               Taylor Example\n100 Commerce Pkwy          918 Elm Ln\n'],
    ['two-column invoice under a business line 1', 'SAMPLE GOODS LLC\nStore #12               Taylor Example\n100 Commerce Pkwy          918 Elm Ln\n'],
  ])('%s', async (_n, t) => {
    noEscape(await run(t, byText([['address', '918 Elm Ln']])), '918 Elm Ln');
  });
  it('the verifier alone holds name / Tel / street (a name line in the header zone is never a business header)', () => {
    expect(hasPersonStreetLine('Taylor Example\nTel (217) 555-0105\n918 Elm Ln\nSalem, MA 01970\n')).toBe(true);
    expect(hasPersonStreetLine('Taylor Example\nPhone (217) 555-0199\n918 Elm Ln\n')).toBe(true);
    expect(hasPersonStreetLine('Taylor Example\n#12345\n918 Elm Ln\n')).toBe(true);
  });
});

describe('r2 F5 guards: the post-filter itself keeps the model mask on a right-column street; store-header streets are masked too (r3)', () => {
  it.each([
    ['line 2, right column under a company line', 'Sample Goods LLC        Taylor Example\n100 Commerce Pkwy       918 Elm Ln\n'],
    ['line 3, right column', 'SAMPLE GOODS LLC\nStore #12               Taylor Example\n100 Commerce Pkwy          918 Elm Ln\n'],
    ['line 3 under a phone line with a name column', 'PLACEHOLDER CAFE #8166\nTel (217) 555-0105    Taylor Example\n918 Elm Ln\n'],
  ])('%s: the span survives', (_n, t) => {
    const i = t.indexOf('918 Elm Ln');
    expect(postFilterSpans(t, [{ kind: 'address', start: i, end: i + 10 }])).toHaveLength(1);
  });
  it.each([
    ['store / Phone / street', 'SAMPLE STORE\nPhone (217) 555-0199\n918 Market Ave, Salem, MA 01970\n'],
    ['cafe #n / Tel / street', 'PLACEHOLDER CAFE #8166\nTel (217) 555-0105\n918 Market Ave, Salem, MA 01970\n'],
    ['word / company line / street', 'PLACEHOLDER\nSample Goods LLC\n918 Market Ave, Salem, MA 01970\n'],
  // lib#143 T2 r3 (Paul, 2026-12-14): FLIPPED — no header keep; real store headers' streets are masked too.
  ])('masked (no keep): %s', async (_n, t) => {
    const r = await run(t, byText([['address', '918 Market Ave']]));
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain('918 Market Ave');
  });
  it('a street on line 4 under store / name / phone is masked', async () => {
    noEscape(await run('SAMPLE STORE #12\nTaylor Example\nPhone (217) 555-0199\n918 Elm Ln\n', byText([['address', '918 Elm Ln']])), '918 Elm Ln');
  });
});

describe('r2 #2 (F6): OCR-confused "Lic" before "." or "," is not company evidence', () => {
  it.each([
    ['Driver Lic. over a line-2 street', 'Driver Lic. D1234567\n918 Elm Ln, Salem, MA 01970\n'],
    ['name, Driver Lic, CA over a line-2 street', 'Taylor Example, Driver Lic, CA\n918 Elm Ln\n'],
    ['DRIVER LIC. in capitals', 'DRIVER LIC. D1234567\n918 Elm Ln, Salem, MA 01970\n'],
  ])('%s', async (_n, t) => {
    noEscape(await run(t, byText([['address', '918 Elm Ln']])), '918 Elm Ln');
    expect(hasPersonStreetLine(t)).toBe(true); // D10 as strict as base b2f1da0
  });
});

describe('r2 #3 (F2): an OCR-misread person street is masked even when a clear vendor street sits in the label window', () => {
  it.each([
    ['Shipping address + Sold by', 'Shipping address: Taylor Example, 5214 Testing In, Greenville, SC 29601\nSold by: Sample Goods, 100 Commerce Pkwy, Salem, MA 01970\nTotal $5.00\n', '5214 Testing In'],
    ['Home address + Employer', 'Home address: 5214 Testing In, Greenville, SC 29601\nEmployer: Sample Goods, 100 Commerce Pkwy, Salem, MA 01970\n', '5214 Testing In'],
    ['Billing address block + Ships from', 'Billing address: Taylor Example\n5214 Testing In Apt 10\nGreenville, SC 29601\nShips from 100 Commerce Pkwy\n', '5214 Testing In'],
    ['Mailing address block + Returns', 'Mailing address:\nTaylor Example\n5214 Testing In\nReturns: 100 Commerce Pkwy\n', '5214 Testing In'],
    ['Sunset BIvd + Sold by', 'Shipping address: Taylor Example, 77 Sunset BIvd, Greenville, SC 29601\nSold by: Sample Goods, 100 Commerce Pkwy, Salem, MA 01970\n', '77 Sunset BIvd'],
    ['Ship to + Sold by', 'Ship to: Taylor Example, 5214 Testing In, Greenville, SC 29601\nSold by: Sample Goods, 100 Commerce Pkwy, Salem, MA 01970\n', '5214 Testing In'],
  ])('%s (no model span)', async (_n, t, street) => {
    noEscape(await run(t, () => []), street);
  });
  it.each([
    'Shipping address: Taylor Example, 5214 Testing In, Greenville, SC 29601\nSold by: Sample Goods, 100 Commerce Pkwy, Salem, MA 01970\n',
    'Mailing address:\nTaylor Example\n5214 Testing In\nReturns: 100 Commerce Pkwy\n',
  ])('the rules mask both the clear and the confused street: %s', (t) => {
    const out = maskText(t).text;
    expect(out).not.toContain('5214 Testing');
  });
  it.each([
    ['Shipping address', 'Shipping address: Taylor Example\n5214 Testing In\n'],
    ['Billing address', 'Billing address: Taylor Example\n5214 Testing In\n'],
    ['Home address', 'Home address: 5214 Testing In\n'],
    ['Mailing address', 'Mailing address:\nTaylor Example\n5214 Testing In\n'],
  ])('the verifier treats "%s" as a person label', (_n, t) => {
    expect(hasPersonStreetLine(t)).toBe(true);
  });
});

describe('r2 #5 (F4): a full card OCR split with any separator stays a card when the model reports it in groups', () => {
  const groups = (sep) => (t) => {
    const i = t.indexOf(`4111${sep}`);
    if (i < 0) return [];
    return [0, 1, 2, 3].map((k) => ({ kind: 'card', start: i + k * (4 + sep.length), end: i + k * (4 + sep.length) + 4 }));
  };
  it.each(['|', ',', ', ', ':', "'", '•', '*', '_'])('separator %j', async (sep) => {
    const pan = ['4111', '1111', '1111', '1111'].join(sep);
    const r = await run(`SAMPLE GROCERY #1234\nCard ${pan}\nTOTAL $5.00\n`, groups(sep));
    noEscape(r, pan);
    if (r.ok) expect(r.text).not.toContain('4111');
  });
  // lib#143 extra review @ 52e453b (Paul, fail closed): FLIPPED — no last-4 drop (as base b2f1da0); every model card span is masked.
  it('"ending in 5100" is masked (no last-4 drop)', async () => {
    const r = await run('SAMPLE GROCERY #1234\nPayment: MASTERCARD ending in 5100\n', byText([['card', '5100']]), 'order_confirmation');
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain('ending in 5100');
  });
});
