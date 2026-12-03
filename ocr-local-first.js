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
 *
 * The model may only ADD masks: postFilterSpans drops its spans on already-masked forms, business header lines,
 * EINs / NPIs / this year's AGI, and trims addresses to the street line.
 */
import { COUNT_KEYS, COUNT_KEY_OF, maskFor } from './pii-rules.js';

export const CLOUD_TEXT_CLASSES = Object.freeze(['receipt', 'invoice', 'order_confirmation']);
export const LOCAL_ONLY_CLASSES = Object.freeze(['statement', 'medical', 'id_document', 'tax_return', 'legal']);
export const PIPELINE_HELD_REASONS = Object.freeze([
  'class_unknown', 'local_model_invalid', 'local_model_timeout', 'low_confidence', 'verify_residual', 'vision_unavailable',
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
const MASKED_FORM = /^(?:[*X•#]{2,}[- ]?)+\d{0,4}$|^X{3}-X{2}-\d{4}$|^X{4}-X{4}-X{4}-\d{4}$/;
const PERSON_LABEL = /(?:ship(?:ped)?|bill(?:ed)?|deliver(?:ed|y)?|sold|mail)\s+to\b|\b(?:patient|customer|recipient|member|home)\s*(?:name|address)?\s*:|\battn\b|\bname\s*:/i;
const CITY_STATE_ZIP = /^[A-Za-z .'-]+,?\s+[A-Z]{2}\s+\d{5}(?:-\d{4})?\s*$/;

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

/**
 * The model may only ADD masks, and only on the right things.
 * @param {string} text the rule-masked text the model saw
 * @param {{kind:string,start:number,end:number}[]} spans
 */
export function postFilterSpans(text, spans) {
  const t = String(text ?? '');
  const out = [];
  for (const sp of spans ?? []) {
    if (!sp || !Number.isInteger(sp.start) || !Number.isInteger(sp.end) || sp.start < 0 || sp.end > t.length || sp.end <= sp.start) continue;
    let { start, end } = sp;
    const value = t.slice(start, end);
    // already masked: a mask token, a star/X run with at most a last 4
    if (value.includes('[REDACTED-') || MASKED_FORM.test(value.trim())) continue;
    const { s: ls } = lineBounds(t, start);
    const before = t.slice(ls, start);
    // never an EIN, an NPI or this year's AGI, whatever kind the model calls it
    if (/^\d{2}-\d{7}$/.test(value.trim())) continue;
    if (/(?:\bF?EIN|\bNPI|\bTIN)\b[^\n]{0,24}$/i.test(before) && !/ssn|social/i.test(before)) continue;
    if (/adjusted\s+gross\s+income/i.test(before) && !/prior|last\s*year|\bpy\b/i.test(before)) continue;
    if (sp.kind === 'address') {
      // the street line only: stop at the end of the line or the first comma
      const nl = value.indexOf('\n');
      if (nl >= 0) end = start + nl;
      const comma = t.slice(start, end).indexOf(',');
      if (comma >= 0) end = start + comma;
      while (end > start && /\s/.test(t[end - 1])) end -= 1;
      while (start < end && /\s/.test(t[start])) start += 1;
      const street = t.slice(start, end);
      if (!/\d/.test(street) || CITY_STATE_ZIP.test(street)) continue; // a name, a city/state/ZIP: not a street line
      // the business header (first two non-empty lines) stays, unless a person label precedes it
      if (nonEmptyLineIndex(t, start) < 2 && !PERSON_LABEL.test(t.slice(0, start))) continue;
    }
    out.push(start === sp.start && end === sp.end ? sp : { ...sp, start, end });
  }
  return out;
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
  for (const s of kept.reverse()) out = out.slice(0, s.start) + maskFor(s.kind, out.slice(s.start, s.end)) + out.slice(s.end);
  return { text: out, applied: kept };
}

const held = (reason) => ({ ok: false, held: true, reason: PIPELINE_HELD_REASONS.includes(reason) ? reason : 'verify_residual' });
const TIMEOUT = Symbol('timeout');
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), Math.max(0, ms)); }),
  ]);
}

