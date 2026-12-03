// #2945 L4b item 5 (RED first at d47dd9d, now GREEN) (plan ~/claude/shared/plans/2026-12-02-2945-L4-wiring-PLAN.md §3 L4b.5; canonical plan §3
// "Order: the envelope schema has to accept the pii marker and HELD entries before any producer emits them").
//
// The lib's own contract (contracts/extraction-result.v1.schema.json, the shape ocr.js / ocrLocalFirst return) accepts:
//   - the pii marker {mode, outcome, verified}, same rules as intake#407 pii-contract-schema.red (Fable H3):
//     mode off|shadow|enforce; outcome redacted|clean|detected|held; verified:true ONLY with mode enforce and outcome
//     clean|redacted; nothing else in it;
//   - HELD entries: failureReason 'pii_held' with a heldReason from PIPELINE_HELD_REASONS, rawText/structured null,
//     a marker {mode:'enforce', outcome:'held'} and never verified:true; plus 'cloud_text_failed';
//   - the enforce seam's extra success fields: route, docClass, counts, page_count, skipped_pages (integer),
//     content_partial. A routed (enforce) success must carry a verified enforce marker.
// And ocrLocalFirst's enforce results now VALIDATE against it (held, local_only, cloud_text), with the marker set.
// Existing ocr.js results (no marker) stay valid: the marker is optional for today's path.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { ROOT, load } from './support/load.mjs';

const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts/extraction-result.v1.schema.json'), 'utf8'));
const validate = new Ajv2020({ strict: false, allErrors: true }).compile(schema);
const why = () => JSON.stringify(validate.errors);
const seam = () => load('ocr-local-first.js');

const ZERO = { ssn: 0, bank: 0, card: 0, dob: 0, pin: 0, id: 0, passport: 0, address: 0, medical: 0 };
const TODAY = {
  ok: true, rawText: 'EXAMPLE HARDWARE TOTAL 30.91', structured: null, parsed: null, usage: { input_tokens: 1, output_tokens: 1 }, cost: 0,
  ocrPartial: false, ocrPagesStart: 1, ocrPagesExtracted: null, ocrPagesTotal: null, ocrTruncated: false,
};
const ok = (extra) => ({ ...TODAY, ...extra });
const ENFORCE_OK = { route: 'cloud_text', docClass: 'receipt', counts: { ...ZERO, card: 1 }, page_count: 2, skipped_pages: 1, content_partial: true, pii: { mode: 'enforce', outcome: 'redacted', verified: true } };
const HELD = { ok: false, failureReason: 'pii_held', heldReason: 'verify_residual', rawText: null, structured: null, pii: { mode: 'enforce', outcome: 'held' } };

describe('L4b.5 the pii marker on a success', () => {
  it('today\'s ocr.js success (no marker) is still valid', () => {
    expect(validate(TODAY), why()).toBe(true);
  });
  it.each(['redacted', 'clean'])('enforce %s + verified:true is valid, with the seam fields', (outcome) => {
    expect(validate(ok({ ...ENFORCE_OK, pii: { mode: 'enforce', outcome, verified: true } })), why()).toBe(true);
  });
  it('shadow/off markers without verified are valid', () => {
    expect(validate(ok({ pii: { mode: 'shadow', outcome: 'detected' } })), why()).toBe(true);
    expect(validate(ok({ pii: { mode: 'off', outcome: 'clean' } })), why()).toBe(true);
  });
  it('verified:true outside enforce clean|redacted is rejected; unknown modes/outcomes/keys are rejected', () => {
    expect(validate(ok({ pii: { mode: 'shadow', outcome: 'detected', verified: true } }))).toBe(false);
    expect(validate(ok({ pii: { mode: 'shadow', outcome: 'clean', verified: true } }))).toBe(false);
    expect(validate(ok({ pii: { mode: 'bogus', outcome: 'clean' } }))).toBe(false);
    expect(validate(ok({ pii: { mode: 'enforce', outcome: 'maybe' } }))).toBe(false);
    expect(validate(ok({ pii: { mode: 'enforce', outcome: 'clean', verified: true, text: 'x' } }))).toBe(false);
  });
  it('a routed success (enforce seam) must carry a verified enforce marker', () => {
    const { pii, ...noMarker } = ENFORCE_OK;
    expect(validate(ok(noMarker))).toBe(false);
    expect(validate(ok({ ...ENFORCE_OK, pii: { mode: 'enforce', outcome: 'redacted' } }))).toBe(false);
    expect(validate(ok({ ...ENFORCE_OK, pii: { mode: 'shadow', outcome: 'detected' } }))).toBe(false);
  });
  it('seam fields are typed: skipped_pages is an integer (never a list), route/docClass are closed, counts has the 9 keys', () => {
    expect(validate(ok({ ...ENFORCE_OK, skipped_pages: [2] }))).toBe(false);
    expect(validate(ok({ ...ENFORCE_OK, skipped_pages: -1 }))).toBe(false);
    expect(validate(ok({ ...ENFORCE_OK, route: 'held' }))).toBe(false);
    expect(validate(ok({ ...ENFORCE_OK, docClass: 'unknown' }))).toBe(false);
    expect(validate(ok({ ...ENFORCE_OK, counts: { ...ZERO, name: 1 } }))).toBe(false);
    expect(validate(ok({ ...ENFORCE_OK, page_count: 1.5 }))).toBe(false);
  });
});

