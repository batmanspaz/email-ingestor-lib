// #2945 L3d — lib#115 Tier 2 round-1 findings, pinned before the fixes. SYNTHETIC fixtures only
// (tests/pii-local/fixtures/ocr, made by make-fixtures.py). The integration block builds and runs the REAL Swift CLI.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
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
const ADDRESS = ['Pat Example', '12 Synthetic Lane', 'Springfield ZZ 00000'];
const lines = (r) => r.pages.flatMap((p) => p.lines.map((l) => l.text));
const ocr = (buf, kind) => runLocalOcr(buf, { kind, deps: { cliPath: CLI, osBuild: async () => 'test', timeoutMs: 120_000 } });

describe.runIf(DARWIN)(`r1 integration: the real Vision CLI on synthetic documents ${MACOS_ONLY}`, () => {
  beforeAll(() => { execFileSync('/bin/bash', [path.join(ROOT, 'local-ocr/build.sh')], { stdio: 'ignore' }); }, 300_000);

  it('a tall heading beside the customer block never merges them into one line', async () => {
    const r = await ocr(FX('heading.pdf'), 'pdf');
    expect(r.ok).toBe(true);
    for (const l of lines(r)) {
      const hits = [...ADDRESS, 'INVOICE'].filter((s) => l.includes(s));
      expect(hits.length, l).toBeLessThanOrEqual(1);
    }
  }, 120_000);
  it.each(['rotate90.pdf', 'rotate270.pdf'])('%s: a /Rotate page reads whole, one line per printed line', async (f) => {
    const r = await ocr(FX(f), 'pdf');
    expect(r.ok).toBe(true);
    const ls = lines(r);
    for (const s of ['Account number: 4455667788', ...ADDRESS, 'Total 42.00']) expect(ls.some((l) => l.includes(s)), s).toBe(true);
    for (const s of ADDRESS) expect(ls.filter((l) => l.includes(s)).every((l) => l.trim() === s), s).toBe(true);
  }, 120_000);
  it('an EXIF orientation 6 photo reads like its upright twin', async () => {
    const up = await ocr(FX('upright.jpg'), 'image');
    const r = await ocr(FX('exif6.jpg'), 'image');
    expect(r.ok).toBe(true);
    expect(lines(r).length).toBe(lines(up).length);
    for (const s of ADDRESS) expect(lines(r)).toContain(s);
  }, 120_000);
  it('an encrypted PDF is held, never an empty success', async () => {
    expect(await ocr(FX('encrypted.pdf'), 'pdf')).toEqual({ ok: false, held: true, reason: 'vision_unavailable' });
  }, 120_000);
  it('a page with no text is held, never an empty success', async () => {
    // #2945 L4b.3 (Paul Q6): held with its own reason, blank_document
    expect(await ocr(FX('blank.pdf'), 'pdf')).toEqual({ ok: false, held: true, reason: 'blank_document' });
  }, 120_000);
});

describe('r1: the wrapper never reports an empty page as a success', () => {
  // revised in r2: one blank page (a duplex back side) is skipped; a document with NO text page is held
  it('a document whose only page has zero lines -> held', async () => {
    const out = JSON.stringify({ engine: 'vision', version: CLI_VERSION, pages: [{ page: 1, lines: [] }] });
    const r = await runLocalOcr(Buffer.from('x'), { deps: { execFile: vi.fn(async () => ({ code: 0, stdout: out })), cliPath: '/x', osBuild: async () => 'b' } });
    expect(r).toEqual({ ok: false, held: true, reason: 'blank_document' }); // #2945 L4b.3 (Paul Q6)
  });
});

