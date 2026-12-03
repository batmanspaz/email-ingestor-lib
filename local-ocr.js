/**
 * local-ocr.js — Apple Vision OCR on this Mac, for the local-first PII pipeline (#2945 plan §1a, §3 Hook 1, §4 R1).
 *
 * Spawns the small Swift CLI built from local-ocr/vision-ocr.swift (VNRecognizeTextRequest, .accurate, language
 * correction off) under sandbox-exec with the network denied. The document bytes go on stdin — never a filename,
 * never a path the caller chose. Output is validated against VISION_OCR_SCHEMA. ANY failure is HELD
 * 'vision_unavailable'; this module has no route to a cloud OCR and imports nothing that could reach one.
 * stderr and exception text are dropped: they can quote the document.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

export const VISION_OCR_SCHEMA = Object.freeze({
  type: 'object',
  required: ['engine', 'pages'],
  properties: {
    engine: { const: 'vision' },
    pages: {
      type: 'array',
      items: {
        type: 'object',
        required: ['page', 'lines'],
        properties: {
          page: { type: 'integer', minimum: 1 },
          width: { type: 'number' },
          height: { type: 'number' },
          lines: {
            type: 'array',
            items: {
              type: 'object',
              required: ['text'],
              properties: {
                text: { type: 'string' },
                confidence: { type: 'number', minimum: 0, maximum: 1 },
                box: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' } } },
              },
            },
          },
        },
      },
    },
  },
});

const DENY_NET = '(version 1)(allow default)(deny network*)';
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_STDOUT = 64 * 1024 * 1024;

const isNum = (n) => typeof n === 'number' && Number.isFinite(n);

/** Strict structural check of the CLI's JSON; returns the normalised pages or null. */
function validate(j) {
  if (!j || typeof j !== 'object' || j.engine !== 'vision' || !Array.isArray(j.pages) || !j.pages.length) return null;
  const pages = [];
  for (const p of j.pages) {
    if (!p || !Number.isInteger(p.page) || p.page < 1 || !Array.isArray(p.lines)) return null;
    const lines = [];
    for (const l of p.lines) {
      if (!l || typeof l.text !== 'string') return null;
      if (l.confidence !== undefined && (!isNum(l.confidence) || l.confidence < 0 || l.confidence > 1)) return null;
      const line = { text: l.text };
      if (l.confidence !== undefined) line.confidence = l.confidence;
      if (l.box !== undefined) {
        const b = l.box;
        if (!b || !isNum(b.x) || !isNum(b.y) || !isNum(b.w) || !isNum(b.h)) return null;
        line.box = { x: b.x, y: b.y, w: b.w, h: b.h };
      }
      lines.push(line);
    }
    if (!lines.some((l) => l.text.trim())) return null; // a page with no text (blank, locked, cropped) is never a success
    const page = { page: p.page, lines };
    if (isNum(p.width)) page.width = p.width;
    if (isNum(p.height)) page.height = p.height;
    pages.push(page);
  }
  return pages;
}

