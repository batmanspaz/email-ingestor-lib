// #2945 L1 (was RED; green since L3b, renamed out of *.red in L4a) — R7 the L3 verifier is INDEPENDENT of the detector (plan §3 L3, §6, 10-15 rule "the verifier must
// never share the detector's logic").
// Module: pii-local-verify.js (lib root). Export:
//   verifyLocal({buffer, redactedText, kind, deps:{tesseract}}) -> Promise<{ok:boolean, residual:{kind,surface}[]}>
//     - its OWN regex set (must not import pii-redact.js or ocr-local-first.js), OCR-confusion folding (O->0, l->1,
//       S->5, B->8, Z->2) before matching, Luhn for cards, label windows for account/routing/medical ids;
//     - a DIFFERENT OCR engine: deps.tesseract(buffer) re-reads the ORIGINAL; any private value it finds there must
//       not appear (digit-folded) in redactedText  -> residual surface 'cross_ocr';
//     - anything left in redactedText itself       -> residual surface 'redacted_text';
//     - tesseract missing/throwing                  -> ok:false, residual surface 'verifier_unavailable' (fail closed);
//     - and NOT over-broad: the ideal redaction of every synthetic document verifies clean (keep-list survives).
// SYNTHETIC only. Expected now: every test fails with "Cannot find module .../pii-local-verify.js" (or ENOENT).
import { describe, it, expect, vi } from 'vitest';
import { load, source } from './support/load.mjs';
import { generateCorpus, generateDoc, idealRedaction } from './support/synthetic-docs.mjs';

const mod = () => load('pii-local-verify.js');
const pipe = () => load('ocr-local-first.js');
const buf = Buffer.from('%PDF-1.4 synthetic-2945');
const tess = (text) => vi.fn(async () => text);
const corpus = generateCorpus({ perClass: 8, seed: 9 });

