// #2945 L3e — failing shapes found by the harder-set re-benchmark (2026-12-14), pinned RED (like L2 did), now GREEN
// (fix branch fix/2945-l3e-f1-f6; the stricter half of each fix is in l3e-fixes.test.js).
// SYNTHETIC values only. Report: ~/claude/shared/orchestrator/day-2026-12-14/2945-L3e-BENCHMARK.md.
import { describe, it, expect } from 'vitest';
import { createLocalModelClient, llamaServerArgv } from '../../pii-local-model.js';

const okBody = { choices: [{ message: { content: JSON.stringify({ spans: [], doc_class: 'receipt', confidence: 0.9 }) } }] };

describe('L3e-F1: the 14B spends the page budget thinking (every page HELD local_model_timeout)', () => {
  // Measured on pc-server 2026-12-14 (llama.cpp 1.1.0, Qwen3-14B Q4_K_M, the lib's own manager + client, port 8099):
  // one short synthetic receipt took 18.7-20.3 s (~500 completion tokens, ~1,800 chars of reasoning_content) against
  // PIPELINE_LIMITS.pageMs = 15 s, so 16/16 smoke pages were held local_model_timeout. With thinking off: 1.8-3.7 s,
  // 48 completion tokens. llama-server 1.1.0 defaults to the jinja template with reasoning on; Qwen3 then thinks before
  // the grammar-constrained JSON. Fix: ask for no thinking, in the request (chat_template_kwargs.enable_thinking:false)
  // and/or the server argv (--reasoning off / --reasoning-budget 0).
  it('the local model is asked to answer without thinking', async () => {
    let body;
    const fetch = async (_u, o) => { body = JSON.parse(o.body); return { ok: true, json: async () => okBody }; };
    const r = await createLocalModelClient({ baseUrl: 'http://127.0.0.1:8099', fetch }).detect('EXAMPLE CAFE #12\nTOTAL $1.00');
    expect(r.ok).toBe(true);
    const argv = llamaServerArgv({ binary: '/opt/homebrew/bin/llama-server', modelPath: '/models/m.gguf', port: 8099, sandboxProfile: '(version 1)' });
    const after = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
    const off = body?.chat_template_kwargs?.enable_thinking === false || after('--reasoning') === 'off' || after('-rea') === 'off'
      || after('--reasoning-budget') === '0';
    expect(off).toBe(true);
  });
});

// ── shapes the full harder-set run found (diagnostic run, LLAMA_ARG_REASONING=off; F1 aside, the real lib modules) ──
import { createLocalPipeline } from '../../ocr-local-first.js';
import { maskText } from '../../pii-rules.js';
import { verifyRedactedText } from '../../pii-local-verify.js';

/** The real pipeline with a fixed OCR text and a fake model that reports `modelTexts` (located the way the real client
 * does: every exact occurrence), a verifier that passes: isolates the post-filter + mask under test. */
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

describe('L3e-F2 (ESCAPE): an OCR-misread street suffix ("Ln" read as "In") on a Ship to line', () => {
  // l3e-receipt-011 (skew): "Ship to: Taylor Example, 5214 Testing In Apt 10, Greenville, SC 29601" left the rules, the
  // model and the verifier's D10 check untouched and was routed cloud_text. The same line with "Ln" is masked and held.
  const line = 'Ship to: Taylor Example, 5214 Testing In Apt 10, Greenville, SC 29601';
  it('the verifier (D10) holds a person street line whose suffix OCR misread', () => {
    expect(verifyRedactedText(`${HEAD}${line}\nThank you`).ok).toBe(false);
  });
  it('the rules mask the street part after a person label even with a misread suffix', () => {
    expect(maskText(line).text).not.toMatch(/5214 Testing/);
  });
});

