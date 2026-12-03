// #2945 L4b item 3 (RED first at 95228de, now GREEN) (plan ~/claude/shared/plans/2026-12-02-2945-L4-wiring-PLAN.md §3 L4b.3; Paul Q6 2026-12-02 22:22 PT).
//
// createLocalPipeline / ocrLocalFirst pass through pages, page_count, skipped_pages (an INTEGER count, never the list)
// and content_partial. Q6: skipped blank pages never hold (a content_partial receipt still routes cloud_text); an
// all-empty document is HELD `blank_document`, a reason in PIPELINE_HELD_REASONS (and, at L4d, intake's digest map).
// `pages` carries page numbers only: the OCR's page lines are unredacted text and must never ride along.
// Fakes for OCR / rules / model / verify, plus the REAL runLocalOcr with a fake spawner (no binaries: runs on Linux).
import { describe, it, expect, vi } from 'vitest';
import { load } from './support/load.mjs';

const seam = () => load('ocr-local-first.js');
const localOcrMod = () => load('local-ocr.js');
const exe = process.execPath;
const fakeRun = (stdout) => ({ execFile: vi.fn(async () => ({ code: 0, stdout })), cliPath: exe, osBuild: async () => '25G83' });

const ZERO = { ssn: 0, bank: 0, card: 0, dob: 0, pin: 0, id: 0, passport: 0, address: 0, medical: 0 };
const RECEIPT_TEXT = 'EXAMPLE HARDWARE #12\nOrder 4471\nTotal 30.91';
const STATEMENT_TEXT = 'EXAMPLE BANK\nStatement period Nov 1 - Nov 30\nEnding balance 100.00';
const ocrOk = (text, extra = {}) => vi.fn(async () => ({
  ok: true, engine: 'vision', text, osBuild: '25G83',
  pages: [{ page: 1, lines: [{ text }] }], page_count: 2, skipped_pages: [2], content_partial: true, ...extra,
}));
const rules = vi.fn((t) => ({ text: t, counts: { ...ZERO } }));
const model = (docClass) => ({ detect: vi.fn(async () => ({ ok: true, spans: [], docClass, confidence: 0.97, unresolved: 0 })) });
const verify = vi.fn(async () => ({ ok: true, residual: [] }));
async function pipeline(localOcr, docClass = 'receipt') {
  const { createLocalPipeline } = await seam();
  return createLocalPipeline({ localOcr, rules, model: model(docClass), verify });
}
const PDF = Buffer.from('%PDF-1.4 synthetic-2945-l4b-pages');

describe('L4b.3 blank_document is a held reason of its own', () => {
  it('PIPELINE_HELD_REASONS includes blank_document', async () => {
    expect((await seam()).PIPELINE_HELD_REASONS).toContain('blank_document');
  });
  it('runLocalOcr: every page empty -> held reason blank_document (not vision_unavailable)', async () => {
    const { runLocalOcr, resetLocalOcrStats, CLI_VERSION } = await localOcrMod();
    resetLocalOcrStats();
    const out = JSON.stringify({ engine: 'vision', version: CLI_VERSION, pages: [{ page: 1, lines: [] }, { page: 2, lines: [{ text: '  ' }] }] });
    expect(await runLocalOcr(Buffer.from('x'), { deps: fakeRun(out) })).toEqual({ ok: false, held: true, reason: 'blank_document' });
  });
  it('runLocalOcr: engine failures are still vision_unavailable', async () => {
    const { runLocalOcr, CLI_VERSION } = await localOcrMod();
    expect(await runLocalOcr(Buffer.from('x'), { deps: fakeRun('not json') })).toEqual({ ok: false, held: true, reason: 'vision_unavailable' });
    const stale = JSON.stringify({ engine: 'vision', version: `${CLI_VERSION}-old`, pages: [{ page: 1, lines: [{ text: 'x' }] }] });
    expect(await runLocalOcr(Buffer.from('x'), { deps: fakeRun(stale) })).toEqual({ ok: false, held: true, reason: 'vision_unavailable' });
  });
  it('pipeline: an all-empty document is HELD blank_document', async () => {
    const run = await pipeline(vi.fn(async () => ({ ok: false, held: true, reason: 'blank_document' })));
    expect(await run(PDF, { kind: 'pdf' })).toEqual({ ok: false, held: true, reason: 'blank_document' });
  });
  it('pipeline: any other OCR hold reason stays vision_unavailable (the OCR cannot invent reasons)', async () => {
    for (const reason of ['class_unknown', 'verify_residual', 'nonsense', undefined]) {
      const run = await pipeline(vi.fn(async () => ({ ok: false, held: true, reason })));
      expect(await run(PDF, { kind: 'pdf' })).toEqual({ ok: false, held: true, reason: 'vision_unavailable' });
    }
  });
  it('ocrLocalFirst enforce: blank_document reaches the caller as heldReason blank_document, zero cloud calls', async () => {
    const { ocrLocalFirst } = await seam();
    const cloudText = vi.fn();
    const pdf = vi.fn();
    const s = ocrLocalFirst({ ocrImagePdf: pdf, ocrImage: vi.fn(), localPipeline: vi.fn(async () => ({ ok: false, held: true, reason: 'blank_document' })), cloudText, env: { PII_LOCAL_OCR: 'enforce' } });
    expect(await s.ocrImagePdf(PDF, 'x.pdf', {})).toMatchObject({ ok: false, failureReason: 'pii_held', heldReason: 'blank_document' });
    expect(cloudText).not.toHaveBeenCalled();
    expect(pdf).not.toHaveBeenCalled();
  });
});

