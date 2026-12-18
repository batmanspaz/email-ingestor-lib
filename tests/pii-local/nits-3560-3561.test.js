// #3560 + #3561 — NIT batch from lib#119 r3 (local-ocr health) and lib#124 r2 (L4b). RED first. SYNTHETIC only.
//   #3560a  a failure that came from the sidecar / a claim always counts: its ordering against the state is untrusted,
//           so a state success never clears it (reader and writer fold alike)
//   #3560b  a pending (sidecar) 'ok' clears nothing and is not a success unless its `at` is <= now
//   #3561a  extractFromRedactedText: parseable-but-empty JSON ({} / {error}) is a failed extraction, never ok:true
//   #3561b  a seam diverted to enforce with no cloudText says so (detail cloud_text_missing) and logs it
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { runLocalOcr, localOcrHealth, resetLocalOcrStats } from '../../local-ocr.js';
import { ROOT, load } from './support/load.mjs';

const mockCreate = vi.fn();
vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    constructor() { this.messages = { create: mockCreate, stream: (...a) => ({ finalMessage: () => mockCreate(...a) }) }; }
  }
  return { default: MockAnthropic };
});

const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts/extraction-result.v1.schema.json'), 'utf8'));
const validate = new Ajv2020({ strict: false, allErrors: true }).compile(schema);
const why = () => JSON.stringify(validate.errors);

const exe = process.execPath;
const timeout = () => vi.fn(async () => { const e = new Error('t'); e.code = 'ETIMEDOUT'; throw e; });
const deps = (stateFile, execFile) => ({ execFile, cliPath: exe, osBuild: async () => 'b', stateFile });
const health = (o = {}) => localOcrHealth({ osBuild: 'b', benchmarkOsBuild: 'b', cliPath: exe, ...o });
const iso = (ms) => new Date(ms).toISOString();
const writeState = (f, o) => fs.writeFileSync(f, JSON.stringify({ lastSuccessAt: null, lastAttemptAt: null, lastFailure: null, consecutiveFailures: 0, consecutiveContentFailures: 0, ...o }));
const line = (ev) => `${JSON.stringify(ev)}\n`;
const readFile = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nits-3560-')); dirs.push(d); return path.join(d, 'state.json'); };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('#3560a sidecar/claim failures always count', () => {
  it('reader: trusted state success later than a sidecar failure -> still counted, stale', () => {
    const stateFile = tmp();
    const now = Date.now();
    writeState(stateFile, { lastSuccessAt: iso(now - 1000), lastAttemptAt: iso(now - 1000) });
    fs.writeFileSync(`${stateFile}.fail`, line({ t: 'held', cause: 'timeout', at: iso(now - 5000) }));
    resetLocalOcrStats();
    const h = health({ stateFile, now });
    expect(h.consecutive_failures).toBe(1);
    expect(h.status).toBe('stale');
    expect(h.checks.map((c) => c.id)).toContain('state_persist_failed');
  });
  it('reader: a claim-sourced failure the same way', () => {
    const stateFile = tmp();
    const now = Date.now();
    writeState(stateFile, { lastSuccessAt: iso(now - 1000), lastAttemptAt: iso(now - 1000) });
    fs.writeFileSync(`${stateFile}.fail.999999.abc.claim`, line({ t: 'held', cause: 'timeout', at: iso(now - 5000) }));
    resetLocalOcrStats();
    expect(health({ stateFile, now }).consecutive_failures).toBe(1);
  });
  it('writer fold: the sidecar failure is folded in counted, then this run\'s own failure on top', async () => {
    const stateFile = tmp();
    const now = Date.now();
    writeState(stateFile, { lastSuccessAt: iso(now - 1000), lastAttemptAt: iso(now - 1000) });
    fs.writeFileSync(`${stateFile}.fail`, line({ t: 'held', cause: 'timeout', at: iso(now - 5000) }));
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, timeout()) });
    expect(readFile(stateFile).consecutiveFailures).toBe(2);
  });
  it('a failure from the state itself (not pending) keeps today\'s rule: no change for the in-process path', () => {
    // control: with no sidecar, a trusted success and no failures is ok
    const stateFile = tmp();
    const now = Date.now();
    writeState(stateFile, { lastSuccessAt: iso(now - 1000), lastAttemptAt: iso(now - 1000) });
    resetLocalOcrStats();
    expect(health({ stateFile, now }).status).toBe('ok');
  });
});

describe('#3560b a pending ok must not be ahead of now', () => {
  it('reader: sidecar ok 60 s in the future does not clear a counted failure nor become the last success', () => {
    const stateFile = tmp();
    const now = Date.now();
    writeState(stateFile, { lastSuccessAt: iso(now - 20_000), lastAttemptAt: iso(now - 10_000), lastFailure: 'timeout', consecutiveFailures: 1 });
    fs.writeFileSync(`${stateFile}.fail`, line({ t: 'ok', at: iso(now + 60_000) }));
    resetLocalOcrStats();
    const h = health({ stateFile, now });
    expect(h.consecutive_failures).toBe(1);
    expect(h.status).toBe('stale');
    expect(h.last_success_at).toBe(iso(now - 20_000));
  });
  it('reader: a sidecar ok at or before now still clears (control)', () => {
    const stateFile = tmp();
    const now = Date.now();
    writeState(stateFile, { lastSuccessAt: iso(now - 20_000), lastAttemptAt: iso(now - 10_000), lastFailure: 'timeout', consecutiveFailures: 1 });
    fs.writeFileSync(`${stateFile}.fail`, line({ t: 'ok', at: iso(now - 1000) }));
    resetLocalOcrStats();
    const h = health({ stateFile, now });
    expect(h.consecutive_failures).toBe(0);
    expect(h.last_success_at).toBe(iso(now - 1000));
  });
});

