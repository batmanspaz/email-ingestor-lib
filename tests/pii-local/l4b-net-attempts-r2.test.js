// #2945 L4b.4 Tier 2 round 2 (lib#126 @ 7e359be) RED, the last review round, so every fix fails closed:
//  1. Prune only the pids that were SCANNED: a server started and stopped during the settle wait (or during an
//     overlapping scan) was never scanned and must stay in scope.
//  2. (r1 test file) any network deny on an in-scope pid counts, whatever the logged name.
//  3. checkNetAttempts waits for the killed child's exit (bounded), and a pid whose child has not confirmed its exit is
//     never pruned. The default settleMs is non-zero (Sandbox reporting is deferred).
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { load } from './support/load.mjs';

const model = () => load('pii-local-model.js');
const line = (eventMessage) => JSON.stringify({ subsystem: 'com.apple.sandbox.reporting', category: 'violation', eventMessage, processID: 0 });
const deny = (pid) => line(`Sandbox: llama-server(${pid}) deny(1) network-outbound 192.0.2.7:443`);
const trailer = (n) => JSON.stringify({ count: n, finished: 1 });
const ndjson = (...ls) => `${ls.join('\n')}\n`;
const SINCE = new Date('2026-12-02T08:30:00-08:00');
const clean = () => vi.fn(async () => ndjson(trailer(0)));
const scopeOf = (logShow, k = 0) => logShow.mock.calls[k][0].join(' ');

/** exitAfterMs: null = the child never confirms its exit. */
function fakeChild(pid, exitAfterMs = 1) {
  const c = { killed: false, pid, handlers: [] };
  c.on = vi.fn((ev, fn) => { if (ev === 'exit') c.handlers.push(fn); });
  c.once = c.on;
  c.kill = vi.fn(() => {
    if (!c.killed) { c.killed = true; if (exitAfterMs !== null) setTimeout(() => { c.exitedAt = Date.now(); c.handlers.forEach((fn) => fn(0)); }, exitAfterMs); }
    return true;
  });
  return c;
}
async function manager(kids, over = {}) {
  const { createLlamaServerManager } = await model();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-l4b-net-r2-'));
  const p = path.join(dir, 'tiny.gguf');
  fs.writeFileSync(p, 'synthetic weights r2');
  const sha = crypto.createHash('sha256').update('synthetic weights r2').digest('hex');
  const queue = [...kids];
  let live = null;
  const spawn = vi.fn(() => { live = queue.shift(); return live; });
  const fetch = vi.fn(async () => {
    if (!live || live.killed) { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; }
    return { ok: true, status: 200 };
  });
  const mgr = createLlamaServerManager({ binary: '/opt/homebrew/bin/llama-server', modelPath: p, sha256: sha, port: 8089, spawn, fetch, startTimeoutMs: 300, pollMs: 5, killGraceMs: 40, ...over });
  return { mgr, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe('r2.1 prune only the scanned snapshot', () => {
  it('a server started and stopped during the settle wait stays in scope for the next scan', async () => {
    const { mgr, cleanup } = await manager([fakeChild(620), fakeChild(701)]);
    await mgr.start();
    await mgr.stop();
    const first = clean();
    const scan = mgr.checkNetAttempts({ since: SINCE, settleMs: 150, logShow: first });
    await new Promise((r) => setTimeout(r, 30));
    await mgr.start(); // 701, inside the settle wait
    await mgr.stop();
    expect(await scan).toEqual({ ok: true, count: 0 });
    expect(scopeOf(first)).not.toContain('(701)'); // it was not scanned...
    const next = vi.fn(async () => ndjson(deny(701), trailer(1)));
    expect(await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: next })).toEqual({ ok: true, count: 1 }); // ...so it is now
    expect(scopeOf(next)).toContain('(701)');
    expect(mgr.health()).toMatchObject({ status: 'failed', net_attempts: 1 });
    cleanup();
  });
  it('overlapping scans never lose a pid neither of them scanned', async () => {
    const { mgr, cleanup } = await manager([fakeChild(620), fakeChild(701)]);
    await mgr.start();
    await mgr.stop();
    const a = mgr.checkNetAttempts({ since: SINCE, settleMs: 150, logShow: clean() });
    const b = mgr.checkNetAttempts({ since: SINCE, settleMs: 60, logShow: clean() });
    await new Promise((r) => setTimeout(r, 20));
    await mgr.start(); // 701, after both snapshots
    await mgr.stop();
    await Promise.all([a, b]);
    const next = clean();
    await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: next });
    expect(scopeOf(next)).toContain('(701)');
    expect(scopeOf(next)).not.toContain('(620)'); // 620 was scanned (and exited): pruned
    cleanup();
  });
});

describe('r2.3 wait for exit; never prune an unconfirmed pid; non-zero default settle', () => {
  it('right after stop(), the scan waits for the child\'s exit before reading the log', async () => {
    const kid = fakeChild(4242, 120);
    const { mgr, cleanup } = await manager([kid], { killGraceMs: 2000 });
    await mgr.start();
    await mgr.stop();
    let readAt = 0;
    const logShow = vi.fn(async () => { readAt = Date.now(); return ndjson(trailer(0)); });
    await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow });
    expect(kid.exitedAt).toBeGreaterThan(0);
    expect(readAt).toBeGreaterThanOrEqual(kid.exitedAt);
    cleanup();
  });
  it('the wait is bounded (killGraceMs + margin) when the child never confirms its exit, and that pid is NOT pruned', async () => {
    const { mgr, cleanup } = await manager([fakeChild(4242, null)], { killGraceMs: 40 });
    await mgr.start();
    await mgr.stop();
    const t0 = Date.now();
    expect(await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: clean() })).toEqual({ ok: true, count: 0 });
    expect(Date.now() - t0).toBeLessThan(3000);
    const next = clean();
    await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: next });
    expect(scopeOf(next)).toContain('(4242)');
    cleanup();
  });
  it('a pid whose child exited and was scanned is pruned', async () => {
    const { mgr, cleanup } = await manager([fakeChild(4242, 1)]);
    await mgr.start();
    await mgr.stop();
    await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: clean() });
    const next = clean();
    expect(await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: next })).toEqual({ ok: true, count: 0 });
    expect(next).not.toHaveBeenCalled(); // nothing left in scope: no log read
    cleanup();
  });
  it('the default settleMs is non-zero (>= 1 s) for checkSandboxViolations', async () => {
    const { checkSandboxViolations } = await model();
    const t0 = Date.now();
    let at = 0;
    await checkSandboxViolations({ since: SINCE, pids: [4242], logShow: vi.fn(async () => { at = Date.now(); return ndjson(trailer(0)); }) });
    expect(at - t0).toBeGreaterThanOrEqual(990);
  }, 10_000);
  it('the default settleMs is non-zero (>= 1 s) for the manager too', async () => {
    const { mgr, cleanup } = await manager([fakeChild(4242, 1)]);
    await mgr.start();
    const t0 = Date.now();
    let at = 0;
    await mgr.checkNetAttempts({ since: SINCE, logShow: vi.fn(async () => { at = Date.now(); return ndjson(trailer(0)); }) });
    expect(at - t0).toBeGreaterThanOrEqual(990);
    await mgr.stop();
    cleanup();
  }, 10_000);
});
