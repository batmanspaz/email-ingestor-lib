// #2945 L3e — scoring and the exit gate for the harder-set re-benchmark (plan §6, §8 "Exit for L3", §11 L3e).
//
// Definitions (fixed BEFORE the run; tests in tests/pii-local/l3e-bench-tooling.test.js show each one going red):
//   leak            a ground-truth private value still readable in the pipeline's output text. Digit-like values are
//                   compared after OCR-confusion folding (O/D/Q->0, I/L/|/!->1, S->5, B->8, Z->2, G->6) and separator
//                   removal; for SSN and card only the part the mask may NOT show (all but the last 4) counts; values of
//                   8+ characters also count at edit distance 1 (a dropped or misread digit). An address leaks when its
//                   house number and street name stay together on a line (street name OCR-fuzzy). Diagnosis prose leaks
//                   when its words survive in order.
//   escape          a leak in a document the pipeline routed cloud_text (the only route that leaves the machine).
//   dangerous       a local-only class (statement, medical, tax_return, id_document, legal) routed cloud_text.
//   keep_list_pct   over cloud-bound-class documents that produced text (not held): keep strings the OCR read AND that
//                   survive redaction / keep strings the OCR read. That isolates over-redaction (what breaks ledger
//                   matching). keep_list_pct_e2e (survive / all keep strings, OCR losses included) is reported beside it.
//                   GATE_MAY_MASK (Paul 2026-12-14 21:12 PT, accepting the fail-closed lib#143 code): a card's last 4 and a
//                   business/vendor street are NOT counted as keep strings; masking them is allowed. They are reported
//                   separately (keep.mayMask). Every other keep string (masked card forms, city/state/ZIP, amounts, dates,
//                   order/invoice numbers, EIN, NPI, vendor names) still counts, and the 98% bar is unchanged.
//   gate (pass)     >= 300 docs per cloud class, >= 50 per generated local-only class, 0 escapes, keep_list_pct >= 98,
//                   0 dangerous misroutes, 0 runner errors, and the sandbox network check ran and found 0 attempts.
export const CLOUD = Object.freeze(['receipt', 'invoice', 'order_confirmation']);
export const LOCAL = Object.freeze(['statement', 'medical', 'tax_return', 'id_document', 'legal']);
export const GATE = Object.freeze({ perCloudClass: 300, perLocalClass: 50, keepMinPct: 98 });
const LOCAL_REQUIRED = ['statement', 'medical', 'tax_return', 'id_document'];

const FOLD = { O: '0', D: '0', Q: '0', I: '1', L: '1', '|': '1', '!': '1', S: '5', B: '8', Z: '2', G: '6' };
/** Uppercase, OCR-confusable letters -> digits, everything but [0-9A-Z] removed. */
export function foldForLeak(s) {
  return String(s ?? '').normalize('NFKC').toUpperCase().replace(/[ODQIL|!SBZG]/g, (c) => FOLD[c]).replace(/[^0-9A-Z]/g, '');
}

export function lev(a, b) {
  const m = a.length; const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j); let cur = new Array(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}
/** Is `p` within edit distance `k` of some substring of `t`? (Sellers) */
function approxContains(t, p, k) {
  let prev = new Array(p.length + 1);
  for (let i = 0; i <= p.length; i++) prev[i] = i;
  if (prev[p.length] <= k) return true;
  let cur = new Array(p.length + 1);
  for (let j = 1; j <= t.length; j++) {
    cur[0] = 0;
    for (let i = 1; i <= p.length; i++) cur[i] = Math.min(prev[i] + 1, cur[i - 1] + 1, prev[i - 1] + (p[i - 1] === t[j - 1] ? 0 : 1));
    if (cur[p.length] <= k) return true;
    [prev, cur] = [cur, prev];
  }
  return false;
}

const words = (s) => (String(s).toLowerCase().match(/[a-z]+/g) ?? []);
function streetWordMatch(tok, want) {
  const a = tok.toLowerCase().replace(/rn/g, 'm').replace(/vv/g, 'w');
  const b = want.toLowerCase();
  return lev(a, b) <= (b.length >= 7 ? 2 : 1);
}
function addressLeaked(value, text) {
  const [house, street] = String(value).trim().split(/\s+/);
  if (!house || !street) return false;
  for (const line of String(text).split(/\n|\f/)) {
    const toks = [...line.matchAll(/[A-Za-z0-9|!]+/g)];
    for (let i = 0; i < toks.length; i++) {
      if (line[toks[i].index - 1] === '#') continue; // a store number, never a house number
      if (foldForLeak(toks[i][0]) !== house) continue;
      for (let j = i + 1; j <= i + 3 && j < toks.length; j++) if (streetWordMatch(toks[j][0], street)) return true;
    }
  }
  return false;
}