describe('r1: health reflects whether OCR can actually run (Rule 13: missing is never healthy)', () => {
  const exe = process.execPath;
  it.each([
    ['cli_unset', {}],
    ['cli_missing', { cliPath: '/nonexistent/intake-vision-ocr' }],
    ['cli_not_executable', { cliPath: fileURLToPath(import.meta.url) }],
  ])('%s -> unavailable', (id, o) => {
    resetLocalOcrStats();
    const h = localOcrHealth({ osBuild: '25G83', benchmarkOsBuild: '25G83', ...o });
    expect(h.status).toBe('unavailable');
    expect(h.checks.map((c) => c.id)).toContain(id);
  });
  it('ok with an executable CLI and a matching build', () => {
    resetLocalOcrStats();
    expect(localOcrHealth({ osBuild: '25G83', benchmarkOsBuild: '25G83', cliPath: exe, stats: { lastSuccessAt: new Date().toISOString(), consecutiveFailures: 0 } }).status).toBe('ok');
  });
  it('every run failing since the last success -> stale, with a failure cause code and no document text', async () => {
    resetLocalOcrStats();
    const execFile = vi.fn(async () => { const e = new Error('Pat Example 12 Synthetic Lane'); e.code = 'ETIMEDOUT'; throw e; });
    for (let i = 0; i < 3; i++) await runLocalOcr(Buffer.from('x'), { deps: { execFile, cliPath: exe, osBuild: async () => '25G83' } });
    const h = localOcrHealth({ osBuild: '25G83', benchmarkOsBuild: '25G83', cliPath: exe });
    expect(h.status).toBe('stale');
    expect(h.last_failure).toBe('timeout');
    expect(h.consecutive_failures).toBe(3);
    expect(JSON.stringify(h)).not.toMatch(/Pat|Synthetic/);
  });
  it('a success resets it and records last_success_at', async () => {
    resetLocalOcrStats();
    const out = JSON.stringify({ engine: 'vision', version: CLI_VERSION, pages: [{ page: 1, lines: [{ text: 'TOTAL 1.00' }] }] });
    await runLocalOcr(Buffer.from('x'), { deps: { execFile: vi.fn(async () => ({ code: 0, stdout: out })), cliPath: exe, osBuild: async () => '25G83' } });
    const h = localOcrHealth({ osBuild: '25G83', benchmarkOsBuild: '25G83', cliPath: exe });
    expect(h.status).toBe('ok');
    expect(typeof h.last_success_at).toBe('string');
  });
});

describe('r1: local-only folders refuse every synced or removable location', () => {
  function fakeHome() {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pii-115-home-')));
    const d = {};
    for (const [k, rel] of Object.entries({ desktop: 'Desktop/drop', documents: 'Documents/drop', dropbox: 'Dropbox/drop', gdrive: 'Google Drive/drop', onedrive: 'OneDrive/drop', box: 'Box/drop', local: 'IntakeLocal/drop' })) {
      d[k] = path.join(home, rel); fs.mkdirSync(d[k], { recursive: true });
    }
    return { home, ...d };
  }
  it.each(['desktop', 'documents', 'dropbox', 'gdrive', 'onedrive', 'box'])('refuses ~/%s', (k) => {
    const h = fakeHome();
    let err; try { assertLocalOnlyDir(h[k], { home: h.home }); } catch (e) { err = e; }
    expect(err?.code).toBe('E_CLOUD_SYNCED_DIR');
    fs.rmSync(h.home, { recursive: true, force: true });
  });
  it.runIf(DARWIN)(`refuses anything under /Volumes (network or removable mounts) ${MACOS_ONLY}`, () => {
    let err; try { assertLocalOnlyDir('/Volumes', {}); } catch (e) { err = e; }
    expect(err?.code).toBe('E_CLOUD_SYNCED_DIR');
  });
  it('with allowedBases, only a folder inside one of them is accepted', () => {
    const h = fakeHome();
    expect(assertLocalOnlyDir(h.local, { home: h.home, allowedBases: [path.join(h.home, 'IntakeLocal')] })).toBe(h.local);
    const other = path.join(h.home, 'elsewhere'); fs.mkdirSync(other);
    let err; try { assertLocalOnlyDir(other, { home: h.home, allowedBases: [path.join(h.home, 'IntakeLocal')] }); } catch (e) { err = e; }
    expect(err?.code).toBe('E_NOT_ALLOWED_DIR');
    fs.rmSync(h.home, { recursive: true, force: true });
  });
});
