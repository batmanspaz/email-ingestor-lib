// #2945 L3 (was RED; green since L3c/L3d, renamed out of *.red in L4a) — the REDs plan §8 adds before the L3 build (plan 2026-12-02 §11, Paul D9-D12 approved 12-02 19:2x).
//   L3.1 model post-filter      ocr-local-first.js  postFilterSpans(text, spans) -> spans
//   L3.2 llama-server lifecycle pii-local-model.js  createLlamaServerManager({...}) -> {start, stop, health}
//   L3.3 timeouts               ocr-local-first.js  createLocalPipeline({..., limits:{docMs,pageMs}}), PIPELINE_LIMITS
//   L3.4 OS-build degraded      ocr-local-first.js  createLocalPipeline({..., benchmarkOsBuild})
//   L3.5 iCloud realpath        local-paths.js      assertLocalOnlyDir(dir, {home}) -> realpath | throws E_CLOUD_SYNCED_DIR
//   L3.6 D10 street-line hold   pii-local-verify.js verifyLocal({..., streetLineCheck}) -> residual {kind:'address', surface:'street_line'}
// Contract choices recorded in the plan §11: "class A" = the cloud-text classes; an OS build that differs from the
// benchmark build holds class-A docs as 'vision_unavailable' (the OCR is unproven on this build) while local-only docs
// still run; `benchmarkOsBuild` absent = no gate (R6 back-compat), present-but-null = never benchmarked = gate.
// SYNTHETIC only. Expected now: every test fails with "Cannot find module" for the module it loads.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { load } from './support/load.mjs';
import { generateDoc, idealRedaction } from './support/synthetic-docs.mjs';

const pipe = () => load('ocr-local-first.js');
const model = () => load('pii-local-model.js');
const verify = () => load('pii-local-verify.js');
const paths = () => load('local-paths.js');
const pdf = Buffer.from('%PDF-1.4 synthetic-2945-l3');
const at = (text, s, kind) => { const i = text.indexOf(s); if (i < 0) throw new Error(`fixture: ${s} not in text`); return { kind, start: i, end: i + s.length }; };
const slice = (text, sp) => text.slice(sp.start, sp.end);

