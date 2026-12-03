// #2945 L3c — lib#114 Tier 2 round-2 re-check (Opus + Fable), pinned before the fixes. SYNTHETIC values only.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createLlamaServerManager } from '../../pii-local-model.js';
import { createLocalPipeline, postFilterSpans, ocrLocalFirst } from '../../ocr-local-first.js';

const pdf = Buffer.from('%PDF-1.4 synthetic-2945-114-r2');
const at = (text, s, kind) => { const i = text.indexOf(s); if (i < 0) throw new Error(`fixture: ${s}`); return { kind, start: i, end: i + s.length }; };
function tinyModel() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-114r2-model-'));
  const p = path.join(dir, 'tiny.gguf');
  fs.writeFileSync(p, 'synthetic weights 114r2');
  return { dir, p, sha: crypto.createHash('sha256').update('synthetic weights 114r2').digest('hex') };
}
function fakeChild() {
  const c = { handlers: {}, kill: vi.fn(() => true) };
  c.on = vi.fn((ev, fn) => { c.handlers[ev] = fn; return c; });
  return c;
}
const base = (text, over = {}) => ({
  localOcr: vi.fn(async () => ({ ok: true, text, pages: [{ page: 1 }], engine: 'vision', osBuild: '25G83' })),
  rules: (t) => ({ text: t, findings: [], counts: {} }),
  model: { detect: vi.fn(async () => ({ ok: true, spans: [], docClass: 'receipt', confidence: 0.95, unresolved: 0 })) },
  verify: vi.fn(async () => ({ ok: true, residual: [] })),
  ...over,
});

describe('r2 FIX-FIRST: one mask character is not "already masked"', () => {
  it.each([['Member ID: X1234', 'X1234'], ['PIN #4821', '#4821'], ['Acct X 9912', 'X 9912']])('%j keeps its span', (text, v) => {
    expect(postFilterSpans(text, [at(text, v, 'medical_id')])).toHaveLength(1);
  });
  it.each([['Card XXXX-XXXX-XXXX-4821', 'XXXX-XXXX-XXXX-4821'], ['SSN ***-**-1234', '***-**-1234'], ['Acct ••••9912', '••••9912']])('%j is still dropped', (text, v) => {
    expect(postFilterSpans(text, [at(text, v, 'card')])).toHaveLength(0);
  });
  it('stays linear on a long near-mask', () => {
    const text = `${'X '.repeat(250)}!`;
    const t0 = Date.now();
    postFilterSpans(text, [{ kind: 'card', start: 0, end: text.length }]);
    expect(Date.now() - t0).toBeLessThan(200);
  });
});

describe('r2: something already answering on the port is refused before spawn', () => {
  it('an orphan server answering /health -> port_in_use, never spawned, never ok', async () => {
    const m = tinyModel();
    const spawn = vi.fn(() => fakeChild());
    const orphan = vi.fn(async () => ({ ok: true, status: 200 }));
    const mgr = createLlamaServerManager({ binary: '/bin/llama-server', modelPath: m.p, sha256: m.sha, port: 8089, spawn, fetch: orphan, startTimeoutMs: 200, pollMs: 5 });
    expect(await mgr.start()).toEqual({ ok: false, reason: 'local_model_unavailable' });
    expect(spawn).not.toHaveBeenCalled();
    expect(mgr.health().checks.map((c) => c.id)).toContain('port_in_use');
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('stop() clears the in-flight start: a restart is not handed the cancelled promise', async () => {
    const m = tinyModel();
    let spawned = 0;
    const f = vi.fn(async () => { if (!spawned) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); await new Promise((r) => setTimeout(r, 20)); return { ok: true, status: 200 }; });
    const mgr = createLlamaServerManager({ binary: '/bin/llama-server', modelPath: m.p, sha256: m.sha, port: 8089, spawn: vi.fn(() => { spawned += 1; return fakeChild(); }), fetch: f, startTimeoutMs: 500, pollMs: 5, killGraceMs: 50 }); // fake children never emit exit: keep the bounded wait short
    const p1 = mgr.start();
    await new Promise((r) => setTimeout(r, 10));
    await mgr.stop();
    spawned = 0;
    const p2 = mgr.start();
    expect(p2).not.toBe(p1);
    await p1; await p2; await mgr.stop();
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
});

describe('r2: the class-flip veto also reads the MODEL span kinds', () => {
  it.each(['diagnosis', 'medical_id', 'dl_id', 'passport', 'efile_pin'])('a "receipt" with a %s span is not sent to the cloud', async (kind) => {
    const text = 'Visit summary\nAssessment: synthetic condition\nMember no A99887766';
    const cloudText = vi.fn(async () => ({ ok: true }));
    const run = createLocalPipeline(base(text, {
      model: { detect: vi.fn(async () => ({ ok: true, spans: [at(text, 'A99887766', kind)], docClass: 'receipt', confidence: 0.95, unresolved: 0 })) },
    }));
    const r = await run(pdf, { kind: 'pdf' });
    expect(r.ok === false || r.route === 'local_only').toBe(true);
    expect(cloudText).not.toHaveBeenCalled();
  });
});

describe('r2 (revised by tasks.db #3551): the local-only markers stay broad', () => {
  // #3551 reverses the r2 narrowing: a false positive only costs a hold, a miss sends a tax form to the cloud.
  // These receipts are ACCEPTED false holds.
  it.each(['ACME Hardware\nTotal $1099.00', 'ACME Hardware\nOrder 1099\nTotal 3.00', 'ACME PHARMACY\n1099 Main St\nPASSPORT PHOTO 14.99'])('%j is held (accepted false hold)', async (text) => {
    const r = await createLocalPipeline(base(text))(pdf, { kind: 'pdf' });
    expect(r.ok === false || r.route === 'local_only').toBe(true);
  });
  it.each(['Form 1099-NEC\nPayer ACME', 'Passport No. 123456789\nACME TRAVEL'])('%j is vetoed', async (text) => {
    const r = await createLocalPipeline(base(text))(pdf, { kind: 'pdf' });
    expect(r.ok === false || r.route === 'local_only').toBe(true);
  });
});

describe('r2: shadow mode is bounded and a timed-out OCR is aborted', () => {
  it('only one shadow run at a time; extra runs are dropped, today\'s path always runs', async () => {
    const res = { ok: true, rawText: 'today' };
    const pipe = vi.fn(() => new Promise(() => {}));
    const orig = vi.fn(async () => res);
    const g = ocrLocalFirst({ ocrImagePdf: orig, ocrImage: vi.fn(), localPipeline: pipe, cloudText: vi.fn(), env: { PII_LOCAL_OCR: 'shadow' } });
    for (let i = 0; i < 5; i++) expect(await g.ocrImagePdf(pdf, 'x.pdf', {})).toBe(res);
    expect(orig).toHaveBeenCalledTimes(5);
    expect(pipe).toHaveBeenCalledTimes(1);
  });
  it('the pipeline timeout aborts the local OCR', async () => {
    let signal;
    const run = createLocalPipeline({ ...base('x', { localOcr: vi.fn((b, o) => { signal = o?.signal; return new Promise(() => {}); }) }), limits: { docMs: 40, pageMs: 40 } });
    expect(await run(pdf, { kind: 'pdf' })).toMatchObject({ ok: false, reason: 'vision_unavailable' });
    expect(signal?.aborted).toBe(true);
  });
});
