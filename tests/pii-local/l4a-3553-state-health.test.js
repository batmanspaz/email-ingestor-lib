// #2945 #3553 — lib#118 round-2 findings on local-ocr state-file health, pinned before the fix. SYNTHETIC only.
//   (a) a persist failure is visible to a SEPARATE reader process (sidecar `<state>.fail`, unwritable state dir)
//   (b) a failure that could not be persisted is never erased by a later persist (the sidecar is folded in first)
//   (c) an unparseable / future timestamp or a wrongly typed state file is never ok (bad_timestamp / state_corrupt)
//   (d) real lock tests: a held lock hits the retry limit, an abandoned lock is broken, two real processes
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork, execFileSync } from 'node:child_process';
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
/** Health as a separate process sees it: a real child process with empty in-memory stats. */
const childHealth = (stateFile) => JSON.parse(execFileSync(exe, [CHILD, 'health', stateFile], { encoding: 'utf8' }));
const holdLock = (stateFile, ageMs = 0) => {
  fs.writeFileSync(`${stateFile}.lock`, '');
  if (ageMs) { const t = (Date.now() - ageMs) / 1000; fs.utimesSync(`${stateFile}.lock`, t, t); }
};

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-3553-')); dirs.push(d); return path.join(d, 'state.json'); };
afterEach(() => {
  for (const d of dirs.splice(0)) { try { fs.chmodSync(d, 0o700); } catch { /* gone */ } fs.rmSync(d, { recursive: true, force: true }); }
});

describe('(a) a persist failure is visible to a separate reader process', () => {
  it('lock busy past the retry budget -> a fresh process reports state_persist_failed, never ok', async () => {
    const stateFile = tmp();
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, okRun()) });
    expect(childHealth(stateFile).status).toBe('ok');
    holdLock(stateFile);
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, timeout()) });
    const h = childHealth(stateFile);
    expect(h.status).not.toBe('ok');
    expect(ids(h)).toContain('state_persist_failed');
    expect(h.consecutive_failures).toBe(1); // the pending failure is counted, not only flagged
    expect(h.last_failure).toBe('timeout');
  });
  it('the same, read in-process after the stats are reset (what a fresh reader holds)', async () => {
    const stateFile = tmp();
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, okRun()) });
    holdLock(stateFile);
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, timeout()) });
    resetLocalOcrStats();
    const h = health({ stateFile });
    expect(h.status).not.toBe('ok');
    expect(ids(h)).toContain('state_persist_failed');
  });
  it('the sidecar holds cause codes, counts and timestamps only (mode 0600)', async () => {
    const stateFile = tmp();
    resetLocalOcrStats();
    holdLock(stateFile);
    await runLocalOcr(Buffer.from('SSN 123-45-6789'), { deps: deps(stateFile, timeout()) });
    const side = `${stateFile}.fail`;
    expect(fs.existsSync(side)).toBe(true);
    expect(fs.statSync(side).mode & 0o777).toBe(0o600);
    const raw = fs.readFileSync(side, 'utf8');
    expect(raw).not.toMatch(/123-45|6789|SSN|state\.json|\//); // ISO timestamps carry no 4-digit run but the year
  });
  it.skipIf(process.getuid?.() === 0)('a state dir that is no longer writable -> a fresh process reports state_dir_unwritable, never ok', async () => {
    const stateFile = tmp();
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, okRun()) });
    fs.chmodSync(path.dirname(stateFile), 0o500);
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, timeout()) }); // cannot persist, cannot write a sidecar either
    const h = childHealth(stateFile);
    expect(h.status).not.toBe('ok');
    expect(ids(h)).toContain('state_dir_unwritable');
  });
});

describe('(b) a failure that could not be persisted is never erased by a later persist', () => {
  it('success persisted -> timeout under a held lock -> encrypted run persists -> still not ok', async () => {
    const stateFile = tmp();
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, okRun()) });
    holdLock(stateFile);
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, timeout()) });
    fs.unlinkSync(`${stateFile}.lock`);
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, encrypted()) });
    const file = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(file.consecutiveFailures).toBe(1); // folded in before the encrypted run's own change
    expect(fs.existsSync(`${stateFile}.fail`)).toBe(false); // folded, then removed
    for (const h of [health(), health({ stateFile }), childHealth(stateFile)]) {
      expect(h.status).toBe('stale');
      expect(ids(h)).toContain('failing_since_last_success');
    }
  });
  it('a real success after the pending failure clears it (the success happened later)', async () => {
    const stateFile = tmp();
    resetLocalOcrStats();
    holdLock(stateFile);
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, timeout()) });
    fs.unlinkSync(`${stateFile}.lock`);
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, okRun()) });
    expect(fs.existsSync(`${stateFile}.fail`)).toBe(false);
    expect(childHealth(stateFile).status).toBe('ok');
  });
  it('several pending failures from several runs all count', async () => {
    const stateFile = tmp();
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, okRun()) });
    holdLock(stateFile);
    for (let i = 0; i < 3; i++) await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, timeout()) });
    expect(childHealth(stateFile).consecutive_failures).toBe(3);
    fs.unlinkSync(`${stateFile}.lock`);
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, encrypted()) });
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf8')).consecutiveFailures).toBe(3);
  });
});

