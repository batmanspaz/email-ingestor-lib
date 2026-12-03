// #2945 L4b item 4, v2 (replaces lib#126 after its 3-round cap): a STATELESS per-window network-attempt check.
// Plan ~/claude/shared/plans/2026-12-02-2945-L4-wiring-PLAN.md §3 L4b.4 + §11.18 addendum; Paul Q5.
//
// The manager keeps one record per spawned server {pid, spawnedAt, exitedAt|null} (a crash records its exit too) and
// never prunes mid-scan. checkSandboxViolations({records}) refuses unless every record has exited (still running ->
// net_check_unavailable), waits settleMs counted from the LAST exit, and reads the log from min(spawnedAt) - 1 s: no
// carried `since`. ANY network deny on any of those pids counts, whatever the logged name; coalesced
// '<N> duplicate report(s) for' lines count N. The sandbox profile denies process-fork, so no descendant escapes the
// pid scope (smoke on pc-server: llama-server 1.1.0 + Qwen3-4B served a completion under (deny process-fork), no
// children, no Sandbox denials). The caller owns the window: after an ok scan the manager forgets exactly the scanned
// records; an unavailable scan keeps them.
// Includes the lib#126 r2/r3 repros: stop during a scan, start/stop during the settle wait, a crash, carried pids
// searched only from a later `since`, a forked child, another name on our pid.
// ndjson lines copy the real `log show --style ndjson` shape (one object per line, then a {"count":N,"finished":1}
// trailer). logShow is always injected: no test runs /usr/bin/log.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { load } from './support/load.mjs';

