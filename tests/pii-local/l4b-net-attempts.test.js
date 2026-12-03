// #2945 L4b item 4 (RED first at 4e8a138, now GREEN) (plan ~/claude/shared/plans/2026-12-02-2945-L4-wiring-PLAN.md §3 L4b.4; Paul Q5 2026-12-02 22:22 PT).
//
// checkSandboxViolations({since, pids, logShow}) in pii-local-model.js: a post-window scan of the macOS unified log for
// Sandbox network denials by the llama-server pid(s) of the window. It returns a COUNT only; the message text is never
// kept. logShow is injected (tests never run /usr/bin/log). A parse failure is `net_check_unavailable`: degraded,
// never ok. The manager's health gains net_attempts; any attempt > 0 means status `failed`.
// The ndjson lines below copy the real `log show --style ndjson` shape (captured on pc-server, darwin 25.6, with the
// identifiers replaced): one JSON object per line, then a {"count":N,"finished":1} trailer.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { load } from './support/load.mjs';

const model = () => load('pii-local-model.js');
const SECRET = 'SYNTHETIC-SECRET-93.184.216.34-XXX';
const line = (eventMessage, over = {}) => JSON.stringify({
  timezoneName: '', messageType: 'Error', eventType: 'logEvent', subsystem: 'com.apple.sandbox.reporting', category: 'violation',
  processImagePath: '/kernel', senderImagePath: '/System/Library/Extensions/Sandbox.kext/Contents/MacOS/Sandbox',
  timestamp: '2026-12-02 23:34:26.679214-0800', eventMessage, processID: 0, ...over,
});
const deny = (pid, op = 'network-outbound', target = `${SECRET}:443`) => line(`Sandbox: llama-server(${pid}) deny(1) ${op} ${target}`);
const trailer = (n) => JSON.stringify({ count: n, finished: 1 });
const ndjson = (...ls) => `${ls.join('\n')}\n`;
const SINCE = new Date('2026-12-02T08:30:00-08:00');