// ── L3.1 post-filter ────────────────────────────────────────────────────────────────────────────────
describe('L3.1 postFilterSpans: the model may only ADD masks, and only on the right things', () => {
  it('drops spans on already-masked forms (star run, X run, mask tokens), so the last 4 survives', async () => {
    const { postFilterSpans } = await pipe();
    const text = 'VISA ************1111\nCard XXXX-XXXX-XXXX-4444\nRouting [REDACTED-ROUTING]\nSSN XXX-XX-4321\nAcct ****9012';
    const spans = [
      at(text, '************1111', 'card'), at(text, 'XXXX-XXXX-XXXX-4444', 'card'), at(text, '[REDACTED-ROUTING]', 'routing'),
      at(text, 'XXX-XX-4321', 'ssn'), at(text, '****9012', 'bank_account'),
    ];
    expect(postFilterSpans(text, spans)).toEqual([]);
  });
  it('trims an address span back to the street line: city/state/ZIP stay visible', async () => {
    const { postFilterSpans } = await pipe();
    const text = 'Ship to: Pat Example, 123 Example St Apt 4, Springfield, IL 62701';
    const out = postFilterSpans(text, [at(text, '123 Example St Apt 4, Springfield, IL 62701', 'address')]);
    expect(out).toHaveLength(1);
    expect(slice(text, out[0])).toBe('123 Example St Apt 4');
  });
  it('trims a multi-line address span to the street line only', async () => {
    const { postFilterSpans } = await pipe();
    const text = 'Bill to: Pat Example\n         4832 Mockup Way Apt 30\n         Salem, MA 01970';
    const out = postFilterSpans(text, [at(text, '4832 Mockup Way Apt 30\n         Salem, MA 01970', 'address')]);
    expect(out.map((s) => slice(text, s))).toEqual(['4832 Mockup Way Apt 30']);
  });
  it('an address span that is ONLY city/state/ZIP is dropped', async () => {
    const { postFilterSpans } = await pipe();
    const text = 'Ship to: Pat Example\nSpringfield, IL 62701';
    expect(postFilterSpans(text, [at(text, 'Springfield, IL 62701', 'address')])).toEqual([]);
  });
  it('never masks an EIN, an NPI or this year\'s AGI (whatever kind the model calls them)', async () => {
    const { postFilterSpans } = await pipe();
    const text = 'Example Consulting LLC  EIN 98-7654321\nProvider NPI 1234567893\nAdjusted gross income (line 11) 64,210\nFEIN 98-1234567';
    const spans = [at(text, '98-7654321', 'ssn'), at(text, '1234567893', 'medical_id'), at(text, '64,210', 'agi'), at(text, '98-1234567', 'bank_account')];
    expect(postFilterSpans(text, spans)).toEqual([]);
  });
  // lib#143 T2 r3 (Paul, 2026-12-14): FLIPPED — no business-header keep; the merchant street is masked too (over-masking is fine).
  it('masks every model-reported street, the merchant header street included (a name with no number is not a street)', async () => {
    const { postFilterSpans } = await pipe();
    const text = 'EXAMPLE HARDWARE #0412\n500 Market Ave, Springfield, IL 62701\nTel (217) 555-0134\nShip to: Pat Example, 77 Sample Ave, Salem, MA 01970';
    const spans = [at(text, 'EXAMPLE HARDWARE', 'address'), at(text, '500 Market Ave', 'address'), at(text, '77 Sample Ave', 'address')];
    expect(postFilterSpans(text, spans).map((s) => slice(text, s))).toEqual(['500 Market Ave', '77 Sample Ave']);
  });
  it('passes real private spans through untouched (SSN, card, medical id, diagnosis, person street)', async () => {
    const { postFilterSpans } = await pipe();
    const d = generateDoc('medical', 7);
    const spans = d.spans.map(({ kind, start, end }) => ({ kind, start, end }));
    expect(postFilterSpans(d.text, spans)).toEqual(spans);
  });
  it('the pipeline applies it: a model that flags an already-masked card does not cost the receipt its last 4', async () => {
    const { createLocalPipeline } = await pipe();
    const text = 'EXAMPLE HARDWARE #0412\nDate 2026-11-03\nTOTAL $30.91\nVISA ************1111';
    const run = createLocalPipeline({
      localOcr: vi.fn(async () => ({ ok: true, text, pages: [{ page: 1 }], engine: 'vision', osBuild: '25G83' })),
      rules: (t) => ({ text: t, findings: [], counts: {} }),
      model: { detect: vi.fn(async (t) => ({ ok: true, spans: [at(t, '************1111', 'card')], docClass: 'receipt', confidence: 0.95 })) },
      verify: vi.fn(async () => ({ ok: true, residual: [] })),
    });
    const r = await run(pdf, { kind: 'pdf' });
    expect(r.ok).toBe(true);
    expect(r.text).toContain('************1111');
  });
});

// ── L3.2 llama-server lifecycle ─────────────────────────────────────────────────────────────────────
function fakeChild() {
  const c = { killed: false, signals: [], pid: 4242 };
  c.kill = vi.fn((sig) => { c.killed = true; c.signals.push(sig ?? 'SIGTERM'); return true; });
  c.once = vi.fn(); c.on = vi.fn();
  return c;
}
function tinyModel() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-l3-model-'));
  const p = path.join(dir, 'tiny.gguf');
  fs.writeFileSync(p, 'synthetic weights l3');
  return { dir, p, sha: crypto.createHash('sha256').update('synthetic weights l3').digest('hex') };
}
const healthy = () => vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ status: 'ok' }) }));
const refused = () => vi.fn(async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; });