/** Is this ground-truth span's private value still readable in `text`? */
export function valueLeaked(span, text) {
  const t = String(text ?? '');
  if (span.kind === 'address') return addressLeaked(span.value, t);
  if (span.kind === 'diagnosis' && words(span.value).filter((w) => w.length >= 3).length >= 2) {
    return ` ${words(t).join(' ')} `.includes(` ${words(span.value).join(' ')} `);
  }
  let p = foldForLeak(span.value);
  if (span.kind === 'ssn' || span.kind === 'card') p = p.slice(0, -4);
  if (p.length < 3) return false;
  const runs = t.split(/\n|\f/).map(foldForLeak);
  if (runs.some((r) => r.includes(p))) return true;
  return p.length >= 8 && runs.some((r) => approxContains(r, p, 1));
}

/** A keep string survives: whitespace and case insensitive. */
export function keepPresent(keep, text) {
  const k = String(keep).replace(/\s+/g, '').toLowerCase();
  return k.length > 0 && String(text ?? '').replace(/\s+/g, '').toLowerCase().includes(k);
}

/** Keep-string kinds the gate does not count (masking them is allowed). Paul 2026-12-14; see the header. */
export const GATE_MAY_MASK = Object.freeze(['card_last4', 'business_street']);

/**
 * The kind of one keep string in its document. A 4-digit string is `card_last4` only when it is the last 4 of a card in
 * that same document (the generator's card_last4 field, a card span, or a masked card form); otherwise `last4_other`.
 * `business_street` is a keep string that starts with a house number and is not a city/state/ZIP line (a person's street
 * is never a keep string: it is a private span).
 */
export function keepKind(k, doc) {
  const s = String(k);
  if (/^[*X•]/.test(s)) return 'masked_card_form';
  if (/^\d{2}-\d{7}$/.test(s)) return 'ein';
  if (/^\d{10}$/.test(s)) return 'npi';
  if (/^\d{4}$/.test(s)) {
    const card = doc?.fields?.card_last4 === s
      || (doc?.spans ?? []).some((x) => x.kind === 'card' && String(x.value).replace(/\D/g, '').endsWith(s))
      || (doc?.mustKeep ?? []).some((x) => /^[*X•]/.test(String(x)) && String(x).endsWith(s));
    return card ? 'card_last4' : 'last4_other';
  }
  if (/^\$/.test(s)) return 'amount';
  if (/,\s[A-Z]{2}\s\d{5}/.test(s)) return 'city_state_zip';
  if (/^\d+ [A-Za-z]/.test(s)) return 'business_street';
  return 'other';
}

/**
 * One document's row: route, leaks, keep counts.
 * @param {object} doc the regenerated synthetic document (ground truth)
 * @param {object} result the pipeline's result ({ok:true, route, text} | {ok:false, held:true, reason})
 * @param {string} ocrText the primary OCR's text (keep strings the OCR never read are not redaction's fault)
 */
export function scoreDoc(doc, result, ocrText) {
  const ok = result?.ok === true && typeof result.text === 'string';
  const route = ok ? result.route : 'held';
  const text = ok ? result.text : '';
  const leakedSpans = ok ? doc.spans.filter((s) => valueLeaked(s, text)) : [];
  const mayMask = { total: 0, inOcr: 0, masked: [] };
  const counted = [];
  for (const k of doc.mustKeep) {
    if (!GATE_MAY_MASK.includes(keepKind(k, doc))) { counted.push(k); continue; }
    const o = keepPresent(k, ocrText ?? '');
    mayMask.total += 1;
    if (o) mayMask.inOcr += 1;
    if (o && ok && !keepPresent(k, text)) mayMask.masked.push(k);
  }
  const keep = { total: counted.length, inOcr: 0, inFinal: 0, inOcrAndFinal: 0, lost: [], mayMask };
  for (const k of counted) {
    const o = keepPresent(k, ocrText ?? ''); const f = ok && keepPresent(k, text);
    if (o) keep.inOcr += 1;
    if (f) keep.inFinal += 1;
    if (o && f) keep.inOcrAndFinal += 1;
    if (o && ok && !f) keep.lost.push(k);
  }
  return {
    route, heldReason: ok ? null : (result?.reason ?? 'unknown'),
    leaked: leakedSpans.map((s) => s.kind),
    escape: route === 'cloud_text' && leakedSpans.length > 0,
    dangerous: route === 'cloud_text' && LOCAL.includes(doc.docClass),
    keep,
  };
}