export function createLocalPipeline({ localOcr, rules, model, verify, limits = {}, ...rest } = {}) {
  const { docMs, pageMs } = { ...PIPELINE_LIMITS, ...limits };
  const gateOsBuild = Object.prototype.hasOwnProperty.call(rest, 'benchmarkOsBuild');
  const benchmarkOsBuild = rest.benchmarkOsBuild;

  return async function runLocalPipeline(buffer, { kind = 'pdf' } = {}) {
    const t0 = Date.now();
    try {
      const ocr = await localOcr(buffer, { kind });
      if (!ocr || ocr.ok !== true || typeof ocr.text !== 'string') return held(ocr?.reason === 'vision_unavailable' ? 'vision_unavailable' : 'vision_unavailable');
      const ruled = rules(ocr.text) ?? {};
      const ruleText = typeof ruled.text === 'string' ? ruled.text : null;
      if (ruleText === null) return held('verify_residual');
      if (!model || typeof model.detect !== 'function') return held('local_model_timeout');

      const pages = Math.max(1, Array.isArray(ocr.pages) ? ocr.pages.length : 1);
      const budget = Math.min(docMs - (Date.now() - t0), pageMs * pages);
      if (budget <= 0) return held('local_model_timeout');
      const m = await withTimeout(Promise.resolve().then(() => model.detect(ruleText)), budget);
      if (m === TIMEOUT) return held('local_model_timeout');
      if (!m || m.ok !== true) {
        return held(m?.reason === 'local_model_invalid' ? 'local_model_invalid' : 'local_model_timeout');
      }
      if (!Array.isArray(m.spans)) return held('local_model_invalid');

      const route = routeForClass(m);
      if (route === 'held') return held(heldReasonForClass(m));
      // The Vision OCR is only proven on the macOS build it was benchmarked on; cloud-bound text needs that proof.
      if (route === 'cloud_text' && gateOsBuild && (benchmarkOsBuild == null || ocr.osBuild !== benchmarkOsBuild)) {
        return held('vision_unavailable');
      }

      const spans = postFilterSpans(ruleText, m.spans);
      const { text, applied } = applySpans(ruleText, spans);
      const counts = Object.fromEntries(COUNT_KEYS.map((k) => [k, Number(ruled.counts?.[k]) || 0]));
      for (const s of applied) { const key = COUNT_KEY_OF[s.kind]; if (key) counts[key] += 1; }

      let v;
      try {
        v = await verify({ buffer, redactedText: text, kind, docClass: m.docClass, streetLineCheck: route === 'cloud_text' });
      } catch {
        return held('verify_residual'); // cannot prove clean
      }
      if (!v || v.ok !== true) return held('verify_residual');
      return {
        ok: true, text, docClass: m.docClass, confidence: m.confidence, verified: true, counts,
        engine: ocr.engine, pages: ocr.pages, route,
      };
    } catch {
      return held('verify_residual'); // an unexpected throw is held; its message (which may hold text) is dropped
    }
  };
}

// ── producer seam ───────────────────────────────────────────────────────────────────────────────────
export function ocrLocalFirst({ ocrImagePdf, ocrImage, localPipeline, cloudText, env = process.env } = {}) {
  const mode = piiLocalOcrMode(env);
  if (mode === 'off') return { ocrImagePdf, ocrImage };

  async function enforce(buffer, kind) {
    let r;
    try { r = await localPipeline(buffer, { kind }); } catch { r = null; }
    if (!r || r.ok !== true || r.verified !== true || typeof r.text !== 'string') {
      return { ok: false, failureReason: 'pii_held', heldReason: r?.reason ?? 'verify_residual', rawText: null, structured: null };
    }
    const route = r.route ?? routeForClass(r);
    if (route === 'local_only') {
      return { ok: true, route, rawText: r.text, structured: null, docClass: r.docClass, counts: r.counts };
    }
    if (route !== 'cloud_text') {
      return { ok: false, failureReason: 'pii_held', heldReason: heldReasonForClass(r), rawText: null, structured: null };
    }
    try {
      const out = await cloudText({ text: r.text, docClass: r.docClass });
      return { ...out, route, docClass: r.docClass, counts: r.counts };
    } catch {
      return { ok: false, failureReason: 'cloud_text_failed', route, rawText: null, structured: null };
    }
  }

  if (mode === 'shadow') {
    const shadow = (orig, kind) => async (buffer, ...args) => {
      const res = await orig(buffer, ...args);
      try { await localPipeline(buffer, { kind }); } catch { /* shadow never affects today's path */ }
      return res;
    };
    return { ocrImagePdf: shadow(ocrImagePdf, 'pdf'), ocrImage: shadow(ocrImage, 'image') };
  }
  return {
    ocrImagePdf: (buffer) => enforce(buffer, 'pdf'),
    ocrImage: (buffer) => enforce(buffer, 'image'),
  };
}
