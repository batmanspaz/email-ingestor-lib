// #2945 tasks.db #3552 (blocks L4): lib#115 round-3 findings, split out after the §10.1 cap. SYNTHETIC fixtures only.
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
const ocr = (buf, kind) => runLocalOcr(buf, { kind, deps: { cliPath: CLI, osBuild: async () => 'test', timeoutMs: 120_000 } });
const lines = (r) => r.pages.flatMap((p) => p.lines.map((l) => l.text));
const HELD = { ok: false, held: true, reason: 'vision_unavailable' };
const exe = process.execPath;
const fakeRun = (code, stdout) => ({ execFile: vi.fn(async () => ({ code, stdout })), cliPath: exe, osBuild: async () => '25G83' });

describe.runIf(DARWIN)(`#3552 integration: orientation is chosen from the text direction, every turn ${MACOS_ONLY}`, () => {
  beforeAll(() => { execFileSync('/bin/bash', [path.join(ROOT, 'local-ocr/build.sh')], { stdio: 'ignore' }); }, 300_000);
  it.each(['label-value.jpg', 'label-value-90.jpg', 'label-value-270.jpg', 'label-value-180.jpg'])('%s: every label comes before its value, top to bottom', async (f) => {
    const r = await ocr(FX(f), 'image');
    expect(r.ok).toBe(true);
    const ls = lines(r);
    for (const [lab, val] of [['Account number', '4455667788'], ['Date of birth', '01/02/1970'], ['Routing number', '021000021']]) {
      expect(ls.some((l) => l.indexOf(lab) >= 0 && l.indexOf(val) > l.indexOf(lab)), `${f} ${lab}`).toBe(true);
    }
    expect(ls.findIndex((l) => l.includes('EXAMPLE CREDIT UNION'))).toBe(0);
  }, 120_000);
  it.each(['sideways270-noexif.jpg', 'upside-down.jpg', 'sideways-noexif.jpg'])('%s reads exactly like its upright twin', async (f) => {
    const up = await ocr(FX('upright.jpg'), 'image');
    expect(lines(await ocr(FX(f), 'image'))).toEqual(lines(up));
  }, 120_000);
  it('a truly blank duplex back page is skipped and reported', async () => {
    const r = await ocr(FX('duplex-blank-back.pdf'), 'pdf');
    expect(r).toMatchObject({ ok: true, page_count: 2, skipped_pages: [2], content_partial: true });
  }, 120_000);
});

// Paul 2026-12-02 21:43 PT: "Blank-page checks - delete them if they are a problem." An empty page is skipped, never
// held; the result says so (page_count, skipped_pages, content_partial) and a later caller decides.
describe('#3552: an empty page is skipped and reported, never held', () => {
  it('2 pages, page 2 empty -> ok, skipped_pages [2], content_partial true', async () => {
    const out = JSON.stringify({ engine: 'vision', version: CLI_VERSION, pages: [{ page: 1, lines: [{ text: 'TOTAL 1.00' }] }, { page: 2, lines: [] }] });
    expect(await runLocalOcr(Buffer.from('x'), { deps: fakeRun(0, out) })).toMatchObject({ ok: true, page_count: 2, skipped_pages: [2], content_partial: true });
  });
  it('no empty page -> content_partial false', async () => {
    const out = JSON.stringify({ engine: 'vision', version: CLI_VERSION, pages: [{ page: 1, lines: [{ text: 'TOTAL 1.00' }] }] });
    expect(await runLocalOcr(Buffer.from('x'), { deps: fakeRun(0, out) })).toMatchObject({ ok: true, page_count: 1, skipped_pages: [], content_partial: false });
  });
  it('every page empty -> held blank_document', async () => {
    resetLocalOcrStats();
    const out = JSON.stringify({ engine: 'vision', version: CLI_VERSION, pages: [{ page: 1, lines: [] }, { page: 2, lines: [{ text: ' ' }] }] });
    // #2945 L4b.3 (Paul Q6): the all-empty document is held with its own reason, blank_document
    expect(await runLocalOcr(Buffer.from('x'), { deps: fakeRun(0, out) })).toEqual({ ok: false, held: true, reason: 'blank_document' });
    expect(localOcrHealth({ osBuild: 'b', benchmarkOsBuild: 'b', cliPath: exe }).last_failure).toBe('blank_document');
  });
  it('the CLI no longer measures page images (Paul: blank-page checks removed)', () => {
    const swift = fs.readFileSync(path.join(ROOT, 'local-ocr/vision-ocr.swift'), 'utf8');
    expect(swift).not.toMatch(/isNearUniform|\bblank\b:/);
  });
});

