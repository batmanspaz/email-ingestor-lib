// #2945 tasks.db #3551 (blocks L4): lib#114 round-3 findings, split out after the §10.1 cap. SYNTHETIC values only.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createLlamaServerManager } from '../../pii-local-model.js';
import { createLocalPipeline } from '../../ocr-local-first.js';

const pdf = Buffer.from('%PDF-1.4 synthetic-2945-3551');
const base = (text) => ({
  localOcr: vi.fn(async () => ({ ok: true, text, pages: [{ page: 1 }], engine: 'vision', osBuild: '25G83' })),
  rules: (t) => ({ text: t, findings: [], counts: {} }),
  model: { detect: vi.fn(async () => ({ ok: true, spans: [], docClass: 'receipt', confidence: 0.95, unresolved: 0 })) },
  verify: vi.fn(async () => ({ ok: true, residual: [] })),
});

describe('#3551: tax forms and passport pages the model calls a receipt never go to the cloud', () => {
  it.each([
    'FORM SSA-1099 - SOCIAL SECURITY BENEFIT STATEMENT\nBeneficiary SAMPLE PERSON',
    'Form RRB-1099\nPayer RAILROAD RETIREMENT BOARD',
    '1099-C Cancellation of Debt\nCreditor EXAMPLE BANK',
    '1099-DA Digital Asset Proceeds\nBroker EXAMPLE',
    '1099 NEC\nPayer ACME',
    'Consolidated 1099 Tax Statement 2025\nEXAMPLE BROKERAGE',
    'PASSPORT\nUnited States of America\nSurname DOE',
  ])('%j is held', async (text) => {
    const r = await createLocalPipeline(base(text))(pdf, { kind: 'pdf' });
    expect(r.ok === false || r.route === 'local_only').toBe(true);
  });
});

describe('#3551: stop() then start() waits for our own child to exit before the port check', () => {
  it('a child that keeps answering /health until its exit event is not mistaken for an orphan', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-3551-'));
    const p = path.join(dir, 'tiny.gguf');
    fs.writeFileSync(p, 'synthetic weights 3551');
    const sha = crypto.createHash('sha256').update('synthetic weights 3551').digest('hex');
    let alive = 0; // number of our children still answering
    const spawn = vi.fn(() => {
      const c = { handlers: {} };
      c.on = vi.fn((ev, fn) => { c.handlers[ev] = fn; return c; });
      c.kill = vi.fn(() => { setTimeout(() => { alive -= 1; c.handlers.exit?.(0); }, 50); return true; });
      setTimeout(() => { alive += 1; }, 2);
      return c;
    });
    const f = vi.fn(async () => { if (alive > 0) return { ok: true, status: 200 }; throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); });
    const mgr = createLlamaServerManager({ binary: '/bin/llama-server', modelPath: p, sha256: sha, port: 8089, spawn, fetch: f, startTimeoutMs: 500, pollMs: 5, killGraceMs: 300 });
    expect((await mgr.start()).ok).toBe(true);
    await mgr.stop();
    expect((await mgr.start()).ok).toBe(true);
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
