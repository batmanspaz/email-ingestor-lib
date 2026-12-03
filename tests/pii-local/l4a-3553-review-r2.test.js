// #2945 #3553 — Tier 2 re-check r2 on lib#119 (8428d8e8), pinned before the fix. SYNTHETIC only.
//   SHOULD  a wall clock stepping back never hides a failure (a failure counts unless a TRUSTED success is strictly later)
//   SHOULD  a future / non-ISO timestamp in the state is treated as corrupt by the writer, and heals on the next write
//   NIT     a sidecar line whose `at` is not canonical ISO is sidecar_corrupt (counted), never dropped
//   NIT     a claim older than the age bound is adopted whatever its pid; a claim with no pid on the same rule
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runLocalOcr, localOcrHealth, resetLocalOcrStats, CLI_VERSION } from '../../local-ocr.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, 'support/state-writer.mjs');
const exe = process.execPath;
const okOut = JSON.stringify({ engine: 'vision', version: CLI_VERSION, pages: [{ page: 1, lines: [{ text: 'TOTAL 1.00' }] }] });
const deps = (stateFile, execFile) => ({ execFile, cliPath: exe, osBuild: async () => 'b', stateFile });
const okRun = () => vi.fn(async () => ({ code: 0, stdout: okOut }));
const encrypted = () => vi.fn(async () => ({ code: 7, stdout: '' }));
const timeout = () => vi.fn(async () => { const e = new Error('t'); e.code = 'ETIMEDOUT'; throw e; });
const health = (o = {}) => localOcrHealth({ osBuild: 'b', benchmarkOsBuild: 'b', cliPath: exe, ...o });
const ids = (h) => h.checks.map((c) => c.id);
const childHealth = (stateFile) => JSON.parse(execFileSync(exe, [CHILD, 'health', stateFile], { encoding: 'utf8' }));
const iso = (ms) => new Date(ms).toISOString();
const writeState = (f, o) => fs.writeFileSync(f, JSON.stringify({ lastSuccessAt: null, lastAttemptAt: null, lastFailure: null, consecutiveFailures: 0, consecutiveContentFailures: 0, ...o }));
const line = (ev) => `${JSON.stringify(ev)}\n`;
const readFile = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const age = (f, ms) => { const t = (Date.now() - ms) / 1000; fs.utimesSync(f, t, t); };

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-3553r2-')); dirs.push(d); return path.join(d, 'state.json'); };
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('SHOULD: a clock stepping back never hides a failure', () => {
  it('ok at S persisted; clock steps back 2 min; a new process times out -> counted, not ok', async () => {
    const stateFile = tmp();
    const S = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(S);
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, okRun()) });
    vi.setSystemTime(S - 2 * 60_000); // NTP step back
    resetLocalOcrStats(); // a separate short-lived process
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, timeout()) });
    const back = Date.now();
    expect(readFile(stateFile).consecutiveFailures).toBe(1);
    resetLocalOcrStats();
    const h = health({ stateFile, now: back });
    expect(h.status).not.toBe('ok');
    expect(h.consecutive_failures).toBe(1);
    expect(h.last_failure).toBe('timeout');
    vi.useRealTimers();
    expect(childHealth(stateFile).status).not.toBe('ok');
  });
  it('a reader: state success ahead of its now, pending failure before it -> counted, not ok', () => {
    const stateFile = tmp();
    const now = Date.now();
    writeState(stateFile, { lastSuccessAt: iso(now + 3 * 60_000), lastAttemptAt: iso(now + 3 * 60_000) });
    fs.writeFileSync(`${stateFile}.fail`, line({ t: 'held', cause: 'timeout', at: iso(now - 1000) }));
    resetLocalOcrStats();
    const h = health({ stateFile, now });
    expect(h.status).not.toBe('ok');
    expect(h.consecutive_failures).toBe(1);
    expect(h.last_failure).toBe('timeout');
  });
});

