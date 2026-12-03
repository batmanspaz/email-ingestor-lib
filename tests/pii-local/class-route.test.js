// #2945 L1 RED — R6 class routing + the lib local pipeline (plan §1c, §3, Paul D2/D5).
// Module: ocr-local-first.js (lib root). Exports:
//   createLocalPipeline({localOcr, rules, model, verify}) -> async (buffer, {kind:'pdf'|'image'}) => PipelineResult
//     PipelineResult ok:   {ok:true, text, docClass, confidence, verified:true, counts, engine, pages}
//     PipelineResult held: {ok:false, held:true, reason}   reason in PIPELINE_HELD_REASONS
//     This is EXACTLY the `localPipeline` shape intake#392 injects into its gate (tests/pii-local-gate-2945.spec.js).
//     Order: localOcr -> rules (pii-redact maskText) -> model on the rule-masked text -> mask model spans -> verify.
//   ocrLocalFirst({ocrImagePdf, ocrImage, localPipeline, cloudText, env}) -> {ocrImagePdf, ocrImage}
//     the producer-side seam (personal-email-ingestor Hook 2), same semantics as intake's createLocalFirstOcr.
//   routeForClass({docClass, confidence}) -> 'cloud_text'|'local_only'|'held'
//   CLOUD_TEXT_CLASSES, LOCAL_ONLY_CLASSES, PIPELINE_HELD_REASONS, MIN_CLASS_CONFIDENCE
// Class + reason vocabularies MUST equal intake's (its digest renders a closed list), so an unreachable model maps
// to local_model_timeout and an unavailable verifier maps to verify_residual (cannot prove clean = held).
// SYNTHETIC corpus only. Expected now: every test fails with "Cannot find module .../ocr-local-first.js".
import { describe, it, expect, vi } from 'vitest';
import { load } from './support/load.mjs';
import { generateCorpus, generateDoc, idealRedaction, COUNT_KEYS_2945 } from './support/synthetic-docs.mjs';

const mod = () => load('ocr-local-first.js');
const corpus = generateCorpus({ perClass: 6, seed: 6 });
const pdf = Buffer.from('%PDF-1.4 synthetic-2945');

// ── fakes driven by ground truth ────────────────────────────────────────────────────────────────────
const MODEL_KINDS = new Set(['address', 'diagnosis']); // context-dependent: the model's job; everything else is rules
function fakeRules(doc) {
  const own = doc.spans.filter((s) => !MODEL_KINDS.has(s.kind));
  return vi.fn((text) => {
    let t = text;
    for (const s of own) t = t.split(s.value).join(s.mask);
    const counts = Object.fromEntries(COUNT_KEYS_2945.map((k) => [k, own.filter((s) => s.countKey === k).length]));
    return { text: t, findings: own.map((s) => ({ kind: s.kind })), counts };
  });
}
function fakeModel(doc, over = {}) {
  const own = doc.spans.filter((s) => MODEL_KINDS.has(s.kind));
  return {
    detect: vi.fn(async (text) => {
      const spans = [];
      for (const s of own) {
        let i = text.indexOf(s.value);
        while (i >= 0) { spans.push({ kind: s.kind, start: i, end: i + s.value.length }); i = text.indexOf(s.value, i + 1); }
      }
      return { ok: true, spans, docClass: doc.docClass, confidence: 0.95, ...over };
    }),
  };
}
const fakeOcr = (doc) => vi.fn(async () => ({ ok: true, text: doc.text, pages: [{ page: 1 }], engine: 'vision', osBuild: '25G83' }));
const honestVerify = (doc) => vi.fn(async ({ redactedText }) => {
  const left = doc.spans.filter((s) => redactedText.includes(s.value));
  return { ok: left.length === 0, residual: left.map((s) => ({ kind: s.kind, surface: 'redacted_text' })) };
});
async function pipelineFor(doc, over = {}) {
  const { createLocalPipeline } = await mod();
  const d = { localOcr: fakeOcr(doc), rules: fakeRules(doc), model: fakeModel(doc), verify: honestVerify(doc), ...over };
  return { run: createLocalPipeline(d), d };
}

