// #2945 L2 bench: Apple Vision vs tesseract on rendered SYNTHETIC pages (render-synthetic.py), both under sandbox-exec
// with network denied. Scores per engine x variant x class: character error rate vs the source text, exact recovery of
// every ground-truth private value (whitespace-normalized; if OCR garbles a value the rules cannot match it), keep-list
// recovery, and seconds per page.
//   node tests/pii-local/bench/ocr-compare.mjs <json_dir> <img_dir> <vision_bin> <out.json>
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [jsonDir, imgDir, visionBin, outFile] = process.argv.slice(2);
const DENY = '(version 1)(allow default)(deny network*)';
const norm = (s) => s.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
function lev(a, b) {
  const m = a.length; const n = b.length; let prev = new Array(n + 1); let cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}
const flat = (s) => s.replace(/\s+/g, ' ');

const docs = fs.readdirSync(jsonDir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(jsonDir, f), 'utf8')));
const rows = [];
for (const variant of ['clean', 'degraded']) {
  const ext = variant === 'clean' ? 'png' : 'jpg';
  const files = docs.map((d) => path.join(imgDir, `${d.id}.${variant}.${ext}`));
  // Vision: one process for all pages of the variant (per-page timing is measured inside the tool).
  const vOut = execFileSync('sandbox-exec', ['-p', DENY, visionBin, ...files], { encoding: 'utf8', maxBuffer: 64 << 20 })
    .trim().split('\n').map((l) => JSON.parse(l));
  for (const [i, d] of docs.entries()) {
    const engines = { vision: { text: vOut[i].text, sec: vOut[i].sec } };
    const t0 = performance.now();
    const tText = execFileSync('sandbox-exec', ['-p', DENY, '/opt/homebrew/bin/tesseract', files[i], 'stdout', '--psm', '6'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    engines.tesseract = { text: tText, sec: (performance.now() - t0) / 1000 };
    for (const [engine, { text, sec }] of Object.entries(engines)) {
      const ref = norm(d.text); const hyp = norm(text);
      const valuesFound = d.spans.filter((s) => flat(hyp).includes(flat(s.value))).length;
      const keepFound = d.mustKeep.filter((k) => flat(hyp).includes(flat(k))).length;
      rows.push({ id: d.id, docClass: d.docClass, variant, engine, sec, cer: lev(ref, hyp) / Math.max(1, ref.length),
        values: d.spans.length, valuesFound, keep: d.mustKeep.length, keepFound,
        perKind: d.spans.map((s) => ({ kind: s.kind, found: flat(hyp).includes(flat(s.value)) })) });
    }
  }
}
fs.writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), osBuild: execFileSync('sw_vers', ['-buildVersion'], { encoding: 'utf8' }).trim(), rows }, null, 1));
console.log(`ocr-compare: ${rows.length} rows -> ${outFile}`);
