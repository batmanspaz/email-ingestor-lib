// #2945 L4b items 1+2 (RED first at 4117ac3, now GREEN) (plan ~/claude/shared/plans/2026-12-02-2945-L4-wiring-PLAN.md §3 L4b; canonical plan §3 Hook 1).
//
// 1. Guard: under enforce (env PII_LOCAL_OCR resolves to enforce, or opts.piiMode === 'enforce'), ocrImagePdf/ocrImage
//    throw E_PII_NOT_CLEARED; nothing unlocks them (Tier 2 r1 removed the clearance token: it could only ever mean
//    pixels leaving under enforce). A shadow seam whose call has the guard active takes the enforce path instead. With
//    the mode off or unset, the SDK request is byte-identical to today's (pinned sha256 of the SDK call args, computed
//    on 73d5dc9 before any change).
// 2. extractFromRedactedText({text, docClass}, {costTracker, log}): Haiku TEXT-only through the models.js alias. It runs
//    the lib verifier on `text` first and throws on any residual; its SDK payload carries no buffer, base64, filename
//    or path. Same extraction-result v1 shape; a reply with no parseable JSON is failure api_error 'unparseable_response'.
// Synthetic values only. No network: the SDK is mocked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { ROOT, load } from './support/load.mjs';

const mockCreate = vi.fn();
vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    constructor() {
      this.messages = { create: mockCreate, stream: (...args) => ({ finalMessage: () => mockCreate(...args) }) };
    }
  }
  return { default: MockAnthropic };
});

const ocr = () => load('ocr.js');
const seam = () => load('ocr-local-first.js');
const models = () => load('models.js');
const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts/extraction-result.v1.schema.json'), 'utf8'));
const validate = new Ajv2020({ strict: false, allErrors: true }).compile(schema);

const quiet = { info() {}, warn() {}, error() {} };
const tracker = (cap = false) => ({ isCapReached: vi.fn(() => cap), record: vi.fn(() => 0.0007) });
const reply = (obj, stop_reason = 'end_turn') => ({
  content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { input_tokens: 40, output_tokens: 20 }, stop_reason,
});
const RECEIPT_JSON = { raw_text: null, document_type: 'receipt', is_receipt: true, vendor: 'Example Hardware', amount: 30.91, currency: 'USD', date: '2026-11-03', line_items: [] };
const PDF = Buffer.from('%PDF-1.4 synthetic-2945-l4b');
const IMG = Buffer.from('synthetic-2945-l4b-image');
const sha = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');

let saved;
beforeEach(() => {
  saved = process.env.PII_LOCAL_OCR;
  delete process.env.PII_LOCAL_OCR;
  mockCreate.mockReset();
  mockCreate.mockResolvedValue(reply({ raw_text: 'EXAMPLE HARDWARE TOTAL 30.91', document_type: 'receipt', is_receipt: true }));
});
afterEach(() => {
  if (saved === undefined) delete process.env.PII_LOCAL_OCR; else process.env.PII_LOCAL_OCR = saved;
});

// ── 1. guard ────────────────────────────────────────────────────────────────────────────────────────
// sha256(JSON.stringify(SDK call args)) for the calls below, measured on the contract base 73d5dc9 (today's request).
const TODAY_PDF_ARGS_SHA = '58a087fc01ea6e26398085d3ad3458913eb1da9888ef40bf545d272c702ae6f0';
const TODAY_IMG_ARGS_SHA = 'c17dcd70878029a07612ee3819db29ec67e1181c2afee9d1e00f89d3510b401d';

describe('L4b.1 off / unset: the SDK request is byte-identical to today', () => {
  it.each([[undefined], ['off']])('env PII_LOCAL_OCR=%s: pdf request sha matches the 73d5dc9 pin', async (v) => {
    if (v !== undefined) process.env.PII_LOCAL_OCR = v;
    const { ocrImagePdf } = await ocr();
    const r = await ocrImagePdf(PDF, 'synthetic.pdf', { costTracker: tracker(), log: quiet });
    expect(r.ok).toBe(true);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(sha(mockCreate.mock.calls[0])).toBe(TODAY_PDF_ARGS_SHA);
  });
  it.each([[undefined], ['off']])('env PII_LOCAL_OCR=%s: image request sha matches the 73d5dc9 pin', async (v) => {
    if (v !== undefined) process.env.PII_LOCAL_OCR = v;
    const { ocrImage } = await ocr();
    const r = await ocrImage(IMG, 'synthetic.jpg', '.jpg', { costTracker: tracker(), log: quiet });
    expect(r.ok).toBe(true);
    expect(sha(mockCreate.mock.calls[0])).toBe(TODAY_IMG_ARGS_SHA);
  });
  it('off: a stray piiCleared / piiMode:"off" in opts changes nothing (no throw, same request)', async () => {
    const { ocrImagePdf } = await ocr();
    await ocrImagePdf(PDF, 'synthetic.pdf', { costTracker: tracker(), log: quiet, piiCleared: 'yes', piiMode: 'off' });
    expect(sha(mockCreate.mock.calls[0])).toBe(TODAY_PDF_ARGS_SHA);
  });
  it('shadow (env): the guard is not active, the request is today\'s', async () => {
    process.env.PII_LOCAL_OCR = 'shadow';
    const { ocrImagePdf } = await ocr();
    await ocrImagePdf(PDF, 'synthetic.pdf', { costTracker: tracker(), log: quiet });
    expect(sha(mockCreate.mock.calls[0])).toBe(TODAY_PDF_ARGS_SHA);
  });
});

