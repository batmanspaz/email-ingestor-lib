// #2945 L3c — lib#114 Tier 2 round-1 findings, pinned before the fixes. SYNTHETIC values only.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createLocalModelClient, createLlamaServerManager } from '../../pii-local-model.js';
import { createLocalPipeline, postFilterSpans, ocrLocalFirst } from '../../ocr-local-first.js';

const pdf = Buffer.from('%PDF-1.4 synthetic-2945-114');
function tinyModel() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-114-model-'));
  const p = path.join(dir, 'tiny.gguf');
  fs.writeFileSync(p, 'synthetic weights 114');
  return { dir, p, sha: crypto.createHash('sha256').update('synthetic weights 114').digest('hex') };
}
function fakeChild() {
  const c = { handlers: {}, kill: vi.fn(() => true) };
  c.on = vi.fn((ev, fn) => { c.handlers[ev] = fn; return c; });
  c.once = c.on;
  return c;
}
const healthy = () => vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok' }) }));
const base = (text, over = {}) => ({
  localOcr: vi.fn(async () => ({ ok: true, text, pages: [{ page: 1 }], engine: 'vision', osBuild: '25G83' })),
  rules: (t) => ({ text: t, findings: [], counts: {} }),
  model: { detect: vi.fn(async () => ({ ok: true, spans: [], docClass: 'receipt', confidence: 0.95, unresolved: 0 })) },
  verify: vi.fn(async () => ({ ok: true, residual: [] })),
  ...over,
});

describe('r1 HIGH: no redirects off loopback', () => {
  it('the completion and health requests refuse redirects', async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"spans":[],"doc_class":"receipt","confidence":0.9}' } }] }) }));
    await createLocalModelClient({ baseUrl: 'http://127.0.0.1:8089', fetch: f, timeoutMs: 500 }).detect('x');
    expect(f.mock.calls[0][1].redirect).toBe('error');
    const m = tinyModel();
    const h = healthy();
    await createLlamaServerManager({ binary: '/bin/llama-server', modelPath: m.p, sha256: m.sha, port: 8089, spawn: vi.fn(() => fakeChild()), fetch: h, startTimeoutMs: 200, pollMs: 5 }).start();
    expect(h.mock.calls[0][1].redirect).toBe('error');
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
});

