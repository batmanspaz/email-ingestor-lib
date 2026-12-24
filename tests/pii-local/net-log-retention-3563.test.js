// tasks.db #3563 (lib#128 r1 / r3 NITs, #2945). `log show --start <old>` exits 0 with a normal trailer even when the
// unified log no longer reaches back that far: a deny that was already purged read as {ok:true, count:0}. An old window
// that comes back clean is now confirmed against the log itself; if it does not reach back to the window, the answer is
// net_check_unavailable. SYNTHETIC log lines; logShow is always injected.
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import { load } from './support/load.mjs';

const HOUR = 3_600_000;
const UNAVAILABLE = { ok: false, reason: 'net_check_unavailable', count: null };
const trailer = '{"count":0,"finished":1}';
const pad = (n, w = 2) => String(n).padStart(w, '0');
/** log(1)'s own timestamp shape, written at UTC-08:00. */
const stamp = (ms) => {
  const d = new Date(ms - 8 * HOUR);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}214-0800`;
};
const entry = (ms, eventMessage = 'Sandbox: other(9) allow file-read-data') => JSON.stringify({ timestamp: stamp(ms), eventMessage });
const denied = (ms) => entry(ms, 'Sandbox: llama-server(4242) deny(1) network-outbound 192.0.2.7:443');
const old = () => { const spawnedAt = Date.now() - 48 * HOUR; return { pid: 4242, spawnedAt, exitedAt: spawnedAt + 60_000 }; };
const check = async (r, logShow) => (await load('pii-local-model.js')).checkSandboxViolations({ records: [r], settleMs: 0, logShow });
/** First read = the scan, second read = the retention probe. */
const reads = (scan, probe) => { const f = vi.fn(); f.mockResolvedValueOnce(scan); f.mockImplementationOnce(probe); return f; };

describe('#3563: a clean scan of an old window needs proof that the log still covers it', () => {
  it('an entry from before the window -> clean', async () => {
    const r = old();
    const logShow = reads(trailer, async () => `${entry(r.spawnedAt - 120_000)}\n${trailer}\n`);
    expect(await check(r, logShow)).toEqual({ ok: true, count: 0 });
    expect(logShow).toHaveBeenCalledTimes(2);
    const argv = logShow.mock.calls[1][0];
    expect(argv).toEqual(expect.arrayContaining(['show', '--style', 'ndjson', '--start', '--end']));
    expect(argv[argv.indexOf('--end') + 1]).toBe(logShow.mock.calls[0][0][logShow.mock.calls[0][0].indexOf('--start') + 1]);
  });
  it.each([
    ['nothing retained before the window', async () => `${trailer}\n`],
    // seen on macOS: with --start and --end both older than the store, log(1) returned entries from today
    ['only entries newer than the window', async () => `${entry(Date.now() - 60_000)}\n${trailer}\n`],
    ['an entry with no readable timestamp', async () => `${JSON.stringify({ timestamp: 'n/a', eventMessage: 'x' })}\n${trailer}\n`],
    ['a line that is not JSON', async () => `oops\n${trailer}\n`],
    ['no output', async () => undefined],
    ['a failing read', async () => { throw new Error('log show failed'); }],
  ])('%s -> net_check_unavailable', async (_n, probe) => {
    expect(await check(old(), reads(trailer, probe))).toEqual(UNAVAILABLE);
  });
  it('attempts that ARE found are reported whatever the retention', async () => {
    const r = old();
    const logShow = reads(`${denied(r.spawnedAt + 1000)}\n${trailer}`, async () => trailer);
    expect(await check(r, logShow)).toEqual({ ok: true, count: 1 });
    expect(logShow).toHaveBeenCalledTimes(1);
  });
  it('a recent window (the normal case: scanned when the server stops) still takes one read', async () => {
    const spawnedAt = Date.now() - 600_000;
    const logShow = reads(trailer, async () => trailer);
    expect(await check({ pid: 4242, spawnedAt, exitedAt: spawnedAt + 60_000 }, logShow)).toEqual({ ok: true, count: 0 });
    expect(logShow).toHaveBeenCalledTimes(1);
  });
});

describe('#3563: the sandbox doc lists every residual local channel', () => {
  it('names the Metal shader cache next to the loopback listener and os_log', () => {
    const src = fs.readFileSync(new URL('../../pii-local-model.js', import.meta.url), 'utf8');
    const doc = src.slice(src.indexOf('Residual local channels'), src.indexOf('Proven on pc-server')).replace(/\s*\n \*\s*/g, ' ');
    expect(doc).toMatch(/loopback listener/);
    expect(doc).toMatch(/os_log/);
    expect(doc).toMatch(/Metal shader cache/);
  });
});