const model = () => load('pii-local-model.js');
const SECRET = 'SYNTHETIC-SECRET-192.0.2.7-XXX';
const line = (eventMessage, over = {}) => JSON.stringify({
  timezoneName: '', messageType: 'Error', eventType: 'logEvent', subsystem: 'com.apple.sandbox.reporting', category: 'violation',
  processImagePath: '/kernel', senderImagePath: '/System/Library/Extensions/Sandbox.kext/Contents/MacOS/Sandbox',
  timestamp: '2026-12-02 23:34:26.679214-0800', eventMessage, processID: 0, ...over,
});
const deny = (pid, name = 'llama-server', op = 'network-outbound') => line(`Sandbox: ${name}(${pid}) deny(1) ${op} ${SECRET}:443`);
const trailer = (n) => JSON.stringify({ count: n, finished: 1 });
const ndjson = (...ls) => `${ls.join('\n')}\n`;
const UNAVAILABLE = { ok: false, reason: 'net_check_unavailable', count: null };
const T = Date.now() - 600_000; // window long over: no settle wait unless a test wants one
const rec = (pid, spawnedAt = T, exitedAt = T + 60_000) => ({ pid, spawnedAt, exitedAt });
const pad = (n) => String(n).padStart(2, '0');
const logTime = (ms) => { // r1.4: explicit UTC offset
  const d = new Date(ms); const off = -d.getTimezoneOffset(); const a = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${off >= 0 ? '+' : '-'}${pad(Math.floor(a / 60))}${pad(a % 60)}`;
};
const argvOf = (logShow, k = 0) => logShow.mock.calls[k][0];

describe('v2 checkSandboxViolations({records}): counting (carried over from #126)', () => {
  it('counts network denials of the records\' pids, whatever the logged name; ignores other pids, non-network ops, the trailer', async () => {
    const { checkSandboxViolations } = await model();
    const out = ndjson(
      deny(4242), deny(4242, 'curl'), deny(4242, 'nc'), // exec'd under our pid: counts
      deny(4242, 'llama-server', 'network-bind'),
      deny(777), // not ours
      line('Sandbox: llama-server(4242) deny(1) file-read-data /Library/Preferences/com.apple.networkextension.uuidcache.plist'),
      trailer(6),
    );
    expect(await checkSandboxViolations({ records: [rec(4242)], settleMs: 0, logShow: vi.fn(async () => out) })).toEqual({ ok: true, count: 4 });
  });
  it.each([['1 duplicate report for', 1], ['12 duplicate reports for', 12]])('a coalesced "%s" line counts %i', async (prefix, n) => {
    const { checkSandboxViolations } = await model();
    const out = ndjson(line(`${prefix} Sandbox: curl(4242) deny(1) network-outbound ${SECRET}:443`), trailer(1));
    expect(await checkSandboxViolations({ records: [rec(4242)], settleMs: 0, logShow: vi.fn(async () => out) })).toEqual({ ok: true, count: n });
  });
  it('a coalesced non-network deny does not count', async () => {
    const { checkSandboxViolations } = await model();
    const out = ndjson(line('5 duplicate reports for Sandbox: llama-server(4242) deny(1) file-read-data /x/networkextension.plist'), trailer(1));
    expect(await checkSandboxViolations({ records: [rec(4242)], settleMs: 0, logShow: vi.fn(async () => out) })).toEqual({ ok: true, count: 0 });
  });
  it('several servers in one window are all counted', async () => {
    const { checkSandboxViolations } = await model();
    const out = ndjson(deny(4242), deny(4343), trailer(2));
    expect(await checkSandboxViolations({ records: [rec(4242), rec(4343)], settleMs: 0, logShow: vi.fn(async () => out) })).toEqual({ ok: true, count: 2 });
  });
  it('the result is exactly {ok, count}: the message text is never kept', async () => {
    const { checkSandboxViolations } = await model();
    const r = await checkSandboxViolations({ records: [rec(4242)], settleMs: 0, logShow: vi.fn(async () => ndjson(deny(4242), trailer(1))) });
    expect(Object.keys(r).sort()).toEqual(['count', 'ok']);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });
  it('no records (no server ran in the window): count 0 without reading the log', async () => {
    const { checkSandboxViolations } = await model();
    const logShow = vi.fn();
    expect(await checkSandboxViolations({ records: [], settleMs: 0, logShow })).toEqual({ ok: true, count: 0 });
    expect(logShow).not.toHaveBeenCalled();
  });
  it.each([
    ['a line that is not JSON', ndjson(deny(4242), 'Filtering the log data using "x"', trailer(1))],
    ['truncated JSON', ndjson(deny(4242).slice(0, 40))],
    ['empty output (no trailer)', ''],
    ['a JSON array instead of ndjson', JSON.stringify([JSON.parse(deny(4242))])],
  ])('parse failure (%s) -> net_check_unavailable', async (_n, out) => {
    const { checkSandboxViolations } = await model();
    expect(await checkSandboxViolations({ records: [rec(4242)], settleMs: 0, logShow: vi.fn(async () => out) })).toEqual(UNAVAILABLE);
  });
  it('logShow throwing -> net_check_unavailable', async () => {
    const { checkSandboxViolations } = await model();
    expect(await checkSandboxViolations({ records: [rec(4242)], settleMs: 0, logShow: vi.fn(async () => { throw new Error(SECRET); }) })).toEqual(UNAVAILABLE);
  });
});

describe('v2 window rules: every record exited, read from min(spawnedAt) - 1 s, settle from max(exitedAt)', () => {
  it('a record still running (exitedAt null) -> net_check_unavailable, log not read (r3: never scan a live server as clean)', async () => {
    const { checkSandboxViolations } = await model();
    const logShow = vi.fn();
    expect(await checkSandboxViolations({ records: [rec(4242), rec(4343, T, null)], settleMs: 0, logShow })).toEqual(UNAVAILABLE);
    expect(logShow).not.toHaveBeenCalled();
  });
  it.each([
    ['not an array', 'x'], ['a bad pid', [rec(0)]], ['a non-integer pid', [rec(1.5)]], ['a string pid', [{ ...rec(1), pid: '4242; rm' }]],
    ['no spawnedAt', [{ pid: 4242, exitedAt: T }]], ['NaN spawnedAt', [rec(4242, Number.NaN)]], ['exit before spawn', [rec(4242, T, T - 1)]],
  ])('invalid records (%s) -> net_check_unavailable, log not read', async (_n, records) => {
    const { checkSandboxViolations } = await model();
    const logShow = vi.fn();
    expect(await checkSandboxViolations({ records, settleMs: 0, logShow })).toEqual(UNAVAILABLE);
    expect(logShow).not.toHaveBeenCalled();
  });
  it('reads from the earliest spawn minus 1 s (no carried since), with a pid-scoped predicate', async () => {
    const { checkSandboxViolations } = await model();
    const logShow = vi.fn(async () => ndjson(trailer(0)));
    await checkSandboxViolations({ records: [rec(4343, T + 30_000), rec(4242, T)], settleMs: 0, logShow });
    const argv = argvOf(logShow);
    expect(argv.slice(0, 3)).toEqual(['show', '--style', 'ndjson']);
    expect(argv[argv.indexOf('--start') + 1]).toBe(logTime(T - 1000));
    expect(argv).not.toContain('--end'); // read up to the time of the read
    const pred = argv[argv.indexOf('--predicate') + 1];
    for (const s of ['sender == "Sandbox"', 'eventMessage CONTAINS "deny"', 'eventMessage CONTAINS "network"', '(4242)', '(4343)']) expect(pred).toContain(s);
  });
  it('waits settleMs counted from the LAST exit before reading', async () => {
    const { checkSandboxViolations } = await model();
    const lastExit = Date.now();
    let at = 0;
    const logShow = vi.fn(async () => { at = Date.now(); return ndjson(trailer(0)); });
    await checkSandboxViolations({ records: [rec(4242, T, T + 1), rec(4343, T, lastExit)], settleMs: 150, logShow });
    expect(at - lastExit).toBeGreaterThanOrEqual(145);
  });
  it('no extra wait once the settle time since the last exit has passed', async () => {
    const { checkSandboxViolations } = await model();
    const t0 = Date.now();
    await checkSandboxViolations({ records: [rec(4242)], settleMs: 5000, logShow: vi.fn(async () => ndjson(trailer(0))) });
    expect(Date.now() - t0).toBeLessThan(1000);
  });
  it('the default settle is non-zero (NET_CHECK_SETTLE_MS >= 1000)', async () => {
    const { NET_CHECK_SETTLE_MS, checkSandboxViolations } = await model();
    expect(NET_CHECK_SETTLE_MS).toBeGreaterThanOrEqual(1000);
    const lastExit = Date.now();
    let at = 0;
    await checkSandboxViolations({ records: [rec(4242, T, lastExit)], logShow: vi.fn(async () => { at = Date.now(); return ndjson(trailer(0)); }) });
    expect(at - lastExit).toBeGreaterThanOrEqual(NET_CHECK_SETTLE_MS - 10);
  }, 15_000);
  it.each([-1, Number.NaN, '10'])('an invalid settleMs (%s) -> net_check_unavailable', async (settleMs) => {
    const { checkSandboxViolations } = await model();
    expect(await checkSandboxViolations({ records: [rec(4242)], settleMs, logShow: vi.fn() })).toEqual(UNAVAILABLE);
  });
});

describe('v2 sandbox profile denies process-fork (no descendant escapes the pid scope)', () => {
  it('sandboxProfile and the spawned argv carry (deny process-fork) beside (deny network*)', async () => {
    const { sandboxProfile, llamaServerArgv } = await model();
    expect(sandboxProfile(8089, '/opt/homebrew/bin/llama-server')).toContain('(deny process-fork)');
    expect(sandboxProfile(8089, '/opt/homebrew/bin/llama-server')).toContain('(deny network*)');
    const argv = llamaServerArgv({ binary: '/opt/homebrew/bin/llama-server', modelPath: '/m/x.gguf', port: 8089 });
    expect(argv[2]).toContain('(deny process-fork)');
  });
});

// ── manager ─────────────────────────────────────────────────────────────────────────────────────────
/** exitAfterMs: null = never confirms exit; selfExitAfterMs: the server crashes on its own. */
function fakeChild(pid, { exitAfterMs = 1, selfExitAfterMs = null } = {}) {
  const c = { killed: false, pid, handlers: [] };
  c.on = vi.fn((ev, fn) => { if (ev === 'exit') c.handlers.push(fn); });
  c.once = c.on;
  const exit = (code) => { if (c.done) return; c.done = true; c.handlers.forEach((fn) => fn(code)); };
  c.kill = vi.fn(() => { if (!c.killed) { c.killed = true; if (exitAfterMs !== null) setTimeout(() => exit(0), exitAfterMs); } return true; });
  if (selfExitAfterMs !== null) c.crash = () => exit(1);
  return c;
}
async function manager(kids, over = {}) {
  const { createLlamaServerManager } = await model();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-l4b-netw-'));
  const p = path.join(dir, 'tiny.gguf');
  fs.writeFileSync(p, 'synthetic weights v2');
  const sha = crypto.createHash('sha256').update('synthetic weights v2').digest('hex');
  const queue = [...kids];
  let live = null;
  const spawn = vi.fn(() => { live = queue.shift(); return live; });
  const fetch = vi.fn(async () => {
    if (!live || live.killed || live.done) { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; }
    return { ok: true, status: 200 };
  });
  const mgr = createLlamaServerManager({ binary: '/opt/homebrew/bin/llama-server', modelPath: p, sha256: sha, port: 8089, spawn, fetch, startTimeoutMs: 300, pollMs: 5, killGraceMs: 40, ...over });
  return { mgr, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = () => vi.fn(async () => ndjson(trailer(0)));

describe('v2 manager: one record per server; the caller scans explicit records', () => {
  it('records {pid, spawnedAt, exitedAt} per spawned server; exitedAt set when it exits', async () => {
    const { mgr, cleanup } = await manager([fakeChild(4242)]);
    const t0 = Date.now();
    await mgr.start();
    let [r] = mgr.windowRecords();
    expect(r).toMatchObject({ pid: 4242, exitedAt: null });
    expect(r.spawnedAt).toBeGreaterThanOrEqual(t0);
    await mgr.stop();
    await sleep(20);
    [r] = mgr.windowRecords();
    expect(r.exitedAt).toBeGreaterThanOrEqual(r.spawnedAt);
    cleanup();
  });
  it('windowRecords() hands out copies: mutating them changes nothing', async () => {
    const { mgr, cleanup } = await manager([fakeChild(4242)]);
    await mgr.start();
    const [r] = mgr.windowRecords();
    r.exitedAt = 1;
    expect(mgr.windowRecords()[0].exitedAt).toBeNull();
    await mgr.stop();
    cleanup();
  });
  it('a crash records its exit too (r3 NIT)', async () => {
    const kid = fakeChild(4242, { selfExitAfterMs: 0 });
    const { mgr, cleanup } = await manager([kid]);
    await mgr.start();
    kid.crash();
    expect(mgr.windowRecords()[0].exitedAt).not.toBeNull();
    expect(await mgr.checkNetAttempts({ records: mgr.windowRecords(), settleMs: 0, logShow: clean() })).toEqual({ ok: true, count: 0 });
    expect(mgr.windowRecords()).toEqual([]);
    cleanup();
  });
  it('r3 FIX-FIRST repro: a server running when the scan is asked for -> unavailable (degraded), its record is kept, and the next scan reads it from its spawn', async () => {
    const { mgr, cleanup } = await manager([fakeChild(4242)]);
    await mgr.start();
    const running = mgr.windowRecords();
    const first = vi.fn();
    const scan = mgr.checkNetAttempts({ records: running, settleMs: 0, logShow: first });
    await mgr.stop(); // stop lands during the scan
    expect(await scan).toEqual(UNAVAILABLE);
    expect(first).not.toHaveBeenCalled();
    expect(mgr.health().status).toBe('degraded');
    await sleep(20);
    const records = mgr.windowRecords();
    expect(records).toHaveLength(1);
    const next = vi.fn(async () => ndjson(deny(4242), trailer(1)));
    expect(await mgr.checkNetAttempts({ records, settleMs: 0, logShow: next })).toEqual({ ok: true, count: 1 });
    expect(argvOf(next)[argvOf(next).indexOf('--start') + 1]).toBe(logTime(records[0].spawnedAt - 1000));
    expect(mgr.health()).toMatchObject({ status: 'failed', net_attempts: 1 });
    cleanup();
  });
  it('r2 repro: a server started and stopped during the settle wait is kept, and the next scan reads it from ITS spawn (r3 SHOULD: no later `since`)', async () => {
    const { mgr, cleanup } = await manager([fakeChild(620), fakeChild(701)]);
    await mgr.start();
    await mgr.stop();
    await sleep(20);
    const windowA = mgr.windowRecords();
    const a = mgr.checkNetAttempts({ records: windowA, settleMs: 200, logShow: clean() });
    await sleep(20);
    await mgr.start(); // 701, inside A's settle wait
    await mgr.stop();
    expect(await a).toEqual({ ok: true, count: 0 });
    await sleep(20);
    const windowB = mgr.windowRecords();
    expect(windowB.map((r) => r.pid)).toEqual([701]); // 620 forgotten (scanned), 701 kept (never scanned)
    const next = vi.fn(async () => ndjson(deny(701, 'curl'), trailer(1)));
    expect(await mgr.checkNetAttempts({ records: windowB, settleMs: 0, logShow: next })).toEqual({ ok: true, count: 1 });
    expect(argvOf(next)[argvOf(next).indexOf('--start') + 1]).toBe(logTime(windowB[0].spawnedAt - 1000));
    expect(argvOf(next).join(' ')).not.toContain('(620)');
    cleanup();
  });
  it('overlapping scans: each forgets only the records it was given', async () => {
    const { mgr, cleanup } = await manager([fakeChild(620), fakeChild(701)]);
    await mgr.start();
    await mgr.stop();
    await sleep(20);
    const w = mgr.windowRecords();
    const a = mgr.checkNetAttempts({ records: w, settleMs: 100, logShow: clean() });
    const b = mgr.checkNetAttempts({ records: w, settleMs: 30, logShow: clean() });
    await sleep(10);
    await mgr.start();
    await mgr.stop();
    await Promise.all([a, b]);
    await sleep(20);
    expect(mgr.windowRecords().map((r) => r.pid)).toEqual([701]);
    cleanup();
  });
  it('an unavailable scan keeps every record (degraded until they are scanned); attempts are sticky (a later clean scan never erases them)', async () => {
    const { mgr, cleanup } = await manager([fakeChild(4242), fakeChild(4343)]);
    await mgr.start();
    await mgr.stop();
    await sleep(20);
    expect(await mgr.checkNetAttempts({ records: mgr.windowRecords(), settleMs: 0, logShow: vi.fn(async () => 'garbage') })).toEqual(UNAVAILABLE);
    expect(mgr.windowRecords()).toHaveLength(1);
    expect(mgr.health().status).toBe('degraded');
    expect(mgr.health().checks).toContainEqual({ id: 'net_check_unavailable', ok: false });
    expect(await mgr.checkNetAttempts({ records: mgr.windowRecords(), settleMs: 0, logShow: vi.fn(async () => ndjson(deny(4242), deny(4242), trailer(2))) })).toEqual({ ok: true, count: 2 });
    await mgr.start();
    await mgr.stop();
    await sleep(20);
    await mgr.checkNetAttempts({ records: mgr.windowRecords(), settleMs: 0, logShow: clean() });
    expect(mgr.health()).toMatchObject({ status: 'failed', net_attempts: 2 });
    // the unchecked window was checked later: no longer degraded, but the attempts it found stay
    expect(mgr.health().checks.filter((c) => !c.ok).map((c) => c.id)).toEqual(['net_attempts']);
    expect(JSON.stringify(mgr.health())).not.toContain(SECRET);
    cleanup();
  });
  it('a child that never confirms its exit keeps the window unavailable (never scanned as clean)', async () => {
    const { mgr, cleanup } = await manager([fakeChild(4242, { exitAfterMs: null })]);
    await mgr.start();
    await mgr.stop();
    await sleep(100);
    const logShow = vi.fn();
    expect(await mgr.checkNetAttempts({ records: mgr.windowRecords(), settleMs: 0, logShow })).toEqual(UNAVAILABLE);
    expect(logShow).not.toHaveBeenCalled();
    cleanup();
  });
  it('before any scan net_attempts is null; a running server is unscanned, so degraded (r1.2)', async () => {
    const { mgr, cleanup } = await manager([fakeChild(4242)]);
    await mgr.start();
    expect(mgr.health()).toMatchObject({ status: 'degraded', net_attempts: null });
    await mgr.stop();
    cleanup();
  });
  it('records are required: checkNetAttempts without records -> unavailable (the caller owns the window)', async () => {
    const { mgr, cleanup } = await manager([fakeChild(4242)]);
    expect(await mgr.checkNetAttempts({ settleMs: 0, logShow: vi.fn() })).toEqual(UNAVAILABLE);
    cleanup();
  });
});
