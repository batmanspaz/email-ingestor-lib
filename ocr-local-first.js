/**
 * ocr-local-first.js — the lib's local-first PII pipeline and its producer-side seam (#2945, plan §1c, §3, §5;
 * Paul D2, D5, D10, D11).
 *
 *   createLocalPipeline({localOcr, rules, model, verify, limits?, benchmarkOsBuild?})
 *     -> async (buffer, {kind}) => {ok:true, text, docClass, confidence, verified:true, counts, engine, pages, route}
 *                                | {ok:false, held:true, reason}
 *   Order: localOcr -> rules on the OCR text -> model on the RULE-MASKED text -> post-filter -> mask -> verify.
 *   Every failure is HELD with a reason from intake's closed list; a held result never carries text.
 *
 *   ocrLocalFirst({ocrImagePdf, ocrImage, localPipeline, cloudText, env}) -> {ocrImagePdf, ocrImage}
 *     off (default): today's functions untouched. shadow: today's result, pipeline also runs. enforce: local-only
 *     classes never leave the machine; cloud-text classes send {text, docClass} only, never pixels; held = held.
 *     A shadow call made while the ocr.js guard is active (process flag enforce, or opts.piiMode enforce) takes the
 *     enforce path: the seam never sends pixels while the guard says enforce.
 *
 * The model may only ADD masks: postFilterSpans drops its spans on already-masked forms, business header lines,
 * EINs / NPIs / this year's AGI, and trims addresses to the street line.
 */
import { COUNT_KEYS, COUNT_KEY_OF, maskFor } from './pii-rules.js';

export const CLOUD_TEXT_CLASSES = Object.freeze(['receipt', 'invoice', 'order_confirmation']);
export const LOCAL_ONLY_CLASSES = Object.freeze(['statement', 'medical', 'id_document', 'tax_return', 'legal']);
export const PIPELINE_HELD_REASONS = Object.freeze([
  'blank_document', 'class_unknown', 'local_model_invalid', 'local_model_timeout', 'low_confidence', 'verify_residual',
  'vision_unavailable',
]);
export const MIN_CLASS_CONFIDENCE = 0.7;
export const PIPELINE_LIMITS = Object.freeze({ docMs: 60_000, pageMs: 15_000 });

/** 'cloud_text' | 'local_only' | 'held' — unknown class, missing or low confidence are held. */
export function routeForClass({ docClass, confidence } = {}) {
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < MIN_CLASS_CONFIDENCE) return 'held';
  if (CLOUD_TEXT_CLASSES.includes(docClass)) return 'cloud_text';
  if (LOCAL_ONLY_CLASSES.includes(docClass)) return 'local_only';
  return 'held';
}
function heldReasonForClass({ docClass, confidence } = {}) {
  if (!CLOUD_TEXT_CLASSES.includes(docClass) && !LOCAL_ONLY_CLASSES.includes(docClass)) return 'class_unknown';
  return 'low_confidence';
}

/** Flag parse, same rule as intake G1: unset -> off; exact off/shadow/enforce; anything else fails CLOSED to enforce. */
export function piiLocalOcrMode(env = {}) {
  const v = env?.PII_LOCAL_OCR;
  if (v === undefined || v === null || v === '') return 'off';
  return ['off', 'shadow', 'enforce'].includes(v) ? v : 'enforce';
}

