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
import { randomUUID } from 'node:crypto';
import path from 'node:path';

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
  // returns {pages (those with text), skipped (numbers of pages with no recognised text)}; null only when structurally
  // invalid. Paul 2026-12-02 21:43 PT: "Blank-page checks - delete them if they are a problem." An empty page is
  // skipped, never held; runLocalOcr reports it (skipped_pages, content_partial) for a later caller to decide.
  const pages = [];
  const skipped = [];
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
    if (!lines.some((l) => l.text.trim())) { skipped.push(p.page); continue; }
    const page = { page: p.page, lines };
    if (isNum(p.width)) page.width = p.width;
    if (isNum(p.height)) page.height = p.height;
    pages.push(page);
  }
  return { pages, skipped };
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
// Read health in the process that runs the pipeline (the stats are not persisted; a fresh process is 'never_succeeded').
/** The CLI version this wrapper was written against (local-ocr/vision-ocr.swift `cliVersion`). Any other is held. */
export const CLI_VERSION = '2945.3552.2';

// Run stats for health (Rule 13). Cause codes and timestamps only — never document text, paths or stderr. Kept in this
// process and, when a state file is configured (deps.stateFile / PII_LOCAL_OCR_STATE_FILE), updated in it under a lock
// (read, apply this run's change, write a temp file, rename) so concurrent processes never lose each other's updates
// and a separate health reader sees the same history.
// A run whose change cannot be written (lock busy past the retry budget, write error) appends that change as one line
// to the sidecar `<state>.fail` (O_APPEND, no lock needed). A separate reader treats a sidecar as not ok
// (state_persist_failed) and counts its pending changes, including claim files (`<state>.fail.<pid>.<id>.claim`) a
// writer took to fold in; the next writer that does get the lock folds the sidecar, its own leftover claims and those of
// dead writers into the state, then its own change, and only then removes them, so a failure that could not be written
// is never erased. Every change is merged by its timestamp (applyChange): an older change never overrides newer state.
// A sidecar or claim that exists but cannot be read is not ok either (sidecar_unreadable).
// A state dir the reader cannot write to is not ok either (state_dir_unwritable): no writer could record anything there.
const FRESH = () => ({ lastSuccessAt: null, lastAttemptAt: null, lastFailure: null, consecutiveFailures: 0, consecutiveContentFailures: 0 });
const STATS = { ...FRESH(), persistFailed: false };
// Change timestamps are strictly increasing within a process, so this process's own changes never tie (a tie between
// processes is merged fail closed, see applyChange).
let lastStampMs = 0;
const stamp = () => { lastStampMs = Math.max(Date.now(), lastStampMs + 1); return new Date(lastStampMs).toISOString(); };
export function resetLocalOcrStats() { Object.assign(STATS, FRESH(), { persistFailed: false }); lastStampMs = 0; }
// Content causes describe the INPUT, not the engine. Of those, only the ones an engine returning no text would also
// produce (an all-empty document, nothing reading upright) feed the streak that eventually turns health stale; an
// encrypted PDF is caught by PDFKit before Vision runs and says nothing about the engine.
const CONTENT_CAUSES = new Set(['encrypted', 'blank_document', 'sideways_page']);
const STREAK_CAUSES = new Set(['blank_document', 'sideways_page']);
const EXIT_CAUSE = { 7: 'encrypted', 8: 'sideways_page' };
export const CONTENT_STREAK_STALE = 5;
/** A timestamp more than this far in the future is a bad clock or a damaged file, never a recent success. */
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const KEYS = Object.keys(FRESH());
const CAUSE_RE = /^[a-z_]{1,40}$/;
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
/** Every key either absent/null (its default) or of the right type. Anything else is a damaged file, never a success. */
function shapeOk(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return false;
  for (const k of ['lastSuccessAt', 'lastAttemptAt', 'lastFailure']) if (j[k] != null && typeof j[k] !== 'string') return false;
  for (const k of ['consecutiveFailures', 'consecutiveContentFailures']) if (j[k] != null && !isCount(j[k])) return false;
  return true;
}
const normalize = (j) => Object.fromEntries(KEYS.map((k) => [k, j[k] ?? FRESH()[k]]));
/** @returns {{st:object}|{corrupt:true}|null} null = missing or unreadable */
function readState(file) {
  let j;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  return shapeOk(j) ? { st: normalize(j) } : { corrupt: true };
}
/** Canonical ISO-8601 UTC as Date#toISOString writes it; anything else is never compared as a time. */
const isIso = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(Date.parse(s)).toISOString() === s;
/** A state timestamp that can be compared against: canonical ISO and not ahead of `nowMs` at all. */
const trusted = (s, nowMs) => isIso(s) && Date.parse(s) <= nowMs;
const later = (a, b) => (a == null ? b : b == null ? a : b > a ? b : a);
/**
 * One run's change as data (so it can be written to the sidecar and folded in later), merged by its timestamp: a change
 * can arrive after newer ones are already in the state (a sidecar line, or a writer that waited for the lock), and an
 * older change must never override newer state, except that a PENDING failure always counts (below). Fail closed:
 *   a failure ALWAYS counts, unless the last success is TRUSTED (canonical, not ahead of nowMs) and strictly later;
 *   a success clears the counters only when it is strictly later than a trusted last attempt (or there is none);
 *   timestamps only move forward. A clock that stepped back therefore cannot hide a failure recorded by this
 *   process against a trusted state (#3553 r2).
 * A PENDING change (from the sidecar or a claim, `pending: true`) was written when the state could not be, so its
 * order against the state is untrusted (#3560): its failure always counts (no state success clears it), and its 'ok'
 * counts only when its `at` is not ahead of nowMs (a future ok neither clears nor becomes the last success).
 */