describe('L4b.4 checkSandboxViolations: count only, scoped to the window pids', () => {
  it('is exported', async () => {
    expect(typeof (await model()).checkSandboxViolations).toBe('function');
  });
  it('counts network denials of the given pids; other pids, other operations and the trailer are ignored', async () => {
    const { checkSandboxViolations } = await model();
    const out = ndjson(
      deny(4242), deny(4242, 'network-outbound'), deny(4242, 'network-bind', 'localhost:9999'),
      deny(777), // another process: not ours
      line(`Sandbox: llama-server(4242) deny(1) file-read-data /Library/Preferences/com.apple.networkextension.uuidcache.plist`), // 'network' in a PATH is not a network op
      line('Sandbox: WeatherWidget(620) deny(1) network-outbound 1.1.1.1:443'),
      trailer(6),
    );
    const logShow = vi.fn(async () => out);
    expect(await checkSandboxViolations({ since: SINCE, settleMs: 0, pids: [4242], logShow })).toEqual({ ok: true, count: 3 });
  });
  it('several pids in one window are all counted', async () => {
    const { checkSandboxViolations } = await model();
    const logShow = vi.fn(async () => ndjson(deny(4242), deny(4343), trailer(2)));
    expect(await checkSandboxViolations({ since: SINCE, settleMs: 0, pids: [4242, 4343], logShow })).toEqual({ ok: true, count: 2 });
  });
  it('a clean window is {ok:true, count:0}', async () => {
    const { checkSandboxViolations } = await model();
    expect(await checkSandboxViolations({ since: SINCE, settleMs: 0, pids: [4242], logShow: vi.fn(async () => ndjson(trailer(0))) })).toEqual({ ok: true, count: 0 });
  });
  it('no server ran in the window (no pids): count 0 without reading the log', async () => {
    const { checkSandboxViolations } = await model();
    const logShow = vi.fn();
    expect(await checkSandboxViolations({ since: SINCE, settleMs: 0, pids: [], logShow })).toEqual({ ok: true, count: 0 });
    expect(logShow).not.toHaveBeenCalled();
  });
  it('runs `log show --style ndjson --start <local time> --predicate <Sandbox deny network, pid-scoped>`', async () => {
    const { checkSandboxViolations } = await model();
    const logShow = vi.fn(async () => ndjson(trailer(0)));
    await checkSandboxViolations({ since: SINCE, settleMs: 0, pids: [4242, 4343], logShow });
    const [argv] = logShow.mock.calls[0];
    expect(argv.slice(0, 3)).toEqual(['show', '--style', 'ndjson']);
    const start = argv[argv.indexOf('--start') + 1];
    expect(start).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(new Date(start.replace(' ', 'T')).getTime()).toBe(SINCE.getTime()); // local wall-clock time, as log(1) reads it
    const pred = argv[argv.indexOf('--predicate') + 1];
    expect(pred).toContain('sender == "Sandbox"');
    expect(pred).toContain('eventMessage CONTAINS "deny"');
    expect(pred).toContain('eventMessage CONTAINS "network"');
    expect(pred).toContain('(4242)');
    expect(pred).toContain('(4343)');
  });
  it('the message text is never kept: the result is exactly {ok, count}', async () => {
    const { checkSandboxViolations } = await model();
    const r = await checkSandboxViolations({ since: SINCE, settleMs: 0, pids: [4242], logShow: vi.fn(async () => ndjson(deny(4242), trailer(1))) });
    expect(Object.keys(r).sort()).toEqual(['count', 'ok']);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });
  it.each([
    ['a line that is not JSON', ndjson(deny(4242), 'Filtering the log data using "x"', trailer(1))],
    ['truncated JSON', ndjson(deny(4242).slice(0, 40))],
    ['empty output (no trailer: the scan did not finish)', ''],
    ['a JSON array instead of ndjson', JSON.stringify([JSON.parse(deny(4242))])],
  ])('parse failure (%s) -> net_check_unavailable, never ok', async (_n, out) => {
    const { checkSandboxViolations } = await model();
    const r = await checkSandboxViolations({ since: SINCE, settleMs: 0, pids: [4242], logShow: vi.fn(async () => out) });
    expect(r).toEqual({ ok: false, reason: 'net_check_unavailable', count: null });
  });
  it('logShow throwing (log(1) missing, timeout) -> net_check_unavailable', async () => {
    const { checkSandboxViolations } = await model();
    const r = await checkSandboxViolations({ since: SINCE, settleMs: 0, pids: [4242], logShow: vi.fn(async () => { throw new Error(`boom ${SECRET}`); }) });
    expect(r).toEqual({ ok: false, reason: 'net_check_unavailable', count: null });
  });
  it.each([[undefined], ['not a date'], [Number.NaN], [new Date('x')]])('a bad window start (%s) -> net_check_unavailable, log not read', async (since) => {
    const { checkSandboxViolations } = await model();
    const logShow = vi.fn();
    expect(await checkSandboxViolations({ since, pids: [4242], logShow })).toEqual({ ok: false, reason: 'net_check_unavailable', count: null });
    expect(logShow).not.toHaveBeenCalled();
  });
  it.each([[['4242; rm']], [[0]], [[-1]], [[1.5]], ['4242']])('bad pids (%j) -> net_check_unavailable (nothing unvalidated reaches the predicate)', async (pids) => {
    const { checkSandboxViolations } = await model();
    const logShow = vi.fn();
    expect(await checkSandboxViolations({ since: SINCE, settleMs: 0, pids, logShow })).toEqual({ ok: false, reason: 'net_check_unavailable', count: null });
    expect(logShow).not.toHaveBeenCalled();
  });
});

