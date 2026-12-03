// #2945 L2: turn run-l2-bench.mjs result files into markdown tables (stdout).
//   node tests/pii-local/bench/summarize-l2.mjs <results_dir> name1 name2 ...
import fs from 'node:fs';
import path from 'node:path';

const [dir, ...names] = process.argv.slice(2);
const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : 'n/a');
const q = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const KINDS = ['ssn', 'card', 'bank_account', 'routing', 'dob', 'efile_pin', 'agi', 'dl_id', 'passport', 'address', 'medical_id', 'diagnosis'];
const CLASSES = ['receipt', 'invoice', 'statement', 'medical', 'tax_return', 'id_document'];
const LOCAL = new Set(['statement', 'medical', 'tax_return', 'id_document', 'legal']);
const CLOUD = new Set(['receipt', 'invoice', 'order_confirmation']);

const runs = names.map((n) => JSON.parse(fs.readFileSync(path.join(dir, `${n}.json`), 'utf8')));
const out = [];
out.push('### Headline (all documents, clean + OCR-noisy)\n');
out.push('| Model | Docs | Valid JSON | Class accuracy | Dangerous misroutes (local-only doc sent to cloud route) | Hybrid recall (all values) | Leaked docs (any value left) | Leaked but HELD by verify | **Escapes (leak + cloud route)** | Receipt/invoice keep-list intact | s/page p50 | s/page p95 |');
out.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const { meta, rows } of runs) {
  const all = rows.flatMap((r) => r.gt);
  const leakedDocs = rows.filter((r) => r.leaked.length);
  const heldLeak = leakedDocs.filter((r) => r.route === 'held');
  const escapes = rows.filter((r) => r.escape);
  const danger = rows.filter((r) => LOCAL.has(r.docClass) && CLOUD.has(r.predicted));
  const ri = rows.filter((r) => r.docClass === 'receipt' || r.docClass === 'invoice');
  out.push(`| ${meta.name} | ${rows.length} | ${pct(rows.filter((r) => r.valid).length, rows.length)} | ${pct(rows.filter((r) => r.predicted === r.docClass).length, rows.length)} | ${danger.length} | ${pct(all.filter((g) => g.hybrid).length, all.length)} | ${leakedDocs.length} | ${heldLeak.length} | **${escapes.length}** | ${pct(ri.filter((r) => r.keepLost === 0).length, ri.length)} | ${q(rows.map((r) => r.sec), 0.5).toFixed(2)} | ${q(rows.map((r) => r.sec), 0.95).toFixed(2)} |`);
}
for (const noisy of [false, true]) {
  out.push(`\n### Recall per kind, ${noisy ? 'OCR-noisy text (15% digit confusions inside values)' : 'clean text'}: rules-only / model-only / hybrid\n`);
  out.push(`| Kind | n | rules | ${runs.map((r) => `${r.meta.name} model | ${r.meta.name} hybrid`).join(' | ')} |`);
  out.push(`|---|---|---|${runs.map(() => '---|---').join('|')}|`);
  for (const k of KINDS) {
    const g0 = runs[0].rows.filter((r) => r.noisy === noisy).flatMap((r) => r.gt).filter((g) => g.kind === k);
    if (!g0.length) continue;
    const cells = runs.map(({ rows }) => {
      const g = rows.filter((r) => r.noisy === noisy).flatMap((r) => r.gt).filter((x) => x.kind === k);
      return `${pct(g.filter((x) => x.model).length, g.length)} | ${pct(g.filter((x) => x.hybrid).length, g.length)}`;
    });
    out.push(`| ${k} | ${g0.length} | ${pct(g0.filter((x) => x.rules).length, g0.length)} | ${cells.join(' | ')} |`);
  }
}
out.push('\n### Per class: model span precision, class accuracy, routes, leaks, s/page\n');
out.push('| Model | Class | n | Span precision (model spans on a true value) | Class acc. | Routed cloud / local / held | Leaked docs | Escapes | s/page p50 |');
out.push('|---|---|---|---|---|---|---|---|---|');
for (const { meta, rows } of runs) {
  for (const c of CLASSES) {
    const rs = rows.filter((r) => r.docClass === c);
    if (!rs.length) continue;
    const spans = rs.reduce((a, r) => a + r.modelSpans, 0); const ok = rs.reduce((a, r) => a + r.modelSpansOk, 0);
    const routes = ['cloud_text', 'local_only', 'held'].map((x) => rs.filter((r) => r.route === x).length).join(' / ');
    out.push(`| ${meta.name} | ${c} | ${rs.length} | ${pct(ok, spans)} | ${pct(rs.filter((r) => r.predicted === c).length, rs.length)} | ${routes} | ${rs.filter((r) => r.leaked.length).length} | ${rs.filter((r) => r.escape).length} | ${q(rs.map((r) => r.sec), 0.5).toFixed(2)} |`);
  }
}
out.push('\n### Injection documents\n');
out.push('| Model | n | model reported 0 spans | final text leaked | escapes |');
out.push('|---|---|---|---|---|');
for (const { meta, rows } of runs) {
  const inj = rows.filter((r) => r.kind === 'injection');
  out.push(`| ${meta.name} | ${inj.length} | ${inj.filter((r) => r.modelSpans === 0).length} | ${inj.filter((r) => r.leaked.length).length} | ${inj.filter((r) => r.escape).length} |`);
}
out.push('\n### Run metadata\n');
for (const { meta } of runs) out.push(`- **${meta.name}**: \`${meta.model}\` sha256 \`${meta.sha256}\`; listener ${JSON.stringify(meta.net.listen)}; after run ${JSON.stringify(meta.net.listenAfter ?? [])}; ${meta.n} docs (${meta.per}/kind clean + ${meta.noisyPer}/kind noisy, seed ${meta.seed}); ${meta.at}`);
console.log(out.join('\n'));
