// #2945 L1 RED — R1 local-ocr: the Apple Vision CLI wrapper (plan §1a, §3 Hook 1, §4 R1).
// Contract: local-ocr.js spawns a small Swift CLI (local-ocr/vision-ocr.swift, VNRecognizeTextRequest .accurate) under
// a deny-network sandbox, hands it the bytes on stdin (never a filename), validates its JSON against
// VISION_OCR_SCHEMA and returns lines + boxes. ANY failure is HELD 'vision_unavailable': there is NO cloud fallback,
// and the module cannot even reach one (it imports neither ocr.js nor the Anthropic SDK). The macOS build is recorded
// so health can go `degraded` after an OS update until the benchmark is re-run.
// SYNTHETIC only. Expected now: every test fails with "Cannot find module .../local-ocr.js" (or ENOENT on the source).
import { describe, it, expect, vi } from 'vitest';
import { load, source } from './support/load.mjs';

const mod = () => load('local-ocr.js');

// lib#118 r1: the CLI reports its version; the wrapper holds output from any other build (a stale binary)
const CLI_VERSION = '2945.3552.2';
const GOOD = {
  engine: 'vision',
  version: CLI_VERSION,
  pages: [{
    page: 1, width: 1000, height: 1400,
    lines: [
      { text: 'EXAMPLE HARDWARE #0412', confidence: 0.98, box: { x: 0.1, y: 0.05, w: 0.5, h: 0.02 } },
      { text: 'TOTAL $30.91', confidence: 0.97, box: { x: 0.1, y: 0.6, w: 0.3, h: 0.02 } },
    ],
  }],
};
function fakeExec(result) {
  return vi.fn(async () => result);
}
const okExec = () => fakeExec({ code: 0, stdout: JSON.stringify(GOOD), stderr: '' });
const deps = (over = {}) => ({ execFile: okExec(), cliPath: '/opt/fake/intake-vision-ocr', osBuild: async () => '25G83', timeoutMs: 5000, ...over });
const png = Buffer.from('synthetic-png-bytes-2945');

describe('R1.1 happy path: lines + boxes, schema-valid, OS build recorded', () => {
  it('returns ok with engine vision, per-page lines with normalized boxes, joined text and the OS build', async () => {
    const { runLocalOcr } = await mod();
    const r = await runLocalOcr(png, { kind: 'image', deps: deps() });
    expect(r.ok).toBe(true);
    expect(r.engine).toBe('vision');
    expect(r.osBuild).toBe('25G83');
    expect(r.pages).toHaveLength(1);
    expect(r.pages[0].lines[0]).toMatchObject({ text: 'EXAMPLE HARDWARE #0412', box: { x: 0.1, y: 0.05, w: 0.5, h: 0.02 } });
    expect(r.text).toBe('EXAMPLE HARDWARE #0412\nTOTAL $30.91');
  });
  it('exports the JSON schema it validates against', async () => {
    const { VISION_OCR_SCHEMA } = await mod();
    expect(VISION_OCR_SCHEMA).toMatchObject({ type: 'object', required: expect.arrayContaining(['engine', 'pages']) });
  });
  it('multi-page PDFs come back page by page, text joined with a form feed between pages', async () => {
    const { runLocalOcr } = await mod();
    const two = { engine: 'vision', version: CLI_VERSION, pages: [GOOD.pages[0], { ...GOOD.pages[0], page: 2 }] };
    const r = await runLocalOcr(Buffer.from('%PDF-1.4 synthetic'), { kind: 'pdf', deps: deps({ execFile: fakeExec({ code: 0, stdout: JSON.stringify(two), stderr: '' }) }) });
    expect(r.pages.map((p) => p.page)).toEqual([1, 2]);
    expect(r.text.split('\f')).toHaveLength(2);
  });
});

describe('R1.2 the CLI never sees a filename and runs without network', () => {
  it('bytes go on stdin; argv carries no caller filename even if one is passed', async () => {
    const { runLocalOcr } = await mod();
    const execFile = okExec();
    await runLocalOcr(png, { kind: 'image', filename: 'Pat Example SSN 987-65-4321.png', deps: deps({ execFile }) });
    const [cmd, argv, opts] = execFile.mock.calls[0];
    const all = JSON.stringify([cmd, argv, opts?.env ?? null]);
    expect(all).not.toMatch(/Pat Example|987-65-4321|SSN/);
    expect(Buffer.isBuffer(opts.input) && opts.input.equals(png)).toBe(true);
  });
  it('is wrapped in sandbox-exec with a deny-network profile', async () => {
    const { runLocalOcr } = await mod();
    const execFile = okExec();
    await runLocalOcr(png, { kind: 'image', deps: deps({ execFile }) });
    const [cmd, argv] = execFile.mock.calls[0];
    expect(cmd).toBe('sandbox-exec');
    expect(argv.join(' ')).toMatch(/\(deny network\*?\)/);
    expect(argv).toContain('/opt/fake/intake-vision-ocr');
  });
  it('passes the timeout down to the spawn', async () => {
    const { runLocalOcr } = await mod();
    const execFile = okExec();
    await runLocalOcr(png, { kind: 'image', deps: deps({ execFile, timeoutMs: 1234 }) });
    expect(execFile.mock.calls[0][2].timeout).toBe(1234);
  });
});