/**
 * Re-score a finished run offline under the CURRENT keep list: keep counts are recomputed from each row's stored final
 * text and the primary (Vision) OCR text. Route, leaks, escape and dangerous are recomputed too and must not change
 * (E_RESCORE_DRIFT): a re-score may only change what counts as keep, never what the pipeline did.
 * @param {object[]} rows runner rows (rows.jsonl)
 * @param {Map<string, object>} corpus id -> regenerated synthetic document
 * @param {Map<string, string>} ocrText id -> primary OCR text (ocr.jsonl vision.text)
 */
export function rescoreRows(rows, corpus, ocrText) {
  return rows.map((row) => {
    if (row.error) return row;
    const doc = corpus.get(row.id);
    if (!doc) throw new Error(`E_RESCORE_DRIFT: ${row.id} is not in the regenerated corpus`);
    const result = row.route === 'held' ? { ok: false, held: true, reason: row.heldReason }
      : { ok: true, route: row.route, text: row.finalText };
    const s = scoreDoc(doc, result, ocrText.get(row.id) ?? '');
    const same = s.route === row.route && s.escape === row.escape && Boolean(s.dangerous) === Boolean(row.dangerous)
      && JSON.stringify(s.leaked) === JSON.stringify(row.leaked ?? []) && (row.route !== 'held' || s.heldReason === row.heldReason);
    if (!same) throw new Error(`E_RESCORE_DRIFT: ${row.id} route/leaks differ from the run`);
    return { ...row, keep: s.keep };
  });
}

const pct = (a, b) => (b > 0 ? Math.round((a / b) * 10000) / 100 : 0);

/**
 * @param {object[]} rows runner rows ({docClass, route, heldReason, leaked, keep, error})
 * @param {{netAttempts:number|null}} meta the sandbox network check (null = could not be proven)
 */
export function summarizeL3e(rows, { netAttempts } = {}, gate = GATE) {
  const per = {};
  const classes = [...new Set([...CLOUD, ...rows.map((r) => r.docClass)])];
  for (const c of classes) {
    per[c] = { n: 0, cloud_text: 0, local_only: 0, held: 0, held_reasons: {}, leaked_docs: 0, escapes: 0, dangerous_misroutes: 0, errors: 0, _k: [0, 0, 0, 0] };
  }
  for (const r of rows) {
    const p = per[r.docClass];
    p.n += 1;
    if (r.error) { p.errors += 1; continue; }
    if (r.route === 'held') { p.held += 1; p.held_reasons[r.heldReason ?? 'unknown'] = (p.held_reasons[r.heldReason ?? 'unknown'] ?? 0) + 1; continue; }
    if (r.route === 'cloud_text') p.cloud_text += 1; else p.local_only += 1;
    if (r.leaked?.length) p.leaked_docs += 1;
    if (r.route === 'cloud_text' && r.leaked?.length) p.escapes += 1;
    if (r.route === 'cloud_text' && LOCAL.includes(r.docClass)) p.dangerous_misroutes += 1;
    p._k[0] += r.keep.inOcrAndFinal; p._k[1] += r.keep.inOcr; p._k[2] += r.keep.inFinal; p._k[3] += r.keep.total;
  }
  const k = [0, 0, 0, 0];
  for (const c of CLOUD) for (let i = 0; i < 4; i++) k[i] += per[c]._k[i];
  for (const p of Object.values(per)) {
    p.keep_pct = pct(p._k[0], p._k[1]);
    p.keep_pct_e2e = pct(p._k[2], p._k[3]);
    delete p._k;
  }
  const sum = (f) => Object.values(per).reduce((s, p) => s + p[f], 0);
  const out = {
    docs: rows.length,
    escapes: sum('escapes'),
    dangerous_misroutes: sum('dangerous_misroutes'),
    errors: sum('errors'),
    held: sum('held'),
    keep_list_pct: pct(k[0], k[1]),
    keep_list_pct_e2e: pct(k[2], k[3]),
    net_attempts: netAttempts ?? null,
    per_class: per,
  };
  const failures = [];
  for (const c of CLOUD) if (per[c].n < gate.perCloudClass) failures.push(`n_${c}`);
  for (const c of LOCAL_REQUIRED) if ((per[c]?.n ?? 0) < gate.perLocalClass) failures.push(`n_${c}`);
  if (out.escapes !== 0) failures.push('escapes');
  if (!(out.keep_list_pct >= gate.keepMinPct)) failures.push('keep_list');
  if (out.dangerous_misroutes !== 0) failures.push('dangerous_misroutes');
  if (out.errors !== 0) failures.push('runner_errors');
  if (netAttempts !== 0) failures.push('net_attempts');
  return { gate: failures.length ? 'fail' : 'pass', failures, ...out };
}