describe('L3e-F3 (keep list): a model card span on an already-masked card glued to its brand wipes the last 4', () => {
  // Vision drops the space between brand and stars ('VISA************1881'); the model reports the whole token as a
  // card, the post-filter's masked-form check only accepts a value that STARTS with a mask character, so the span is
  // kept and masked XXXX-XXXX-XXXX-XXXX: the last 4 the ledger matches on is gone.
  it.each(['VISA************1881', 'VISAXXXXXXXXXXXX1111', 'AMEX ************0005', 'MASTERCARD XXXX XXXX XXXX 4444',
    'AMEX •••• 0005', 'VISA*****  *******1111', 'AMEXXXXX-XXXX-XXXX-0005'])('%s keeps its last 4', async (masked) => {
    const r = await runWith(`${HEAD}${masked}\nThank you`, [['card', masked]]);
    expect(r.ok).toBe(true);
    expect(r.text).toContain(masked.slice(-4));
  });
});

describe('L3e-F4 (keep list): a bare last 4 reported as a card is masked everywhere', () => {
  // l3e-order_confirmation-007: the model reported "5100" (from "MASTERCARD ending in 5100") as a card; the client masks
  // every occurrence, the mask has no last 4, and the "ending in" value the ledger needs is gone.
  // lib#143 extra review @ 52e453b (Paul, fail closed): FLIPPED — no last-4 drop (as base b2f1da0); every model card span is masked.
  it('a card span of four digits or fewer is masked like any card span', async () => {
    const r = await runWith(`${HEAD}Payment method: MASTERCARD ending in 5100\n`, [['card', '5100']], 'order_confirmation');
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain('ending in 5100');
  });
});

describe('L3e-F5 (keep list): the merchant street pushed to the third line is masked as a private address', () => {
  // l3e-receipt-052 (skew): Vision ordered "Tel (217) 555-0105" before the store's street, so the street sits on the
  // third non-empty line; the post-filter's header zone is the first two lines (the verifier's is three).
  // lib#143 T2 r3 (Paul, 2026-12-14): FLIPPED — no header keep; every r1-r3 keep rule leaked a person's street.
  it('a business street under a store header and its phone line is masked (keep-list loss accepted)', async () => {
    const t = 'PLACEHOLDER CAFE #8166\nTel (217) 555-0105\n918 Market Ave, Salem, MA 01970\nOrder 65-8539\nTOTAL $28.73\n';
    const r = await runWith(t, [['address', '918 Market Ave, Salem, MA 01970']]);
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain('918 Market Ave');
  });
});

describe('L3e-F6 (keep list): the vendor street is masked when OCR misreads the business suffix or reorders the header', () => {
  // l3e-invoice-096 (jpeg150): "Sample Consulting LIC" ("LLC" misread) above "307 Commerce Pkwy, Suite 340": no business
  // evidence, so the model's address span on the vendor's own street was kept and masked. l3e-invoice-051 (skew): the
  // street was read ABOVE the vendor line.
  // lib#143 T2 r3 (Paul, 2026-12-14): FLIPPED — no header keep, so the vendor street is masked (keep-list loss accepted).
  it('a vendor street under "... Consulting LIC  EIN 98-..." is masked', async () => {
    const t = 'Sample Consulting LIC EIN 98-4547351\n307 Commerce Pkwy, Suite 340\nInvoice INV-4526  Date 2026-08-25\nAmount due $120.00\n';
    const r = await runWith(t, [['address', '307 Commerce Pkwy, Suite 340']], 'invoice');
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain('307 Commerce Pkwy');
  });
  // Case 2 (street read ABOVE the vendor line) is NOT exempted: Tier 2 r1 of lib#143 reproduced escapes through every
  // first-line exemption tried (generic business words, right-column vendors, 'Lic'). Over-masking a vendor street
  // only costs keep %; the street stays masked, as on base (Paul's design call, coordinator 2026-12-14).
  it('a vendor street read above its vendor line stays masked (no first-line exemption)', async () => {
    const t = '670 Commerce Pkwy, Suite 190\nSample Consulting LLC EIN 98-2072676\nInvoice INV-7803\nAmount due $120.00\n';
    const r = await runWith(t, [['address', '670 Commerce Pkwy, Suite 190']], 'invoice');
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain('670 Commerce Pkwy');
  });
});