describe('L4b.3 pipeline passes the page facts through (Q6: skipped blank pages never hold)', () => {
  it('a receipt with a blank back side routes cloud_text with page_count 2, skipped_pages 1, content_partial true', async () => {
    const run = await pipeline(ocrOk(RECEIPT_TEXT));
    const r = await run(PDF, { kind: 'pdf' });
    expect(r).toMatchObject({ ok: true, route: 'cloud_text', page_count: 2, skipped_pages: 1, content_partial: true });
  });
  it('skipped_pages is an integer count, never the page list', async () => {
    const run = await pipeline(ocrOk(RECEIPT_TEXT, { page_count: 5, skipped_pages: [2, 4, 5] }));
    const r = await run(PDF, { kind: 'pdf' });
    expect(r.skipped_pages).toBe(3);
    expect(Number.isInteger(r.skipped_pages)).toBe(true);
  });
  it('pages carries page numbers only: no OCR lines (unredacted text) ride along', async () => {
    const run = await pipeline(ocrOk('EXAMPLE HARDWARE 123-45-6789', { pages: [{ page: 1, lines: [{ text: 'SSN 123-45-6789' }], width: 1 }] }));
    const r = await run(PDF, { kind: 'pdf' });
    expect(r.pages).toEqual([{ page: 1 }]);
    expect(JSON.stringify(r.pages)).not.toMatch(/6789|lines|width/);
  });
  it('an OCR without page facts (older engine): page_count = pages read, skipped 0, content_partial false', async () => {
    const run = await pipeline(vi.fn(async () => ({ ok: true, engine: 'vision', text: RECEIPT_TEXT, pages: [{ page: 1, lines: [] }] })));
    expect(await run(PDF, { kind: 'pdf' })).toMatchObject({ ok: true, page_count: 1, skipped_pages: 0, content_partial: false });
  });
  it('malformed page facts never become text or a negative count', async () => {
    const run = await pipeline(ocrOk(RECEIPT_TEXT, { page_count: 'two', skipped_pages: 'page 2: SSN 123-45-6789', content_partial: 'yes' }));
    const r = await run(PDF, { kind: 'pdf' });
    expect(r).toMatchObject({ ok: true, page_count: 1, skipped_pages: 0, content_partial: false });
  });
  it('the real runLocalOcr (fake spawner) feeds the pipeline: 2 pages, page 2 blank', async () => {
    const { runLocalOcr, CLI_VERSION } = await localOcrMod();
    const out = JSON.stringify({ engine: 'vision', version: CLI_VERSION, pages: [{ page: 1, lines: [{ text: 'EXAMPLE HARDWARE' }, { text: 'Total 30.91' }] }, { page: 2, lines: [] }] });
    const run = await pipeline((b, o) => runLocalOcr(b, { ...o, deps: fakeRun(out) }));
    expect(await run(PDF, { kind: 'pdf' })).toMatchObject({ ok: true, route: 'cloud_text', pages: [{ page: 1 }], page_count: 2, skipped_pages: 1, content_partial: true });
  });
});

describe('L4b.3 ocrLocalFirst enforce passes the page facts to its caller', () => {
  const local = (docClass, text) => vi.fn(async () => ({
    ok: true, text, docClass, confidence: 0.97, verified: true, counts: { ...ZERO }, engine: 'vision',
    pages: [{ page: 1 }], route: docClass === 'receipt' ? 'cloud_text' : 'local_only', page_count: 2, skipped_pages: 1, content_partial: true,
  }));
  it('cloud_text: the result carries page_count, skipped_pages, content_partial; cloudText still gets {text, docClass} only', async () => {
    const { ocrLocalFirst } = await seam();
    const cloudText = vi.fn(async () => ({ ok: true, rawText: RECEIPT_TEXT, structured: null }));
    const s = ocrLocalFirst({ ocrImagePdf: vi.fn(), ocrImage: vi.fn(), localPipeline: local('receipt', RECEIPT_TEXT), cloudText, env: { PII_LOCAL_OCR: 'enforce' } });
    const r = await s.ocrImagePdf(PDF, 'x.pdf', {});
    expect(r).toMatchObject({ ok: true, route: 'cloud_text', page_count: 2, skipped_pages: 1, content_partial: true });
    expect(cloudText).toHaveBeenCalledWith({ text: RECEIPT_TEXT, docClass: 'receipt' });
  });
  it('local_only: the result carries the same page facts', async () => {
    const { ocrLocalFirst } = await seam();
    const s = ocrLocalFirst({ ocrImagePdf: vi.fn(), ocrImage: vi.fn(), localPipeline: local('statement', STATEMENT_TEXT), cloudText: vi.fn(), env: { PII_LOCAL_OCR: 'enforce' } });
    expect(await s.ocrImagePdf(PDF, 'x.pdf', {})).toMatchObject({ ok: true, route: 'local_only', page_count: 2, skipped_pages: 1, content_partial: true });
  });
  it('a pipeline that reports a skipped LIST is reduced to its count; garbage becomes 0', async () => {
    const { ocrLocalFirst } = await seam();
    for (const [given, want] of [[[2, 3], 2], ['2', 0], [-1, 0], [1.5, 0]]) {
      const lp = vi.fn(async () => ({ ok: true, text: STATEMENT_TEXT, docClass: 'statement', confidence: 0.97, verified: true, counts: { ...ZERO }, skipped_pages: given }));
      const s = ocrLocalFirst({ ocrImagePdf: vi.fn(), ocrImage: vi.fn(), localPipeline: lp, cloudText: vi.fn(), env: { PII_LOCAL_OCR: 'enforce' } });
      expect((await s.ocrImagePdf(PDF, 'x.pdf', {})).skipped_pages).toBe(want);
    }
  });
});
