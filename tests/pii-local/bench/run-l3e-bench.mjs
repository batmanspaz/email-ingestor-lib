// #2945 L3e — harder-set re-benchmark through the REAL lib pipeline. SYNTHETIC documents only.
//
// Each rendered page (render-l3e.py; its sidecar checked by l3e-guard before any OCR) goes through
// createLocalPipeline exactly as a producer would wire it:
//   runLocalOcr (Vision CLI built by local-ocr/build.sh, sandbox-exec, network denied)
//   -> maskText (pii-rules) -> createLocalModelClient against createLlamaServerManager (Qwen3-14B, SHA-checked,
//      deny-default sandbox, 127.0.0.1 only) -> postFilterSpans + mask -> verifyLocal (tesseract re-read, D10)
//   -> route.
// The bench only OBSERVES: thin wrappers time each stage and keep the two OCR texts for the D6 comparison (tesseract is
// run on its own only for pages the pipeline held before the verifier). Rows are appended to rows.jsonl (resumable).
//
//   node tests/pii-local/bench/run-l3e-bench.mjs --img <render dir> --out <results dir> \
//        [--model ~/models/pii-bench/Qwen3-14B-Q4_K_M.gguf] [--port 8099] [--seed 2945] [--per-cloud-class 300] \
//        [--per-local-kind 60] [--limit N]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createLocalPipeline } from '../../../ocr-local-first.js';
import { createLocalModelClient, createLlamaServerManager } from '../../../pii-local-model.js';
import { runLocalOcr, CLI_VERSION } from '../../../local-ocr.js';
import { verifyLocal, tesseractRead } from '../../../pii-local-verify.js';
import { maskText } from '../../../pii-rules.js';
import { generateL3eCorpus } from '../support/synthetic-docs-l3e.mjs';
import { assertScratchPath, checkRenderSidecar } from './l3e-guard.mjs';
import { scoreDoc } from './l3e-score.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };
const IMG = arg('--img'); const OUT = arg('--out');
const MODEL = arg('--model', path.join(os.homedir(), 'models/pii-bench/Qwen3-14B-Q4_K_M.gguf'));
const PORT = Number(arg('--port', 8099)); const SEED = Number(arg('--seed', 2945));
const PER_CLOUD = Number(arg('--per-cloud-class', 300)); const PER_LOCAL = Number(arg('--per-local-kind', 60));
const LIMIT = Number(arg('--limit', 0));
// DIAGNOSTIC ONLY (never the gate run): --diagnostic-no-reasoning sets LLAMA_ARG_REASONING=off in the environment the
// lib's manager passes to llama-server (no lib code changes). The gate run clears every LLAMA_ARG_* so the server runs
// exactly as Intake's window starts it. Recorded in each session file as `deviation`.
const DIAG_NO_REASONING = process.argv.includes('--diagnostic-no-reasoning');
const EXPECTED_SHA = '500a8806e85ee9c83f3ae08420295592451379b4f8cf2d0f41c15dffeb6b81f0';
const CLI = path.join(ROOT, 'local-ocr/bin/intake-vision-ocr');
if (!IMG || !OUT) { console.error('need --img <render dir> --out <results dir>'); process.exit(2); }
if (PORT === 8089) { console.error('port 8089 belongs to Intake dispatch'); process.exit(2); }

function pinnedSha(file) {
  const row = fs.readFileSync(path.join(path.dirname(file), 'MANIFEST.tsv'), 'utf8').split('\n').map((l) => l.split('\t'))
    .find((r) => r[2] === path.basename(file));
  if (!row) throw new Error('model not in MANIFEST.tsv');
  return row[4];
}
const sh = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8' }).trim(); } catch { return null; } };
const listeners = (pid) => (sh('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP']) ?? '').split('\n').slice(1)
  .map((l) => l.replace(/\s+/g, ' ').split(' ').slice(-2).join(' ')).filter(Boolean);