describe('#3552: health', () => {
  it('a streak of content-cause holds with no success turns stale (content_failures_without_success)', async () => {
    resetLocalOcrStats();
    const out = JSON.stringify({ engine: 'vision', version: CLI_VERSION, pages: [{ page: 1, blank: true, lines: [] }] });
    for (let i = 0; i < 5; i++) await runLocalOcr(Buffer.from('x'), { deps: fakeRun(0, out) });
    const h = localOcrHealth({ osBuild: 'b', benchmarkOsBuild: 'b', cliPath: exe });
    expect(h.status).toBe('stale');
    expect(h.checks.map((c) => c.id)).toContain('content_failures_without_success');
  });
  it('one content hold after a success does not', async () => {
    resetLocalOcrStats();
    await runLocalOcr(Buffer.from('x'), { deps: fakeRun(0, JSON.stringify({ engine: 'vision', version: CLI_VERSION, pages: [{ page: 1, lines: [{ text: 'OK' }] }] })) });
    await runLocalOcr(Buffer.from('x'), { deps: fakeRun(7, '') });
    expect(localOcrHealth({ osBuild: 'b', benchmarkOsBuild: 'b', cliPath: exe }).status).toBe('ok');
  });
  it('no work attempted is "idle", not stale and never ok', () => {
    resetLocalOcrStats();
    const h = localOcrHealth({ osBuild: 'b', benchmarkOsBuild: 'b', cliPath: exe });
    expect(h.status).toBe('idle');
  });
  it('stats persist across processes through a state file (no document text in it)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-3552-'));
    const stateFile = path.join(dir, 'local-ocr-state.json');
    resetLocalOcrStats();
    const execFile = vi.fn(async () => { const e = new Error('Pat Example 12 Synthetic Lane'); e.code = 'ETIMEDOUT'; throw e; });
    await runLocalOcr(Buffer.from('x'), { deps: { execFile, cliPath: exe, osBuild: async () => 'b', stateFile } });
    resetLocalOcrStats(); // a fresh process
    const h = localOcrHealth({ osBuild: 'b', benchmarkOsBuild: 'b', cliPath: exe, stateFile });
    expect(h.status).toBe('stale');
    expect(h.last_failure).toBe('timeout');
    expect(fs.readFileSync(stateFile, 'utf8')).not.toMatch(/Pat|Synthetic/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('#3552: firmlink form on every side', () => {
  const home = fs.realpathSync(os.homedir());
  const FL = '/System/Volumes/Data';
  it.runIf(DARWIN).each([
    [path.join(FL, home, 'Documents'), path.join(FL, home)],
    [path.join(home, 'Documents'), path.join(FL, home)],
  ])(`%s with home %s is refused ${MACOS_ONLY}`, (dir, h) => {
    let err; try { assertLocalOnlyDir(dir, { home: h }); } catch (e) { err = e; }
    expect(err?.code).toBe('E_CLOUD_SYNCED_DIR');
  });
  it.runIf(DARWIN)(`allowedBases in firmlink form still admit the plain folder ${MACOS_ONLY}`, () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(home, '.pii-3552-allow-')));
    try {
      expect(assertLocalOnlyDir(dir, { home, allowedBases: [path.join(FL, dir)] })).toBe(dir);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