describe('R6.1 vocabularies match intake#392 exactly', () => {
  it('cloud-text classes are receipt, invoice, order_confirmation — nothing else', async () => {
    const { CLOUD_TEXT_CLASSES } = await mod();
    expect([...CLOUD_TEXT_CLASSES].sort()).toEqual(['invoice', 'order_confirmation', 'receipt']);
  });
  it('local-only classes are statement, medical, id_document, tax_return, legal', async () => {
    const { LOCAL_ONLY_CLASSES } = await mod();
    expect([...LOCAL_ONLY_CLASSES].sort()).toEqual(['id_document', 'legal', 'medical', 'statement', 'tax_return']);
  });
  it('held reasons are a subset of intake\'s closed digest list', async () => {
    const { PIPELINE_HELD_REASONS } = await mod();
    // + blank_document (#2945 L4b.3, Paul Q6): intake's HELD_REASONS gains it at L4d (#392 G-list amendment)
    const intake = ['blank_document', 'class_unknown', 'local_model_invalid', 'local_model_timeout', 'low_confidence', 'verify_residual', 'vision_unavailable'];
    for (const r of PIPELINE_HELD_REASONS) expect(intake).toContain(r);
  });
  it.each([
    ['receipt', 0.97, 'cloud_text'], ['invoice', 0.97, 'cloud_text'], ['order_confirmation', 0.97, 'cloud_text'],
    ['statement', 0.97, 'local_only'], ['medical', 0.97, 'local_only'], ['id_document', 0.97, 'local_only'],
    ['tax_return', 0.97, 'local_only'], ['legal', 0.97, 'local_only'],
    ['unknown', 0.97, 'held'], ['bank_statement', 0.97, 'held'], [undefined, 0.97, 'held'],
    ['receipt', 0.2, 'held'], ['receipt', Number.NaN, 'held'], ['receipt', undefined, 'held'],
  ])('routeForClass(%s, %s) -> %s', async (docClass, confidence, route) => {
    const { routeForClass } = await mod();
    expect(routeForClass({ docClass, confidence })).toBe(route);
  });
  it('MIN_CLASS_CONFIDENCE is a sane probability', async () => {
    const { MIN_CLASS_CONFIDENCE } = await mod();
    expect(MIN_CLASS_CONFIDENCE).toBeGreaterThan(0.5);
    expect(MIN_CLASS_CONFIDENCE).toBeLessThan(1);
  });
});

describe('R6.2 createLocalPipeline on the synthetic corpus', () => {
  it('every document comes out exactly as the ideal redaction, verified, with the right class', async () => {
    for (const doc of corpus) {
      const { run } = await pipelineFor(doc);
      const r = await run(pdf, { kind: 'pdf' });
      expect(r, doc.id).toMatchObject({ ok: true, verified: true, docClass: doc.docClass, engine: 'vision' });
      expect(r.text, doc.id).toBe(idealRedaction(doc));
    }
  });
  it('counts carry every 2945 key and add rules + model findings', async () => {
    const doc = generateDoc('medical', 11);
    const { run } = await pipelineFor(doc);
    const r = await run(pdf, { kind: 'pdf' });
    expect(Object.keys(r.counts).sort()).toEqual([...COUNT_KEYS_2945].sort());
    expect(r.counts.medical).toBe(doc.spans.filter((s) => s.countKey === 'medical').length);
    expect(r.counts.address).toBe(doc.spans.filter((s) => s.countKey === 'address').length);
  });
  it('the model sees the RULE-MASKED text, never the raw OCR text', async () => {
    const doc = generateDoc('tax', 2);
    const { run, d } = await pipelineFor(doc);
    await run(pdf, { kind: 'pdf' });
    const seen = d.model.detect.mock.calls[0][0];
    for (const s of doc.spans.filter((x) => !MODEL_KINDS.has(x.kind))) expect(seen).not.toContain(s.value);
  });
  it('verify always runs, on the original bytes and the final text', async () => {
    const doc = generateDoc('receipt', 5);
    const { run, d } = await pipelineFor(doc);
    const r = await run(pdf, { kind: 'pdf' });
    expect(d.verify).toHaveBeenCalledTimes(1);
    const arg = d.verify.mock.calls[0][0];
    expect(arg.buffer).toBe(pdf);
    expect(arg.redactedText).toBe(r.text);
  });
});