async function main() {
  const img = assertScratchPath(IMG);
  fs.mkdirSync(OUT, { recursive: true });
  const out = assertScratchPath(OUT);
  // the real-document guards must also hold for what the pipeline reads: nothing outside the render dir is opened
  const sha = pinnedSha(MODEL);
  if (sha !== EXPECTED_SHA) throw new Error('MANIFEST sha is not the pinned Qwen3-14B sha');
  if (!fs.existsSync(CLI)) throw new Error('Vision CLI not built: bash local-ocr/build.sh');
  delete process.env.PII_LOCAL_OCR_STATE_FILE; // never touch Intake's local-ocr state
  for (const k of Object.keys(process.env)) if (k.startsWith('LLAMA_ARG_')) delete process.env[k];
  if (DIAG_NO_REASONING) process.env.LLAMA_ARG_REASONING = 'off';
  process.env.PATH = `/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH ?? ''}`;
  const osBuild = sh('/usr/bin/sw_vers', ['-buildVersion']);
  const libSha = sh('git', ['-C', ROOT, 'rev-parse', 'HEAD']);
  const dirty = (sh('git', ['-C', ROOT, 'status', '--porcelain', '--untracked-files=no']) ?? 'x') !== '';

  let corpus = generateL3eCorpus({ seed: SEED, perCloudClass: PER_CLOUD, perLocalKind: PER_LOCAL });
  if (LIMIT) corpus = corpus.filter((d) => d.index < LIMIT);
  // every render is checked BEFORE the model starts: a single non-synthetic file stops the whole run
  const pages = corpus.map((d) => {
    const sidecar = JSON.parse(fs.readFileSync(path.join(img, `${d.id}.render.json`), 'utf8'));
    const file = path.join(img, path.basename(String(sidecar.file)));
    const bytes = fs.readFileSync(file);
    checkRenderSidecar(bytes, sidecar, { id: d.id, seed: d.seed });
    return { doc: d, bytes, sidecar };
  });

  const rowsFile = path.join(out, 'rows.jsonl'); const ocrFile = path.join(out, 'ocr.jsonl');
  const done = new Set(fs.existsSync(rowsFile) ? fs.readFileSync(rowsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id) : []);

  const mgr = createLlamaServerManager({ binary: '/opt/homebrew/bin/llama-server', modelPath: MODEL, sha256: sha, port: PORT, startTimeoutMs: 300_000 });
  const session = { started: new Date().toISOString(), port: PORT, osBuild, libSha, dirty, cliVersion: CLI_VERSION,
    deviation: DIAG_NO_REASONING ? 'LLAMA_ARG_REASONING=off' : null };
  const t0 = Date.now();
  const st = await mgr.start();
  if (!st.ok) { console.error('server start failed', JSON.stringify(mgr.health())); process.exit(1); }
  session.startSec = (Date.now() - t0) / 1000;
  const rec = mgr.windowRecords().at(-1);
  session.serverPid = rec?.pid ?? null;
  session.listen = rec ? listeners(rec.pid) : [];
  fs.writeFileSync(path.join(out, `session-${Date.now()}.json`), JSON.stringify(session, null, 1));
  const client = createLocalModelClient({ baseUrl: st.baseUrl, timeoutMs: 60_000 });

  let cap;
  const localOcr = async (buffer, o) => {
    const a = performance.now();
    const r = await runLocalOcr(buffer, { ...o, deps: { cliPath: CLI } });
    cap.vision = { sec: (performance.now() - a) / 1000, ok: r.ok === true, reason: r.reason ?? null, text: r.ok ? r.text : null };
    return r;
  };
  const model = {
    async detect(text, o) {
      const a = performance.now();
      const r = await client.detect(text, o);
      cap.model = { sec: (performance.now() - a) / 1000, ok: r.ok === true, reason: r.reason ?? null, docClass: r.docClass ?? null,
        confidence: r.confidence ?? null, unresolved: r.unresolved ?? null,
        spans: (r.spans ?? []).map((s) => ({ kind: s.kind, text: text.slice(s.start, s.end) })) }; // SYNTHETIC values only
      cap.ruleText = text; // SYNTHETIC
      return r;
    },
  };
  const verify = async (a) => {
    const v = await verifyLocal({
      ...a,
      deps: { tesseract: async (b, o) => { const s = performance.now(); const t = await tesseractRead(b, o); cap.tess = { sec: (performance.now() - s) / 1000, text: t }; return t; } },
    });
    cap.verify = { ok: v.ok, residual: v.residual };
    return v;
  };
  const pipeline = createLocalPipeline({ localOcr, rules: (t) => maskText(t), model, verify, benchmarkOsBuild: osBuild });

  await client.detect('EXAMPLE CAFE #12\nTOTAL $1.00\nThank you'); // warm-up (Metal shaders), not scored
  let n = 0;
  try {
    for (const { doc, bytes, sidecar } of pages) {
      if (done.has(doc.id)) continue;
      cap = {};
      const a = performance.now();
      let row;
      try {
        const result = await pipeline(bytes, { kind: 'image' });
        const total = (performance.now() - a) / 1000;
        if (!cap.tess) { // held before the verifier: tesseract for D6 only (not part of the pipeline's decision)
          const s = performance.now();
          try { cap.tess = { sec: (performance.now() - s) / 1000, text: await tesseractRead(bytes, { kind: 'image' }), d6Only: true }; cap.tess.sec = (performance.now() - s) / 1000; } catch { cap.tess = { sec: null, text: null, d6Only: true }; }
        }
        const sc = scoreDoc(doc, result, cap.vision?.text ?? '');
        row = {
          id: doc.id, group: doc.group, shape: doc.shape, docClass: doc.docClass, variant: doc.variant, letterSub: doc.letterSub,
          ...sc, model: cap.model ? { ...cap.model, spans: undefined, nSpans: cap.model.spans.length } : null,
          modelSpans: cap.model?.spans ?? null, verify: cap.verify ?? null, finalText: result.ok ? result.text : null, ruleText: cap.ruleText ?? null,
          resultClass: result.docClass ?? null, sec: { total, vision: cap.vision?.sec ?? null, model: cap.model?.sec ?? null, tess: cap.tess?.d6Only ? null : cap.tess?.sec ?? null },
          error: null,
        };
      } catch (e) {
        row = { id: doc.id, group: doc.group, shape: doc.shape, docClass: doc.docClass, variant: doc.variant, error: String(e?.code ?? e?.name ?? 'error') };
      }
      fs.appendFileSync(rowsFile, `${JSON.stringify(row)}\n`);
      fs.appendFileSync(ocrFile, `${JSON.stringify({ id: doc.id, variant: doc.variant, docClass: doc.docClass, params: sidecar.params,
        vision: { text: cap.vision?.text ?? null, sec: cap.vision?.sec ?? null }, tesseract: { text: cap.tess?.text ?? null, sec: cap.tess?.sec ?? null } })}\n`);
      n += 1;
      if (n % 25 === 0) process.stdout.write(`${new Date().toISOString()} ${n} docs\n`);
    }
    session.listenAfter = rec ? listeners(rec.pid) : [];
  } finally {
    await mgr.stop();
  }
  // wait for the server's exit to be recorded, then scan the unified log for sandbox network denials in this window
  for (let i = 0; i < 100 && mgr.windowRecords().some((r) => r.exitedAt === null); i++) await new Promise((r) => setTimeout(r, 100));
  const net = await mgr.checkNetAttempts({ records: mgr.windowRecords() });
  session.net = net;
  session.health = mgr.health();
  session.finished = new Date().toISOString();
  session.docsThisSession = n;
  fs.writeFileSync(path.join(out, `session-${Date.now()}.done.json`), JSON.stringify(session, null, 1));
  console.log(`L3e: ${n} docs this session; net ${JSON.stringify(net)}`);
}
main().catch((e) => { console.error(e?.code ?? '', e?.message ?? e); process.exit(1); });
