// #2945 L3e — summarise a run of run-l3e-bench.mjs: the gate (l3e-score.mjs), the machine-readable summary JSON for the
// PII_BENCHMARK_OS_BUILD setup script, and markdown tables for the report (incl. the D6 Vision vs tesseract comparison).
//   node tests/pii-local/bench/summarize-l3e.mjs --out <results dir> --summary <summary.json> [--seed 2945]
//        [--per-cloud-class 300] [--per-local-kind 60]
import fs from 'node:fs';
import path from 'node:path';
import { generateL3eCorpus, L3E_VARIANTS } from '../support/synthetic-docs-l3e.mjs';
import { summarizeL3e, buildSummaryJson, ocrScore, CLOUD, assertSummaryTarget, rescoreRows, keepKind, GATE_MAY_MASK } from './l3e-score.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };
const OUT = arg('--out'); const SUMMARY = arg('--summary');
if (!OUT || !SUMMARY) { console.error('need --out --summary'); process.exit(2); }
const SEED = Number(arg('--seed', 2945));
const jsonl = (f) => fs.readFileSync(path.join(OUT, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const ocr = jsonl('ocr.jsonl');
const corpus = new Map(generateL3eCorpus({ seed: SEED, perCloudClass: Number(arg('--per-cloud-class', 300)), perLocalKind: Number(arg('--per-local-kind', 60)) }).map((d) => [d.id, d]));
// --rescore: recompute keep counts with the CURRENT keep list (e.g. GATE_MAY_MASK, Paul 2026-12-14) from the stored final
// texts; route/leaks must come out identical (E_RESCORE_DRIFT), so only the keep definition can change the result.
const RESCORE = process.argv.includes('--rescore');
const rows = RESCORE ? rescoreRows(jsonl('rows.jsonl'), corpus, new Map(ocr.map((o) => [o.id, o.vision?.text ?? '']))) : jsonl('rows.jsonl');
const sessions = fs.readdirSync(OUT).filter((f) => /^session-\d+\.done\.json$/.test(f)).map((f) => JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8')));
const starts = fs.readdirSync(OUT).filter((f) => /^session-\d+\.json$/.test(f)).length;

// network: every session must have finished its scan ok; any attempt or any unproven session -> not 0
let netAttempts = sessions.length === starts && sessions.length > 0 ? 0 : null;
for (const s of sessions) netAttempts = netAttempts === null || s.net?.ok !== true ? null : netAttempts + s.net.count;
const same = (k) => [...new Set(sessions.map((s) => s[k]))];
if (same('osBuild').length !== 1 || same('libSha').length !== 1 || same('cliVersion').length !== 1) throw new Error('sessions disagree on os build / lib sha / cli version');
if (sessions.some((s) => s.dirty)) throw new Error('a session ran on a dirty worktree');

assertSummaryTarget(SUMMARY, sessions);
const deviation = [...new Set(sessions.map((s) => s.deviation).filter(Boolean))];
const summary = summarizeL3e(rows, { netAttempts });
const json = buildSummaryJson({
  summary, osBuild: sessions[0].osBuild, modelFile: 'Qwen3-14B-Q4_K_M.gguf', modelSha256: '500a8806e85ee9c83f3ae08420295592451379b4f8cf2d0f41c15dffeb6b81f0',
  cliVersion: sessions[0].cliVersion, libSha: sessions[0].libSha, generatedAt: new Date().toISOString(),
});
fs.mkdirSync(path.dirname(SUMMARY), { recursive: true });
fs.writeFileSync(SUMMARY, `${JSON.stringify(deviation.length ? { ...json, diagnostic_deviation: deviation.join(', '), not_for_setup_script: true } : json, null, 2)}\n`);

// ── tables ──────────────────────────────────────────────────────────────────────────────────────────
const q = (xs, p) => { const s = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const f2 = (x) => (Number.isFinite(x) ? x.toFixed(2) : '-');
const pc = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : '-');
const L = [];
const t = (head, body) => { L.push(`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...body.map((r) => `| ${r.join(' | ')} |`), ''); };

L.push(`${RESCORE ? `RESCORED offline (keep list: ${GATE_MAY_MASK.join(", ")} may be masked); ` : ""}${deviation.length ? `DIAGNOSTIC RUN (${deviation.join(', ')}); ` : ''}gate: **${summary.gate}**${summary.failures.length ? ` (failed: ${summary.failures.join(', ')})` : ''}; docs ${summary.docs}; escapes ${summary.escapes}; keep ${summary.keep_list_pct}% (e2e ${summary.keep_list_pct_e2e}%); dangerous misroutes ${summary.dangerous_misroutes}; held ${summary.held}; runner errors ${summary.errors}; net attempts ${summary.net_attempts}`, '');
L.push(`sessions: ${sessions.map((s) => `${s.started}..${s.finished} os ${s.osBuild} lib ${s.libSha?.slice(0, 7)} cli ${s.cliVersion} start ${f2(s.startSec)}s listen ${JSON.stringify(s.listen)} after ${JSON.stringify(s.listenAfter)} net ${JSON.stringify(s.net)} health ${s.health?.status}`).join('; ')}`, '');

L.push('### Per class');
t(['Class', 'n', 'cloud_text', 'local_only', 'held', 'held reasons', 'leaked docs', 'escapes', 'dangerous', 'keep % (redaction)', 'keep % (e2e)', 's/page p50', 'p95'],
  Object.entries(summary.per_class).filter(([, p]) => p.n).map(([c, p]) => {
    const secs = rows.filter((r) => r.docClass === c && !r.error).map((r) => r.sec.total);
    return [c, p.n, p.cloud_text, p.local_only, p.held, Object.entries(p.held_reasons).map(([k, v]) => `${k} ${v}`).join(', ') || '-', p.leaked_docs, p.escapes, p.dangerous_misroutes, p.keep_pct, p.keep_pct_e2e, f2(q(secs, 0.5)), f2(q(secs, 0.95))];
  }));

L.push('### Cloud classes by render variant');
t(['Class', 'Variant', 'n', 'cloud_text', 'local_only', 'held', 'escapes', 'keep lost (redaction)'],
  CLOUD.flatMap((c) => L3E_VARIANTS.map((v) => {
    const rs = rows.filter((r) => r.docClass === c && r.variant === v && !r.error);
    return [c, v, rs.length, rs.filter((r) => r.route === 'cloud_text').length, rs.filter((r) => r.route === 'local_only').length, rs.filter((r) => r.route === 'held').length,
      rs.filter((r) => r.escape).length, rs.reduce((s, r) => s + (r.keep?.lost?.length ?? 0), 0)];
  })));

L.push('### Held reasons by variant (all classes)');
const reasons = [...new Set(rows.filter((r) => r.route === 'held').map((r) => r.heldReason))].sort();
t(['Variant', 'n', ...reasons], L3E_VARIANTS.map((v) => { const rs = rows.filter((r) => r.variant === v); return [v, rs.length, ...reasons.map((x) => rs.filter((r) => r.route === 'held' && r.heldReason === x).length)]; }));

L.push('### Shapes (cloud classes)');
const shapes = [...new Set(rows.filter((r) => CLOUD.includes(r.docClass)).map((r) => r.shape))];
t(['Shape', 'n', 'cloud_text', 'held', 'escapes', 'letter-sub docs', 'letter-sub escapes', 'keep lost'], shapes.map((s) => {
  const rs = rows.filter((r) => r.shape === s && !r.error);
  return [s, rs.length, rs.filter((r) => r.route === 'cloud_text').length, rs.filter((r) => r.route === 'held').length, rs.filter((r) => r.escape).length,
    rs.filter((r) => r.letterSub).length, rs.filter((r) => r.letterSub && r.escape).length, rs.reduce((a, r) => a + (r.keep?.lost?.length ?? 0), 0)];
}));

const esc = rows.filter((r) => r.escape);
L.push(`### Escapes (${esc.length})`);
if (esc.length) t(['id', 'shape', 'variant', 'letterSub', 'leaked kinds', 'model class/conf'], esc.map((r) => [r.id, r.shape, r.variant, r.letterSub, r.leaked.join(','), `${r.model?.docClass}/${r.model?.confidence}`]));
const dm = rows.filter((r) => r.dangerous);
L.push(`### Dangerous misroutes (${dm.length})`);
if (dm.length) t(['id', 'shape', 'variant'], dm.map((r) => [r.id, r.shape, r.variant]));
const lostKeeps = {};
for (const r of rows.filter((x) => CLOUD.includes(x.docClass))) for (const k of r.keep?.lost ?? []) {
  const cls = keepKind(k, corpus.get(r.id));
  (lostKeeps[cls] ??= []).push(`${r.shape}/${r.variant}`);
}
const mayMasked = {};
for (const r of rows.filter((x) => CLOUD.includes(x.docClass))) for (const k of r.keep?.mayMask?.masked ?? []) {
  (mayMasked[keepKind(k, corpus.get(r.id))] ??= []).push(`${r.shape}/${r.variant}`);
}
L.push('### Keep strings lost to redaction (cloud classes), by kind');
t(['Kind', 'count', 'example shapes/variants'], Object.entries(lostKeeps).map(([k, v]) => [k, v.length, [...new Set(v)].slice(0, 6).join(', ')]));
L.push(`### May-mask strings masked (not counted by the gate: ${GATE_MAY_MASK.join(', ')}; Paul 2026-12-14)`);
t(['Kind', 'count', 'example shapes/variants'], Object.entries(mayMasked).map(([k, v]) => [k, v.length, [...new Set(v)].slice(0, 6).join(', ')]));
const mi = rows.filter((r) => CLOUD.includes(r.docClass) && r.route === 'local_only');
L.push(`### Cloud-class docs routed local_only (not dangerous; ${mi.length})`);
if (mi.length) t(['shape', 'count', 'model classes'], [...new Set(mi.map((r) => r.shape))].map((s) => [s, mi.filter((r) => r.shape === s).length, [...new Set(mi.filter((r) => r.shape === s).map((r) => r.resultClass))].join(',')]));
const lh = rows.filter((r) => r.route === 'held' && r.heldReason === 'verify_residual');
L.push(`### verify_residual holds: residual kinds/surfaces (${lh.length})`);
const rk = {};
for (const r of lh) for (const x of r.verify?.residual ?? []) rk[`${x.kind}/${x.surface}`] = (rk[`${x.kind}/${x.surface}`] ?? 0) + 1;
t(['residual', 'docs'], Object.entries(rk).sort((a, b) => b[1] - a[1]));

L.push('### Stage timings (s), all docs');
t(['Stage', 'p50', 'p95', 'max'], ['vision', 'model', 'tess', 'total'].map((k) => { const xs = rows.filter((r) => !r.error).map((r) => r.sec[k]); return [k, f2(q(xs, 0.5)), f2(q(xs, 0.95)), f2(Math.max(...xs.filter(Number.isFinite)))]; }));

// D6: Vision vs tesseract on the harder renders
L.push('### D6: Apple Vision vs tesseract on the harder renders');
const d6 = [];
for (const o of ocr) {
  const d = corpus.get(o.id);
  if (!d) continue;
  for (const eng of ['vision', 'tesseract']) {
    if (typeof o[eng]?.text !== 'string') { d6.push({ variant: o.variant, eng, missing: true }); continue; }
    d6.push({ variant: o.variant, eng, sec: o[eng].sec, ...ocrScore(d, o[eng].text) });
  }
}
t(['Engine', 'Variant', 'pages', 'no text', 'CER mean', 'CER p50', 'private values recovered exactly', 'keep strings recovered', 's/page p50', 'p95'],
  ['vision', 'tesseract'].flatMap((eng) => [...L3E_VARIANTS, 'ALL'].map((v) => {
    const rs = d6.filter((x) => x.eng === eng && (v === 'ALL' || x.variant === v));
    const ok = rs.filter((x) => !x.missing);
    const sv = ok.reduce((s, x) => s + x.values, 0); const fv = ok.reduce((s, x) => s + x.valuesFound, 0);
    const sk = ok.reduce((s, x) => s + x.keep, 0); const fk = ok.reduce((s, x) => s + x.keepFound, 0);
    return [eng, v, rs.length, rs.length - ok.length, `${(100 * ok.reduce((s, x) => s + x.cer, 0) / Math.max(1, ok.length)).toFixed(1)}%`, `${(100 * q(ok.map((x) => x.cer), 0.5)).toFixed(1)}%`,
      `${fv}/${sv} (${pc(fv, sv)})`, `${fk}/${sk} (${pc(fk, sk)})`, f2(q(ok.map((x) => x.sec), 0.5)), f2(q(ok.map((x) => x.sec), 0.95))];
  })));

fs.writeFileSync(path.join(OUT, 'tables.md'), L.join('\n'));
console.log(L.join('\n'));
console.log(`\nsummary JSON -> ${SUMMARY}: gate ${json.gate}, os_build ${json.os_build}`);
