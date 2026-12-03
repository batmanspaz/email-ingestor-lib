// #2945 L4b.4 Tier 2 round 1 (lib#126 @ 7291254) RED: 1 FIX-FIRST, 1 SHOULD, 2 NITs.
//  1. FIX-FIRST: the kernel coalesces repeated violations into '<N> duplicate report(s) for Sandbox: ...' lines, and the
//     old ^Sandbox: anchor dropped them, giving a false clean result. Such a line counts N attempts (at least 1).
//  2. SHOULD/NIT: a pid reused by another process must not count. The captured process name must be the server's
//     (sandbox-exec execs the binary under the same pid, so the kernel logs the binary's name; checked on pc-server),
//     and the pid scope is per window: a completed scan drops the pids of servers that are no longer running.
//  3. NIT: Sandbox reporting is deferred, so the caller waits after stop() before scanning; settleMs does that wait.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { load } from './support/load.mjs';

const model = () => load('pii-local-model.js');
const line = (eventMessage) => JSON.stringify({ subsystem: 'com.apple.sandbox.reporting', category: 'violation', processImagePath: '/kernel', eventMessage, processID: 0 });
const msg = (name, pid, op = 'network-outbound') => `Sandbox: ${name}(${pid}) deny(1) ${op} 192.0.2.7:443`;
const trailer = (n) => JSON.stringify({ count: n, finished: 1 });
const ndjson = (...ls) => `${ls.join('\n')}\n`;
const SINCE = new Date('2026-12-02T08:30:00-08:00');

describe('r1 FIX-FIRST: coalesced duplicate-report lines count', () => {
  it.each([
    ['1 duplicate report for', 1],
    ['12 duplicate reports for', 12],
  ])('"%s Sandbox: llama-server(P) deny(1) network-outbound" counts %i', async (prefix, n) => {
    const { checkSandboxViolations } = await model();
    const out = ndjson(line(`${prefix} ${msg('llama-server', 4242)}`), trailer(1));
    expect(await checkSandboxViolations({ since: SINCE, settleMs: 0, pids: [4242], logShow: vi.fn(async () => out) })).toEqual({ ok: true, count: n });
  });
  it('a coalesced line plus a full report add up', async () => {
    const { checkSandboxViolations } = await model();
    const out = ndjson(line(msg('llama-server', 4242)), line(`3 duplicate reports for ${msg('llama-server', 4242)}`), trailer(2));
    expect(await checkSandboxViolations({ since: SINCE, settleMs: 0, pids: [4242], logShow: vi.fn(async () => out) })).toEqual({ ok: true, count: 4 });
  });
  it('a coalesced NON-network deny still does not count', async () => {
    const { checkSandboxViolations } = await model();
    const out = ndjson(line(`5 duplicate reports for Sandbox: llama-server(4242) deny(1) file-read-data /x/networkextension.plist`), trailer(1));
    expect(await checkSandboxViolations({ since: SINCE, settleMs: 0, pids: [4242], logShow: vi.fn(async () => out) })).toEqual({ ok: true, count: 0 });
  });
});

// r2 (lib#126 @ 7e359be, FIX-FIRST): the round-1 process-name filter failed open. A compromised server can exec curl
// or nc under the same pid, and the kernel then logs THAT name. ANY network deny on an in-scope pid counts, whatever
// the logged name; pid-reuse false positives fail safe, and per-window scoping keeps them rare.
describe('r2: any network deny on an in-scope pid counts, whatever the logged name', () => {
  it('MUST COUNT: another name on our pid (exec\'d curl / nc, or a reused pid) counts', async () => {
    const { checkSandboxViolations } = await model();
    const out = ndjson(line(msg('WeatherWidget', 4242)), line(`2 duplicate reports for ${msg('curl', 4242)}`), line(msg('llama-server', 4242)), line(msg('nc', 4242)), trailer(4));
    expect(await checkSandboxViolations({ since: SINCE, settleMs: 0, pids: [4242], logShow: vi.fn(async () => out) })).toEqual({ ok: true, count: 5 });
  });
  it('a processName argument cannot filter lines out (there is no name filter)', async () => {
    const { checkSandboxViolations } = await model();
    const out = ndjson(line(msg('curl', 4242)), trailer(1));
    expect(await checkSandboxViolations({ since: SINCE, settleMs: 0, pids: [4242], processName: 'llama-server', logShow: vi.fn(async () => out) })).toEqual({ ok: true, count: 1 });
  });
});