/** Default spawner: resolves {code, stdout, stderr}; rejects on spawn error or timeout (child killed). */
function defaultExecFile(cmd, argv, { input, timeout, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let size = 0;
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill('SIGKILL');
      const e = new Error('local OCR timed out');
      e.code = 'ETIMEDOUT';
      reject(e);
    }, timeout);
    child.stdout.on('data', (c) => {
      size += c.length;
      if (size > MAX_STDOUT) { child.kill('SIGKILL'); return; }
      out.push(c);
    });
    child.stderr.on('data', () => {}); // drained, never kept: it can quote the document
    child.on('error', (err) => { if (done) return; done = true; clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: '' });
    });
    if (signal) {
      const onAbort = () => { if (done) return; done = true; clearTimeout(timer); child.kill('SIGKILL'); const e = new Error('aborted'); e.name = 'AbortError'; reject(e); };
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function defaultOsBuild() {
  const r = await defaultExecFile('/usr/bin/sw_vers', ['-buildVersion'], { input: Buffer.alloc(0), timeout: 5000 });
  return String(r.stdout).trim() || null;
}

const HELD = Object.freeze({ ok: false, held: true, reason: 'vision_unavailable' });

// Process-wide run stats for health (Rule 13). Cause codes only — never document text, paths or stderr.
const STATS = { lastSuccessAt: null, lastFailure: null, consecutiveFailures: 0 };
export function resetLocalOcrStats() { STATS.lastSuccessAt = null; STATS.lastFailure = null; STATS.consecutiveFailures = 0; }
function held(cause) { STATS.lastFailure = cause; STATS.consecutiveFailures += 1; return { ...HELD }; }

/**
 * @param {Buffer} buffer document bytes (PDF or image)
 * @param {{kind?:'pdf'|'image', deps?:{execFile?:Function, cliPath?:string, osBuild?:()=>Promise<string>, timeoutMs?:number}}} o
 *   (a caller's `filename`, if passed, is ignored on purpose)
 * @returns {Promise<{ok:true, engine:'vision', text:string, pages:object[], osBuild:string|null}|{ok:false, held:true, reason:'vision_unavailable'}>}
 */
export async function runLocalOcr(buffer, { kind = 'pdf', signal, deps = {} } = {}) {
  const execFile = deps.execFile ?? defaultExecFile;
  const cliPath = deps.cliPath ?? process.env.PII_VISION_OCR_CLI;
  const timeout = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ...HELD }; // a caller error, not an OCR failure
  if (!cliPath) return held('cli_unset');
  try {
    const argv = ['-p', DENY_NET, cliPath, '--kind', kind === 'image' ? 'image' : 'pdf'];
    const r = await execFile('sandbox-exec', argv, { input: buffer, timeout, maxBuffer: MAX_STDOUT, signal });
    if (!r || r.code !== 0 || typeof r.stdout !== 'string') return held('exit_nonzero');
    let j;
    try { j = JSON.parse(r.stdout); } catch { return held('bad_json'); }
    const pages = validate(j);
    if (!pages) return held('schema_invalid');
    let osBuild = null;
    try { osBuild = await (deps.osBuild ?? defaultOsBuild)(); } catch { osBuild = null; }
    const text = pages.map((p) => p.lines.map((l) => l.text).join('\n')).join('\f');
    STATS.lastSuccessAt = new Date().toISOString();
    STATS.consecutiveFailures = 0;
    return { ok: true, engine: 'vision', text, pages, osBuild };
  } catch (e) {
    return held(e?.code === 'ETIMEDOUT' ? 'timeout' : e?.code === 'ENOENT' ? 'spawn_enoent' : e?.name === 'AbortError' ? 'aborted' : 'spawn_error');
  }
}

/**
 * Health per the Telemetry & Health Standard. Missing is never healthy:
 *   unavailable — the CLI is unset, missing or not executable (every document would be HELD);
 *   stale       — runs have failed since the last success (or none ever succeeded), with a cause code;
 *   degraded    — this OS build is not the one the benchmark ran on (or none is recorded);
 *   ok          — otherwise.
 */
export function localOcrHealth({ osBuild, benchmarkOsBuild, cliPath = process.env.PII_VISION_OCR_CLI } = {}) {
  const checks = [];
  let status = 'ok';
  if (!cliPath) checks.push({ id: 'cli_unset', ok: false });
  else if (!fs.existsSync(cliPath)) checks.push({ id: 'cli_missing', ok: false });
  else {
    try { fs.accessSync(cliPath, fs.constants.X_OK); if (!fs.statSync(cliPath).isFile()) throw new Error('not a file'); } catch { checks.push({ id: 'cli_not_executable', ok: false }); }
  }
  if (checks.length) status = 'unavailable';
  if (STATS.consecutiveFailures > 0) {
    checks.push({ id: 'failing_since_last_success', ok: false });
    if (status === 'ok') status = 'stale';
  }
  if (!benchmarkOsBuild) checks.push({ id: 'never_benchmarked', ok: false });
  else if (osBuild !== benchmarkOsBuild) checks.push({ id: 'os_build_changed', ok: false });
  if (status === 'ok' && checks.length) status = 'degraded';
  return {
    module: 'local-ocr', status, checks, os_build: osBuild ?? null,
    last_success_at: STATS.lastSuccessAt, last_failure: STATS.lastFailure, consecutive_failures: STATS.consecutiveFailures,
  };
}
