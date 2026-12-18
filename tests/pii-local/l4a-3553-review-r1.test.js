// #2945 #3553 — Tier 2 review r1 on lib#119 (6c51644c), pinned before the fix. SYNTHETIC only.
//   SHOULD  the fold never lets an OLDER change override newer state (no false ok, no timestamps moving backwards)
//   NIT     an orphaned `<state>.fail.<pid>.claim` is seen by readers and adopted by the next writer
//   NIT     a sidecar that exists but cannot be read is not ok (only ENOENT means "no sidecar")
//   NIT     no state file yet: the in-memory stats and the sidecar must not count the same failure twice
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
const holdLock = (stateFile) => fs.writeFileSync(`${stateFile}.lock`, '');
const iso = (ms) => new Date(ms).toISOString();
const writeState = (f, o) => fs.writeFileSync(f, JSON.stringify({ lastSuccessAt: null, lastAttemptAt: null, lastFailure: null, consecutiveFailures: 0, consecutiveContentFailures: 0, ...o }));
const line = (ev) => `${JSON.stringify(ev)}\n`;
const readFile = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
/** A pid that is certainly not running: a child that has already exited. */
const deadPid = () => Number(execFileSync(exe, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }));

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-3553r1-')); dirs.push(d); return path.join(d, 'state.json'); };
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) { try { fs.chmodSync(d, 0o700); for (const f of fs.readdirSync(d)) fs.chmodSync(path.join(d, f), 0o700); } catch { /* gone */ } fs.rmSync(d, { recursive: true, force: true }); }
});

describe('SHOULD: an older change never overrides newer state', () => {
  const now = Date.now();
  const T0 = iso(now - 30 * 60_000); // an old success
  const T1 = iso(now - 20 * 60_000); // the pending (older) change
  const T2 = iso(now - 10 * 60_000); // the persisted (newer) change

  it('timeout@T2 persisted, ok@T1 pending -> health is not ok, timestamps never move back', () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: T0, lastAttemptAt: T2, lastFailure: 'timeout', consecutiveFailures: 1 });
    fs.writeFileSync(`${stateFile}.fail`, line({ t: 'ok', at: T1 }));
    resetLocalOcrStats();
    for (const h of [health({ stateFile, now }), childHealth(stateFile)]) {
      expect(h.status).not.toBe('ok');
      expect(ids(h)).toContain('failing_since_last_success');
      expect(h.consecutive_failures).toBe(1);
      expect(h.last_attempt_at).toBe(T2);
      expect(h.last_failure).toBe('timeout');
    }
  });
  it('the same order folded by the next writer: the persisted failure survives the fold', async () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: T0, lastAttemptAt: T2, lastFailure: 'timeout', consecutiveFailures: 1 });
    fs.writeFileSync(`${stateFile}.fail`, line({ t: 'ok', at: T1 }));
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, encrypted()) });
    const f = readFile(stateFile);
    expect(f.consecutiveFailures).toBe(1);
    expect(Date.parse(f.lastSuccessAt)).toBeLessThan(Date.parse(T2));
    expect(fs.existsSync(`${stateFile}.fail`)).toBe(false);
    expect(childHealth(stateFile).status).not.toBe('ok');
  });
  // Superseded by #3560 (lib#119 r3 NIT): a PENDING failure's order against the state is untrusted, so it always counts
  // (fail closed: a possible false stale, never a false ok). Timestamps still never move back.
  it('mirror: success@T2 persisted, held@T1 pending -> counted (#3560), timestamps never move back', async () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: T2, lastAttemptAt: T2 });
    fs.writeFileSync(`${stateFile}.fail`, line({ t: 'held', cause: 'timeout', at: T1 }));
    resetLocalOcrStats();
    for (const h of [health({ stateFile, now }), childHealth(stateFile)]) {
      expect(ids(h)).toContain('failing_since_last_success');
      expect(h.consecutive_failures).toBe(1);
      expect(h.last_success_at).toBe(T2);
      expect(h.last_attempt_at).toBe(T2);
    }
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, encrypted()) });
    const f = readFile(stateFile);
    expect(f.consecutiveFailures).toBe(1);
    expect(f.lastSuccessAt).toBe(T2);
  });
  it('a pending failure AFTER the last success but before a newer persisted failure still counts', () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: T0, lastAttemptAt: T2, lastFailure: 'timeout', consecutiveFailures: 1 });
    fs.writeFileSync(`${stateFile}.fail`, line({ t: 'held', cause: 'spawn_error', at: T1 }));
    resetLocalOcrStats();
    const h = childHealth(stateFile);
    expect(h.consecutive_failures).toBe(2);
    expect(h.last_failure).toBe('timeout'); // the newest failure stays the reported one
    expect(h.last_attempt_at).toBe(T2);
  });
  it("a writer's own change that is older than the state (it waited for the lock) never overrides it", async () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: T0, lastAttemptAt: T2, lastFailure: 'timeout', consecutiveFailures: 1 });
    resetLocalOcrStats();
    vi.useFakeTimers({ toFake: ['Date'] });
    // the success was stamped 1 s before T2, the lock came later (r2: a state more than MAX_CLOCK_SKEW_MS ahead
    // of the writer is corrupt and restarts fresh, so the older-own-change case is within the skew bound)
    vi.setSystemTime(Date.parse(T2) - 1000);
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, okRun()) });
    vi.useRealTimers();
    const f = readFile(stateFile);
    expect(f.consecutiveFailures).toBe(1);
    expect(f.lastAttemptAt).toBe(T2);
    expect(childHealth(stateFile).status).not.toBe('ok');
  });
});