function applyChange(st, ev, nowMs = Date.now(), { pending = false } = {}) {
  if (ev.t === 'ok') {
    if (pending && !trusted(ev.at, nowMs)) return; // untrusted: no success, no clear, and no future lastAttemptAt that would block later clears
    st.lastSuccessAt = later(st.lastSuccessAt, ev.at);
    if (st.lastAttemptAt == null || (trusted(st.lastAttemptAt, nowMs) && ev.at > st.lastAttemptAt)) { st.consecutiveFailures = 0; st.consecutiveContentFailures = 0; }
  } else {
    const clearedBySuccess = !pending && trusted(st.lastSuccessAt, nowMs) && st.lastSuccessAt > ev.at;
    if (!clearedBySuccess) {
      if (STREAK_CAUSES.has(ev.cause)) st.consecutiveContentFailures += 1;
      else if (!CONTENT_CAUSES.has(ev.cause)) st.consecutiveFailures += 1;
    }
    if (!trusted(st.lastAttemptAt, nowMs) || ev.at >= st.lastAttemptAt || st.lastFailure == null) st.lastFailure = ev.cause;
  }
  st.lastAttemptAt = later(st.lastAttemptAt, ev.at);
}
const sidecarOf = (file) => `${file}.fail`;
const byAt = (a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
/** Claim files `<state>.fail.<pid>[.<id>].claim`: sidecar lines a writer took to fold in. A writer that died left them. */
function listClaims(file) {
  const base = path.basename(sidecarOf(file));
  const dir = path.dirname(file);
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(`${base}.`) || !name.endsWith('.claim')) continue;
    const m = /^(\d+)(?:\.[A-Za-z0-9-]+)?\.claim$/.exec(name.slice(base.length + 1));
    out.push({ path: path.join(dir, name), pid: m ? Number(m[1]) : null });
  }
  return out;
}
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
/** A claim older than this is adopted whatever its pid says (pid reuse, another user's pid, no pid in the name). */
const CLAIM_ADOPT_AGE_MS = 10 * 60_000;
function claimOrphaned(c, nowMs) {
  if (c.pid === process.pid || (c.pid != null && !pidAlive(c.pid))) return true;
  try { return nowMs - fs.statSync(c.path).mtimeMs > CLAIM_ADOPT_AGE_MS; } catch { return false; }
}
/** Pending changes in a sidecar, oldest first. A line that does not parse counts as an engine failure (fail closed). */
function parseSidecar(raw, mtimeIso) {
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { e = null; }
    const valid = e && typeof e === 'object' && isIso(e.at) &&
      (e.t === 'ok' || (e.t === 'held' && typeof e.cause === 'string' && CAUSE_RE.test(e.cause)));
    out.push(valid ? { t: e.t, at: e.at, ...(e.t === 'held' ? { cause: e.cause } : {}) } : { t: 'held', cause: 'sidecar_corrupt', at: mtimeIso });
  }
  return out.sort(byAt);
}
/** @returns {{events:object[]}|{unreadable:true}|null} null ONLY when the file does not exist */
function readSidecar(sideFile) {
  let fd;
  try { fd = fs.openSync(sideFile, 'r'); } catch (e) { return e.code === 'ENOENT' ? null : { unreadable: true }; }
  try {
    const raw = fs.readFileSync(fd, 'utf8');
    return { events: parseSidecar(raw, new Date(fs.fstatSync(fd).mtimeMs).toISOString()) };
  } catch { return { unreadable: true }; } finally { try { fs.closeSync(fd); } catch { /* closed */ } }
}
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function withLock(file, fn) {
  const lock = `${file}.lock`;
  for (let i = 0; i < 100; i++) {
    let fd;
    try { fd = fs.openSync(lock, 'wx', 0o600); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.unlinkSync(lock); } catch { /* raced */ } // abandoned lock
      sleepSync(5);
      continue;
    }
    try { return fn(); } finally { fs.closeSync(fd); try { fs.unlinkSync(lock); } catch { /* gone */ } }
  }
  throw new Error('state lock busy');
}
/** Apply one run's change to the in-memory stats and, when configured, to the state file (locked; sidecar on failure). */
function record(file, ev) {
  applyChange(STATS, ev);
  if (!file) return;
  try {
    withLock(file, () => {
      // Adopt claims no live writer is folding: this process's own leftovers (it folds one at a time, under the lock),
      // those of dead writers, and any claim older than CLAIM_ADOPT_AGE_MS. Then claim the sidecar (atomic rename to a unique name), so a failing writer
      // appending meanwhile starts a new one, not lost. Claims stay readable by health readers until the state that
      // includes them is in place; if this fold fails they are left as they are, for the next writer to adopt.
      const side = sidecarOf(file);
      const nowMs = Date.now();
      const claims = [];
      for (const c of listClaims(file)) {
        if (!claimOrphaned(c, nowMs)) continue;
        try { claims.push({ path: c.path, raw: fs.readFileSync(c.path, 'utf8') }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      const mine = `${side}.${process.pid}.${randomUUID()}.claim`;
      try { fs.renameSync(side, mine); claims.push({ path: mine, raw: fs.readFileSync(mine, 'utf8') }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const nowIso = new Date().toISOString();
      const pending = claims.flatMap((c) => parseSidecar(c.raw, nowIso)).sort(byAt);
      // Missing, corrupt, or a timestamp that is not canonical ISO / lies more than MAX_CLOCK_SKEW_MS ahead: start fresh,
      // never build on a damaged file (a bad timestamp would otherwise stick: timestamps only move forward).
      let st = readState(file)?.st ?? FRESH();
      if (['lastSuccessAt', 'lastAttemptAt'].some((k) => st[k] != null && !trusted(st[k], nowMs + MAX_CLOCK_SKEW_MS))) st = FRESH();
      for (const p of pending) applyChange(st, p, nowMs, { pending: true });
      applyChange(st, ev, nowMs);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(st), { mode: 0o600 });
      fs.renameSync(tmp, file);
      for (const c of claims) { try { fs.unlinkSync(c.path); } catch { /* gone */ } }
      Object.assign(STATS, st);
    });
    STATS.persistFailed = false;
  } catch {
    STATS.persistFailed = true; // surfaced by health (state_persist_failed); OCR itself carries on
    try { fs.appendFileSync(sidecarOf(file), `${JSON.stringify(ev)}\n`, { mode: 0o600 }); } catch { /* dir unwritable: state_dir_unwritable */ }
  }
}
function heldIn(file, cause) {
  record(file, { t: 'held', cause, at: stamp() });
  // #2945 L4b.3 (Paul Q6): an all-empty document is a content outcome with its own pipeline reason; every other cause
  // (engine failures, encrypted, sideways) stays vision_unavailable.
  return cause === 'blank_document' ? { ...HELD, reason: 'blank_document' } : { ...HELD };
}

/**
 * @param {Buffer} buffer document bytes (PDF or image)
 * @param {{kind?:'pdf'|'image', deps?:{execFile?:Function, cliPath?:string, osBuild?:()=>Promise<string>, timeoutMs?:number}}} o
 *   (a caller's `filename`, if passed, is ignored on purpose)
 * @returns {Promise<{ok:true, engine:'vision', text:string, pages:object[], osBuild:string|null, page_count:number,
 *   skipped_pages:number[], content_partial:boolean}|{ok:false, held:true, reason:'vision_unavailable'|'blank_document'}>}
 */
export async function runLocalOcr(buffer, { kind = 'pdf', signal, deps = {} } = {}) {
  const execFile = deps.execFile ?? defaultExecFile;
  const cliPath = deps.cliPath ?? process.env.PII_VISION_OCR_CLI;
  const timeout = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ...HELD }; // a caller error, not an OCR failure
  const stateFile = deps.stateFile ?? process.env.PII_LOCAL_OCR_STATE_FILE;
  const held = (cause) => heldIn(stateFile, cause);
  if (!cliPath) return held('cli_unset');
  try {
    const argv = ['-p', DENY_NET, cliPath, '--kind', kind === 'image' ? 'image' : 'pdf'];
    const r = await execFile('sandbox-exec', argv, { input: buffer, timeout, maxBuffer: MAX_STDOUT, signal });
    if (r && EXIT_CAUSE[r.code]) return held(EXIT_CAUSE[r.code]);
    if (!r || r.code !== 0 || typeof r.stdout !== 'string') return held('exit_nonzero');
    let j;
    try { j = JSON.parse(r.stdout); } catch { return held('bad_json'); }
    const v = validate(j);
    if (!v) return held('schema_invalid');
    if (j.version !== CLI_VERSION) return held('cli_version_mismatch'); // a stale binary (rebuild: bash local-ocr/build.sh)
    const { pages, skipped } = v;
    if (!pages.length) return held('blank_document'); // every page blank: nothing to read is never a success
    let osBuild = null;
    try { osBuild = await (deps.osBuild ?? defaultOsBuild)(); } catch { osBuild = null; }
    const text = pages.map((p) => p.lines.map((l) => l.text).join('\n')).join('\f');
    record(stateFile, { t: 'ok', at: stamp() });
    return { ok: true, engine: 'vision', text, pages, osBuild, page_count: j.pages.length, skipped_pages: skipped, content_partial: skipped.length > 0 };
  } catch (e) {
    return held(e?.code === 'ETIMEDOUT' ? 'timeout' : e?.code === 'ENOENT' ? 'spawn_enoent' : e?.name === 'AbortError' ? 'aborted' : 'spawn_error');
  }
}

/**
 * Health per the Telemetry & Health Standard. Never ok without proof (Rule 13):
 *   unavailable — the CLI is unset, missing or not executable (every document would be HELD);
 *   stale       — engine failures since the last success (failing_since_last_success); a streak of CONTENT_STREAK_STALE
 *                 empty/sideways holds (content_failures_without_success); attempts but never a success
 *                 (never_succeeded); recent attempts but the last success older than maxIdleMs (success_too_old);
 *   idle        — no attempt at all (no_attempts) or none within maxIdleMs (no_recent_attempts): not a fault, not ok;
 *   degraded    — this OS build is not the benchmarked one; or the state cannot be trusted: a change another process
 *                 could not write (state_persist_failed, sidecar or claim), a sidecar that cannot be read (sidecar_unreadable), a state dir no one can write to (state_dir_unwritable),
 *                 an unreadable (state_file_unreadable) or wrongly typed (state_corrupt) state file, or a timestamp that
 *                 does not parse or lies more than 5 min ahead (bad_timestamp);
 *   ok          — a recent success, nothing failing since, matching build, healthy state file.
 * Pass the stateFile the pipeline uses to read health from another process (or pass `stats`).
 */
export function localOcrHealth({ osBuild, benchmarkOsBuild, cliPath = process.env.PII_VISION_OCR_CLI, stats, stateFile: file = process.env.PII_LOCAL_OCR_STATE_FILE, maxIdleMs = 86_400_000, now = Date.now() } = {}) {
  const checks = [];
  let st;
  if (stats) {
    if (shapeOk(stats)) {
      st = normalize(stats);
      if (!stats.lastAttemptAt) st.lastAttemptAt = stats.lastSuccessAt ?? null;
    } else { checks.push({ id: 'state_corrupt', ok: false }); st = FRESH(); }
  } else if (file) {
    // Changes another process could not write (the sidecar, and claims a writer took to fold in): not ok, and counted
    // (a separate reader must not report a stale ok). Read them BEFORE the state: a writer renames sidecar -> claim,
    // then the state, then unlinks the claim, so in this order a concurrent fold can only be counted twice, never missed.
    const pending = [];
    let pendingFiles = 0;
    let unreadable = false;
    const take = (r) => { if (!r) return; if (r.unreadable) unreadable = true; else { pendingFiles += 1; pending.push(...r.events); } };
    take(readSidecar(sidecarOf(file)));
    try { for (const c of listClaims(file)) take(readSidecar(c.path)); } catch (e) { if (e.code !== 'ENOENT') unreadable = true; }
    const r = readState(file);
    if (!r) {
      checks.push({ id: 'state_file_unreadable', ok: false });
      // No state file: this process's own stats, unless pending changes exist (they already hold this process's
      // unwritten runs; seeding from both would count the same failure twice).
      st = pendingFiles ? FRESH() : { ...FRESH(), ...STATS };
    } else if (r.corrupt) { checks.push({ id: 'state_corrupt', ok: false }); st = FRESH(); }
    else st = r.st;
    if (unreadable) checks.push({ id: 'sidecar_unreadable', ok: false });
    if (pendingFiles) {
      checks.push({ id: 'state_persist_failed', ok: false });
      st = { ...st };
      for (const p of pending.sort(byAt)) applyChange(st, p, now, { pending: true });
    }
    try { fs.accessSync(path.dirname(file), fs.constants.W_OK); } catch { checks.push({ id: 'state_dir_unwritable', ok: false }); }
  } else st = { ...FRESH(), ...STATS };
  if (!stats && STATS.persistFailed && !checks.some((c) => c.id === 'state_persist_failed')) checks.push({ id: 'state_persist_failed', ok: false });
  let status = 'ok';
  const cli = [];
  if (!cliPath) cli.push('cli_unset');
  else if (!fs.existsSync(cliPath)) cli.push('cli_missing');
  else {
    try { fs.accessSync(cliPath, fs.constants.X_OK); if (!fs.statSync(cliPath).isFile()) throw new Error('not a file'); } catch { cli.push('cli_not_executable'); }
  }
  for (const id of cli) checks.push({ id, ok: false });
  if (cli.length) status = 'unavailable';
  const stale = [];
  if (st.consecutiveFailures > 0) stale.push('failing_since_last_success');
  if (st.consecutiveContentFailures >= CONTENT_STREAK_STALE) stale.push('content_failures_without_success');
  const age = (t) => now - Date.parse(t);
  // A timestamp that does not parse, or lies more than MAX_CLOCK_SKEW_MS ahead, proves nothing (never a recent success).
  const badTs = ['lastSuccessAt', 'lastAttemptAt'].some((k) => st[k] != null && !(isIso(st[k]) && age(st[k]) >= -MAX_CLOCK_SKEW_MS));
  if (badTs) checks.push({ id: 'bad_timestamp', ok: false });
  let idle = null;
  if (badTs) { /* ages are meaningless; bad_timestamp already makes it not ok */ }
  else if (!st.lastAttemptAt) idle = 'no_attempts';
  else if (!st.lastSuccessAt) stale.push('never_succeeded');
  else if (age(st.lastSuccessAt) > maxIdleMs) {
    if (age(st.lastAttemptAt) <= maxIdleMs && st.lastAttemptAt > st.lastSuccessAt) stale.push('success_too_old');
    else idle = 'no_recent_attempts';
  }
  for (const id of stale) checks.push({ id, ok: false });
  if (stale.length && status === 'ok') status = 'stale';
  if (idle) { checks.push({ id: idle, ok: false }); if (status === 'ok') status = 'idle'; }
  if (!benchmarkOsBuild) checks.push({ id: 'never_benchmarked', ok: false });
  else if (osBuild !== benchmarkOsBuild) checks.push({ id: 'os_build_changed', ok: false });
  if (status === 'ok' && checks.length) status = 'degraded';
  return {
    module: 'local-ocr', status, checks, os_build: osBuild ?? null, cli_version: CLI_VERSION,
    last_success_at: st.lastSuccessAt ?? null, last_attempt_at: st.lastAttemptAt ?? null, last_failure: st.lastFailure ?? null,
    consecutive_failures: st.consecutiveFailures ?? 0, consecutive_content_failures: st.consecutiveContentFailures ?? 0,
  };
}