describe('(c) bad timestamps and wrongly typed state are never ok', () => {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  it.each([
    ['unparseable lastSuccessAt', { lastSuccessAt: 'not-a-date', lastAttemptAt: iso(now) }],
    ['unparseable lastAttemptAt', { lastSuccessAt: iso(now), lastAttemptAt: 'garbage' }],
    ['lastSuccessAt 30 days in the future', { lastSuccessAt: iso(now + 30 * 86_400_000), lastAttemptAt: iso(now + 30 * 86_400_000) }],
    ['lastSuccessAt 6 minutes in the future', { lastSuccessAt: iso(now + 6 * 60_000), lastAttemptAt: iso(now + 6 * 60_000) }],
  ])('%s -> bad_timestamp, not ok', (_, stats) => {
    const h = health({ stats: { consecutiveFailures: 0, consecutiveContentFailures: 0, ...stats }, now });
    expect(h.status).not.toBe('ok');
    expect(ids(h)).toContain('bad_timestamp');
  });
  it('a small clock skew (1 minute ahead) is tolerated', () => {
    const t = iso(now + 60_000);
    expect(health({ stats: { lastSuccessAt: t, lastAttemptAt: t }, now }).status).toBe('ok');
  });
  it('a future timestamp in the state FILE -> bad_timestamp', () => {
    const stateFile = tmp();
    const t = iso(now + 30 * 86_400_000);
    fs.writeFileSync(stateFile, JSON.stringify({ lastSuccessAt: t, lastAttemptAt: t, lastFailure: null, consecutiveFailures: 0, consecutiveContentFailures: 0 }));
    resetLocalOcrStats();
    const h = health({ stateFile, now });
    expect(h.status).not.toBe('ok');
    expect(ids(h)).toContain('bad_timestamp');
  });
  it.each([
    ['counter as a string', { consecutiveFailures: '0' }],
    ['negative counter', { consecutiveFailures: -1 }],
    ['fractional counter', { consecutiveContentFailures: 1.5 }],
    ['timestamp as a number', { lastSuccessAt: 12345 }],
    ['lastFailure as an object', { lastFailure: { x: 1 } }],
  ])('state file with %s -> state_corrupt, not ok', (_, bad) => {
    const stateFile = tmp();
    const t = iso(now);
    fs.writeFileSync(stateFile, JSON.stringify({ lastSuccessAt: t, lastAttemptAt: t, lastFailure: null, consecutiveFailures: 0, consecutiveContentFailures: 0, ...bad }));
    resetLocalOcrStats();
    const h = health({ stateFile, now });
    expect(h.status).not.toBe('ok');
    expect(ids(h)).toContain('state_corrupt');
  });
  it.each([['null'], ['[]'], ['"ok"'], ['42']])('state file holding JSON %s -> state_corrupt, not ok', (raw) => {
    const stateFile = tmp();
    fs.writeFileSync(stateFile, raw);
    resetLocalOcrStats();
    const h = health({ stateFile, now });
    expect(h.status).not.toBe('ok');
    expect(ids(h)).toContain('state_corrupt');
  });
  it('a writer never builds on a corrupt state file (it starts fresh and the failure stays visible)', async () => {
    const stateFile = tmp();
    fs.writeFileSync(stateFile, JSON.stringify({ consecutiveFailures: 'lots' }));
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, timeout()) });
    const file = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(file.consecutiveFailures).toBe(1);
    expect(childHealth(stateFile).status).not.toBe('ok');
  });
});

describe('(d) the lock is real', () => {
  it('a held lock: the writer gives up after the retry budget, leaves the state file untouched, reports state_persist_failed', async () => {
    const stateFile = tmp();
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, okRun()) });
    const before = fs.readFileSync(stateFile, 'utf8');
    holdLock(stateFile);
    const t0 = Date.now();
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, timeout()) });
    const took = Date.now() - t0;
    // fails if withLock is removed: the writer would then rewrite the state file under someone else's lock
    expect(fs.readFileSync(stateFile, 'utf8')).toBe(before);
    expect(took).toBeGreaterThanOrEqual(400); // it retried (100 x 5 ms), it did not give up at once
    expect(took).toBeLessThan(5000); // and did not wait for the abandoned-lock threshold
    expect(ids(health())).toContain('state_persist_failed');
    expect(fs.existsSync(`${stateFile}.lock`)).toBe(true); // someone else's lock is never removed while fresh
  });
  it('an abandoned lock (older than 5 s) is broken and the write goes through', async () => {
    const stateFile = tmp();
    resetLocalOcrStats();
    holdLock(stateFile, 10_000);
    await runLocalOcr(Buffer.from('x'), { deps: deps(stateFile, okRun()) });
    expect(fs.existsSync(`${stateFile}.lock`)).toBe(false);
    expect(fs.existsSync(`${stateFile}.fail`)).toBe(false);
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf8')).lastSuccessAt).toBeTruthy();
    expect(childHealth(stateFile).status).toBe('ok');
  });
  it('two real processes x 50 failures each -> 100 counted, none lost', async () => {
    const stateFile = tmp();
    const go = `${stateFile}.go`;
    const kids = [0, 1].map(() => fork(CHILD, ['fail', stateFile, '50', go], { stdio: 'ignore' }));
    const done = kids.map((k) => new Promise((res, rej) => { k.on('exit', (c) => (c === 0 ? res() : rej(new Error(`exit ${c}`)))); }));
    await new Promise((r) => setTimeout(r, 300)); // both children loaded and waiting
    fs.writeFileSync(go, '');
    await Promise.all(done);
    resetLocalOcrStats();
    const h = health({ stateFile });
    expect(h.consecutive_failures).toBe(100);
    expect(fs.existsSync(`${stateFile}.lock`)).toBe(false);
  }, 30_000);
});