describe('R7.1 independence (static)', () => {
  it('does not import the detector, the pipeline or the primary OCR engine', () => {
    const src = source('pii-local-verify.js');
    expect(src).not.toMatch(/pii-redact(\.js)?['"]/);
    expect(src).not.toMatch(/ocr-local-first(\.js)?['"]/);
    expect(src).not.toMatch(/local-ocr(\.js)?['"]/);
  });
  it('defaults to tesseract, not Vision, for its re-read', () => {
    const src = source('pii-local-verify.js');
    expect(src).toMatch(/tesseract/);
    expect(src).not.toMatch(/vision-ocr|VNRecognize/);
  });
});

describe('R7.2 clean in, clean out (not over-broad)', () => {
  it('the ideal redaction of every synthetic document verifies ok, with tesseract reading the original', async () => {
    const { verifyLocal } = await mod();
    for (const d of corpus) {
      const r = await verifyLocal({ buffer: buf, redactedText: idealRedaction(d), kind: 'pdf', deps: { tesseract: tess(d.text) } });
      expect(r, `${d.id} ${JSON.stringify(r.residual)}`).toEqual({ ok: true, residual: [] });
    }
  });
});

describe('R7.3 residuals in the redacted text itself', () => {
  const leaks = [
    ['ssn', 'Taxpayer SSN 987-65-4321'],
    ['ssn (OCR-confused digits)', 'Taxpayer SSN 9B7-6S-432l'],
    ['card (Luhn)', 'VISA 4111 1111 1111 1111'],
    ['card (unseparated)', 'paid 5555555555554444'],
    // L2 finding: OCR turned a WHOLE 4-digit group into letters; folding only tokens that already contain a digit misses it.
    ['card (an all-letter OCR group: SSSS = 5555)', 'Card SSSS 5555 5555 4444'],
    ['bank account (labelled)', 'Account number 000237461130'],
    ['routing (labelled)', 'Routing number 035960173'],
    ['medical id (labelled)', 'Member ID XQZ549516706'],
    ['MBI (format)', 'ref 6UE9-YD8-XY81'],
    ['dob (labelled)', 'DOB 07/08/1973'],
  ];
  for (const [name, text] of leaks) {
    it(`flags ${name}`, async () => {
      const { verifyLocal } = await mod();
      const r = await verifyLocal({ buffer: buf, redactedText: `EXAMPLE HARDWARE\n${text}\nTOTAL $1.00`, kind: 'pdf', deps: { tesseract: tess('') } });
      expect(r.ok).toBe(false);
      expect(r.residual.some((x) => x.surface === 'redacted_text')).toBe(true);
    });
  }
  it('a residual never carries the value (kind + surface only)', async () => {
    const { verifyLocal } = await mod();
    const r = await verifyLocal({ buffer: buf, redactedText: 'SSN 987-65-4321', kind: 'pdf', deps: { tesseract: tess('') } });
    expect(JSON.stringify(r)).not.toMatch(/987|4321/);
    for (const x of r.residual) expect(Object.keys(x).sort()).toEqual(['kind', 'surface']);
  });
});

describe('R7.4 cross-OCR: tesseract catches what Vision misread', () => {
  it('Vision garbled the SSN so the rules missed it; tesseract reads it cleanly from the original -> residual cross_ocr', async () => {
    const { verifyLocal } = await mod();
    // What the primary OCR produced, and the pipeline left alone because it did not look like an SSN:
    const redactedText = 'Form 1040 Taxpayer: Pat Example  SSN 9B7-6S-4E21';
    const r = await verifyLocal({ buffer: buf, redactedText, kind: 'pdf', deps: { tesseract: tess('Form 1040 Taxpayer: Pat Example  SSN 987-65-4321') } });
    expect(r.ok).toBe(false);
    expect(r.residual).toContainEqual({ kind: 'ssn', surface: 'cross_ocr' });
  });
  it('an SSN label in the tesseract reading with no mask near the label in the redacted text -> residual', async () => {
    const { verifyLocal } = await mod();
    const r = await verifyLocal({ buffer: buf, redactedText: 'Taxpayer: Pat Example  SSN', kind: 'pdf', deps: { tesseract: tess('Taxpayer: Pat Example  SSN 987-65-4321') } });
    expect(r.ok).toBe(false);
  });
  it('tesseract missing or throwing -> ok:false surface verifier_unavailable (fail closed, never "clean")', async () => {
    const { verifyLocal } = await mod();
    const r = await verifyLocal({ buffer: buf, redactedText: 'EXAMPLE CAFE TOTAL $4.25', kind: 'pdf', deps: { tesseract: vi.fn(async () => { throw new Error('ENOENT'); }) } });
    expect(r.ok).toBe(false);
    expect(r.residual).toContainEqual({ kind: 'unknown', surface: 'verifier_unavailable' });
  });
});

describe('R7.5 end to end: detector and model BOTH miss -> held, never clean', () => {
  it('rules that find nothing + a model that finds nothing -> every document with a private value is HELD verify_residual', async () => {
    const { createLocalPipeline } = await pipe();
    const { verifyLocal } = await mod();
    for (const d of corpus.filter((x) => x.spans.length > 0)) {
      const run = createLocalPipeline({
        localOcr: vi.fn(async () => ({ ok: true, text: d.text, pages: [{ page: 1 }], engine: 'vision', osBuild: '25G83' })),
        rules: () => ({ text: d.text, findings: [], counts: {} }), // deps.detect = () => [] in 10-15 terms
        model: { detect: vi.fn(async () => ({ ok: true, spans: [], docClass: d.docClass, confidence: 0.99 })) },
        verify: (a) => verifyLocal({ ...a, deps: { tesseract: tess(d.text) } }),
      });
      const r = await run(buf, { kind: 'pdf' });
      expect(r, d.id).toMatchObject({ ok: false, held: true, reason: 'verify_residual' });
    }
  });
  it('seeded value both layers miss (an OCR-garbled SSN) is caught on a receipt that otherwise looks clean', async () => {
    const { createLocalPipeline } = await pipe();
    const { verifyLocal } = await mod();
    const d = generateDoc('receipt', 40);
    const garbled = `${idealRedaction(d)}\nCustomer SSN 9B7-6S-4321`;
    const run = createLocalPipeline({
      localOcr: vi.fn(async () => ({ ok: true, text: garbled, pages: [{ page: 1 }], engine: 'vision', osBuild: '25G83' })),
      rules: (t) => ({ text: t, findings: [], counts: {} }),
      model: { detect: vi.fn(async () => ({ ok: true, spans: [], docClass: 'receipt', confidence: 0.99 })) },
      verify: (a) => verifyLocal({ ...a, deps: { tesseract: tess(`${d.text}\nCustomer SSN 987-65-4321`) } }),
    });
    expect(await run(buf, { kind: 'pdf' })).toMatchObject({ ok: false, held: true, reason: 'verify_residual' });
  });
});