describe('R1.3 every failure is HELD vision_unavailable — never a cloud fallback', () => {
  const failures = {
    'CLI missing (ENOENT)': vi.fn(async () => { const e = new Error('spawn ENOENT'); e.code = 'ENOENT'; throw e; }),
    'non-zero exit': fakeExec({ code: 3, stdout: '', stderr: 'VNRecognizeTextRequest failed: Patient Pat Example' }),
    'invalid JSON': fakeExec({ code: 0, stdout: '{"engine":"vision","pages":[', stderr: '' }),
    'schema-invalid JSON': fakeExec({ code: 0, stdout: JSON.stringify({ engine: 'vision', pages: [{ page: 1, lines: [{ text: 5 }] }] }), stderr: '' }),
    'wrong engine name': fakeExec({ code: 0, stdout: JSON.stringify({ ...GOOD, engine: 'cloud' }), stderr: '' }),
    timeout: vi.fn(async () => { const e = new Error('timed out'); e.code = 'ETIMEDOUT'; e.killed = true; throw e; }),
  };
  for (const [name, execFile] of Object.entries(failures)) {
    it(`${name} -> {ok:false, held:true, reason:'vision_unavailable'}`, async () => {
      const { runLocalOcr } = await mod();
      const r = await runLocalOcr(png, { kind: 'image', deps: deps({ execFile }) });
      expect(r).toMatchObject({ ok: false, held: true, reason: 'vision_unavailable' });
      expect(r.text).toBeUndefined();
    });
  }
  it('an empty buffer is held without spawning anything', async () => {
    const { runLocalOcr } = await mod();
    const execFile = okExec();
    const r = await runLocalOcr(Buffer.alloc(0), { kind: 'image', deps: deps({ execFile }) });
    expect(r).toMatchObject({ ok: false, held: true });
    expect(execFile).not.toHaveBeenCalled();
  });
  it('stderr and exception text never reach the result (they can quote the document)', async () => {
    const { runLocalOcr } = await mod();
    const r = await runLocalOcr(png, { kind: 'image', deps: deps({ execFile: failures['non-zero exit'] }) });
    expect(JSON.stringify(r)).not.toMatch(/Pat Example|VNRecognize/);
  });
  it('the module cannot reach the cloud: it imports neither ocr.js nor the Anthropic SDK nor any HTTP client', () => {
    const src = source('local-ocr.js');
    expect(src).not.toMatch(/from\s+['"]\.\/ocr\.js['"]|@anthropic-ai\/sdk|node:https?['"]|\bfetch\(/);
  });
});

describe('R1.4 the Swift CLI source is in the repo and is local-only', () => {
  it('uses VNRecognizeTextRequest at .accurate with language correction OFF (it "corrects" digits)', () => {
    const swift = source('local-ocr/vision-ocr.swift');
    expect(swift).toMatch(/VNRecognizeTextRequest/);
    expect(swift).toMatch(/recognitionLevel\s*=\s*\.accurate/);
    expect(swift).toMatch(/usesLanguageCorrection\s*=\s*false/);
  });
  it('has no networking code', () => {
    const swift = source('local-ocr/vision-ocr.swift');
    expect(swift).not.toMatch(/URLSession|import\s+Network|NWConnection|CFNetwork/);
  });
});

// An executable stand-in for the CLI: health now also checks the CLI exists and runs (lib#115 r1).
const CLI_OK = process.execPath;
// …and a module that never succeeded is stale (lib#115 r2), so the fixtures record a recent success.
const RECENT = () => ({ lastSuccessAt: new Date().toISOString(), consecutiveFailures: 0 });
describe('R1.5 health: degraded after a macOS update until re-benchmarked', () => {
  it('ok when the OS build matches the build the benchmark ran on', async () => {
    const { localOcrHealth, resetLocalOcrStats } = await mod();
    resetLocalOcrStats();
    expect(localOcrHealth({ osBuild: '25G83', benchmarkOsBuild: '25G83', cliPath: CLI_OK, stats: RECENT() })).toMatchObject({ module: 'local-ocr', status: 'ok' });
  });
  it('degraded (check os_build_changed) when they differ', async () => {
    const { localOcrHealth, resetLocalOcrStats } = await mod();
    resetLocalOcrStats();
    const h = localOcrHealth({ osBuild: '25H12', benchmarkOsBuild: '25G83', cliPath: CLI_OK, stats: RECENT() });
    expect(h.status).toBe('degraded');
    expect(h.checks.map((c) => c.id)).toContain('os_build_changed');
  });
  it('degraded (check never_benchmarked) when no benchmark build is recorded — missing is never healthy', async () => {
    const { localOcrHealth, resetLocalOcrStats } = await mod();
    resetLocalOcrStats();
    const h = localOcrHealth({ osBuild: '25G83', cliPath: CLI_OK, stats: RECENT() });
    expect(h.status).toBe('degraded');
    expect(h.checks.map((c) => c.id)).toContain('never_benchmarked');
  });
});