describe('r1 NIT: settleMs waits before reading the log (Sandbox reporting is deferred)', () => {
  it('logShow runs only after settleMs', async () => {
    const { checkSandboxViolations } = await model();
    const t0 = Date.now();
    let at = 0;
    const logShow = vi.fn(async () => { at = Date.now(); return ndjson(trailer(0)); });
    expect(await checkSandboxViolations({ since: SINCE, pids: [4242], settleMs: 60, logShow })).toEqual({ ok: true, count: 0 });
    expect(at - t0).toBeGreaterThanOrEqual(55);
  });
  it('an invalid settleMs -> net_check_unavailable, log not read', async () => {
    const { checkSandboxViolations } = await model();
    for (const settleMs of [-1, Number.NaN, '10']) {
      const logShow = vi.fn();
      expect(await checkSandboxViolations({ since: SINCE, pids: [4242], settleMs, logShow })).toEqual({ ok: false, reason: 'net_check_unavailable', count: null });
      expect(logShow).not.toHaveBeenCalled();
    }
  });
});

// ── manager: per-window pid scope, name from the binary ─────────────────────────────────────────────
function fakeChild(pid) {
  const c = { killed: false, pid, handlers: [] };
  c.on = vi.fn((ev, fn) => { if (ev === 'exit') c.handlers.push(fn); });
  c.once = c.on;
  c.kill = vi.fn(() => { if (!c.killed) { c.killed = true; setTimeout(() => c.handlers.forEach((fn) => fn(0)), 1); } return true; });
  return c;
}
async function manager(pids, binary = '/opt/homebrew/bin/llama-server') {
  const { createLlamaServerManager } = await model();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-l4b-net-r1-'));
  const p = path.join(dir, 'tiny.gguf');
  fs.writeFileSync(p, 'synthetic weights r1');
  const sha = crypto.createHash('sha256').update('synthetic weights r1').digest('hex');
  const kids = pids.map(fakeChild);
  let live = null;
  const spawn = vi.fn(() => { live = kids.shift(); return live; });
  const fetch = vi.fn(async () => {
    if (!live || live.killed) { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; }
    return { ok: true, status: 200 };
  });
  const mgr = createLlamaServerManager({ binary, modelPath: p, sha256: sha, port: 8089, spawn, fetch, startTimeoutMs: 300, pollMs: 10, killGraceMs: 20 });
  return { mgr, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe('r1 SHOULD: the manager scopes pids per window', () => {
  it('after a completed scan, a stopped server\'s pid leaves the scope (pid reuse later cannot count)', async () => {
    const { mgr, cleanup } = await manager([620, 4343]);
    await mgr.start();
    await mgr.stop();
    await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: vi.fn(async () => ndjson(trailer(0))) });
    await mgr.start(); // window 2: new pid
    await mgr.stop();
    const logShow = vi.fn(async () => ndjson(line(msg('llama-server', 620)), trailer(1))); // 620 reused by someone else
    expect(await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow })).toEqual({ ok: true, count: 0 });
    const argv = logShow.mock.calls[0][0].join(' ');
    expect(argv).toContain('(4343)');
    expect(argv).not.toContain('(620)');
    expect(mgr.health().status).not.toBe('failed');
    cleanup();
  });
  it('a server still running at scan time stays in scope for the next window', async () => {
    const { mgr, cleanup } = await manager([4242]);
    await mgr.start();
    await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: vi.fn(async () => ndjson(trailer(0))) });
    const logShow = vi.fn(async () => ndjson(line(msg('llama-server', 4242)), trailer(1)));
    expect(await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow })).toEqual({ ok: true, count: 1 });
    await mgr.stop();
    cleanup();
  });
  it('an unavailable scan keeps the pids in scope (that window is still unchecked)', async () => {
    const { mgr, cleanup } = await manager([4242]);
    await mgr.start();
    await mgr.stop();
    await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: vi.fn(async () => 'garbage') });
    const logShow = vi.fn(async () => ndjson(trailer(0)));
    await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow });
    expect(logShow.mock.calls[0][0].join(' ')).toContain('(4242)');
    cleanup();
  });
  it('MUST COUNT (r2): another logged name on our pid counts in the manager too', async () => {
    const { mgr, cleanup } = await manager([4242], '/usr/local/bin/llama-server');
    await mgr.start();
    const out = ndjson(line(msg('llama-server', 4242)), line(msg('WeatherWidget', 4242)), trailer(2));
    expect(await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: vi.fn(async () => out) })).toEqual({ ok: true, count: 2 });
    await mgr.stop();
    cleanup();
  });
});