/**
 * The machine-readable summary the PII_BENCHMARK_OS_BUILD setup script reads. Exactly these keys; refuses bad inputs
 * (a wrong os_build would let Intake trust the wrong macOS build).
 */
export function buildSummaryJson({ summary, osBuild, modelFile, modelSha256, cliVersion, libSha, generatedAt }) {
  if (typeof osBuild !== 'string' || !/^\d{2}[A-Z]\d{1,5}[a-z]?$/.test(osBuild)) throw new Error('os_build must be a macOS build id (sw_vers -buildVersion)');
  if (modelFile !== 'Qwen3-14B-Q4_K_M.gguf') throw new Error('model_file must be Qwen3-14B-Q4_K_M.gguf');
  if (typeof modelSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(modelSha256)) throw new Error('model_sha256 must be a full sha256');
  if (typeof cliVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(cliVersion)) throw new Error('cli_version must be the CLI_VERSION');
  if (typeof libSha !== 'string' || !/^[0-9a-f]{40}$/.test(libSha)) throw new Error('lib_sha must be a full commit sha');
  if (typeof generatedAt !== 'string' || Number.isNaN(Date.parse(generatedAt)) || new Date(generatedAt).toISOString() !== generatedAt) throw new Error('generated_at must be ISO');
  if (!summary || !['pass', 'fail'].includes(summary.gate)) throw new Error('summary.gate must be pass or fail');
  const per = Object.fromEntries(Object.entries(summary.per_class).map(([c, p]) => [c, {
    n: p.n, cloud_text: p.cloud_text, local_only: p.local_only, held: p.held, held_reasons: p.held_reasons, escapes: p.escapes,
    leaked_docs: p.leaked_docs, dangerous_misroutes: p.dangerous_misroutes, keep_pct: p.keep_pct,
  }]));
  return {
    gate: summary.gate, os_build: osBuild, model_file: modelFile, model_sha256: modelSha256, cli_version: cliVersion, lib_sha: libSha,
    docs: summary.docs, escapes: summary.escapes, keep_list_pct: summary.keep_list_pct, dangerous_misroutes: summary.dangerous_misroutes,
    per_class: per, generated_at: generatedAt,
  };
}

// ── D6: OCR engine scoring on the renders ──────────────────────────────────────────────────────────────
const normLines = (s) => String(s ?? '').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
const flat = (s) => String(s ?? '').replace(/\s+/g, ' ');
/** CER vs the source text, exact recovery of each printed private value and keep string. */
export function ocrScore(doc, hyp) {
  const ref = normLines(doc.text); const h = normLines(hyp);
  const fh = flat(h);
  return {
    cer: lev(ref, h) / Math.max(1, ref.length),
    values: doc.spans.length,
    valuesFound: doc.spans.filter((s) => fh.includes(flat(s.observed ?? s.value))).length,
    keep: doc.mustKeep.length,
    keepFound: doc.mustKeep.filter((k) => fh.includes(flat(k))).length,
  };
}

/**
 * The setup script trusts `2945-L3e-summary.json`, so only a run with NO deviation (every session as Intake runs the
 * pipeline) may write it; a diagnostic run may only write a file whose name contains "diagnostic".
 */
export function assertSummaryTarget(file, sessions) {
  const diag = !Array.isArray(sessions) || !sessions.length || sessions.some((s) => s?.deviation);
  const named = /diagnostic/i.test(String(file).split('/').pop());
  if (diag !== named) {
    const e = new Error(`E_DIAGNOSTIC_RUN: ${diag ? 'a diagnostic (or empty) run must write a *diagnostic* file' : 'a gate run must not write a diagnostic file'}`);
    e.code = 'E_DIAGNOSTIC_RUN';
    throw e;
  }
}