// ── post-filter ─────────────────────────────────────────────────────────────────────────────────────
// linear: a run of mask characters (with spaces/dashes) and at most a last 4
const MASKED_FORM = /^[*X•#][*X•# -]*[*X•#][ -]?\d{0,4}$/; // two or more mask chars ('X1234' is a value)
// #2945 L3e F3: a card brand OCR glued (or spaced) to an already-masked card ('VISA************1881', 'AMEX •••• 0005')
const CARD_BRAND = /^(?:visa|amex|american[ \t]+express|master[ \t]?card|mc|discover|disc|diners(?:[ \t]+club)?|jcb|unionpay)[ \t.:-]*/i;
const MASK_TOKEN = /\[REDACTED-[A-Z-]*\]/g;
const PERSON_LABEL = /(?:ship(?:ped)?|bill(?:ed)?|deliver(?:ed|y)?|sold|mail)\s+to\b|\b(?:patient|customer|recipient|member|home)\s*(?:name|address)?\s*:|\battn\b|\bname\s*:/i;
// #2945 L3e F6: an EIN in the header is a business's. r2: OCR-misread 'LLC' / 'Inc' ('LIC', 'L1C', 'lnc') are NOT evidence
// ('Driver Lic.' / 'Driver Lic, CA' above a street escaped through them); a misread vendor street is masked, as on base.
const BUSINESS = /(?<![A-Za-z])(?:llc|inc|f?ein|corp|co|company|ltd|llp|pllc|store|market|mart|hardware|clinic|pharmacy|bank|hospital|cafe|restaurant|shop|supply|center|centre|practice|associates|medical|dental|health|insurance|services)(?![a-z])|#\s?\d+|(?<![a-z])(?:tel|phone)(?![a-z])/i;
// F5: positive business evidence on the line right above a third-line street (its first column only). A company suffix
// counts only where a company name ends ('Sample Goods LLC', 'Example Inc., EIN ...'), never mid-line ('Total inc tax').
const COMPANY_SUFFIX_END = String.raw`(?<![A-Za-z])(?:llc|l\.l\.c|inc|corp|corporation|ltd|llp|pllc)\.?(?=[ \t]*(?:$|,|f?ein\b))|(?<![A-Za-z])f?ein(?![a-z])`;
const ABOVE_EVIDENCE = new RegExp(String.raw`^(?:tel|phone|ph|fax)\b|(?<![a-z])store\s*#\s?\d+|^#\s?\d+|${COMPANY_SUFFIX_END}`, 'i');
// r2 (F5): the zone above a third-line street must NAME a business: line 1 carries a company / store word (not just a
// '#n' or a phone), or the line above is itself a company line. And no line or column in the zone may look like a name.
const NAMED_BUSINESS = new RegExp(String.raw`(?<![A-Za-z])(?:llc|inc|f?ein|corp|co|company|ltd|llp|pllc|store|market|mart|hardware|clinic|pharmacy|bank|hospital|cafe|restaurant|shop|supply|center|centre|practice|associates|medical|dental|health|insurance|services)(?![a-z])`, 'i');
const COMPANY_LINE = new RegExp(COMPANY_SUFFIX_END, 'i');
const NAME_SHAPED = /^(?:(?:mr|mrs|ms|mx|dr)\.?\s+)?[A-Za-z][A-Za-z.'-]*(?:,?\s+(?:&\s+)?[A-Za-z][A-Za-z.'-]*){1,4}$/i;
const COLUMNS = / {2,}|\t/;
const STATE_ZIP = /^(?:[A-Za-z .'-]+,?\s+)?[A-Z]{2}\s+\d{5}(?:-\d{4})?$/;
const MAX_SPAN = 512;
const MAX_SPANS = 2000;
const KINDS = new Set(Object.keys(COUNT_KEY_OF));

function lineBounds(text, at) {
  const s = text.lastIndexOf('\n', at - 1) + 1;
  let e = text.indexOf('\n', at);
  if (e < 0) e = text.length;
  return { s, e };
}
/** Index (0-based) of the non-empty line holding `at`. */
function nonEmptyLineIndex(text, at) {
  let n = 0;
  for (const line of text.slice(0, lineBounds(text, at).s).split('\n')) if (line.trim()) n += 1;
  return n;
}
/** Split [start,end) into the parts between mask tokens, trimmed. */
function partsOutsideMasks(t, start, end) {
  const out = [];
  let a = start;
  const v = t.slice(start, end);
  for (const m of v.matchAll(MASK_TOKEN)) { out.push([a, start + m.index]); a = start + m.index + m[0].length; }
  out.push([a, end]);
  return out.map(([x, y]) => { while (x < y && /\s/.test(t[x])) x += 1; while (y > x && /\s/.test(t[y - 1])) y -= 1; return [x, y]; })
    .filter(([x, y]) => y > x);
}

/**
 * The model may only ADD masks, and only on the right things.
 * @param {string} text the rule-masked text the model saw
 * @param {{kind:string,start:number,end:number}[]} spans
 */
export function postFilterSpans(text, spans) {
  const t = String(text ?? '');
  const out = [];
  for (const sp of (spans ?? []).slice(0, MAX_SPANS)) {
    if (!sp || !Number.isInteger(sp.start) || !Number.isInteger(sp.end) || sp.start < 0 || sp.end > t.length || sp.end <= sp.start) continue;
    if (sp.end - sp.start > MAX_SPAN) { out.push(sp); continue; } // too long to reason about: keep it (masks more, never less)
    for (const [ps, pe] of partsOutsideMasks(t, sp.start, sp.end)) filterPart(t, sp, ps, pe, out);
  }
  return out;
}

function filterPart(t, sp, start, end, out) {
  const value = t.slice(start, end);
  if (MASKED_FORM.test(value)) return; // already masked: a star/X run with at most a last 4
  if (sp.kind === 'card' && MASKED_FORM.test(value.replace(CARD_BRAND, ''))) return; // F3: brand + masked card
  // F4: four digits or fewer is a last 4, not a card ('ending in 5100') — unless digits sit right next to it, where it
  // may be one group of a card the model reported in pieces (that stays a card span).
  // r1 #5: only a plain 1-4 digit value (no OCR-confusable letters), and '.' / '/' count as group separators too.
  // r2: ANY non-alphanumeric separator counts ('4111|1111', '4111, 1111', '4111*1111'): a digit within three of them is a
  // neighbouring group. A last 4 is dropped only when no digit sits that close on either side.
  if (sp.kind === 'card' && /^\d{1,4}$/.test(value) && !/\d[^0-9A-Za-z]{0,3}$/.test(t.slice(Math.max(0, start - 4), start))
    && !/^[^0-9A-Za-z]{0,3}\d/.test(t.slice(end, end + 4))) return;
  const { s: ls } = lineBounds(t, start);
  const before = t.slice(ls, start);
  // keep-list, for the labelled value ITSELF only: an EIN after its label, an NPI after its label, this year's AGI
  if (/^\d{2}-\d{7}$/.test(value) && /(?:\bF?EIN|\bTIN|tax\s*id|employer\s+id\w*)\b[\s#:.no]*$/i.test(before)) return;
  if (/^\d{10}$/.test(value) && /\bNPI\b[\s#:.]*$/i.test(before)) return;
  if (/^\d{1,3}(?:,\d{3})+$|^\d+$/.test(value) && /adjusted\s+gross\s+income[^\n]{0,24}$/i.test(before) && !/prior|last\s*year|\bpy\b/i.test(before)) return;
  if (sp.kind !== 'address') { out.push(start === sp.start && end === sp.end ? sp : { ...sp, start, end }); return; }
  // Address: every line / comma part that holds a number and is not a city, state or ZIP is a street part.
  let a = start;
  const parts = [];
  for (let k = start; k <= end; k++) {
    if (k === end || t[k] === '\n' || t[k] === ',') { parts.push([a, k]); a = k + 1; }
  }
  for (let [x, y] of parts) {
    while (x < y && /\s/.test(t[x])) x += 1;
    while (y > x && /\s/.test(t[y - 1])) y -= 1;
    const part = t.slice(x, y);
    if (!part || !/\d/.test(part) || STATE_ZIP.test(part)) continue;
    // the business's own header (first two non-empty lines with business evidence above or on them) stays. F5: a street
    // on the THIRD line stays only when the line right above is itself positive business evidence in its first column
    // (a Tel/phone line, a store number, a company suffix or EIN); never merely because that line is not a name.
    // r2: and only for a street in the FIRST column of its line (a right-hand column is the customer's block).
    const li = nonEmptyLineIndex(t, x);
    const pls = lineBounds(t, x).s;
    if (li < 3 && !PERSON_LABEL.test(t.slice(0, x)) && !COLUMNS.test(t.slice(pls, x).trimStart())) {
      const upto = t.slice(0, lineBounds(t, x).e);
      if (li < 2 && BUSINESS.test(upto.slice(0, x - 0).replace(part, ''))) continue;
      if (li === 2 && businessZone(t.slice(0, pls))) continue;
    }
    out.push({ ...sp, start: x, end: y });
  }
}

/**
 * r2 (F5): the two non-empty lines above a third-line street are a business header — the line right above shows business
 * evidence in its first column, line 1 or that line names a business, and no line or column without evidence looks like
 * a person's name ('Taylor Example' / 'Phone ...' / street is a person's header).
 */
function businessZone(zoneText) {
  const lines = zoneText.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length !== 2) return false;
  const aboveFirst = lines[1].split(COLUMNS)[0].trim();
  if (!ABOVE_EVIDENCE.test(aboveFirst)) return false;
  if (!NAMED_BUSINESS.test(lines[0]) && !COMPANY_LINE.test(aboveFirst)) return false;
  for (const l of lines) {
    for (const seg of l.split(COLUMNS).map((x) => x.trim()).filter(Boolean)) {
      if (NAMED_BUSINESS.test(seg) || ABOVE_EVIDENCE.test(seg)) continue;
      if (NAME_SHAPED.test(seg)) return false;
    }
  }
  return true;
}

/** Mask for a model span: last 4 only when the value has the full shape of its kind. */
function modelMask(kind, value) {
  const d = value.replace(/\D/g, '');
  if (kind === 'ssn' || kind === 'itin') return d.length === 9 ? maskFor(kind, value) : 'XXX-XX-XXXX';
  if (kind === 'card') return d.length >= 13 && d.length <= 19 ? maskFor(kind, value) : 'XXXX-XXXX-XXXX-XXXX';
  return maskFor(kind, value);
}

/** Apply spans right-to-left, merging overlaps (the earlier/wider span wins). */
function applySpans(text, spans) {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const kept = [];
  for (const s of sorted) {
    const last = kept.at(-1);
    if (last && s.start < last.end) { if (s.end > last.end) last.end = s.end; continue; }
    kept.push({ ...s });
  }
  let out = text;
  for (const s of [...kept].reverse()) out = out.slice(0, s.start) + modelMask(s.kind, out.slice(s.start, s.end)) + out.slice(s.end);
  return { text: out, applied: kept };
}

const held = (reason) => ({ ok: false, held: true, reason: PIPELINE_HELD_REASONS.includes(reason) ? reason : 'verify_residual' });

// ── page facts (#2945 L4b.3, Paul Q6) ──────────────────────────────────────────────────────────────
// Skipped blank pages never hold; the caller only learns how many there were. skipped_pages is an INTEGER count
// (never the list: page numbers of a document are not the caller's business), and malformed facts read as none.
const nonNegInt = (n) => (Number.isInteger(n) && n >= 0 ? n : null);
function skippedCount(v) {
  if (Array.isArray(v)) return v.length;
  return nonNegInt(v) ?? 0;
}
/** {page_count, skipped_pages, content_partial} from an OCR or pipeline result; `pagesRead` is the fallback count. */
function pageFacts(r, pagesRead) {
  const skipped = skippedCount(r?.skipped_pages);
  return {
    page_count: nonNegInt(r?.page_count) ?? pagesRead,
    skipped_pages: skipped,
    content_partial: r?.content_partial === true || skipped > 0,
  };
}
const TIMEOUT = Symbol('timeout');
function withTimeout(promise, ms, onTimeout) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((resolve) => { timer = setTimeout(() => { onTimeout?.(); resolve(TIMEOUT); }, Math.max(0, ms)); }),
  ]);
}

// A document the model calls a receipt/invoice but whose rules found medical / ID / passport / PIN values, or
// that carries the marks of a statement, tax form or medical record, is not cloud-bound: the class may be injected.
// Broad on purpose (#3551): a false positive only costs a hold; a miss sends a tax form or passport page to the cloud.
// No word boundaries on 1099/passport: OCR glues them to letters ('Form1099-NEC', '1099MISC', 'USPASSPORT'), misreads
// 0 as O ('1O99') and letter-spaces headings ('P A S S P O R T', 'PASS PORT': any spacing. 'Pass Port' / 'Compass Portal'
// receipts are held too — accepted by design: a false hold is cheap, a miss is not).
const LOCAL_ONLY_MARKERS = /\bform\s+1040\b|\bw-2\b|(?<![0-9])1[O0]99(?![0-9])|explanation\s+of\s+benefits|beginning\s+balance|ending\s+balance|statement\s+period|\bdiagnos[ie]s\b|\bdate\s+of\s+birth\b|pas+e?port|p\s?a\s?s\s?s\s?e?\s?p\s?o\s?r\s?t|driver'?s?\s+licen[cs]e/i;
const VETO_COUNTS = ['medical', 'id', 'passport', 'pin'];
const VETO_KINDS = new Set(Object.entries(COUNT_KEY_OF).filter(([, k]) => VETO_COUNTS.includes(k)).map(([kind]) => kind)); // an SSN masked on a receipt is the contract's own case (R8.5)

export function createLocalPipeline({ localOcr, rules, model, verify, limits = {}, ...rest } = {}) {
  const { docMs, pageMs } = { ...PIPELINE_LIMITS, ...limits };
  const gateOsBuild = Object.prototype.hasOwnProperty.call(rest, 'benchmarkOsBuild');
  const benchmarkOsBuild = rest.benchmarkOsBuild;

  return async function runLocalPipeline(buffer, { kind = 'pdf' } = {}) {
    const t0 = Date.now();
    const left = () => docMs - (Date.now() - t0);
    try {
      const ocrAc = new AbortController();
      const ocr = await withTimeout(Promise.resolve().then(() => localOcr(buffer, { kind, signal: ocrAc.signal })), left(), () => ocrAc.abort());
      if (ocr !== TIMEOUT && ocr?.ok === false && ocr.reason === 'blank_document') return held('blank_document'); // Q6
      if (ocr === TIMEOUT || !ocr || ocr.ok !== true || typeof ocr.text !== 'string') return held('vision_unavailable');
      const ruled = rules(ocr.text) ?? {};
      const ruleText = typeof ruled.text === 'string' ? ruled.text : null;
      if (ruleText === null) return held('verify_residual');
      if (!model || typeof model.detect !== 'function') return held('local_model_timeout');

      const pages = Math.max(1, Array.isArray(ocr.pages) ? ocr.pages.length : 1);
      const budget = Math.min(left(), pageMs * pages);
      if (budget <= 0) return held('local_model_timeout');
      const ac = new AbortController();
      const m = await withTimeout(Promise.resolve().then(() => model.detect(ruleText, { signal: ac.signal })), budget, () => ac.abort());
      if (m === TIMEOUT) return held('local_model_timeout');
      if (!m || m.ok !== true) {
        return held(m?.reason === 'local_model_invalid' ? 'local_model_invalid' : 'local_model_timeout');
      }
      if (!Array.isArray(m.spans) || m.spans.length > MAX_SPANS || m.spans.some((x) => !x || !KINDS.has(x.kind))) return held('local_model_invalid');

      let route = routeForClass(m);
      if (route === 'held') return held(heldReasonForClass(m));
      const counts = Object.fromEntries(COUNT_KEYS.map((k) => [k, Number(ruled.counts?.[k]) || 0]));
      const spans = postFilterSpans(ruleText, m.spans);
      if (route === 'cloud_text' && (VETO_COUNTS.some((k) => counts[k] > 0) || spans.some((x) => VETO_KINDS.has(x.kind))
          || LOCAL_ONLY_MARKERS.test(ocr.text))) {
        return held('class_unknown'); // the model's class contradicts the document: never send it
      }
      // A value the model found but could not locate stays unmasked: never send that text anywhere.
      if (route === 'cloud_text' && Number(m.unresolved) > 0) return held('verify_residual');
      // The Vision OCR is only proven on the macOS build it was benchmarked on; cloud-bound text needs that proof.
      if (route === 'cloud_text' && gateOsBuild && (benchmarkOsBuild == null || ocr.osBuild !== benchmarkOsBuild)) {
        return held('vision_unavailable');
      }

      const { text, applied } = applySpans(ruleText, spans);
      for (const s of applied) { const key = COUNT_KEY_OF[s.kind]; if (key) counts[key] += 1; }

      let v;
      try {
        v = await withTimeout(Promise.resolve().then(() => verify({ buffer, redactedText: text, kind, docClass: m.docClass, streetLineCheck: route === 'cloud_text' })), Math.max(left(), 0));
      } catch {
        return held('verify_residual'); // cannot prove clean
      }
      if (v === TIMEOUT || !v || v.ok !== true) return held('verify_residual');
      return {
        ok: true, text, docClass: m.docClass, confidence: m.confidence, verified: true, counts,
        engine: ocr.engine, pages: Array.from({ length: pages }, (_, k) => ({ page: Number(ocr.pages?.[k]?.page) || k + 1 })), route,
        ...pageFacts(ocr, pages),
      };
    } catch {
      return held('verify_residual'); // an unexpected throw is held; its message (which may hold text) is dropped
    }
  };
}

// ── Hook 1 guard (#2945 L4b.1) ──────────────────────────────────────────────────────────────────────
// ocr.js refuses to send pixels while the guard is active. There is no token that unlocks it (Tier 2 r1: a minted
// token could only ever mean pixels leaving under enforce): while the guard is active, nothing may send pixels.
/**
 * Whether the ocr.js guard applies to a call: the process flag resolves to enforce (unknown values included, G1.3),
 * or the caller passed opts.piiMode resolving to enforce. Either one is enough: an explicit opts.piiMode 'off' cannot
 * switch a process-wide enforce off.
 */
export function piiGuardActive(opts, env = process.env) {
  if (piiLocalOcrMode(env) === 'enforce') return true;
  const m = opts && typeof opts === 'object' ? opts.piiMode : undefined;
  return m !== undefined && piiLocalOcrMode({ PII_LOCAL_OCR: m }) === 'enforce';
}

// ── producer seam ───────────────────────────────────────────────────────────────────────────────────
export function ocrLocalFirst({ ocrImagePdf, ocrImage, localPipeline, cloudText, env = process.env } = {}) {
  const mode = piiLocalOcrMode(env);
  if (mode === 'off') return { ocrImagePdf, ocrImage };
  // Results follow contracts/extraction-result.v1.schema.json (#2945 L4b.5): a held entry carries the marker
  // {mode:'enforce', outcome:'held'} and never text; a routed success carries {mode:'enforce', outcome, verified:true}.
  const heldOut = (reason) => ({
    ok: false, failureReason: 'pii_held', heldReason: PIPELINE_HELD_REASONS.includes(reason) ? reason : 'verify_residual', rawText: null, structured: null,
    pii: { mode: 'enforce', outcome: 'held' },
  });
  const verifiedMarker = (counts) => ({
    mode: 'enforce', outcome: Object.values(counts ?? {}).some((n) => Number(n) > 0) ? 'redacted' : 'clean', verified: true,
  });
  // A local_only document never reaches the cloud: a full v1 success with zero usage and cost.
  const LOCAL_ONLY_V1 = Object.freeze({
    parsed: null, usage: Object.freeze({ input_tokens: 0, output_tokens: 0 }), cost: 0,
    ocrPartial: false, ocrPagesStart: 1, ocrPagesExtracted: null, ocrPagesTotal: null, ocrTruncated: false,
  });

  async function enforce(buffer, kind) {
    let r;
    try { r = await localPipeline(buffer, { kind }); } catch { r = null; }
    if (!r || r.ok !== true || r.verified !== true || typeof r.text !== 'string') return heldOut(r?.reason);
    // never trust a route the pipeline reports: recompute it, and hold when they disagree
    const route = routeForClass(r);
    if (route === 'held') return heldOut(heldReasonForClass(r));
    if (r.route !== undefined && r.route !== route) return heldOut('verify_residual');
    const facts = pageFacts(r, Array.isArray(r.pages) ? r.pages.length : 1);
    if (route === 'local_only') {
      return {
        ok: true, route, rawText: r.text, structured: null, ...LOCAL_ONLY_V1, usage: { ...LOCAL_ONLY_V1.usage },
        docClass: r.docClass, counts: r.counts, ...facts, pii: verifiedMarker(r.counts),
      };
    }
    try {
      const out = await cloudText({ text: r.text, docClass: r.docClass });
      if (!out || typeof out !== 'object' || (out.ok !== true && typeof out.failureReason !== 'string')) throw new Error('no result');
      // a failure from the cloud call (cost cap, API error) is passed on as it is: retryable, nothing marked verified
      if (out.ok !== true) return { ...out, ok: false, route };
      return { ...out, route, docClass: r.docClass, counts: r.counts, ...facts, pii: verifiedMarker(r.counts) };
    } catch {
      return { ok: false, failureReason: 'cloud_text_failed', route, rawText: null, structured: null };
    }
  }

  if (mode === 'shadow') {
    // today's path is returned as soon as it is ready; the local pipeline runs beside it and is never awaited
    let inFlight = 0; // one shadow run at a time; extra runs are dropped so shadow work cannot pile up beside today's path
    // While the ocr.js guard is active (process flag enforce, unknown values included, or a per-call opts.piiMode
    // enforce), a shadow seam takes the enforce path: the local pipeline only, the injected pixel functions are never
    // called. Otherwise the caller's args are forwarded untouched (same objects).
    const shadow = (orig, kind) => {
      const optsAt = kind === 'pdf' ? 1 : 2; // ocrImagePdf(buffer, filename, opts) / ocrImage(buffer, filename, ext, opts)
      return async (buffer, ...args) => {
        if (piiGuardActive(args[optsAt])) return enforce(buffer, kind);
        if (inFlight < 1) {
          inFlight += 1;
          try {
            Promise.resolve(localPipeline(buffer, { kind })).catch(() => {}).finally(() => { inFlight -= 1; });
          } catch { inFlight -= 1; /* never affects today's path */ }
        }
        return orig(buffer, ...args);
      };
    };
    return { ocrImagePdf: shadow(ocrImagePdf, 'pdf'), ocrImage: shadow(ocrImage, 'image') };
  }
  return {
    ocrImagePdf: (buffer) => enforce(buffer, 'pdf'),
    ocrImage: (buffer) => enforce(buffer, 'image'),
  };
}
