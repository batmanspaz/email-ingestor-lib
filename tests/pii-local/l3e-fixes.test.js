// #2945 L3e fixes (F1-F6) — the stricter half of each fix, written RED before the code (dev-rules §4). The shapes the
// bench found stay pinned in l3e-findings.test.js; this file pins what the fix must ALSO hold: both F1 switches, the
// other l/I/1 suffix confusions (F2) and the over-masking / under-masking guards around each keep-list fix (F3-F6).
// SYNTHETIC values only. Report: ~/claude/shared/orchestrator/day-2026-12-14/2945-L3e-BENCHMARK.md.
import { describe, it, expect } from 'vitest';
import { createLocalModelClient, llamaServerArgv } from '../../pii-local-model.js';
import { createLocalPipeline } from '../../ocr-local-first.js';
import { maskText } from '../../pii-rules.js';
import { verifyRedactedText, hasPersonStreetLine } from '../../pii-local-verify.js';

const okBody = { choices: [{ message: { content: JSON.stringify({ spans: [], doc_class: 'receipt', confidence: 0.9 }) } }] };

describe('F1: thinking is off in BOTH places (request and server argv)', () => {
  it('the request asks the chat template for no thinking', async () => {
    let body;
    const fetch = async (_u, o) => { body = JSON.parse(o.body); return { ok: true, json: async () => okBody }; };
    await createLocalModelClient({ baseUrl: 'http://127.0.0.1:8099', fetch }).detect('EXAMPLE CAFE #12\nTOTAL $1.00');
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    // the rest of the request is unchanged
    expect(body.temperature).toBe(0);
    expect(body.response_format.type).toBe('json_schema');
  });
  it('the server is started with reasoning off', () => {
    const argv = llamaServerArgv({ binary: '/opt/homebrew/bin/llama-server', modelPath: '/models/m.gguf', port: 8099, sandboxProfile: '(version 1)' });
    expect(argv[argv.indexOf('--reasoning') + 1]).toBe('off');
    expect(argv.indexOf('--reasoning')).toBeGreaterThan(argv.indexOf('--model')); // a server flag, not a sandbox-exec one
    expect(argv).toContain('--no-webui');
  });
});

async function runWith(ocrText, modelTexts, docClass = 'receipt') {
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
    verify: async () => ({ ok: true, residual: [] }),
  });
  return pipe(Buffer.from('synthetic'), { kind: 'image' });
}
const HEAD = 'SAMPLE GROCERY #1234\n12 Market Ave, Salem, MA 01970\nTOTAL $5.00\n';

describe('F2: an l/I/1-confused street suffix after a person label is masked (rules) and held (verifier)', () => {
  it.each([
    ['Ln read as 1n', 'Ship to: Taylor Example, 5214 Testing 1n Apt 10, Greenville, SC 29601', '5214 Testing'],
    ['Ln read as |n', 'Ship to: Taylor Example, 5214 Testing |n, Greenville, SC 29601', '5214 Testing'],
    ['Ln read as IN', 'SHIP TO: TAYLOR EXAMPLE, 5214 TESTING IN APT 10, GREENVILLE, SC 29601', '5214 TESTING'],
    ['Lane read as Iane', 'Bill to: Taylor Example\n88 Sample Iane\nGreenville, SC 29601', '88 Sample'],
    ['Blvd read as BIvd', 'Deliver to: Taylor Example\n12 Example BIvd Unit 4\nGreenville, SC 29601', '12 Example'],
    ['Blvd read as B1vd', 'Ship to: Taylor Example\n12 Example B1vd\nGreenville, SC 29601', '12 Example'],
    ['Pl read as P1', 'Sold to: Taylor Example\n301 Testing P1, Greenville, SC 29601', '301 Testing'],
    ['Trl read as TrI', 'Ship to: Taylor Example\n77 Ridge TrI\nGreenville, SC 29601', '77 Ridge'],
  ])('%s', (_n, line, street) => {
    expect(maskText(line).text).not.toContain(street);
    expect(verifyRedactedText(`${HEAD}${line}\nThank you`).ok).toBe(false);
  });
  it('the clean suffix still masks exactly as before', () => {
    expect(maskText('Ship to: Taylor Example, 5214 Testing Ln Apt 10, Greenville, SC 29601').text).not.toContain('5214 Testing');
  });
  // over-masking guards: a confused suffix is only a suffix after a person label, and only where a street ends
  it.each([
    'Order 12 Items In Stock',
    'Visit us at 5214 Testing In Apt 10',
    'Pickup: 2 Bags In, 1 Out',
    'Ship to: Taylor Example\nYour 3 items in the box',
    'Ship to: Taylor Example\nArrives in 2 days, 3 Boxes In Transit',
  ])('no person street, nothing masked: %s', (line) => {
    expect(maskText(line).text).toBe(line);
  });
  it('a receipt line with a lone "In" and no person label is not a residual', () => {
    expect(hasPersonStreetLine(`${HEAD}Checked 2 Bags In\nThank you`)).toBe(false);
  });
});

describe('F3: a brand glued to an already-masked card is a masked form; a brand on a real number is not', () => {
  it.each(['DISCOVER ************6011', 'MC ****5454', 'Visa XXXX-XXXX-XXXX-4242'])('%s keeps its last 4', async (masked) => {
    const r = await runWith(`${HEAD}${masked}\nThank you`, [['card', masked]]);
    expect(r.ok).toBe(true);
    expect(r.text).toContain(masked);
  });
  it.each(['VISA4111111111111111', 'AMEX 378282246310005', 'VISA ****1111 4111111111111111'])('%s is still masked', async (v) => {
    const r = await runWith(`${HEAD}${v}\nThank you`, [['card', v]]);
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain('411111111111');
    expect(r.text).not.toContain('8282246310');
  });
});

