// #2945 #3552 — lib#118 Tier 2 round-1 findings (B1, B3-B5), pinned before the fixes. SYNTHETIC only.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLocalOcr, localOcrHealth, resetLocalOcrStats, CLI_VERSION } from '../../local-ocr.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const exe = process.execPath;
const HELD = { ok: false, held: true, reason: 'vision_unavailable' };
const fakeRun = (code, stdout, extra = {}) => ({ execFile: vi.fn(async () => ({ code, stdout })), cliPath: exe, osBuild: async () => 'b', ...extra });
const okOut = JSON.stringify({ engine: 'vision', version: CLI_VERSION, pages: [{ page: 1, lines: [{ text: 'TOTAL 1.00' }] }] });
const emptyOut = JSON.stringify({ engine: 'vision', version: CLI_VERSION, pages: [{ page: 1, lines: [] }] });
const health = (o = {}) => localOcrHealth({ osBuild: 'b', benchmarkOsBuild: 'b', cliPath: exe, ...o });

describe('B1: health is never ok without a recent success', () => {
  it.each([1, 2, 3, 4])('%i content holds and no success ever -> stale/never_succeeded', async (n) => {
    resetLocalOcrStats();
    for (let i = 0; i < n; i++) await runLocalOcr(Buffer.from('x'), { deps: fakeRun(0, emptyOut) });
    const h = health();
    expect(h.status).toBe('stale');
    expect(h.checks.map((c) => c.id)).toContain('never_succeeded');
  });
  it('a first encrypted document, no success -> not ok', async () => {
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: fakeRun(7, '') });
    expect(health().status).not.toBe('ok');
  });
  it('recent attempts but the last success is older than maxIdleMs -> stale/success_too_old', () => {
    const h = health({ stats: { lastSuccessAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), lastAttemptAt: new Date().toISOString(), consecutiveFailures: 0, consecutiveContentFailures: 2 } });
    expect(h.status).toBe('stale');
    expect(h.checks.map((c) => c.id)).toContain('success_too_old');
  });
  it('a recent success -> ok', async () => {
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: fakeRun(0, okOut) });
    expect(health().status).toBe('ok');
  });
});

describe('B5: encrypted PDFs say nothing about the engine and do not feed the content streak', () => {
  it('five encrypted PDFs after a success -> still ok', async () => {
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: fakeRun(0, okOut) });
    for (let i = 0; i < 5; i++) await runLocalOcr(Buffer.from('x'), { deps: fakeRun(7, '') });
    const h = health();
    expect(h.status).toBe('ok');
    expect(h.last_failure).toBe('encrypted');
  });
});

describe('B4: a stale CLI binary cannot pass silently', () => {
  it('the Swift CLI reports the version the wrapper expects', () => {
    expect(fs.readFileSync(path.join(ROOT, 'local-ocr/vision-ocr.swift'), 'utf8')).toContain(`"${CLI_VERSION}"`);
  });
  it.each([['missing', undefined], ['other', '0.0.1']])('version %s -> held cli_version_mismatch, an engine failure (stale)', async (_, v) => {
    resetLocalOcrStats();
    const out = JSON.stringify({ engine: 'vision', ...(v ? { version: v } : {}), pages: [{ page: 1, lines: [{ text: 'TOTAL 1.00' }] }] });
    expect(await runLocalOcr(Buffer.from('x'), { deps: fakeRun(0, out) })).toEqual(HELD);
    const h = health();
    expect(h.last_failure).toBe('cli_version_mismatch');
    expect(h.status).toBe('stale');
  });
});

describe('B3: the state file is part of health', () => {
  it('a state file that cannot be written -> state_persist_failed, never ok', async () => {
    resetLocalOcrStats();
    const stateFile = path.join(os.tmpdir(), 'pii-3552-no-such-dir', 'sub', 'state.json');
    await runLocalOcr(Buffer.from('x'), { deps: fakeRun(0, okOut, { stateFile }) });
    const h = health();
    expect(h.status).not.toBe('ok');
    expect(h.checks.map((c) => c.id)).toContain('state_persist_failed');
  });
  it('a configured state file that is missing or unreadable -> state_file_unreadable, never ok', () => {
    resetLocalOcrStats();
    const h = health({ stateFile: path.join(os.tmpdir(), 'pii-3552-missing-state.json') });
    expect(h.status).not.toBe('ok');
    expect(h.checks.map((c) => c.id)).toContain('state_file_unreadable');
  });
  it('two writers updating the same state file do not lose each other\'s failures', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-3552-lock-'));
    const stateFile = path.join(dir, 'state.json');
    resetLocalOcrStats();
    const fail = vi.fn(async () => { const e = new Error('x'); e.code = 'ETIMEDOUT'; throw e; });
    await runLocalOcr(Buffer.from('x'), { deps: { execFile: fail, cliPath: exe, osBuild: async () => 'b', stateFile } });
    // another process appends two failures to the file meanwhile
    const other = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    fs.writeFileSync(stateFile, JSON.stringify({ ...other, consecutiveFailures: other.consecutiveFailures + 2 }));
    await runLocalOcr(Buffer.from('x'), { deps: { execFile: fail, cliPath: exe, osBuild: async () => 'b', stateFile } });
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf8')).consecutiveFailures).toBe(4);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