describe('SHOULD: a future or non-ISO state timestamp does not stick', () => {
  const now = Date.now();
  it.each([
    ['30 days in the future', iso(now + 30 * 86_400_000)],
    ['garbage', 'garbage'],
    ['parseable but not canonical ISO', '2099-01-01'],
  ])('lastSuccessAt %s: the next failure is recorded on a fresh state, the next success heals it', async (_, bad) => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: bad, lastAttemptAt: bad });
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, timeout()) });
    const f = readFile(stateFile);
    expect(f.consecutiveFailures).toBe(1);
    expect(f.lastSuccessAt).toBeNull();
    const h = childHealth(stateFile);
    expect(h.status).not.toBe('ok');
    expect(h.consecutive_failures).toBe(1);
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, okRun()) });
    expect(childHealth(stateFile).status).toBe('ok');
  });
  it('lastAttemptAt alone in the future is treated the same', async () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: iso(now - 60_000), lastAttemptAt: iso(now + 30 * 86_400_000) });
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, timeout()) });
    const f = readFile(stateFile);
    expect(f.consecutiveFailures).toBe(1);
    expect(Date.parse(f.lastAttemptAt)).toBeLessThanOrEqual(Date.now());
  });
  it('a reader flags a parseable but non-canonical state timestamp as bad_timestamp', () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: '2026-01-01', lastAttemptAt: '2026-01-01' });
    resetLocalOcrStats();
    expect(ids(health({ stateFile }))).toContain('bad_timestamp');
  });
});

describe('NIT: a sidecar line with a non-ISO `at` is sidecar_corrupt', () => {
  it.each([[''], ['yesterday'], ['2026-12-02'], [12345]])('at=%j -> counted as sidecar_corrupt, by a reader and after a fold', async (at) => {
    const stateFile = tmp();
    const now = Date.now();
    writeState(stateFile, { lastSuccessAt: iso(now - 60_000), lastAttemptAt: iso(now - 60_000) });
    fs.writeFileSync(`${stateFile}.fail`, line({ t: 'held', cause: 'timeout', at }));
    resetLocalOcrStats();
    const h = health({ stateFile, now: now + 1000 });
    expect(h.status).not.toBe('ok');
    expect(h.consecutive_failures).toBe(1);
    expect(h.last_failure).toBe('sidecar_corrupt');
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, encrypted()) });
    expect(readFile(stateFile).consecutiveFailures).toBe(1);
    expect(childHealth(stateFile).status).not.toBe('ok');
  });
});

describe('NIT: old claims are adopted whatever their pid', () => {
  const now = Date.now();
  const T0 = iso(now - 30 * 60_000);
  const T1 = iso(now - 20 * 60_000);
  it('a claim of a LIVE pid older than the age bound is adopted', async () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: T0, lastAttemptAt: T0 });
    const claim = `${stateFile}.fail.${process.ppid}.abc.claim`;
    fs.writeFileSync(claim, line({ t: 'held', cause: 'timeout', at: T1 }), { mode: 0o600 });
    age(claim, 20 * 60_000);
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, encrypted()) });
    expect(fs.existsSync(claim)).toBe(false);
    expect(readFile(stateFile).consecutiveFailures).toBe(1);
    expect(ids(childHealth(stateFile))).not.toContain('state_persist_failed');
  });
  it('a claim with no parseable pid: left alone while young, adopted once old', async () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: T0, lastAttemptAt: T0 });
    const claim = `${stateFile}.fail.weird.claim`;
    fs.writeFileSync(claim, line({ t: 'held', cause: 'timeout', at: T1 }), { mode: 0o600 });
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, encrypted()) });
    expect(fs.existsSync(claim)).toBe(true);
    expect(ids(childHealth(stateFile))).toContain('state_persist_failed');
    age(claim, 20 * 60_000);
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, encrypted()) });
    expect(fs.existsSync(claim)).toBe(false);
    expect(readFile(stateFile).consecutiveFailures).toBe(1);
  });
});