describe('R6.3 every local failure is HELD with an intake-known reason (fail closed)', () => {
  const doc = generateDoc('receipt', 21);
  it('local OCR failure -> held vision_unavailable, model never called', async () => {
    const { run, d } = await pipelineFor(doc, { localOcr: vi.fn(async () => ({ ok: false, held: true, reason: 'vision_unavailable' })) });
    expect(await run(pdf, { kind: 'pdf' })).toMatchObject({ ok: false, held: true, reason: 'vision_unavailable' });
    expect(d.model.detect).not.toHaveBeenCalled();
  });
  it('model timeout -> local_model_timeout; model unreachable -> local_model_timeout; invalid -> local_model_invalid', async () => {
    const cases = [
      [{ ok: false, reason: 'local_model_timeout' }, 'local_model_timeout'],
      [{ ok: false, reason: 'local_model_unavailable' }, 'local_model_timeout'],
      [{ ok: false, reason: 'local_model_invalid' }, 'local_model_invalid'],
    ];
    for (const [res, want] of cases) {
      const { run } = await pipelineFor(doc, { model: { detect: vi.fn(async () => res) } });
      expect(await run(pdf, { kind: 'pdf' }), JSON.stringify(res)).toMatchObject({ ok: false, held: true, reason: want });
    }
  });
  it('verifier finds a residual -> held verify_residual', async () => {
    const { run } = await pipelineFor(doc, { verify: vi.fn(async () => ({ ok: false, residual: [{ kind: 'card', surface: 'redacted_text' }] })) });
    expect(await run(pdf, { kind: 'pdf' })).toMatchObject({ ok: false, held: true, reason: 'verify_residual' });
  });
  it('verifier unavailable (throws) -> held verify_residual (cannot prove clean)', async () => {
    const { run } = await pipelineFor(doc, { verify: vi.fn(async () => { throw new Error('tesseract missing'); }) });
    expect(await run(pdf, { kind: 'pdf' })).toMatchObject({ ok: false, held: true, reason: 'verify_residual' });
  });
  it('an unexpected throw anywhere is held, never rethrown and never carries the error text', async () => {
    const { run } = await pipelineFor(doc, { rules: vi.fn(() => { throw new TypeError(`bad ${doc.spans[0]?.value}`); }) });
    const r = await run(pdf, { kind: 'pdf' });
    expect(r).toMatchObject({ ok: false, held: true });
    expect(JSON.stringify(r)).not.toContain('bad ');
  });
  it('held results never carry text', async () => {
    const { run } = await pipelineFor(doc, { verify: vi.fn(async () => ({ ok: false, residual: [{ kind: 'ssn', surface: 'redacted_text' }] })) });
    expect((await run(pdf, { kind: 'pdf' })).text).toBeUndefined();
  });
});

