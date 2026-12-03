// #2945 L4b.4 v2, lib#128 Tier 2 round 1 (2c6cdb6a). Plan §11.18 addendum.
// 1 [FIX-FIRST] containment: (allow default) let a compromised server reach launchd / LaunchServices / Apple Events,
//   which start UNSANDBOXED processes. The profile is now (deny default) with the minimal allows llama-server 1.1.0
//   needs (pc-server smoke 2026-12-03, real binary + Qwen3-4B: healthy, completion served, 0 children, 0 denials),
//   exec allowed only for the binary's realpath, and only six mach services (no LaunchServices, coreservicesd,
//   nsurlsessiond, configd, mDNSResponder).
// 2 [SHOULD] health(): any record not yet scanned (running, or exited and unscanned) -> degraded, net_check_unscanned;
//   records are capped and an overflow is degraded for good (net_check_overflow).
// 3 [SHOULD] caller records: the manager's record replaces each given one; an unknown record, or a matched one whose
//   server has not exited, -> unavailable, nothing forgotten.
// 4 [NIT] --start carries an explicit UTC offset (DST fall-back hour is ambiguous without it).
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { load } from './support/load.mjs';
import { DARWIN } from '../support/platform.mjs';

const model = () => load('pii-local-model.js');
const UNAVAILABLE = { ok: false, reason: 'net_check_unavailable', count: null };
const trailer = (n) => JSON.stringify({ count: n, finished: 1 });
const ndjson = (...ls) => `${ls.join('\n')}\n`;
const clean = () => vi.fn(async () => ndjson(trailer(0)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EXE = '/opt/homebrew/Cellar/llama.cpp/1.1.0/bin/llama-server';

describe('r1.1 sandbox profile: (deny default), minimal allows, no route to an unsandboxed process', () => {
  it('denies by default; network denied apart from the loopback port; exec only the given binary', async () => {
    const { sandboxProfile } = await model();
    const s = sandboxProfile(8089, EXE);
    expect(s.startsWith('(version 1)(deny default)')).toBe(true);
    expect(s).not.toContain('(allow default)');
    expect(s).toContain('(deny network*)');
    expect(s).toContain('(allow network-bind (local ip "localhost:8089"))');
    expect(s).toContain('(allow network-inbound (local ip "localhost:8089"))');
    expect(s.match(/\(allow network[^)]*/g)).toHaveLength(2);
    expect(s.match(/\(allow process-exec[^)]*\)/g)).toEqual([`(allow process-exec (literal "${EXE}")`]);
    expect(s).not.toMatch(/\(allow process-fork|\(allow job-creation|\(allow appleevent-send|\(allow mach-register|\(allow file-write\* \(subpath "\/"\)/);
    for (const op of ['(deny process-fork)', '(deny job-creation)', '(deny appleevent-send)']) expect(s).toContain(op);
  });
  it('mach-lookup is allowed for exactly the six services llama-server needs; never LaunchServices / launchd / network daemons', async () => {
    const { sandboxProfile } = await model();
    const s = sandboxProfile(8089, EXE);
    const allow = s.match(/\(allow mach-lookup((?: \(global-name "[^"]+"\))+)\)/);
    expect(allow).not.toBeNull();
    expect([...allow[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort()).toEqual([
      'com.apple.MTLCompilerService', 'com.apple.bsd.dirhelper', 'com.apple.logd', 'com.apple.system.notification_center',
      'com.apple.system.opendirectoryd.libinfo', 'com.apple.system.opendirectoryd.membership',
    ]);
    expect(s.match(/\(allow mach-lookup/g)).toHaveLength(1);
    for (const svc of ['launchservicesd', 'com.apple.lsd', 'coreservicesd', 'nsurlsessiond', 'mDNSResponder', 'configd', 'trustd']) {
      expect(allow[0]).not.toContain(svc);
    }
  });
  it.each([['relative', 'bin/llama-server'], ['a quote', '/x/"llama'], ['a backslash', '/x/\\llama'], ['a newline', '/x/l\nlama'], ['missing', undefined]])(
    'refuses an exec path that is %s', async (_n, p) => {
      const { sandboxProfile } = await model();
      expect(() => sandboxProfile(8089, p)).toThrow();
    },
  );
  it('llamaServerArgv allows the binary\'s REALPATH (a symlink is resolved); a missing binary stays literal (fails closed)', async () => {
    const { llamaServerArgv } = await model();
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pii-sbx-')));
    const real = path.join(dir, 'llama-server-real');
    fs.writeFileSync(real, '#!/bin/sh\n');
    fs.symlinkSync(real, path.join(dir, 'llama-server'));
    const argv = llamaServerArgv({ binary: path.join(dir, 'llama-server'), modelPath: '/m/x.gguf', port: 8089 });
    expect(argv[2]).toContain(`(allow process-exec (literal "${real}"))`);
    expect(argv[3]).toBe(real); // r2: the realpath is exec'd (ggml scans the invoked binary's directory)
    const gone = llamaServerArgv({ binary: '/nonexistent/llama-server', modelPath: '/m/x.gguf', port: 8089 });
    expect(gone[2]).toContain('(allow process-exec (literal "/nonexistent/llama-server"))');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe.runIf(DARWIN)('r1.1 sandbox profile on this Mac (local, harmless commands only; no network, no launchd job)', () => {
  const run = (profile, argv) => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, ...argv], { encoding: 'utf8', timeout: 20_000 });
  it('the profile parses and the allowed binary runs', async () => {
    const { sandboxProfile } = await model();
    const r = run(sandboxProfile(18089, '/bin/echo'), ['/bin/echo', 'sbx-ok']);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('sbx-ok');
  });
  it.each([
    ['open (LaunchServices)', ['/usr/bin/open', '-g', 'file:///dev/null']],
    ['launchctl submit (never runs: exec is refused)', ['/bin/launchctl', 'submit', '-l', 'com.pcserver.sbxprobe.never', '--', '/usr/bin/true']],
    ['osascript (Apple Events)', ['/usr/bin/osascript', '-e', 'return 1']],
    ['curl', ['/usr/bin/curl', '-s', '-m', '2', 'http://127.0.0.1:9/']],
    ['a shell', ['/bin/sh', '-c', 'true']],
  ])('exec of %s is denied', async (_n, argv) => {
    const { sandboxProfile } = await model();
    const r = run(sandboxProfile(18089, '/bin/echo'), argv);
    expect(r.status).toBe(71);
    expect(r.stderr).toMatch(/execvp\(\) of .* failed: Operation not permitted/);
  });
});

/** --start as log(1) reads it, with an explicit numeric UTC offset. */
const pad = (n) => String(n).padStart(2, '0');
const logTimeTz = (ms) => {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(a / 60))}${pad(a % 60)}`;
};

describe('r1.4 --start carries an explicit UTC offset', () => {
  it('formats YYYY-MM-DD HH:MM:SS±HHMM from min(spawnedAt) - 1 s', async () => {
    const { checkSandboxViolations } = await model();
    const T = Date.now() - 600_000;
    const logShow = clean();
    await checkSandboxViolations({ records: [{ pid: 4242, spawnedAt: T, exitedAt: T + 1 }], settleMs: 0, logShow });
    const argv = logShow.mock.calls[0][0];
    const start = argv[argv.indexOf('--start') + 1];
    expect(start).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d[+-]\d{4}$/);
    expect(start).toBe(logTimeTz(T - 1000));
  });
});

// ── manager ─────────────────────────────────────────────────────────────────────────────────────────
function fakeChild(pid, { exitAfterMs = 1 } = {}) {
  const c = { killed: false, pid, handlers: [] };
  c.on = vi.fn((ev, fn) => { if (ev === 'exit') c.handlers.push(fn); });
  const exit = (code) => { if (c.done) return; c.done = true; c.handlers.forEach((fn) => fn(code)); };
  c.kill = vi.fn(() => { if (!c.killed) { c.killed = true; if (exitAfterMs !== null) setTimeout(() => exit(0), exitAfterMs); } return true; });
  return c;
}
async function manager(kids, over = {}) {
  const { createLlamaServerManager } = await model();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-l4b-r1-'));
  const p = path.join(dir, 'tiny.gguf');
  fs.writeFileSync(p, 'synthetic weights r1');
  const sha = crypto.createHash('sha256').update('synthetic weights r1').digest('hex');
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
const failing = (h) => h.checks.filter((c) => !c.ok).map((c) => c.id);
async function cycle(mgr) { await mgr.start(); await mgr.stop(); await sleep(15); }

describe('r1.2 health(): an unscanned record is never healthy', () => {
  it('running -> degraded + net_check_unscanned; exited and unscanned -> still degraded; after an ok scan -> stopped', async () => {
    const { mgr, cleanup } = await manager([fakeChild(4242)]);
    await mgr.start();
    expect(mgr.health().status).toBe('degraded');
    expect(failing(mgr.health())).toEqual(['net_check_unscanned']);
    await mgr.stop();
    await sleep(15);
    expect(mgr.health().status).toBe('degraded');
    expect(failing(mgr.health())).toEqual(['net_check_unscanned']);
    expect(await mgr.checkNetAttempts({ records: mgr.windowRecords(), settleMs: 0, logShow: clean() })).toEqual({ ok: true, count: 0 });
    expect(mgr.health()).toMatchObject({ status: 'stopped', net_attempts: 0 });
    expect(failing(mgr.health())).toEqual([]);
    cleanup();
  });
  it('a later server after a clean scan is unscanned again (no stale clean value)', async () => {
    const { mgr, cleanup } = await manager([fakeChild(4242), fakeChild(4343)]);
    await cycle(mgr);
    await mgr.checkNetAttempts({ records: mgr.windowRecords(), settleMs: 0, logShow: clean() });
    await cycle(mgr);
    expect(mgr.health().status).toBe('degraded');
    expect(failing(mgr.health())).toEqual(['net_check_unscanned']);
    cleanup();
  });
  it('an empty or partial scan does not turn the module green', async () => {
    const { mgr, cleanup } = await manager([fakeChild(4242), fakeChild(4343)]);
    await cycle(mgr);
    await cycle(mgr);
    const [first] = mgr.windowRecords();
    expect(await mgr.checkNetAttempts({ records: [], settleMs: 0, logShow: clean() })).toEqual({ ok: true, count: 0 });
    expect(mgr.health().status).toBe('degraded');
    await mgr.checkNetAttempts({ records: [first], settleMs: 0, logShow: clean() });
    expect(mgr.windowRecords().map((r) => r.pid)).toEqual([4343]);
    expect(failing(mgr.health())).toEqual(['net_check_unscanned']);
    cleanup();
  });
  it('records are capped: on overflow the oldest is dropped and health stays degraded (net_check_overflow) for good', async () => {
    const { mgr, cleanup } = await manager([fakeChild(1), fakeChild(2), fakeChild(3)], { maxWindowRecords: 2 });
    await cycle(mgr);
    await cycle(mgr);
    expect(failing(mgr.health())).toEqual(['net_check_unscanned']);
    await cycle(mgr);
    expect(mgr.windowRecords().map((r) => r.pid)).toEqual([2, 3]);
    expect(failing(mgr.health()).sort()).toEqual(['net_check_overflow', 'net_check_unscanned']);
    await mgr.checkNetAttempts({ records: mgr.windowRecords(), settleMs: 0, logShow: clean() });
    expect(mgr.health().status).toBe('degraded');
    expect(failing(mgr.health())).toEqual(['net_check_overflow']);
    cleanup();
  });
  it('the cap defaults to a bounded number', async () => {
    const { createLlamaServerManager } = await model();
    const { MAX_WINDOW_RECORDS } = await model();
    expect(Number.isInteger(MAX_WINDOW_RECORDS) && MAX_WINDOW_RECORDS >= 8 && MAX_WINDOW_RECORDS <= 1024).toBe(true);
    expect(typeof createLlamaServerManager).toBe('function');
  });
});

describe('r1.3 caller records: the manager\'s record wins per element; unknown or still-running -> unavailable', () => {
  it('one unknown record -> unavailable, the log is not read, and nothing is forgotten', async () => {
    const { mgr, cleanup } = await manager([fakeChild(701)]);
    await cycle(mgr);
    const [r] = mgr.windowRecords();
    const logShow = clean();
    expect(await mgr.checkNetAttempts({ records: [{ pid: 999, spawnedAt: r.spawnedAt, exitedAt: r.exitedAt }, r], settleMs: 0, logShow })).toEqual(UNAVAILABLE);
    expect(logShow).not.toHaveBeenCalled();
    expect(mgr.windowRecords()).toHaveLength(1);
    cleanup();
  });
  it('the fable repro: an unknown record plus a running server with a caller-set exitedAt -> unavailable, the live record kept', async () => {
    const { mgr, cleanup } = await manager([fakeChild(701)]);
    await mgr.start();
    const [r] = mgr.windowRecords();
    const logShow = clean();
    const given = [{ pid: 999, spawnedAt: r.spawnedAt, exitedAt: r.spawnedAt + 1 }, { ...r, exitedAt: r.spawnedAt + 1 }];
    expect(await mgr.checkNetAttempts({ records: given, settleMs: 0, logShow })).toEqual(UNAVAILABLE);
    expect(await mgr.checkNetAttempts({ records: [given[1]], settleMs: 0, logShow })).toEqual(UNAVAILABLE);
    expect(logShow).not.toHaveBeenCalled();
    expect(mgr.windowRecords()).toEqual([r]);
    await mgr.stop();
    cleanup();
  });
  it('a caller-edited exitedAt never shortens the settle wait: the manager\'s exit time is used', async () => {
    const { mgr, cleanup } = await manager([fakeChild(701)]);
    await mgr.start();
    await mgr.stop();
    await sleep(15);
    const [r] = mgr.windowRecords();
    let at = 0;
    const logShow = vi.fn(async () => { at = Date.now(); return ndjson(trailer(0)); });
    await mgr.checkNetAttempts({ records: [{ ...r, exitedAt: r.spawnedAt }], settleMs: 150, logShow });
    expect(at - r.exitedAt).toBeGreaterThanOrEqual(145);
    cleanup();
  });
});