// ── #3561 ───────────────────────────────────────────────────────────────────────────────────────────
const quiet = { info() {}, warn() {}, error() {} };
const tracker = () => ({ isCapReached: vi.fn(() => false), record: vi.fn(() => 0.0007) });
const reply = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { input_tokens: 40, output_tokens: 5 }, stop_reason: 'end_turn' });
const CLEAN = 'EXAMPLE HARDWARE #12\nOrder 4471\nCard XXXX-XXXX-XXXX-4242\nTotal 30.91';
beforeEach(() => { mockCreate.mockReset(); });

describe('#3561a extractFromRedactedText: parseable but empty JSON is a failure', () => {
  it.each([
    ['{}', {}],
    ['{error}', { error: 'cannot process' }],
    ['{error} beside fields', { error: 'cannot process', document_type: 'receipt' }],
    ['only nulls', { raw_text: null, document_type: null, vendor: null, line_items: [] }],
    // r1 NIT: the template-shaped empty reply (false flags, currency default, blanks, empty objects) is empty too
    ['template-shaped empty', { raw_text: null, document_type: null, vendor: null, amount: null, is_receipt: false, is_medical: false, requires_response: false, currency: 'USD', signals: [], line_items: [{}], sender_name: '   ', meta: {} }],
    // #3967: urgency is a template default (like currency), not an extraction
    ['template-shaped empty with urgency low', { raw_text: null, document_type: null, vendor: null, is_receipt: false, currency: 'USD', urgency: 'low', signals: [] }],
    // #3967: past the depth cap an empty nest fails closed (no value), not open
    ['deep empty nest', { raw_text: null, meta: { a: { b: { c: { d: { e: { f: {} } } } } } } }],
  ])('%s -> schema-valid api_error empty_response, cost recorded', async (_n, obj) => {
    mockCreate.mockResolvedValue(reply(obj));
    const { extractFromRedactedText } = await load('ocr.js');
    const t = tracker();
    const r = await extractFromRedactedText({ text: CLEAN, docClass: 'receipt' }, { costTracker: t, log: quiet });
    expect(validate(r), why()).toBe(true);
    expect(r).toEqual({ ok: false, failureReason: 'api_error', detail: 'empty_response' });
    expect(t.record).toHaveBeenCalledTimes(1);
  });
  it('an empty error key is not an error (r1 NIT): fields present -> success', async () => {
    mockCreate.mockResolvedValue(reply({ error: '', document_type: 'receipt', vendor: 'Example Hardware', amount: 30.91 }));
    const { extractFromRedactedText } = await load('ocr.js');
    const r = await extractFromRedactedText({ text: CLEAN, docClass: 'receipt' }, { costTracker: tracker(), log: quiet });
    expect(r.ok).toBe(true);
  });
  it('a classification alone (document_type) is still a success (control)', async () => {
    mockCreate.mockResolvedValue(reply({ raw_text: null, document_type: 'other' }));
    const { extractFromRedactedText } = await load('ocr.js');
    const r = await extractFromRedactedText({ text: CLEAN, docClass: 'receipt' }, { costTracker: tracker(), log: quiet });
    expect(r.ok).toBe(true);
  });
});

describe('#3561b a diverted seam with no cloudText', () => {
  const local = vi.fn(async () => ({
    ok: true, text: 'EXAMPLE TEXT [REDACTED-ADDRESS]', docClass: 'receipt', confidence: 0.97, verified: true,
    counts: { ssn: 0, bank: 0, card: 0, dob: 0, pin: 0, id: 0, passport: 0, address: 1, medical: 0 }, engine: 'vision', pages: [{ page: 1 }],
  }));
  it.each([['enforce', {}], ['shadow, guard active per call', { piiMode: 'enforce' }]])('%s: cloud_text_failed with detail cloud_text_missing, logged once', async (_n, opts) => {
    const { ocrLocalFirst } = await load('ocr-local-first.js');
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const mode = opts.piiMode ? 'shadow' : 'enforce';
    const s = ocrLocalFirst({ ocrImagePdf: vi.fn(), ocrImage: vi.fn(), localPipeline: local, env: { PII_LOCAL_OCR: mode }, log });
    const r = await s.ocrImagePdf(Buffer.from('%PDF synthetic'), 'x.pdf', opts);
    expect(validate(r), why()).toBe(true);
    expect(r).toMatchObject({ ok: false, failureReason: 'cloud_text_failed', detail: 'cloud_text_missing', route: 'cloud_text' });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/REDACTED|EXAMPLE TEXT|x\.pdf/);
  });
  it('a cloudText that throws keeps cloud_text_failed, with a distinct detail', async () => {
    const { ocrLocalFirst } = await load('ocr-local-first.js');
    const s = ocrLocalFirst({ ocrImagePdf: vi.fn(), ocrImage: vi.fn(), localPipeline: local, cloudText: vi.fn(async () => { throw new Error('down'); }), env: { PII_LOCAL_OCR: 'enforce' } });
    const r = await s.ocrImagePdf(Buffer.from('%PDF synthetic'), 'x.pdf', {});
    expect(validate(r), why()).toBe(true);
    expect(r).toMatchObject({ failureReason: 'cloud_text_failed', detail: 'cloud_text_error' });
  });
});