// ── manager health ──────────────────────────────────────────────────────────────────────────────────
function fakeChild(pid = 4242) {
  const c = { killed: false, pid };
  c.kill = vi.fn(() => { c.killed = true; return true; });
  c.once = vi.fn(); c.on = vi.fn();
  return c;
}
function tinyModel() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-l4b-net-'));
  const p = path.join(dir, 'tiny.gguf');
  fs.writeFileSync(p, 'synthetic weights l4b');
  return { dir, p, sha: crypto.createHash('sha256').update('synthetic weights l4b').digest('hex') };
}
async function manager(pids = [4242]) {
  const { createLlamaServerManager } = await model();
  const m = tinyModel();
  const kids = pids.map((p) => fakeChild(p));
  let live = null; // the fake server answers only while our current child is alive (a stopped one no longer answers)
  const spawn = vi.fn(() => { live = kids.shift(); return live; });
  const fetch = vi.fn(async () => {
    if (!live || live.killed) { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; }
    return { ok: true, status: 200 };
  });
  const mgr = createLlamaServerManager({ binary: '/opt/homebrew/bin/llama-server', modelPath: m.p, sha256: m.sha, port: 8089, spawn, fetch, startTimeoutMs: 300, pollMs: 10, killGraceMs: 20 });
  return { mgr, m, spawn };
}

describe('L4b.4 manager: checkNetAttempts + health.net_attempts', () => {
  it('scans the pids this manager spawned and reports net_attempts in health (0 -> status unchanged)', async () => {
    const { mgr, m } = await manager();
    await mgr.start();
    await mgr.stop();
    const logShow = vi.fn(async () => ndjson(trailer(0)));
    expect(await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow })).toEqual({ ok: true, count: 0 });
    expect(logShow.mock.calls[0][0].join(' ')).toContain('(4242)');
    const h = mgr.health();
    expect(h.net_attempts).toBe(0);
    expect(h.status).toBe('stopped');
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('net_attempts > 0 -> status failed with check net_attempts, and it stays failed (a later clean scan never erases it)', async () => {
    const { mgr, m } = await manager();
    await mgr.start();
    expect(await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: vi.fn(async () => ndjson(deny(4242), deny(4242), trailer(2))) })).toEqual({ ok: true, count: 2 });
    let h = mgr.health();
    expect(h).toMatchObject({ module: 'pii-local-model', status: 'failed', net_attempts: 2 });
    expect(h.checks.filter((c) => !c.ok).map((c) => c.id)).toContain('net_attempts');
    expect(JSON.stringify(h)).not.toContain(SECRET);
    await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: vi.fn(async () => ndjson(trailer(0))) });
    h = mgr.health();
    expect(h).toMatchObject({ status: 'failed', net_attempts: 2 });
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('an unavailable scan -> status degraded with check net_check_unavailable (never ok), sticky', async () => {
    const { mgr, m } = await manager();
    await mgr.start();
    expect(mgr.health().status).toBe('ok');
    expect(await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: vi.fn(async () => 'garbage') })).toEqual({ ok: false, reason: 'net_check_unavailable', count: null });
    let h = mgr.health();
    expect(h.status).toBe('degraded');
    expect(h.checks.filter((c) => !c.ok).map((c) => c.id)).toContain('net_check_unavailable');
    await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: vi.fn(async () => ndjson(trailer(0))) });
    h = mgr.health();
    expect(h.status).toBe('degraded');
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('attempts outrank an unavailable scan: failed, not degraded', async () => {
    const { mgr, m } = await manager();
    await mgr.start();
    await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: vi.fn(async () => 'garbage') });
    await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow: vi.fn(async () => ndjson(deny(4242), trailer(1))) });
    expect(mgr.health()).toMatchObject({ status: 'failed', net_attempts: 1 });
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('every child of the window is in scope (restart after stop)', async () => {
    const { mgr, m } = await manager([4242, 4343]);
    await mgr.start();
    await mgr.stop();
    await mgr.start();
    const logShow = vi.fn(async () => ndjson(deny(4343), trailer(1)));
    expect(await mgr.checkNetAttempts({ since: SINCE, settleMs: 0, logShow })).toEqual({ ok: true, count: 1 });
    const argv = logShow.mock.calls[0][0].join(' ');
    expect(argv).toContain('(4242)');
    expect(argv).toContain('(4343)');
    await mgr.stop();
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
  it('before any scan, health reports net_attempts null and the status is unchanged', async () => {
    const { mgr, m } = await manager();
    await mgr.start();
    expect(mgr.health()).toMatchObject({ status: 'ok', net_attempts: null });
    await mgr.stop();
    fs.rmSync(m.dir, { recursive: true, force: true });
  });
});