describe('L4b.5 HELD entries', () => {
  it('a pii_held failure with heldReason, null text and a held marker is valid', () => {
    expect(validate(HELD), why()).toBe(true);
  });
  it('every PIPELINE_HELD_REASONS value is accepted as heldReason; anything else is rejected', async () => {
    const { PIPELINE_HELD_REASONS } = await seam();
    for (const heldReason of PIPELINE_HELD_REASONS) expect(validate({ ...HELD, heldReason }), `${heldReason} ${why()}`).toBe(true);
    expect(validate({ ...HELD, heldReason: 'nope' })).toBe(false);
  });
  it('the schema\'s heldReason list equals PIPELINE_HELD_REASONS exactly (one vocabulary)', async () => {
    const { PIPELINE_HELD_REASONS } = await seam();
    const s = JSON.stringify(schema);
    const found = [...PIPELINE_HELD_REASONS].filter((r) => s.includes(`"${r}"`));
    expect(found).toEqual([...PIPELINE_HELD_REASONS]);
    expect([...(schema.$defs.failure.properties.heldReason?.enum ?? [])].sort()).toEqual([...PIPELINE_HELD_REASONS].sort());
  });
  it('a held entry never carries text, verified:true, or a non-held marker', () => {
    expect(validate({ ...HELD, rawText: 'SSN 123-45-6789' })).toBe(false);
    expect(validate({ ...HELD, structured: { vendor: 'x' } })).toBe(false);
    expect(validate({ ...HELD, pii: { mode: 'enforce', outcome: 'held', verified: true } })).toBe(false);
    expect(validate({ ...HELD, pii: { mode: 'enforce', outcome: 'clean' } })).toBe(false);
  });
  it('pii_held needs a heldReason and a marker; heldReason only on pii_held', () => {
    const { heldReason, ...noReason } = HELD;
    expect(validate(noReason)).toBe(false);
    const { pii, ...noMarker } = HELD;
    expect(validate(noMarker)).toBe(false);
    expect(validate({ ok: false, failureReason: 'api_error', heldReason: 'verify_residual' })).toBe(false);
  });
  it('cloud_text_failed is a known failure reason; today\'s five are unchanged', () => {
    expect(validate({ ok: false, failureReason: 'cloud_text_failed', route: 'cloud_text', rawText: null, structured: null }), why()).toBe(true);
    for (const r of ['file_too_large', 'split_unavailable', 'cost_cap', 'image_too_large', 'api_error']) expect(validate({ ok: false, failureReason: r })).toBe(true);
    expect(validate({ ok: false, failureReason: 'made_up' })).toBe(false);
  });
});

describe('L4b.5 ocrLocalFirst enforce results validate and carry the marker', () => {
  const local = (docClass, counts = ZERO) => vi.fn(async () => ({
    ok: true, text: 'EXAMPLE TEXT [REDACTED-ADDRESS]', docClass, confidence: 0.97, verified: true, counts: { ...counts }, engine: 'vision',
    pages: [{ page: 1 }], page_count: 1, skipped_pages: 0, content_partial: false,
  }));
  const run = async (lp, cloudText = vi.fn(async () => ({ ...TODAY, rawText: 'EXAMPLE TEXT [REDACTED-ADDRESS]' }))) => {
    const { ocrLocalFirst } = await seam();
    const s = ocrLocalFirst({ ocrImagePdf: vi.fn(), ocrImage: vi.fn(), localPipeline: lp, cloudText, env: { PII_LOCAL_OCR: 'enforce' } });
    return s.ocrImagePdf(Buffer.from('%PDF synthetic'), 'x.pdf', {});
  };
  it('held -> valid pii_held with marker {enforce, held}', async () => {
    const r = await run(vi.fn(async () => ({ ok: false, held: true, reason: 'class_unknown' })));
    expect(validate(r), why()).toBe(true);
    expect(r).toMatchObject({ failureReason: 'pii_held', heldReason: 'class_unknown', pii: { mode: 'enforce', outcome: 'held' } });
    expect(r.pii.verified).toBeUndefined();
  });
  it('a pipeline crash -> valid pii_held', async () => {
    const r = await run(vi.fn(async () => { throw new Error('boom'); }));
    expect(validate(r), why()).toBe(true);
  });
  it('local_only -> a full v1 success (no cloud call: zero usage/cost), marker {enforce, clean, verified}', async () => {
    const cloudText = vi.fn();
    const r = await run(local('statement'), cloudText);
    expect(validate(r), why()).toBe(true);
    expect(r).toMatchObject({ ok: true, route: 'local_only', usage: { input_tokens: 0, output_tokens: 0 }, cost: 0, ocrPartial: false, pii: { mode: 'enforce', outcome: 'clean', verified: true } });
    expect(cloudText).not.toHaveBeenCalled();
  });
  it('cloud_text with masks applied -> valid, marker outcome redacted', async () => {
    const r = await run(local('receipt', { ...ZERO, address: 1 }));
    expect(validate(r), why()).toBe(true);
    expect(r).toMatchObject({ ok: true, route: 'cloud_text', pii: { mode: 'enforce', outcome: 'redacted', verified: true } });
  });
  it('cloud_text that failed (cost cap) passes the failure on, valid, without a verified marker', async () => {
    const r = await run(local('invoice'), vi.fn(async () => ({ ok: false, failureReason: 'cost_cap' })));
    expect(validate(r), why()).toBe(true);
    expect(r.failureReason).toBe('cost_cap');
  });
  it('cloudText returning nothing -> valid cloud_text_failed', async () => {
    const r = await run(local('receipt'), vi.fn(async () => undefined));
    expect(validate(r), why()).toBe(true);
    expect(r.failureReason).toBe('cloud_text_failed');
  });
  it('cloudText throwing -> valid cloud_text_failed', async () => {
    const r = await run(local('receipt'), vi.fn(async () => { throw new Error('down'); }));
    expect(validate(r), why()).toBe(true);
    expect(r.failureReason).toBe('cloud_text_failed');
  });
});