describe('r1 HIGH: manager lifecycle', () => {
  it('stop() during start(): the child is killed and start reports unavailable', async () => {
    const m = tinyModel();
    const child = fakeChild();
    const slow = vi.fn(async () => { await new Promise((r) => setTimeout(r, 30)); return { ok: true, status: 200 }; });
    const mgr = createLlamaServerManager({ binary: '/bin/llama-server', modelPath: m.p, sha256: m.sha, port: 8089, spawn: vi.fn(() => child), fetch: slow, startTimeoutMs: 500, pollMs: 5 });
    const p = mgr.start();
    await new Promise((r) => setTimeout(r, 5));
    await mgr.stop();
    expect(await p).toEqual({ ok: false, reason: 'local_model_unavailable' });
    expect(mgr.health().status).not.toBe('ok');
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('our child exiting during the health poll fails the start, even if something else answers on the port', async () => {
    const m = tinyModel();
    const child = fakeChild();
    const spawn = vi.fn(() => { setTimeout(() => child.handlers.exit?.(1), 1); return child; });
    const later = vi.fn(async () => { await new Promise((r) => setTimeout(r, 20)); return { ok: true, status: 200 }; });
    const mgr = createLlamaServerManager({ binary: '/bin/llama-server', modelPath: m.p, sha256: m.sha, port: 8089, spawn, fetch: later, startTimeoutMs: 300, pollMs: 5 });
    expect(await mgr.start()).toEqual({ ok: false, reason: 'local_model_unavailable' });
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
});

describe('r1 MEDIUM: pipeline fail-closed gaps', () => {
  it('model spans it could not resolve on a cloud-bound doc -> held verify_residual', async () => {
    const run = createLocalPipeline(base('EXAMPLE CO\nTOTAL $1.00', {
      model: { detect: vi.fn(async () => ({ ok: true, spans: [], docClass: 'receipt', confidence: 0.95, unresolved: 1 })) },
    }));
    expect(await run(pdf, { kind: 'pdf' })).toMatchObject({ ok: false, held: true, reason: 'verify_residual' });
  });
  it('a hung local OCR is held vision_unavailable within the document cap', async () => {
    const run = createLocalPipeline({ ...base('x', { localOcr: vi.fn(() => new Promise(() => {})) }), limits: { docMs: 60, pageMs: 60 } });
    const t0 = Date.now();
    expect(await run(pdf, { kind: 'pdf' })).toMatchObject({ ok: false, held: true, reason: 'vision_unavailable' });
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it('a hung verifier is held verify_residual within the document cap', async () => {
    const run = createLocalPipeline({ ...base('EXAMPLE CO\nTOTAL $1.00', { verify: vi.fn(() => new Promise(() => {})) }), limits: { docMs: 80, pageMs: 80 } });
    const t0 = Date.now();
    expect(await run(pdf, { kind: 'pdf' })).toMatchObject({ ok: false, held: true, reason: 'verify_residual' });
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it('shadow never waits on the local pipeline', async () => {
    const res = { ok: true, rawText: 'CLOUD VISION TEXT', structured: null };
    const g = ocrLocalFirst({ ocrImagePdf: vi.fn(async () => res), ocrImage: vi.fn(), localPipeline: vi.fn(() => new Promise(() => {})), cloudText: vi.fn(), env: { PII_LOCAL_OCR: 'shadow' } });
    const t0 = Date.now();
    expect(await g.ocrImagePdf(pdf, 'x.pdf', {})).toBe(res);
    expect(Date.now() - t0).toBeLessThan(500);
  });
  it.each([
    'Form 1040 U.S. Individual Income Tax Return\nTotal $1.00',
    'Explanation of Benefits\nPatient responsibility $1.00',
    'Monthly Statement\nBeginning balance 1,000.00  Ending balance 1,250.00',
  ])('a model calling a local-only document a "receipt" is overruled (held): %j', async (text) => {
    const run = createLocalPipeline(base(text));
    const r = await run(pdf, { kind: 'pdf' });
    expect(r.ok === false || r.route === 'local_only').toBe(true);
  });
});

describe('r1 LOW: TIN is not an EIN', () => {
  it('a model-found SSN after "TIN" is kept', () => {
    const text = 'Taxpayer TIN 987-65-4321';
    const i = text.indexOf('987');
    expect(postFilterSpans(text, [{ kind: 'ssn', start: i, end: i + 11 }])).toHaveLength(1);
  });
  it('an EIN after "TIN" is still dropped', () => {
    const text = 'Payer TIN 98-7654321';
    const i = text.indexOf('98-');
    expect(postFilterSpans(text, [{ kind: 'ssn', start: i, end: i + 10 }])).toEqual([]);
  });
});

describe('r1 LOW: the seam clamps held reasons to the closed list', () => {
  it('an unknown reason from the pipeline becomes verify_residual', async () => {
    const g = ocrLocalFirst({ ocrImagePdf: vi.fn(), ocrImage: vi.fn(), localPipeline: vi.fn(async () => ({ ok: false, held: true, reason: 'Patient Pat Example' })), cloudText: vi.fn(), env: { PII_LOCAL_OCR: 'enforce' } });
    const out = await g.ocrImagePdf(pdf, 'x.pdf', {});
    expect(out.heldReason).toBe('verify_residual');
  });
});

// ── Opus + Fable round-1 additions ─────────────────────────────────────────────────────────────────
const at = (text, s, kind) => { const i = text.indexOf(s); if (i < 0) throw new Error(`fixture: ${s}`); return { kind, start: i, end: i + s.length }; };

describe('r1 (Fable) HIGH: post-filter cannot hang on a long mask-looking span', () => {
  it('60 X characters then a bang finishes fast', () => {
    const text = `${'X'.repeat(60)}!`;
    const t0 = Date.now();
    postFilterSpans(text, [{ kind: 'card', start: 0, end: text.length }]);
    expect(Date.now() - t0).toBeLessThan(200);
  });
});

describe('r1 HIGH: results and routing', () => {
  it('an ok result never carries per-line OCR text', async () => {
    const text = 'Monthly Statement\nSSN 123-45-6789';
    const run = createLocalPipeline(base(text, {
      localOcr: vi.fn(async () => ({ ok: true, text, pages: [{ page: 1, lines: [{ text: 'SSN 123-45-6789' }] }], engine: 'vision', osBuild: '25G83' })),
      rules: (t) => ({ text: t.replace('123-45-6789', 'XXX-XX-6789'), findings: [], counts: { ssn: 1 } }),
      model: { detect: vi.fn(async () => ({ ok: true, spans: [], docClass: 'statement', confidence: 0.95, unresolved: 0 })) },
    }));
    const r = await run(pdf, { kind: 'pdf' });
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toContain('123-45');
  });
  it('the seam recomputes the route: a pipeline claiming cloud_text for a low-confidence medical doc is held', async () => {
    const cloudText = vi.fn();
    const g = ocrLocalFirst({ ocrImagePdf: vi.fn(), ocrImage: vi.fn(), cloudText, env: { PII_LOCAL_OCR: 'enforce' },
      localPipeline: vi.fn(async () => ({ ok: true, verified: true, text: 'x', docClass: 'medical', confidence: 0.1, route: 'cloud_text', counts: {} })) });
    const out = await g.ocrImagePdf(pdf, 'x.pdf', {});
    expect(out.ok).toBe(false);
    expect(cloudText).not.toHaveBeenCalled();
  });
  it('rule counts of SSN / medical / ID on a doc the model calls a receipt veto the cloud route', async () => {
    const run = createLocalPipeline(base('Clinic visit\nMRN [REDACTED-MEDICAL-ID]', {
      rules: (t) => ({ text: t, findings: [], counts: { medical: 1 } }),
      model: { detect: vi.fn(async () => ({ ok: true, spans: [], docClass: 'receipt', confidence: 1, unresolved: 0 })) },
    }));
    const r = await run(pdf, { kind: 'pdf' });
    expect(r.ok === false || r.route === 'local_only').toBe(true);
  });
  it('a model span of an unknown kind is invalid', async () => {
    const run = createLocalPipeline(base('EXAMPLE CO\nTOTAL 1.00', {
      model: { detect: vi.fn(async () => ({ ok: true, spans: [{ kind: 'constructor', start: 0, end: 7 }], docClass: 'receipt', confidence: 0.95, unresolved: 0 })) },
    }));
    expect(await run(pdf, { kind: 'pdf' })).toMatchObject({ ok: false, held: true, reason: 'local_model_invalid' });
  });
});

describe('r1 HIGH: address spans keep every street part', () => {
  it.each([
    ['Ship to:\nJane Roe\n456 Elmwood Way\nSpringfield, IL 62704', 'Jane Roe\n456 Elmwood Way\nSpringfield, IL 62704', ['456 Elmwood Way']],
    ['Ship to: Jane Sample, 12 Elm St', 'Jane Sample, 12 Elm St', ['12 Elm St']],
    ['Ship to: Apt 4B, 12 Elm St, Salem, MA 01970', 'Apt 4B, 12 Elm St, Salem, MA 01970', ['Apt 4B', '12 Elm St']],
    ['Jane Roe\n456 Elmwood Way\nSpringfield, IL 62704', '456 Elmwood Way', ['456 Elmwood Way']],
  ])('%j', (text, span, want) => {
    const out = postFilterSpans(text, [at(text, span, 'address')]);
    expect(out.map((s) => text.slice(s.start, s.end))).toEqual(want);
  });
});

describe('r1 HIGH: keep-list rules apply only to the labelled value itself', () => {
  it('a diagnosis after an NPI on the same line is kept', () => {
    const text = 'NPI 1234567890 Dx: HIV positive';
    expect(postFilterSpans(text, [at(text, 'HIV positive', 'diagnosis')])).toHaveLength(1);
  });
  it('an EIN-shaped member id with no EIN label is kept', () => {
    const text = 'Member ID 12-3456789';
    expect(postFilterSpans(text, [at(text, '12-3456789', 'medical_id')])).toHaveLength(1);
  });
  it('a span that includes a mask literal is trimmed to its unmasked part, not dropped', () => {
    const text = 'Dx [REDACTED-X] HIV positive';
    const out = postFilterSpans(text, [at(text, '[REDACTED-X] HIV positive', 'diagnosis')]);
    expect(out.map((s) => text.slice(s.start, s.end))).toEqual(['HIV positive']);
  });
});

describe('r1 MEDIUM: masks never reveal digits of a value of the wrong shape', () => {
  it('a 5-digit "ssn" span is masked without a last 4', async () => {
    const text = 'Statement\nRef 90817 total';
    const run = createLocalPipeline(base(text, {
      model: { detect: vi.fn(async () => ({ ok: true, spans: [at(text, '90817', 'ssn')], docClass: 'statement', confidence: 0.95, unresolved: 0 })) },
    }));
    const r = await run(pdf, { kind: 'pdf' });
    expect(r.text).not.toMatch(/0817/);
  });
  it('a 1-character model span is not applied across the document', async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"spans":[{"kind":"card","text":"1"}],"doc_class":"receipt","confidence":0.9}' } }] }) }));
    const r = await createLocalModelClient({ baseUrl: 'http://127.0.0.1:8089', fetch: f, timeoutMs: 500 }).detect('Qty 1 item 1 total 11.10');
    expect(r.spans).toEqual([]);
  });
});

describe('r1 MEDIUM/LOW: runtime hardening', () => {
  it('a pipeline timeout aborts the model request', async () => {
    let signal;
    const run = createLocalPipeline({ ...base('EXAMPLE', { model: { detect: vi.fn((t, o) => { signal = o?.signal; return new Promise(() => {}); }) } }), limits: { docMs: 50, pageMs: 50 } });
    await run(pdf, { kind: 'pdf' });
    expect(signal?.aborted).toBe(true);
  });
  it('a loopback URL without an explicit port is refused', () => {
    let err;
    try { createLocalModelClient({ baseUrl: 'http://127.0.0.1', fetch: vi.fn() }); } catch (e) { err = e; }
    expect(err?.code).toBe('E_NOT_LOOPBACK');
  });
  it('a relative binary path is refused', () => {
    const m = tinyModel();
    expect(() => createLlamaServerManager({ binary: 'llama-server', modelPath: m.p, sha256: m.sha, port: 8089, spawn: vi.fn(), fetch: healthy() })).toThrow();
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('a spawn error event does not escape as an uncaught exception', async () => {
    const m = tinyModel();
    const child = fakeChild();
    const spawn = vi.fn(() => { setTimeout(() => child.handlers.error?.(new Error('EACCES')), 1); return child; });
    const down = vi.fn(async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); });
    const mgr = createLlamaServerManager({ binary: '/bin/llama-server', modelPath: m.p, sha256: m.sha, port: 8089, spawn, fetch: down, startTimeoutMs: 100, pollMs: 5 });
    expect(await mgr.start()).toEqual({ ok: false, reason: 'local_model_unavailable' });
    expect(typeof child.handlers.error).toBe('function');
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('a stale exit from an old child does not orphan the new one', async () => {
    const m = tinyModel();
    const c1 = fakeChild(); const c2 = fakeChild();
    const kids = [c1, c2];
    let up = false;
    const f = vi.fn(async () => { if (!up) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); return { ok: true, status: 200 }; });
    const spawn = vi.fn(() => { const c = kids.shift(); setTimeout(() => { up = true; }, 2); return c; });
    const mgr = createLlamaServerManager({ binary: '/bin/llama-server', modelPath: m.p, sha256: m.sha, port: 8089, spawn, fetch: f, startTimeoutMs: 300, pollMs: 5, killGraceMs: 50 }); // fake children never emit exit: keep the bounded wait short
    expect((await mgr.start()).ok).toBe(true);
    await mgr.stop(); up = false;
    expect((await mgr.start()).ok).toBe(true);
    c1.handlers.exit?.(0);
    await mgr.stop();
    expect(c2.kill).toHaveBeenCalled();
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
});