describe('NIT: orphaned claim files are seen and adopted', () => {
  const now = Date.now();
  const T0 = iso(now - 30 * 60_000);
  const T1 = iso(now - 20 * 60_000);

  it('a reader counts a claim left by a dead writer as pending + state_persist_failed', () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: T0, lastAttemptAt: T0 });
    fs.writeFileSync(`${stateFile}.fail.${deadPid()}.claim`, line({ t: 'held', cause: 'timeout', at: T1 }), { mode: 0o600 });
    resetLocalOcrStats();
    for (const h of [health({ stateFile, now }), childHealth(stateFile)]) {
      expect(h.status).not.toBe('ok');
      expect(ids(h)).toContain('state_persist_failed');
      expect(h.consecutive_failures).toBe(1);
    }
  });
  it('the next writer adopts a dead writer\'s claim, folds it, and removes it', async () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: T0, lastAttemptAt: T0 });
    const claim = `${stateFile}.fail.${deadPid()}.claim`;
    fs.writeFileSync(claim, line({ t: 'held', cause: 'timeout', at: T1 }), { mode: 0o600 });
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, encrypted()) });
    expect(readFile(stateFile).consecutiveFailures).toBe(1);
    expect(fs.existsSync(claim)).toBe(false);
    expect(childHealth(stateFile).status).not.toBe('ok');
  });
  it('a claim of a LIVE other process is counted by readers but left alone by writers', async () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: T0, lastAttemptAt: T0 });
    const claim = `${stateFile}.fail.${process.ppid}.claim`;
    fs.writeFileSync(claim, line({ t: 'held', cause: 'timeout', at: T1 }), { mode: 0o600 });
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, encrypted()) });
    expect(fs.existsSync(claim)).toBe(true);
    expect(ids(childHealth(stateFile))).toContain('state_persist_failed');
  });
  it("a leftover claim of this same process is adopted, never overwritten by the next claim rename", async () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: T0, lastAttemptAt: T0 });
    fs.writeFileSync(`${stateFile}.fail.${process.pid}.claim`, line({ t: 'held', cause: 'timeout', at: T1 }), { mode: 0o600 });
    fs.writeFileSync(`${stateFile}.fail`, line({ t: 'held', cause: 'spawn_error', at: iso(now - 15 * 60_000) }), { mode: 0o600 });
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, encrypted()) });
    expect(readFile(stateFile).consecutiveFailures).toBe(2);
    expect(fs.readdirSync(path.dirname(stateFile)).filter((n) => n.includes('.fail'))).toEqual([]);
  });
});

describe('NIT: only ENOENT means "no sidecar"', () => {
  const now = Date.now();
  it('a sidecar that exists but cannot be read (a directory) -> not ok', () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: iso(now - 60_000), lastAttemptAt: iso(now - 60_000) });
    fs.mkdirSync(`${stateFile}.fail`);
    resetLocalOcrStats();
    for (const h of [health({ stateFile, now }), childHealth(stateFile)]) {
      expect(h.status).not.toBe('ok');
      expect(ids(h)).toContain('sidecar_unreadable');
    }
  });
  it.skipIf(process.getuid?.() === 0)('a sidecar with no read permission -> not ok', () => {
    const stateFile = tmp();
    writeState(stateFile, { lastSuccessAt: iso(now - 60_000), lastAttemptAt: iso(now - 60_000) });
    fs.writeFileSync(`${stateFile}.fail`, line({ t: 'held', cause: 'timeout', at: iso(now - 30_000) }));
    fs.chmodSync(`${stateFile}.fail`, 0o000);
    resetLocalOcrStats();
    const h = childHealth(stateFile);
    expect(h.status).not.toBe('ok');
    expect(ids(h)).toContain('sidecar_unreadable');
  });
});

describe('NIT: no state file yet -> the same failure is counted once', () => {
  it('first ever run, lock held, one timeout -> 1 in this process and in a fresh one', async () => {
    const stateFile = tmp();
    resetLocalOcrStats();
    holdLock(stateFile);
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, timeout()) });
    const mine = health({ stateFile });
    expect(mine.consecutive_failures).toBe(1);
    expect(mine.status).not.toBe('ok');
    expect(childHealth(stateFile).consecutive_failures).toBe(1);
  });
});