describe('L4b.1 enforce: no pixels while the guard is active (no token can unlock it)', () => {
  const FORGED = [undefined, null, 'cleared', 'true', true, 1, {}, Object.freeze({ cleared: true }), JSON.parse('{"piiCleared":true}')];
  it.each(FORGED.map((t, i) => [i, t]))('env enforce, forged token #%s -> E_PII_NOT_CLEARED, zero SDK calls (pdf + image)', async (_i, token) => {
    process.env.PII_LOCAL_OCR = 'enforce';
    const { ocrImagePdf, ocrImage } = await ocr();
    await expect(ocrImagePdf(PDF, 'synthetic.pdf', { costTracker: tracker(), log: quiet, piiCleared: token })).rejects.toMatchObject({ code: 'E_PII_NOT_CLEARED' });
    await expect(ocrImage(IMG, 'synthetic.jpg', '.jpg', { costTracker: tracker(), log: quiet, piiCleared: token })).rejects.toMatchObject({ code: 'E_PII_NOT_CLEARED' });
    expect(mockCreate).not.toHaveBeenCalled();
  });
  it('opts.piiMode "enforce" with env unset -> E_PII_NOT_CLEARED', async () => {
    const { ocrImagePdf, ocrImage } = await ocr();
    await expect(ocrImagePdf(PDF, 'synthetic.pdf', { piiMode: 'enforce' })).rejects.toMatchObject({ code: 'E_PII_NOT_CLEARED' });
    await expect(ocrImage(IMG, 'synthetic.jpg', '.jpg', { piiMode: 'enforce' })).rejects.toMatchObject({ code: 'E_PII_NOT_CLEARED' });
    expect(mockCreate).not.toHaveBeenCalled();
  });
  it('an unknown env value fails closed to enforce (G1.3): "ON", "true", " shadow "', async () => {
    const { ocrImagePdf } = await ocr();
    for (const v of ['ON', 'true', ' shadow ']) {
      process.env.PII_LOCAL_OCR = v;
      await expect(ocrImagePdf(PDF, 'synthetic.pdf', {})).rejects.toMatchObject({ code: 'E_PII_NOT_CLEARED' });
    }
    expect(mockCreate).not.toHaveBeenCalled();
  });
  it('opts.piiMode "off" cannot switch an env enforce off', async () => {
    process.env.PII_LOCAL_OCR = 'enforce';
    const { ocrImagePdf } = await ocr();
    await expect(ocrImagePdf(PDF, 'synthetic.pdf', { piiMode: 'off' })).rejects.toMatchObject({ code: 'E_PII_NOT_CLEARED' });
  });
  it('the error names neither the file nor a path', async () => {
    process.env.PII_LOCAL_OCR = 'enforce';
    const { ocrImagePdf } = await ocr();
    const e = await ocrImagePdf(PDF, '/Users/someone/XXX-tax-return.pdf', {}).catch((x) => x);
    expect(e.code).toBe('E_PII_NOT_CLEARED');
    expect(String(e.message)).not.toMatch(/tax-return|\/Users/);
  });
  // Tier 2 r1 (lib#124 @ dcf8c14, FIX-FIRST x3): a shadow seam used to MINT a clearance token exactly when the guard
  // was active, so pixels left under enforce (seam env override, per-call piiMode:'enforce', token harvest). There is
  // no token any more: while the guard is active, a shadow seam takes the enforce path (local pipeline only) and the
  // injected pixel functions are never called.
  const heldLocal = () => vi.fn(async () => ({ ok: false, held: true, reason: 'vision_unavailable' }));
  it('MUST REFUSE: process enforce + a seam built with env shadow -> no pixels, the local (enforce) path runs', async () => {
    process.env.PII_LOCAL_OCR = 'enforce';
    const { ocrImagePdf: realPdf, ocrImage: realImg } = await ocr();
    const { ocrLocalFirst } = await seam();
    const spyPdf = vi.fn(realPdf);
    const spyImg = vi.fn(realImg);
    const local = heldLocal();
    const s = ocrLocalFirst({ ocrImagePdf: spyPdf, ocrImage: spyImg, localPipeline: local, env: { PII_LOCAL_OCR: 'shadow' } });
    expect(await s.ocrImagePdf(PDF, 'synthetic.pdf', { costTracker: tracker(), log: quiet })).toMatchObject({ ok: false, failureReason: 'pii_held', heldReason: 'vision_unavailable' });
    expect(await s.ocrImage(IMG, 'synthetic.jpg', '.jpg', { costTracker: tracker(), log: quiet })).toMatchObject({ ok: false, failureReason: 'pii_held' });
    expect(spyPdf).not.toHaveBeenCalled();
    expect(spyImg).not.toHaveBeenCalled();
    expect(local).toHaveBeenCalledTimes(2);
    expect(mockCreate).not.toHaveBeenCalled();
  });
  it('MUST REFUSE: process shadow + per-call opts.piiMode "enforce" through a shadow seam -> no pixels', async () => {
    process.env.PII_LOCAL_OCR = 'shadow';
    const { ocrImagePdf: realPdf, ocrImage: realImg } = await ocr();
    const { ocrLocalFirst } = await seam();
    const spyPdf = vi.fn(realPdf);
    const spyImg = vi.fn(realImg);
    const s = ocrLocalFirst({ ocrImagePdf: spyPdf, ocrImage: spyImg, localPipeline: heldLocal() });
    expect((await s.ocrImagePdf(PDF, 'synthetic.pdf', { piiMode: 'enforce' })).ok).toBe(false);
    expect((await s.ocrImage(IMG, 'synthetic.jpg', '.jpg', { piiMode: 'enforce' })).ok).toBe(false);
    expect(spyPdf).not.toHaveBeenCalled();
    expect(spyImg).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });
  it('MUST REFUSE: nothing to harvest - the injected pixel function is never handed anything while the guard is active', async () => {
    process.env.PII_LOCAL_OCR = 'enforce';
    const { ocrLocalFirst } = await seam();
    const harvest = vi.fn();
    const s = ocrLocalFirst({ ocrImagePdf: harvest, ocrImage: harvest, localPipeline: heldLocal(), env: { PII_LOCAL_OCR: 'shadow' } });
    await s.ocrImagePdf(PDF, 'synthetic.pdf', {});
    await s.ocrImage(IMG, 'synthetic.jpg', '.jpg', {});
    expect(harvest).not.toHaveBeenCalled();
  });
  it('no token mechanism exists: the seam exports no mint/consume function, and ocr.js refuses every piiCleared under enforce', async () => {
    const mod = await seam();
    expect(mod.consumePiiClearance).toBeUndefined();
    expect(Object.keys(mod).filter((k) => /clear|mint|token/i.test(k))).toEqual([]);
    const src = fs.readFileSync(path.join(ROOT, 'ocr-local-first.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'ocr.js'), 'utf8');
    expect(src).not.toMatch(/WeakSet|mintPiiClearance|consumePiiClearance/);
  });
  it('a shadow seam leaves the args untouched when the guard is not active (process env shadow)', async () => {
    process.env.PII_LOCAL_OCR = 'shadow';
    const { ocrLocalFirst } = await seam();
    const pdf = vi.fn(async () => ({ ok: true }));
    const s = ocrLocalFirst({ ocrImagePdf: pdf, ocrImage: vi.fn(), localPipeline: vi.fn(async () => ({ ok: false })), env: { PII_LOCAL_OCR: 'shadow' } });
    const opts = { startPage: 2 };
    await s.ocrImagePdf(PDF, 'synthetic.pdf', opts);
    expect(pdf.mock.calls[0][2]).toBe(opts);
  });
  it('enforce seam never sends pixels and never mints a token', async () => {
    process.env.PII_LOCAL_OCR = 'enforce';
    const { ocrLocalFirst } = await seam();
    const pdf = vi.fn();
    const img = vi.fn();
    const s = ocrLocalFirst({ ocrImagePdf: pdf, ocrImage: img, localPipeline: vi.fn(async () => ({ ok: false, held: true, reason: 'class_unknown' })), cloudText: vi.fn(), env: { PII_LOCAL_OCR: 'enforce' } });
    await s.ocrImagePdf(PDF, 'synthetic.pdf', {});
    await s.ocrImage(IMG, 'synthetic.jpg', '.jpg', {});
    expect(pdf).not.toHaveBeenCalled();
    expect(img).not.toHaveBeenCalled();
  });
});

// ── 2. extractFromRedactedText ──────────────────────────────────────────────────────────────────────
const CLEAN = 'EXAMPLE HARDWARE #12\nOrder 4471\nCard XXXX-XXXX-XXXX-4242\nShip to: [REDACTED-ADDRESS]\nTotal 30.91';

describe('L4b.2 extractFromRedactedText: Haiku text only, verifier first', () => {
  it('is exported by ocr.js', async () => {
    expect(typeof (await ocr()).extractFromRedactedText).toBe('function');
  });
  it('one SDK call, model = the haiku alias, text blocks only: no buffer, base64, document/image block, filename or path', async () => {
    mockCreate.mockResolvedValue(reply(RECEIPT_JSON));
    const { extractFromRedactedText } = await ocr();
    const { resolveModelAlias } = await models();
    await extractFromRedactedText(
      { text: CLEAN, docClass: 'receipt', filename: 'XXX-secret-name.pdf', path: '/Users/someone/drop/x.pdf', buffer: PDF },
      { costTracker: tracker(), log: quiet },
    );
    expect(mockCreate).toHaveBeenCalledTimes(1);
    const [req] = mockCreate.mock.calls[0];
    expect(req.model).toBe(resolveModelAlias('haiku'));
    const blocks = req.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }]));
    expect(blocks.every((b) => b.type === 'text')).toBe(true);
    const wire = JSON.stringify(req);
    expect(wire).not.toMatch(/base64|"document"|"image"|secret-name|\/Users\/|synthetic-2945-l4b/);
    expect(wire).toContain('XXXX-XXXX-XXXX-4242'); // the redacted text itself is what is sent
  });
  it('returns a schema-valid extraction-result v1 success whose rawText is the redacted text', async () => {
    mockCreate.mockResolvedValue(reply(RECEIPT_JSON));
    const { extractFromRedactedText } = await ocr();
    const r = await extractFromRedactedText({ text: CLEAN, docClass: 'receipt' }, { costTracker: tracker(), log: quiet });
    expect(validate(r), JSON.stringify(validate.errors)).toBe(true);
    expect(r).toMatchObject({ ok: true, rawText: CLEAN, ocrPartial: false, ocrPagesStart: 1, ocrPagesExtracted: null, ocrPagesTotal: null });
    expect(r.structured).toMatchObject({ vendor: 'Example Hardware', amount: 30.91 });
  });
  it.each([
    ['an SSN', 'EXAMPLE HARDWARE\nSSN 123-45-6789\nTotal 30.91'],
    ['a card number', 'EXAMPLE HARDWARE\nCard 4111 1111 1111 1111\nTotal 30.91'],
    ['a date of birth', 'EXAMPLE CLINIC\nDOB: 04/17/1971\nTotal 30.91'],
    ['a person street line (D10)', 'EXAMPLE HARDWARE\nOrder 4471\nShip to:\nJane Example\n42 Maple Avenue Apt 3\nTotal 30.91'],
  ])('a residual (%s) throws E_PII_RESIDUAL before any SDK call, and the error carries no value', async (_n, text) => {
    const { extractFromRedactedText } = await ocr();
    const e = await extractFromRedactedText({ text, docClass: 'receipt' }, { costTracker: tracker(), log: quiet }).catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('E_PII_RESIDUAL');
    expect(JSON.stringify({ m: e.message, ...e })).not.toMatch(/6789|1111|1971|Maple/);
    expect(mockCreate).not.toHaveBeenCalled();
  });
  it.each(['statement', 'medical', 'tax_return', 'unknown', undefined])('docClass %s is not cloud-text: throws E_PII_NOT_CLOUD_CLASS, no SDK call', async (docClass) => {
    const { extractFromRedactedText } = await ocr();
    await expect(extractFromRedactedText({ text: CLEAN, docClass }, { costTracker: tracker(), log: quiet })).rejects.toMatchObject({ code: 'E_PII_NOT_CLOUD_CLASS' });
    expect(mockCreate).not.toHaveBeenCalled();
  });
  it('empty or non-string text throws (nothing to send)', async () => {
    const { extractFromRedactedText } = await ocr();
    for (const text of ['', '   ', null, 42]) {
      await expect(extractFromRedactedText({ text, docClass: 'receipt' }, {})).rejects.toBeInstanceOf(Error);
    }
    expect(mockCreate).not.toHaveBeenCalled();
  });
  // Tier 2 r1 NIT (lib#124): the call exists only for the structured fields (rawText is the caller's own text), so a
  // reply with no parseable JSON is a failed extraction, never ok:true with nothing extracted.
  it.each([
    ['an empty reply', { content: [], usage: { input_tokens: 40, output_tokens: 0 }, stop_reason: 'end_turn' }],
    ['a refusal', { content: [{ type: 'text', text: 'I cannot help with that.' }], usage: { input_tokens: 40, output_tokens: 6 }, stop_reason: 'end_turn' }],
    ['prose, not JSON', { content: [{ type: 'text', text: 'This looks like a receipt from a hardware store.' }], usage: { input_tokens: 40, output_tokens: 9 }, stop_reason: 'end_turn' }],
    ['JSON cut at max_tokens', { content: [{ type: 'text', text: '{"document_type": "receipt", "vendor": "Exa' }], usage: { input_tokens: 40, output_tokens: 8192 }, stop_reason: 'max_tokens' }],
  ])('%s -> schema-valid failure api_error (unparseable_response), cost still recorded', async (_n, resp) => {
    mockCreate.mockResolvedValue(resp);
    const { extractFromRedactedText } = await ocr();
    const t = tracker();
    const r = await extractFromRedactedText({ text: CLEAN, docClass: 'receipt' }, { costTracker: t, log: quiet });
    expect(validate(r), JSON.stringify(validate.errors)).toBe(true);
    expect(r).toEqual({ ok: false, failureReason: 'api_error', detail: 'unparseable_response' });
    expect(t.record).toHaveBeenCalledTimes(1);
  });
  it('#4126: a thinking block before the text does not hide the answer', async () => {
    mockCreate.mockResolvedValue({
      content: [{ type: 'thinking', thinking: 'hm', signature: 's' }, { type: 'text', text: '{"document_type":"receipt","vendor":"Example Hardware"}' }],
      usage: { input_tokens: 40, output_tokens: 9 }, stop_reason: 'end_turn',
    });
    const { extractFromRedactedText } = await ocr();
    const r = await extractFromRedactedText({ text: CLEAN, docClass: 'receipt' }, { costTracker: tracker(), log: quiet });
    expect(r).toMatchObject({ ok: true, parsed: { document_type: 'receipt', vendor: 'Example Hardware' } });
  });
  it('cost cap -> failure cost_cap (schema-valid), no SDK call', async () => {
    const { extractFromRedactedText } = await ocr();
    const r = await extractFromRedactedText({ text: CLEAN, docClass: 'invoice' }, { costTracker: tracker(true), log: quiet });
    expect(r).toEqual({ ok: false, failureReason: 'cost_cap' });
    expect(mockCreate).not.toHaveBeenCalled();
  });
  it('an API error -> failure api_error (schema-valid), detail carries no path', async () => {
    mockCreate.mockRejectedValue(new Error('boom at /Users/someone/x'));
    const { extractFromRedactedText } = await ocr();
    const r = await extractFromRedactedText({ text: CLEAN, docClass: 'order_confirmation' }, { costTracker: tracker(), log: quiet });
    expect(validate(r), JSON.stringify(validate.errors)).toBe(true);
    expect(r.failureReason).toBe('api_error');
    expect(String(r.detail)).not.toMatch(/\/Users/);
  });
  it('records cost against the haiku model id', async () => {
    mockCreate.mockResolvedValue(reply(RECEIPT_JSON));
    const { extractFromRedactedText, OCR_MODEL } = await ocr();
    const t = tracker();
    await extractFromRedactedText({ text: CLEAN, docClass: 'receipt' }, { costTracker: t, log: quiet });
    expect(t.record).toHaveBeenCalledWith(expect.objectContaining({ input_tokens: 40 }), OCR_MODEL);
  });
  it('works with the guard active (it is text, not pixels: no token needed under enforce)', async () => {
    process.env.PII_LOCAL_OCR = 'enforce';
    mockCreate.mockResolvedValue(reply(RECEIPT_JSON));
    const { extractFromRedactedText } = await ocr();
    const r = await extractFromRedactedText({ text: CLEAN, docClass: 'receipt' }, { costTracker: tracker(), log: quiet });
    expect(r.ok).toBe(true);
  });
  it('the lib verifier text check is exported for it (verifyRedactedText), independent of the pipeline modules', async () => {
    const v = await load('pii-local-verify.js');
    expect(typeof v.verifyRedactedText).toBe('function');
    expect(v.verifyRedactedText(CLEAN)).toEqual({ ok: true, residual: [] });
    expect(v.verifyRedactedText('SSN 123-45-6789').ok).toBe(false);
  });
});