describe('L3.2 createLlamaServerManager: on-demand, SHA-checked, sandboxed, loopback, always stoppable', () => {
  async function manager(over = {}) {
    const { createLlamaServerManager } = await model();
    const m = tinyModel();
    const child = fakeChild();
    let spawned = false; // the fake server answers only once our child is spawned (an earlier answer is an orphan: r2)
    const spawn = vi.fn(() => { spawned = true; return child; });
    const up = healthy();
    const fetchAfterSpawn = vi.fn(async (...a) => { if (!spawned) return refused()(); return up(...a); });
    const mgr = createLlamaServerManager({
      binary: '/opt/homebrew/bin/llama-server', modelPath: m.p, sha256: m.sha, port: 8089,
      spawn, fetch: fetchAfterSpawn, startTimeoutMs: 300, pollMs: 10, ...over,
    });
    return { mgr, spawn, child, m };
  }
  it('start: verifies the SHA, spawns the sandboxed argv, waits for /health, returns the loopback baseUrl', async () => {
    const { mgr, spawn, m } = await manager();
    const r = await mgr.start();
    expect(r).toEqual({ ok: true, baseUrl: 'http://127.0.0.1:8089' });
    const [cmd, argv] = spawn.mock.calls[0];
    expect(cmd).toBe('sandbox-exec');
    expect(argv.join(' ')).toMatch(/--host 127\.0\.0\.1/);
    expect(argv.join(' ')).toMatch(/\(deny network/);
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('SHA mismatch: never spawns, start -> {ok:false, reason:"local_model_unavailable"}, health failed/model_sha_mismatch', async () => {
    const { mgr, spawn, m } = await manager({ sha256: '0'.repeat(64) });
    expect(await mgr.start()).toEqual({ ok: false, reason: 'local_model_unavailable' });
    expect(spawn).not.toHaveBeenCalled();
    const h = mgr.health();
    expect(h).toMatchObject({ module: 'pii-local-model', status: 'failed' });
    expect(h.checks.map((c) => c.id)).toContain('model_sha_mismatch');
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('model file missing: never spawns, local_model_unavailable', async () => {
    const { mgr, spawn, m } = await manager({ modelPath: '/nonexistent/synthetic.gguf' });
    expect(await mgr.start()).toEqual({ ok: false, reason: 'local_model_unavailable' });
    expect(spawn).not.toHaveBeenCalled();
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('server never becomes healthy within startTimeoutMs: child is killed, local_model_unavailable', async () => {
    const { mgr, child, m } = await manager({ fetch: refused(), startTimeoutMs: 80 });
    const t0 = Date.now();
    expect(await mgr.start()).toEqual({ ok: false, reason: 'local_model_unavailable' });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(child.kill).toHaveBeenCalled();
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('spawn throws (binary missing): local_model_unavailable, no exception escapes', async () => {
    const { mgr, m } = await manager({ spawn: vi.fn(() => { const e = new Error('spawn ENOENT'); e.code = 'ENOENT'; throw e; }) });
    expect(await mgr.start()).toEqual({ ok: false, reason: 'local_model_unavailable' });
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('stop: kills the child and is idempotent; health is degraded (unscanned) while up and reports the sha prefix only', async () => {
    const { mgr, child, m } = await manager();
    await mgr.start();
    const up = mgr.health();
    // #2945 L4b.4 r1.2: a running server's network window is not scanned yet, so the module is degraded, not ok
    expect(up).toMatchObject({ module: 'pii-local-model', status: 'degraded' });
    expect(up.checks.filter((c) => !c.ok).map((c) => c.id)).toEqual(['net_check_unscanned']);
    expect(JSON.stringify(up)).toContain(m.sha.slice(0, 12));
    expect(JSON.stringify(up)).not.toContain(m.sha);
    await mgr.stop();
    await mgr.stop();
    expect(child.kill).toHaveBeenCalledTimes(1);
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('refuses a non-loopback host or a model outside an absolute path at construction', async () => {
    const { createLlamaServerManager } = await model();
    expect(() => createLlamaServerManager({ binary: 'llama-server', modelPath: 'rel.gguf', sha256: 'a'.repeat(64), port: 8089, spawn: vi.fn(), fetch: healthy() }))
      .toThrow();
  });
});

describe('L3.2b server down at pipeline time -> HELD, never a cloud fallback', () => {
  it('no model client at all -> held local_model_timeout', async () => {
    const { createLocalPipeline } = await pipe();
    const d = generateDoc('receipt', 51);
    const run = createLocalPipeline({
      localOcr: vi.fn(async () => ({ ok: true, text: d.text, pages: [{ page: 1 }], engine: 'vision', osBuild: '25G83' })),
      rules: (t) => ({ text: t, findings: [], counts: {} }),
      model: null,
      verify: vi.fn(async () => ({ ok: true, residual: [] })),
    });
    expect(await run(pdf, { kind: 'pdf' })).toMatchObject({ ok: false, held: true, reason: 'local_model_timeout' });
  });
});

// ── L3.3 timeouts ───────────────────────────────────────────────────────────────────────────────────
describe('L3.3 per-document and per-page time caps -> HELD local_model_timeout', () => {
  const base = (d, over = {}) => ({
    localOcr: vi.fn(async () => ({ ok: true, text: d.text, pages: [{ page: 1 }], engine: 'vision', osBuild: '25G83' })),
    rules: (t) => ({ text: t, findings: [], counts: {} }),
    model: { detect: vi.fn(() => new Promise(() => {})) },
    verify: vi.fn(async () => ({ ok: true, residual: [] })),
    ...over,
  });
  it('PIPELINE_LIMITS defaults are 60 s per document and 15 s per page (plan §5)', async () => {
    const { PIPELINE_LIMITS } = await pipe();
    expect(PIPELINE_LIMITS).toMatchObject({ docMs: 60_000, pageMs: 15_000 });
  });
  it('a model that never answers is cut off at the per-page cap', async () => {
    const { createLocalPipeline } = await pipe();
    const run = createLocalPipeline({ ...base(generateDoc('receipt', 52)), limits: { docMs: 5000, pageMs: 60 } });
    const t0 = Date.now();
    expect(await run(pdf, { kind: 'pdf' })).toMatchObject({ ok: false, held: true, reason: 'local_model_timeout' });
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it('the per-document cap wins over pages x per-page', async () => {
    const { createLocalPipeline } = await pipe();
    const d = generateDoc('receipt', 53);
    const pages = Array.from({ length: 50 }, (_, i) => ({ page: i + 1 }));
    const run = createLocalPipeline({
      ...base(d, { localOcr: vi.fn(async () => ({ ok: true, text: d.text, pages, engine: 'vision', osBuild: '25G83' })) }),
      limits: { docMs: 80, pageMs: 1000 },
    });
    const t0 = Date.now();
    expect(await run(pdf, { kind: 'pdf' })).toMatchObject({ ok: false, held: true, reason: 'local_model_timeout' });
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it('a held timeout carries no text', async () => {
    const { createLocalPipeline } = await pipe();
    const run = createLocalPipeline({ ...base(generateDoc('tax', 54)), limits: { docMs: 50, pageMs: 50 } });
    expect((await run(pdf, { kind: 'pdf' })).text).toBeUndefined();
  });
});

// ── L3.4 OS-build degraded ──────────────────────────────────────────────────────────────────────────
describe('L3.4 macOS build differs from the benchmark build: class-A (cloud-text) docs HELD, local-only still runs', () => {
  async function runFor(doc, benchmarkOsBuild, osBuild) {
    const { createLocalPipeline } = await pipe();
    const opts = {
      localOcr: vi.fn(async () => ({ ok: true, text: doc.text, pages: [{ page: 1 }], engine: 'vision', osBuild })),
      rules: (t) => { let x = t; for (const s of doc.spans) x = x.split(s.value).join(s.mask); return { text: x, findings: [], counts: {} }; },
      model: { detect: vi.fn(async () => ({ ok: true, spans: [], docClass: doc.docClass, confidence: 0.95 })) },
      verify: vi.fn(async () => ({ ok: true, residual: [] })),
    };
    if (benchmarkOsBuild !== undefined) opts.benchmarkOsBuild = benchmarkOsBuild;
    return createLocalPipeline(opts)(pdf, { kind: 'pdf' });
  }
  it('receipt on a different build -> held vision_unavailable', async () => {
    expect(await runFor(generateDoc('receipt', 61), '25G83', '25H12')).toMatchObject({ ok: false, held: true, reason: 'vision_unavailable' });
  });
  it('invoice with benchmarkOsBuild null (never benchmarked) -> held vision_unavailable', async () => {
    expect(await runFor(generateDoc('invoice', 62), null, '25G83')).toMatchObject({ ok: false, held: true, reason: 'vision_unavailable' });
  });
  it('medical (local-only) on a different build still completes: nothing leaves the machine anyway', async () => {
    const d = generateDoc('medical', 63);
    expect(await runFor(d, '25G83', '25H12')).toMatchObject({ ok: true, docClass: 'medical' });
  });
  it('same build -> receipt completes', async () => {
    expect(await runFor(generateDoc('receipt', 64), '25G83', '25G83')).toMatchObject({ ok: true, docClass: 'receipt' });
  });
});

// ── L3.5 iCloud realpath refusal ────────────────────────────────────────────────────────────────────
describe('L3.5 assertLocalOnlyDir: drop / release folders must resolve outside iCloud', () => {
  function fakeHome() {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pii-l3-home-')));
    const mobile = path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Intake Tray');
    const cloud = path.join(home, 'Library', 'CloudStorage', 'GoogleDrive-synthetic', 'tray');
    const local = path.join(home, 'claude', 'intake', 'drop');
    for (const d of [mobile, cloud, local]) fs.mkdirSync(d, { recursive: true });
    const link = path.join(home, 'claude', 'shared-tray');
    fs.symlinkSync(mobile, link);
    return { home, mobile, cloud, local, link };
  }
  it('a plain local folder is accepted and its realpath returned', async () => {
    const { assertLocalOnlyDir } = await paths();
    const h = fakeHome();
    expect(assertLocalOnlyDir(h.local, { home: h.home })).toBe(h.local);
    fs.rmSync(h.home, { recursive: true, force: true });
  });
  it.each(['mobile', 'cloud', 'link'])('refuses %s with E_CLOUD_SYNCED_DIR (symlinks are resolved first)', async (which) => {
    const { assertLocalOnlyDir } = await paths();
    const h = fakeHome();
    let err;
    try { assertLocalOnlyDir(h[which], { home: h.home }); } catch (e) { err = e; }
    expect(err?.code).toBe('E_CLOUD_SYNCED_DIR');
    expect(String(err?.message)).not.toContain(h.home); // no paths in errors (they reach logs)
    fs.rmSync(h.home, { recursive: true, force: true });
  });
  it('a missing folder is refused (E_DIR_MISSING), never created as a side effect', async () => {
    const { assertLocalOnlyDir } = await paths();
    const h = fakeHome();
    const missing = path.join(h.home, 'nope');
    let err;
    try { assertLocalOnlyDir(missing, { home: h.home }); } catch (e) { err = e; }
    expect(err?.code).toBe('E_DIR_MISSING');
    expect(fs.existsSync(missing)).toBe(false);
    fs.rmSync(h.home, { recursive: true, force: true });
  });
});

// ── L3.6 D10 street-line hold ───────────────────────────────────────────────────────────────────────
describe('L3.6 D10: cloud-bound text with a person-shaped street line outside the business header is a residual', () => {
  const tess = (t) => vi.fn(async () => t);
  it('an unmasked bill-to street line (the L2 invoice escape) -> residual {kind:"address", surface:"street_line"}', async () => {
    const { verifyLocal } = await verify();
    const d = generateDoc('invoice', 71);
    const street = d.spans.find((s) => s.kind === 'address').value;
    const leaked = idealRedaction(d).replace('[REDACTED-ADDRESS]', street);
    const r = await verifyLocal({ buffer: pdf, redactedText: leaked, kind: 'pdf', docClass: 'invoice', deps: { tesseract: tess('') } });
    expect(r.ok).toBe(false);
    expect(r.residual).toContainEqual({ kind: 'address', surface: 'street_line' });
    expect(JSON.stringify(r)).not.toContain(street);
  });
  it('an unlabelled street line on its own anywhere below the header is also held', async () => {
    const { verifyLocal } = await verify();
    const text = 'EXAMPLE HARDWARE #0412\n500 Market Ave, Springfield, IL 62701\nDate 2026-11-03\nTOTAL $30.91\nPat Example\n77 Sample Ave Apt 3\nSalem, MA 01970';
    const r = await verifyLocal({ buffer: pdf, redactedText: text, kind: 'pdf', docClass: 'receipt', deps: { tesseract: tess('') } });
    expect(r.residual).toContainEqual({ kind: 'address', surface: 'street_line' });
  });
  it('the business header street (first two lines) is NOT a residual', async () => {
    const { verifyLocal } = await verify();
    const d = generateDoc('receipt', 72);
    const r = await verifyLocal({ buffer: pdf, redactedText: idealRedaction(d), kind: 'pdf', docClass: 'receipt', deps: { tesseract: tess(d.text) } });
    expect(r).toEqual({ ok: true, residual: [] });
  });
  it('streetLineCheck:false (local-only route) skips D10 but every other check still runs', async () => {
    const { verifyLocal } = await verify();
    const text = 'Example Bank\nPat Example\n77 Sample Ave Apt 3\nSalem, MA 01970\nSSN 987-65-4321';
    const r = await verifyLocal({ buffer: pdf, redactedText: text, kind: 'pdf', streetLineCheck: false, deps: { tesseract: tess('') } });
    expect(r.residual.some((x) => x.surface === 'street_line')).toBe(false);
    expect(r.ok).toBe(false); // the SSN is still caught
  });
  it('the pipeline turns D10 on for cloud-bound classes and off for local-only ones', async () => {
    const { createLocalPipeline } = await pipe();
    for (const [cls, want] of [['receipt', true], ['invoice', true], ['statement', false], ['medical', false]]) {
      const v = vi.fn(async () => ({ ok: true, residual: [] }));
      const run = createLocalPipeline({
        localOcr: vi.fn(async () => ({ ok: true, text: 'SYNTHETIC', pages: [{ page: 1 }], engine: 'vision', osBuild: '25G83' })),
        rules: (t) => ({ text: t, findings: [], counts: {} }),
        model: { detect: vi.fn(async () => ({ ok: true, spans: [], docClass: cls, confidence: 0.95 })) },
        verify: v,
      });
      await run(pdf, { kind: 'pdf' });
      expect(v.mock.calls[0][0].streetLineCheck, cls).toBe(want);
    }
  });
});