describe('F4: a bare last 4 is not a card, but the groups of a full card still are', () => {
  // lib#143 T2 r3 (Paul, 2026-12-14): FLIPPED in part — a last 4 is kept only after an explicit cue ('ending in', 'last 4',
  // a mask run, 'x1234'); with no cue ('Charged to 5100') it is masked.
  // lib#143 extra review @ 52e453b (Paul, fail closed): FLIPPED — no last-4 drop (as base b2f1da0); every model card span is masked.
  it('a 4-digit card span is masked everywhere, after a cue too', async () => {
    const r = await runWith(`${HEAD}Card ending in 5100\nCharged to 5100 on file\n`, [['card', '5100']], 'order_confirmation');
    expect(r.text).not.toContain('ending in 5100');
    expect(r.text).not.toContain('Charged to 5100');
  });
  it('4-digit spans that are groups of a longer number are kept (masked)', async () => {
    const card = '4111 1111 1111 1234';
    const t = `${HEAD}Card ${card.slice(0, 9)}\n${card.slice(10)}\n`; // a card broken over two lines, no rule sees it whole
    const r = await runWith(t, [['card', '4111'], ['card', '1234']]);
    expect(r.text).not.toMatch(/4111 1111/);
    expect(r.text).not.toMatch(/1111 1234/);
  });
  it('a card span of 5+ digits is still a card', async () => {
    const r = await runWith(`${HEAD}Card 41111\n`, [['card', '41111']]);
    expect(r.text).not.toContain('41111');
  });
});

describe('F5: the header zone is three lines, and a name line breaks it', () => {
  it('a person street on line 3 under a store line and a name line is masked', async () => {
    const t = 'PLACEHOLDER CAFE #8166\nTaylor Example\n918 Elm Ln, Salem, MA 01970\nTOTAL $28.73\n';
    const r = await runWith(t, [['address', '918 Elm Ln, Salem, MA 01970']]);
    expect(r.text).not.toContain('918 Elm');
  });
  it('a street on line 4 is not in the header zone', async () => {
    const t = 'PLACEHOLDER CAFE #8166\nTel (217) 555-0105\nOrder 65-8539\n918 Market Ave, Salem, MA 01970\n';
    const r = await runWith(t, [['address', '918 Market Ave, Salem, MA 01970']]);
    expect(r.text).not.toContain('918 Market');
  });
});

describe('F6: an EIN is business evidence; OCR-misread suffixes are not; a top-line street needs a business line under it', () => {
  // lib#143 T2 r2 #2: the OCR-confused LLC/Inc forms were reverted from BOTH the post-filter and the verifier ('Driver Lic.'
  // / 'Driver Lic, CA' above a person's street escaped through them). A misread vendor line with no EIN is masked (keep %
  // only), exactly as on base b2f1da0; the bench case ('... LIC EIN 98-...') is still kept through its EIN.
  it.each(['Sample Consulting L1C', 'Sample Consulting IIC', 'Example Widgets lnc', 'Example Widgets 1nc'])('"%s" alone is not evidence: the street is masked', async (vendor) => {
    const t = `${vendor}\n307 Commerce Pkwy, Suite 340\nInvoice INV-4526\nAmount due $120.00\n`;
    const r = await runWith(t, [['address', '307 Commerce Pkwy, Suite 340']], 'invoice');
    expect(r.text).not.toContain('307 Commerce Pkwy');
    expect(hasPersonStreetLine(t)).toBe(true);
  });
  // lib#143 T2 r3 (Paul, 2026-12-14): FLIPPED — no header keep even under an EIN line; the verifier still reads it as a vendor.
  it.each(['Sample Consulting L1C EIN 98-4547351', 'Example Widgets lnc  EIN 98-4547351'])('"%s": the model-reported vendor street is masked', async (vendor) => {
    const t = `${vendor}\n307 Commerce Pkwy, Suite 340\nInvoice INV-4526\nAmount due $120.00\n`;
    const r = await runWith(t, [['address', '307 Commerce Pkwy, Suite 340']], 'invoice');
    expect(r.text).not.toContain('307 Commerce Pkwy');
    expect(hasPersonStreetLine(t)).toBe(false);
  });
  it('the verifier still holds a top-line street over a vendor line (no first-line exemption, lib#143 T2 r1)', () => {
    expect(hasPersonStreetLine('670 Commerce Pkwy, Suite 190\nSample Consulting LLC EIN 98-2072676\nInvoice INV-7803\n')).toBe(true);
  });
  it.each([
    ['a top-line street over a name line', '670 Elm St\nTaylor Example\nInvoice INV-7803\n'],
    ['a top-line street over a plain line', '670 Elm St\nInvoice INV-7803\nAmount due $120.00\n'],
    ['a top-line street with a person label under it', '670 Elm St\nShip to: Sample Consulting LLC\n'],
    ['a top-line street over its unit line ("11C" is not "LLC")', '670 Elm St\nApt 11C\nInvoice INV-7803\n'],
    ['a top-line street over a store number / phone line', '670 Elm St\n#12 Tel 555-0100\nInvoice INV-7803\n'],
  ])('%s is still masked and held', async (_n, t) => {
    const r = await runWith(t, [['address', '670 Elm St']], 'invoice');
    expect(r.text).not.toContain('670 Elm');
    expect(hasPersonStreetLine(t)).toBe(true);
  });
});