describe('R6.4 ocrLocalFirst (producer seam): enforce routes by class, never sends pixels', () => {
  const pair = () => {
    const res = { ok: true, rawText: 'CLOUD VISION TEXT', structured: null };
    return { res, ocrImagePdf: vi.fn(async () => res), ocrImage: vi.fn(async () => res) };
  };
  const cloud = () => vi.fn(async ({ text }) => ({ ok: true, rawText: text, structured: { total: 1 } }));
  async function seam(mode, doc, over = {}) {
    const { ocrLocalFirst } = await mod();
    const { run } = await pipelineFor(doc, over.pipe);
    const p = pair(); const cloudText = cloud();
    const g = ocrLocalFirst({ ocrImagePdf: p.ocrImagePdf, ocrImage: p.ocrImage, localPipeline: over.localPipeline ?? run, cloudText, env: { PII_LOCAL_OCR: mode } });
    return { g, p, cloudText };
  }
  it('local-only classes (statement, medical, tax_return, id_document): zero cloud calls of any kind', async () => {
    for (const doc of corpus.filter((d) => !['receipt', 'invoice'].includes(d.docClass))) {
      const { g, p, cloudText } = await seam('enforce', doc);
      const out = await g.ocrImagePdf(pdf, 'synthetic.pdf', {});
      expect(out, doc.id).toMatchObject({ ok: true, route: 'local_only' });
      expect(cloudText).not.toHaveBeenCalled();
      expect(p.ocrImagePdf).not.toHaveBeenCalled();
      expect(p.ocrImage).not.toHaveBeenCalled();
    }
  });
  it('receipts/invoices: exactly one cloud call, payload {text, docClass} with no private value, no bytes', async () => {
    for (const doc of corpus.filter((d) => ['receipt', 'invoice'].includes(d.docClass))) {
      const { g, p, cloudText } = await seam('enforce', doc);
      await g.ocrImage(Buffer.from('synthetic-jpeg'), 'synthetic.jpg', '.jpg', {});
      expect(cloudText, doc.id).toHaveBeenCalledTimes(1);
      const arg = cloudText.mock.calls[0][0];
      expect(Object.keys(arg).sort()).toEqual(['docClass', 'text']);
      for (const s of doc.spans) expect(arg.text, `${doc.id} ${s.kind}`).not.toContain(s.value);
      expect(p.ocrImage).not.toHaveBeenCalled();
    }
  });
  it('a held pipeline result -> {ok:false, failureReason:"pii_held", heldReason}, and NO fallback to pixels', async () => {
    const doc = generateDoc('receipt', 31);
    const { g, p, cloudText } = await seam('enforce', doc, { localPipeline: vi.fn(async () => ({ ok: false, held: true, reason: 'vision_unavailable' })) });
    expect(await g.ocrImagePdf(pdf, 'x.pdf', {})).toMatchObject({ ok: false, failureReason: 'pii_held', heldReason: 'vision_unavailable' });
    expect(p.ocrImagePdf).not.toHaveBeenCalled();
    expect(cloudText).not.toHaveBeenCalled();
  });
  it('a cloud text failure is reported, never retried with pixels', async () => {
    const { ocrLocalFirst } = await mod();
    const doc = generateDoc('receipt', 32);
    const { run } = await pipelineFor(doc);
    const p = pair();
    const g = ocrLocalFirst({ ocrImagePdf: p.ocrImagePdf, ocrImage: p.ocrImage, localPipeline: run, cloudText: vi.fn(async () => { throw new Error('529'); }), env: { PII_LOCAL_OCR: 'enforce' } });
    const out = await g.ocrImagePdf(pdf, 'x.pdf', {});
    expect(out.ok).toBe(false);
    expect(p.ocrImagePdf).not.toHaveBeenCalled();
  });
  it('off (and unset): byte-for-byte today\'s path, pipeline never called', async () => {
    for (const env of [{ PII_LOCAL_OCR: 'off' }, {}]) {
      const { ocrLocalFirst } = await mod();
      const p = pair(); const localPipeline = vi.fn(); const cloudText = cloud();
      const g = ocrLocalFirst({ ocrImagePdf: p.ocrImagePdf, ocrImage: p.ocrImage, localPipeline, cloudText, env });
      const opts = { startPage: 2 };
      expect(await g.ocrImagePdf(pdf, 'x.pdf', opts)).toBe(p.res);
      expect(p.ocrImagePdf.mock.calls[0]).toEqual([pdf, 'x.pdf', opts]);
      expect(localPipeline).not.toHaveBeenCalled();
      expect(cloudText).not.toHaveBeenCalled();
    }
  });
  it('shadow: returns today\'s result object unchanged, but the pipeline did run', async () => {
    const doc = generateDoc('medical', 33);
    const { ocrLocalFirst } = await mod();
    const { run } = await pipelineFor(doc);
    const spy = vi.fn(run); const p = pair();
    const g = ocrLocalFirst({ ocrImagePdf: p.ocrImagePdf, ocrImage: p.ocrImage, localPipeline: spy, cloudText: cloud(), env: { PII_LOCAL_OCR: 'shadow' } });
    expect(await g.ocrImagePdf(pdf, 'x.pdf', {})).toBe(p.res);
    expect(spy).toHaveBeenCalledTimes(1);
  });
  it('a typo in the flag fails CLOSED to enforce (same rule as intake G1)', async () => {
    const { piiLocalOcrMode } = await mod();
    expect(piiLocalOcrMode({})).toBe('off');
    for (const v of ['enforced', 'ON', 'true', ' shadow ', 'Off ']) expect(piiLocalOcrMode({ PII_LOCAL_OCR: v }), v).toBe('enforce');
  });
});
