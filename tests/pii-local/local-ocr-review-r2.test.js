// #2945 L3d — lib#115 Tier 2 round-2 re-check (Opus + Fable), pinned before the fixes. SYNTHETIC fixtures only.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runLocalOcr, localOcrHealth, resetLocalOcrStats, CLI_VERSION } from '../../local-ocr.js';
import { assertLocalOnlyDir } from '../../local-paths.js';
import { DARWIN, MACOS_ONLY } from '../support/platform.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FX = (f) => fs.readFileSync(path.join(ROOT, 'tests/pii-local/fixtures/ocr', f));
const CLI = path.join(ROOT, 'local-ocr/bin/intake-vision-ocr');
// macOS-only (Vision CLI): runs on every Mac (a missing swiftc fails tests/platform-guard.test.js), skips on Linux CI.
const ocr = (buf, kind) => runLocalOcr(buf, { kind, deps: { cliPath: CLI, osBuild: async () => 'test', timeoutMs: 120_000 } });
const lines = (r) => r.pages.flatMap((p) => p.lines.map((l) => l.text));
const exe = process.execPath;
const fakeRun = (code, stdout) => ({ execFile: vi.fn(async () => ({ code, stdout })), cliPath: exe, osBuild: async () => '25G83' });

describe.runIf(DARWIN)(`r2 integration: the real Vision CLI ${MACOS_ONLY}`, () => {
  beforeAll(() => { execFileSync('/bin/bash', [path.join(ROOT, 'local-ocr/build.sh')], { stdio: 'ignore' }); }, 300_000);

  it('a small label and its larger bold value come out on one line, label first', async () => {
    const r = await ocr(FX('label-value.pdf'), 'pdf');
    expect(r.ok).toBe(true);
    for (const [lab, val] of [['Account number', '4455667788'], ['Date of birth', '01/02/1970'], ['Routing number', '021000021'], ['Member no', '77665544']]) {
      expect(lines(r).some((l) => l.indexOf(lab) >= 0 && l.indexOf(val) > l.indexOf(lab)), lab).toBe(true);
    }
  }, 120_000);
  it('the tall INVOICE heading still never joins the customer block', async () => {
    const r = await ocr(FX('heading.pdf'), 'pdf');
    for (const l of lines(r)) expect([ 'Pat Example', '12 Synthetic Lane', 'Springfield ZZ 00000', 'INVOICE'].filter((s) => l.includes(s)).length, l).toBeLessThanOrEqual(1);
  }, 120_000);
  it('a sideways photo with no EXIF reads like its upright twin (or is held), never interleaved', async () => {
    const up = await ocr(FX('upright.jpg'), 'image');
    const r = await ocr(FX('sideways-noexif.jpg'), 'image');
    if (r.ok) expect(lines(r)).toEqual(lines(up));
    else expect(r).toEqual({ ok: false, held: true, reason: 'vision_unavailable' });
  }, 120_000);
  it('a duplex scan with a blank back page is read, the blank page skipped', async () => {
    const r = await ocr(FX('duplex-blank-back.pdf'), 'pdf');
    expect(r.ok).toBe(true);
    expect(lines(r)).toContain('12 Synthetic Lane');
  }, 120_000);
  it('an encrypted PDF is held with the content cause "encrypted", which does not make health stale', async () => {
    resetLocalOcrStats();
    expect((await ocr(FX('encrypted.pdf'), 'pdf')).ok).toBe(false);
    const h = localOcrHealth({ osBuild: 'b', benchmarkOsBuild: 'b', cliPath: CLI, stats: undefined });
    expect(h.last_failure).toBe('encrypted');
    expect(h.consecutive_failures).toBe(0);
  }, 120_000);
});

describe('r2: content problems are not engine failures', () => {
  it('a document whose every page is blank is held as blank_document; it does not count toward stale', async () => {
    resetLocalOcrStats();
    // #3552: an empty page counts as blank only when the CLI measured it near-uniform (blank: true)
    const out = JSON.stringify({ engine: 'vision', version: CLI_VERSION, pages: [{ page: 1, blank: true, lines: [] }, { page: 2, blank: true, lines: [{ text: '  ' }] }] });
    // #2945 L4b.3 (Paul Q6): held with its own reason, blank_document
    expect(await runLocalOcr(Buffer.from('x'), { deps: fakeRun(0, out) })).toEqual({ ok: false, held: true, reason: 'blank_document' });
    const h = localOcrHealth({ osBuild: 'b', benchmarkOsBuild: 'b', cliPath: exe });
    expect(h.last_failure).toBe('blank_document');
    expect(h.consecutive_failures).toBe(0);
  });
  it('one blank page among text pages is skipped, not held', async () => {
    const out = JSON.stringify({ engine: 'vision', version: CLI_VERSION, pages: [{ page: 1, lines: [{ text: 'TOTAL 1.00' }] }, { page: 2, blank: true, lines: [] }] }); // #3552: blank flag
    const r = await runLocalOcr(Buffer.from('x'), { deps: fakeRun(0, out) });
    expect(r.ok).toBe(true);
    expect(r.pages.map((p) => p.page)).toEqual([1]);
  });
  it.each([[7, 'encrypted'], [8, 'sideways_page']])('CLI exit %i -> content cause %s, not counted', async (code, cause) => {
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: fakeRun(code, '') });
    const h = localOcrHealth({ osBuild: 'b', benchmarkOsBuild: 'b', cliPath: exe });
    expect(h.last_failure).toBe(cause);
    expect(h.consecutive_failures).toBe(0);
  });
});

describe('r2: health — never succeeded, or too long ago, is never ok (Rule 13)', () => {
  // #3552 (r3 NIT): quiet time is 'idle' — never ok, but not a stale alarm; real failures still turn stale
  it('no attempt recorded -> idle/no_attempts (never ok)', () => {
    resetLocalOcrStats();
    const h = localOcrHealth({ osBuild: 'b', benchmarkOsBuild: 'b', cliPath: exe });
    expect(h.status).toBe('idle');
    expect(h.checks.map((c) => c.id)).toContain('no_attempts');
  });
  it('last attempt older than maxIdleMs -> idle/no_recent_attempts (never ok)', () => {
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const h = localOcrHealth({ osBuild: 'b', benchmarkOsBuild: 'b', cliPath: exe, stats: { lastSuccessAt: old, consecutiveFailures: 0 } });
    expect(h.status).toBe('idle');
    expect(h.checks.map((c) => c.id)).toContain('no_recent_attempts');
  });
  it('a recent success, an executable CLI and a matching build -> ok', () => {
    const h = localOcrHealth({ osBuild: 'b', benchmarkOsBuild: 'b', cliPath: exe, stats: { lastSuccessAt: new Date().toISOString(), consecutiveFailures: 0 } });
    expect(h.status).toBe('ok');
  });
});

describe('r2: the /System/Volumes/Data firmlink does not bypass the denylist', () => {
  it.each(['Documents', 'Desktop'])('~/%s through the firmlink is refused', (sub) => {
    const home = fs.realpathSync(process.env.HOME);
    const viaFirmlink = path.join('/System/Volumes/Data', home, sub);
    if (!fs.existsSync(viaFirmlink)) return; // not a macOS data-volume layout
    let err; try { assertLocalOnlyDir(viaFirmlink, { home }); } catch (e) { err = e; }
    expect(err?.code).toBe('E_CLOUD_SYNCED_DIR');
  });
});
