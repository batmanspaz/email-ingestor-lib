/**
 * pii-local-verify.js — the L3 INDEPENDENT verifier of the local-first PII pipeline (#2945, plan §3 L3, R7, D10).
 *
 * It decides whether a redacted text may leave the machine. It is deliberately NOT built on the detector:
 *  - it does not import pii-redact.js / pii-rules.js, the pipeline (ocr-local-first.js) or the primary OCR
 *    (local-ocr.js / Apple Vision). Its regex set is its own, and BROADER: label windows look at every value in
 *    the window (not just the first), and OCR-confused digits are folded before matching;
 *  - it re-reads the ORIGINAL with a different OCR engine (tesseract) and requires every private value that
 *    reading finds to be gone from the redacted text AND to have a mask of its kind there;
 *  - D10 (Paul 2026-12-02): in cloud-bound text, a person-shaped street line outside the business header
 *    (the first two lines) is a residual, labelled or not.
 * Anything it cannot check is a residual: tesseract missing or failing -> 'verifier_unavailable' (fail closed).
 * Residuals carry {kind, surface} only — never a value, an offset or a line.
 */
import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── normalisation ───────────────────────────────────────────────────────────────────────────────────
function asciiDigits(s) {
  return s.replace(/\p{Nd}/gu, (ch) => {
    const cp = ch.codePointAt(0);
    for (let z = cp; z > cp - 10; z--) if (!/\p{Nd}/u.test(String.fromCodePoint(z - 1))) return String(cp - z);
    return ch;
  });
}
// Cross-script lookalikes (Cyrillic / Greek) mapped to the Latin letter they imitate; OCR folding then turns them
// into digits like any other confusable ('432О' -> '4320').
const XSCRIPT = {
  'О': 'O', 'о': 'o', 'І': 'I', 'і': 'i', 'Ӏ': 'I', 'ӏ': 'l', 'Ѕ': 'S', 'ѕ': 's', 'В': 'B', 'Т': 'T', 'А': 'A', 'З': '3',
  'Ζ': 'Z', 'Ο': 'O', 'ο': 'o', 'Ι': 'I', 'Β': 'B', 'Τ': 'T', 'Α': 'A', 'Ꭾ': 'P', 'Օ': 'O', 'օ': 'o',
};
const FILLERS = /[\u2800\u3164\u115F\u1160\uFFA0]/g;
const HAS_FILLER = new RegExp(FILLERS.source); // for .test: a /g regex keeps state between calls
const XSCRIPT_RE = new RegExp(`[${Object.keys(XSCRIPT).join('')}]`, 'g');
/**
 * NFKC, ASCII digits, cross-script lookalikes -> Latin, dash-likes -> '-', odd spaces -> ' '. Every invisible
 * character is removed: format chars (zero-width, bidi, tags, soft hyphen), combining and enclosing marks, and
 * variation selectors — a value split by one ('9️87-65-4321') must still read as the value.
 */
export function normalise(text) {
  let t = String(text ?? '').normalize('NFKC');
  t = t.replace(FILLERS, ' '); // blank fillers (Braille, Hangul) are spaces; findPrivateValues also scans them deleted
  t = t.replace(/[\p{Cf}\p{Mn}\p{Me}\r]/gu, '');
  t = t.replace(XSCRIPT_RE, (c) => XSCRIPT[c]);
  // MICR (check line) symbols: transit, amount, on-us, dash become spaces so their numbers stand alone.
  t = t.replace(/[⑆-⑉]/g, ' ');
  t = t.replace(/[‐-―−﹘﹣－·⁃ー˗]/g, '-');
  t = t.replace(/[  -   　\t]/g, ' ');
  return asciiDigits(t);
}

const CONFUSABLE = { O: '0', o: '0', D: '0', Q: '0', l: '1', I: '1', i: '1', '|': '1', '!': '1', S: '5', s: '5', B: '8', b: '6', Z: '2', z: '2', G: '6', T: '7', g: '9', q: '9', A: '4' };
const CONF_CHARS = Object.keys(CONFUSABLE).join('').replace(/[|\\\]^-]/g, '\\$&');
const RUN_RE = new RegExp(`[0-9${CONF_CHARS}]+`, 'g');
const SEP_GAP = /^[ ._/~-]{1,3}$/;

/**
 * OCR-confusion folding over runs of digits and confusable letters. A run folds when it holds a digit itself
 * ('SSN:9B7-65-4321', '432l.'), or when it is a whole word on its own (not part of a longer word) next to a run that
 * is mostly digits or already folded — repeated until stable, so 'llll llll' after '4111 1111' folds too.
 * Length-preserving, so line structure is kept.
 */
export function foldConfusions(text) {
  const t = normalise(text);
  const isLetter = (c) => c !== undefined && /[A-Za-z]/.test(c);
  const runs = [];
  for (const m of t.matchAll(RUN_RE)) {
    const s = m[0];
    const i = m.index;
    const e = i + s.length;
    const hasDigit = /\d/.test(s);
    if (!hasDigit && (isLetter(t[i - 1]) || isLetter(t[e]))) continue; // part of a word ('SSN', 'Total')
    runs.push({ s, i, e, fold: hasDigit, digitish: hasDigit && s.match(/\d/g).length / s.length >= 0.5 });
  }
  for (let pass = 0, changed = true; changed && pass < 8; pass++) {
    changed = false;
    runs.forEach((r, k) => {
      if (r.fold) return;
      // a letters-only run is a damaged digit GROUP only when it sits one separator from digits and has a group's
      // length: 4 ('SSSS 5555'), or 2-3 joined by a dash ('9B7-SS-4321'). 'DL D1196854   DOB 12/17' stays words.
      const near = (o) => {
        if (!o || !(o.digitish || o.fold)) return false;
        const gap = o.e <= r.i ? t.slice(o.e, r.i) : t.slice(r.e, o.i);
        return gap.length === 1 && SEP_GAP.test(gap) && (r.s.length === 4 || (gap === '-' && r.s.length >= 2 && r.s.length <= 3));
      };
      if (near(runs[k - 1]) || near(runs[k + 1])) { r.fold = true; r.digitish = true; changed = true; }
    });
  }
  const out = t.split('');
  for (const r of runs) {
    if (!r.fold) continue;
    for (let j = 0; j < r.s.length; j++) if (CONFUSABLE[r.s[j]] !== undefined) out[r.i + j] = CONFUSABLE[r.s[j]];
  }
  return out.join('');
}

// Masks the pipeline writes (contract D11). Removed before scanning so a mask never reads as a value — but only a
// WHOLE mask: 'XXX-XX-987654321' is a mask glued to a value, and the digits stay visible to the scan.
const MASK_TOKENS = {
  ssn: /(?<![\dX])X{3}-X{2}-(\d{4})(?!\d)/g,
  card: /(?<![\dX])X{4}-X{4}-X{4}-(\d{4})(?!\d)/g,
  bank_account: /\[REDACTED-BANK\]/g,
  routing: /\[REDACTED-(?:ROUTING|BANK)\]/g,
  dob: /\[REDACTED-DOB\]/g,
  efile_pin: /\[REDACTED-PIN\]/g,
  agi: /\[REDACTED-AGI\]/g,
  dl_id: /\[REDACTED-ID\]/g,
  passport: /\[REDACTED-PASSPORT\]/g,
  medical_id: /\[REDACTED-MEDICAL-ID\]/g,
  diagnosis: /\[REDACTED-DX\]/g,
};
const ANY_MASK = /(?<![\dX])X{3}-X{2}-\d{4}(?!\d)|(?<![\dX])X{4}-X{4}-X{4}-\d{4}(?!\d)|\[REDACTED-[A-Z-]+\]/g;
const HAS_SSN_MASK = /(?<![\dX])X{3}-X{2}-\d{4}(?!\d)/;

// ── value finders (on folded text) ──────────────────────────────────────────────────────────────────
function luhn(d) {
  let sum = 0;
  for (let k = 0; k < d.length; k++) {
    let n = Number(d[d.length - 1 - k]);
    if (k % 2) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return d.length >= 13 && sum % 10 === 0;
}
const onlyDigits = (s) => s.replace(/\D/g, '');
function aba(d) {
  const n = d.split('').map(Number);
  return (3 * (n[0] + n[3] + n[6]) + 7 * (n[1] + n[4] + n[7]) + (n[2] + n[5] + n[8])) % 10 === 0;
}

// Label sets (verifier's own wording; broader than the detector's). Bare everyday words ('group', 'policy', 'dan')
// are not labels: 'Group No.' and 'Policy #' are.
const L = {
  ssn: /(?<![A-Za-z])(?:ssns?|s\.s\.n\.?|ss\s*#|soc\.?\s*sec|itin|tin|social\s+security(?:\s+(?:number|no\.?|#))?|social(?=[ \t]*[:#])|taxpayer\s+id\w*|tax[ \t]*id(?:entification)?(?:[ \t]*(?:number|no\.?|#))?)(?![a-z])/gi,
  routing: /(?<![A-Za-z])(?:r[o0]uting|rtn|aba|transit)(?![a-z])/gi,
  bank_account: /(?<![A-Za-z])(?:acc[o0]unt|acct|a\/c)(?![a-z])/gi,
  dob: /(?<![A-Za-z])(?:dob|d\.o\.b|d[a-z]te\s+[o0]f\s+b[i1l]rth|birth\s*(?:date|day|dt)|b[ -]?day|born)(?![a-z])/gi,
  medical_id: /(?<![A-Za-z])(?:member|patient[ \t]*(?:id|#|no\.?|number)|chart[ \t]*(?:#|no\.?|number|id)|subscriber|(?:group|policy)\s*(?:no\.?|number|#|id)|claim|mrn|medical\s+record|patient\s+account|rx|prescription|mbi)(?![a-z])/gi,
  passport: /(?<![A-Za-z])pass?p?ort(?![a-z])/gi,
  dl_id: /(?<![A-Za-z])(?:driver'?s?\s+licen[cs]e|dln|dl|cdl(?=\s*(?:#|:|no\b|number|(?:licen[cs]e\s+)?[A-Za-z]{0,2}\d))|lic(?:en[cs]e)?\s*(?:#|no\.?|number)|state\s+id)(?![a-z])/gi,
  efile_pin: /(?<![A-Za-z])pin(?![a-z])/gi,
  agi: /(?<![A-Za-z])(?:prior[\s-]*year|py|last[\s-]*year'?s?)\s+(?:agi|adjusted\s+gross)/gi, // contract: prior-year AGI only
  diagnosis: /(?<![A-Za-z])(?:dx|icd(?:[\s-]*10(?:[\s-]*cm)?)?|diagnos[ie]s|cpt|procedure(?:\s+code)?)(?![a-z])/gi,
};
// labelWindow's own NON-global copies: exec on a shared /g regex leaves lastIndex set, and the next matchAll copies it
// (labels before it were skipped on the next call).
const ALL_LABELS = Object.values(L).map((re) => new RegExp(re.source, re.flags.replace('g', '')));
const SSN_WORD = /ssn|s\.s\.n|ss\s*#|soc|social/i;
const MAX_WINDOW = 120;
const ALNUM_KINDS = new Set(['medical_id', 'passport', 'dl_id', 'diagnosis']);
const VALUE = {
  // after an SSN label also a 3-2-4 with wider OCR / layout separators: 'SSN: 987:65:4321', '987 = 65 = 4321', '987    65    4321'
  ssn: { re: /(?<!\d)\d(?:[ ._/~-]{0,2}\d){8}(?!\d)|(?<!\d)\d{3}[ ._/~:=-]{1,6}\d{2}[ ._/~:=-]{1,6}\d{4}(?!\d)/g, ok: (v, lab) => !/^\d{2}-\d{7}$/.test(v.trim()) || SSN_WORD.test(lab) },
  routing: { re: /(?<!\d)\d(?:[ -]?\d){8}(?!\d)/g, ok: () => true },
  // #3566 parity with pii-rules.js: a toll-free phone after an account label is not an account number
  bank_account: { re: /(?<!\d)\d(?:[ -]?\d){5,16}(?!\d)/g, ok: () => true },
  dob: { re: /(?<!\d)(?:\d{1,2}[A-Za-z]{3,9}\d{2,4}|\d{1,2}\s?[/.-]\s?\d{1,2}\s?[/.-]\s?\d{2,4}|\d{4}[/.-]\d{1,2}[/.-]\d{1,2}|\d{1,2} \d{1,2} \d{4}|\d{8}|\d{1,2}[ -][A-Za-z]{3,9}\.?[ ,-]+\d{2,4}|\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]{3,9}\.?,?\s+\d{4}|[A-Za-z]{3,9}\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4})(?!\d)/g, ok: () => true },
  medical_id: { re: /(?<![0-9A-Za-z])(?:[A-Za-z0-9-]{4,24}|[A-Za-z]{0,4} ?\d{3}(?: \d{3}){1,4})(?![0-9A-Za-z])/g, ok: (v) => onlyDigits(v).length >= 3 },
  passport: { re: /(?<![0-9A-Za-z])(?:[A-Za-z0-9]{6,12}|\d{3,6} \d{3,6})(?![0-9A-Za-z])/g, ok: (v) => onlyDigits(v).length >= 5 },
  dl_id: { re: /(?<![0-9A-Za-z])(?:[A-Za-z0-9-]{5,18}|[A-Za-z]{0,2}\d{3}(?: \d{3}){1,4})(?![0-9A-Za-z])/g, ok: (v) => onlyDigits(v).length >= 5 },
  efile_pin: { re: /(?<!\d)\d{5,6}(?!\d)/g, ok: () => true },
  agi: { re: /(?<![\d-])\d{1,3}(?:[, ]\d{3})+(?![\d-])|(?<![\d-])\d{4,7}(?![\d-])/g, ok: () => true }, // never an EIN's digits
  diagnosis: { re: /(?<![0-9A-Za-z])(?:[A-Z]\d[0-9AB](?:\.?[0-9A-Z]{1,4})?|\d{4}[0-9FTU])(?![0-9A-Za-z])/gi, ok: () => true },
};
const MBI = /(?<![0-9A-Za-z])[1-9][AC-HJKMNP-RT-Y][0-9AC-HJKMNP-RT-Y]\d[ .-]{0,2}[AC-HJKMNP-RT-Y][0-9AC-HJKMNP-RT-Y]\d[ .-]{0,2}[AC-HJKMNP-RT-Y]{2}\d{2}(?![0-9A-Za-z])/g;
const SEP = '(?:[ ._/~-]{1,3}|-?[ ]*\\n[ ]*)';
const SSN_SHAPE = new RegExp(`(?<!\\d)\\d{3}(${SEP})\\d{2}(${SEP})\\d{4}(?!\\d)`, 'g');
// Any run of digit groups (separators: up to 8 of space/dot/slash/tilde/dash, or one or two line breaks).
const CARD_RUN = /(?<!\d)\d+(?:(?:[ ._/~-]{1,8}|[ ]*\n[ ]*(?:\n[ ]*)?)\d+)*(?!\d)/g;
const LABEL_ONLY_REST = /^[\s:#.()/-]*$/;
const TOLL_FREE = /^(?:1[ .-]?)?8(?:00|33|44|55|66|77|88)[ .-]\d{3}[ .-]\d{4}$/; // #3566, as pii-rules.js
// #3566 parity with pii-rules.js: a valid date in an SSN / account label window is not (part of) the value, as
// the rules pass it over ('SSN 12-03-2026 9am', 'account on 12-03-2026'); blanked, so a value after it is still read.
const DATE_SKIP_KINDS = new Set(['ssn', 'bank_account']); // bank_account: only after 'on' (lib#148 r1)
const WIN_DATE = /(?<![0-9])(?:(\d{1,2})([-\/.])(\d{1,2})\2((?:19|20)\d{2})|((?:19|20)\d{2})([-\/.])(\d{1,2})\6(\d{1,2}))(?![0-9]|[-\/.]\d)/g;
const monthDay = (m, d) => +m >= 1 && +m <= 12 && +d >= 1 && +d <= 31;
function blankDates(win, afterOnOnly = false) {
  return win.replace(WIN_DATE, (m, a, _s1, b, _y, _y2, _s2, mo, da, off) => {
    if (afterOnOnly && !/(?<![A-Za-z])on(?![A-Za-z])/i.test(win.slice(0, off))) return m;
    const ok = a !== undefined ? monthDay(a, b) || monthDay(b, a) : monthDay(mo, da);
    return ok ? ' '.repeat(m.length) : m;
  });
}

/** 'Lic #' on a business line (or under one), with no driver wording before it: a contractor licence. */
function contractorLicence(t, at) {
  const ls = t.lastIndexOf('\n', at - 1) + 1;
  const before = t.slice(ls, at);
  if (/driver|(?<![A-Za-z])c?dl(?![a-z])/i.test(before)) return false;
  let le = t.indexOf('\n', at);
  if (le < 0) le = t.length;
  const prevStart = ls > 0 ? t.lastIndexOf('\n', ls - 2) + 1 : 0;
  const prev = ls > 0 ? t.slice(prevStart, ls - 1) : '';
  return BUSINESS.test(t.slice(ls, le)) || BUSINESS.test(prev);
}

/**
 * Window after a label: the rest of its line, stopping at the next label only when a value comes first
 * ('Account number 0001…    Routing number 1238…' are two values; 'Account (ABA …) 0001…' is one). A label with no
 * value on its line and no colon after it (a header row, or a label alone) reads the next non-blank line too, but
 * only under its own column: up to where the next label on the header row starts.
 */
function labelWindow(t, from, kind, labelStart = from) {
  // bounded search: a label far from its line end never reads on (and never scans the whole line: no O(n^2))
  let eol = t.slice(from, from + MAX_WINDOW + 1).indexOf('\n');
  eol = eol < 0 ? Math.min(t.length, from + MAX_WINDOW + 1) : from + eol;
  const atLineEnd = eol < t.length && t[eol] === '\n';
  const full = t.slice(from, Math.min(eol, from + MAX_WINDOW));
  let nl = full.length;
  for (const re of ALL_LABELS) { const m = re.exec(full); if (m && m.index > 0 && m.index < nl) nl = m.index; }
  const head = full.slice(0, nl);
  let win = /\d/.test(head) ? head : full;
  const rest = head.replace(/(?<![A-Za-z])(?:number|no\.?|num|#|id)(?![a-z])/gi, '');
  if (kind !== 'efile_pin' && atLineEnd && !/\d/.test(full) && (LABEL_ONLY_REST.test(rest) || !/:/.test(head))) {
    let ns = eol + 1;
    for (let skip = 0; skip < 2 && ns < t.length && t[ns] === '\n'; skip++) ns += 1; // a blank line under the label
    let ne = t.slice(ns, ns + MAX_WINDOW + 1).indexOf('\n');
    ne = ne < 0 ? Math.min(t.length, ns + MAX_WINDOW) : ns + ne;
    const lineStart = t.lastIndexOf('\n', labelStart - 1) + 1; // only reached for labels near their line end
    const colStart = Math.max(0, labelStart - lineStart - 2);
    const colEnd = nl < full.length ? from + nl - lineStart - 1 : undefined;
    // the cells (runs split on 2+ spaces) that START inside this label's column
    const next = t.slice(ns, Math.min(ne, ns + MAX_WINDOW));
    if (colEnd === undefined) {
      win = `${head}\n${next}`; // one label on the row: its value may sit anywhere on the next line
    } else {
      const cells = [...next.matchAll(/\S+(?: \S+)*/g)].filter((c) => c.index >= colStart && c.index < colEnd);
      win = `${head}\n${cells.map((c) => c[0]).join('  ')}`;
    }
  }
  return win;
}

/**
 * Every private value in `text`, as {kind, value} where value is the comparison key (digits, or the MBI).
 * `text` should already be masked-out (masks replaced by spaces) when scanning redacted output.
 */
export function findPrivateValues(text, again = true) {
  // A blank filler may stand for a space ('987\u280065\u28004321') or for nothing ('98\u31647-65-4321'): scan both.
  const extra = again && HAS_FILLER.test(String(text ?? '')) ? findPrivateValues(String(text).replace(FILLERS, ''), false) : [];
  const folded = foldConfusions(text);
  const raw = normalise(text);
  const found = [];
  const seen = new Set();
  const add = (kind, value) => { const k = `${kind}\u0000${value}`; if (!seen.has(k)) { seen.add(k); found.push({ kind, value }); } };

  // A mask glued to more digits is no mask: 'XXX-XX-987654321'.
  for (const m of raw.matchAll(/X{3}-X{2}-(\d{5,})|X{4}-X{4}-X{4}-(\d{5,})/g)) add(m[1] ? 'ssn' : 'card', m[1] ?? m[2]);
  // A letter from another script inside a long digit token: an evasion, not text.
  for (const m of raw.matchAll(/\S+/g)) {
    if (/[^\x00-\x7F]/.test(m[0]) && /\p{L}/u.test(m[0].replace(/[A-Za-z]/g, '')) && (m[0].match(/\d/g) || []).length >= 5
      && (m[0].match(/\d/g) || []).length / (m[0].match(/[\p{L}\p{N}]/gu) || [1]).length >= 0.8) add('unknown', onlyDigits(m[0]));
  }
  for (const m of folded.matchAll(SSN_SHAPE)) {
    // 'Store 452 12/2026' (a space then a slash) and a column '104\n12\n2026' (a year) are not SSNs
    const core = (x) => x.replace(/\s/g, '');
    // ...but only when it reads as a date: a year at the end and a middle group that can be a month or day.
    const dateLike = /^(?:19|20)\d\d$/.test(m[0].slice(-4)) && Number(m[0].match(/\d+/g)[1]) <= 31;
    if (/^\s+$/.test(m[1]) && core(m[2]) === '/' && dateLike) continue; // 'Store 452 12/2026', never '987 65/4321'
    if (/\n/.test(m[1] + m[2]) && !core(m[1] + m[2]) && dateLike) continue; // never '987\n65\n1987'
    add('ssn', onlyDigits(m[0]));
  }
  for (const m of folded.matchAll(CARD_RUN)) {
    const groups = [...m[0].matchAll(/\d+/g)].map((g) => ({ d: g[0], i: g.index }));
    const sepAfter = (k) => m[0].slice(groups[k].i + groups[k].d.length, groups[k + 1].i);
    // #3566 parity with pii-rules.js: a leading run of 4-digit groups joined by ONE space, longer than 19 digits and
    // starting with 9 (USPS) is a tracking number: no group inside it starts a card ('9400 1000 0000 0000 0000 00').
    let leadGroups = 1;
    if (groups[0].d.length === 4) while (leadGroups < groups.length && groups[leadGroups].d.length === 4 && sepAfter(leadGroups - 1) === ' ') leadGroups += 1;
    const runDigits = groups.reduce((n, x) => n + x.d.length, 0);
    const tracking = groups[0].d.length === 4 && leadGroups * 4 > 19 && /^9[2-5]/.test(groups[0].d) && (runDigits === 20 || runDigits === 22);
    for (let g = 0; g < groups.length; g++) {
      const gl = groups[g].d.length;
      // card-shaped starts: a 4-digit group, one unbroken 13-19 digit group, or (only with plain-space separators,
      // never dashes: order numbers like 112-3456789-1234567 stay out) any group of 4+ digits.
      // odd starts (a 5- to 12-digit group, then ONE space: '41111 11111 111111', '41111111 11111111',
      // '4111111111 111111') only when every group in the span has 4+ digits — phones, UPCs and order numbers followed
      // by short numbers stay out. A 13-15 digit group is a card start on its own ('378282246310005 0126': an Amex and
      // its expiry), never an odd start.
      const oddStart = gl >= 5 && gl <= 12 && g + 1 < groups.length && sepAfter(g) === ' ';
      if (gl !== 4 && (gl < 13 || gl > 19) && !oddStart) continue;
      if (tracking && g < leadGroups && !/^[2-6]/.test(groups[g].d)) continue; // lib#148 r1: a card IIN still starts one
      let d = '';
      let odd = false; // a long or non-space separator between groups: then only 4-4-4-4 / 4-6-5 shapes count
      const seps = new Set();
      for (let h = g; h < groups.length; h++) {
        if (h > g) {
          const sp = sepAfter(h - 1);
          if (!/^[ -]{1,4}$/.test(sp)) odd = true;
          seps.add(sp);
        }
        d += groups[h].d;
        if (d.length > 19) break;
        if (d.length < 13 || !luhn(d)) continue;
        const spanGroups = groups.slice(g, h + 1);
        const lens = spanGroups.map((x) => x.d.length).join(',');
        if (odd && !/^4(,4)+$/.test(lens) && lens !== '4,6,5') continue;
        // dots/slashes/tildes mixed with SPACES read as amounts ('6005.4831 4924.6282'); mixed with dashes they are an
        // OCR-damaged card ('4111-1111-1111.1111') and count.
        if ([...seps].some((x) => /[./~]/.test(x)) && seps.size > 1 && [...seps].some((x) => /^ +$/.test(x))) continue;
        if (oddStart && spanGroups.some((x) => x.d.length < 4)) continue;
        // the wider starts (7-11 digits) only at 16 digits: a 10-digit phone + a 5-digit number (15) passes
        // Luhn one time in ten
        if (oddStart && ![5, 6, 12].includes(gl) && d.length !== 16) continue;
        add('card', d);
      }
    }
  }
  // A check's MICR line has no labels: the transit symbol (or its ASCII stand-in '|:') marks routing + account.
  for (const line of String(text ?? '').split('\n')) {
    if (!/[⑆-⑉]/.test(line) && !/\|:?\s?\d{9}\s?\|/.test(line)) continue;
    for (const m of normalise(line).matchAll(/(?<!\d)\d{6,17}(?!\d)/g)) {
      add(m[0].length === 9 && aba(m[0]) ? 'routing' : 'bank_account', m[0]);
    }
  }
  for (const m of raw.toUpperCase().matchAll(MBI)) add('medical_id', m[0].replace(/[ .-]/g, ''));
  // A value with its label AFTER it: '000123456789 (account)'.
  for (const m of folded.matchAll(/(?<!\d)(\d{6,17})\s*\(\s*(?:account|acct)\b[^)]{0,12}\)/gi)) add('bank_account', m[1]);

  for (const [kind, label] of Object.entries(L)) {
    const spec = VALUE[kind];
    for (const lm of raw.matchAll(label)) { // labels on the unfolded text: 'DOB' is all confusable letters
      const from = lm.index + lm[0].length;
      // alphanumeric kinds read the raw window (letters matter); the rest read the folded one
      const win = labelWindow(ALNUM_KINDS.has(kind) ? raw : folded, from, kind, lm.index);
      const src = DATE_SKIP_KINDS.has(kind) ? blankDates(win, kind === 'bank_account') : win;
      for (const vm of src.matchAll(spec.re)) {
        if (!spec.ok(vm[0], lm[0])) continue;
        // #3566 / lib#148 r1: a toll-free number right after an SSN label is a phone (the rules' ssn exemption); an
        // account label whose window reaches across that SSN label to it ('Your account SSN 1-800-772-1213') agrees.
        // A toll-free value directly after an account label is still an account.
        if (kind === 'bank_account' && TOLL_FREE.test(vm[0].trim()) && SSN_WORD.test(src.slice(0, vm.index))) continue;
        const key = ALNUM_KINDS.has(kind) ? vm[0].toUpperCase().replace(/[- ]/g, '') : onlyDigits(vm[0]);
        if (kind === 'routing' && key.length !== 9) continue;
        if (kind === 'dl_id' && /^\d{1,2}\/\d/.test(vm[0])) continue; // a date after "DL ... DOB"
        if (kind === 'dl_id' && /^lic(?!en)/i.test(lm[0]) && !/[A-Za-z]/.test(vm[0]) && contractorLicence(raw, lm.index)) continue; // 'CA Lic # 1045678'
        if (kind === 'diagnosis' && !/\d/.test(key)) continue;
        add(kind, key || vm[0]);
      }
    }
  }
  for (const v of extra) add(v.kind, v.value);
  return found;
}

// ── D10: person-shaped street lines ─────────────────────────────────────────────────────────────────
const SUFFIXES = ['st', 'street', 'ave', 'avenue', 'rd', 'road', 'blvd', 'boulevard', 'ln', 'lane', 'way', 'dr', 'drive',
  'ct', 'court', 'pl', 'place', 'pkwy', 'parkway', 'hwy', 'highway', 'ter', 'terrace', 'cir', 'circle', 'trl', 'trail',
  'square', 'loop', 'crescent', 'cres', 'pike', 'alley', 'plaza', 'expy', 'fwy', 'cove', 'ridge', 'hts', 'heights'];
// house number (optionally '-12' or '-B'), 1-6 name words, a suffix — not followed by a price ('EGGS 12 CT  4.99').
// A PO box is a mailing address like a street line ('Ship to: PO Box 4471').
const STREETLINE = new RegExp(`(?<![0-9A-Za-z])\\d{1,6}(?:-\\d{1,4}|-?[A-Za-z])?\\s+(?:[A-Za-z0-9.'-]+\\s+){1,6}(?:${SUFFIXES.join('|')})\\b(?!\\s*\\$?\\d+\\.\\d{2})|(?<![0-9A-Za-z])\\d{1,6}\\s+(?:broadway|bowery)\\b|(?<![A-Za-z])(?:p\\.?[ ]?o\\.?[ ]?box|post\\s+office\\s+box)[ ]*#?[ ]*\\d{1,8}(?!\\d)`, 'i');
// #2945 L3e F2: a suffix whose 'l' OCR read as I, 1 or | ('5214 Testing In Apt 10'). Those forms are words elsewhere
// ('Checked In'), so this counts only on or right under a person label, and only where a street line ends. Case-sensitive
// on purpose: a lowercase 'in' is never a misread 'Ln'.
const cs = (w) => w.split('').map((c) => (/l/i.test(c) ? '[I1|]' : /[a-z]/i.test(c) ? `[${c.toUpperCase()}${c.toLowerCase()}]` : c)).join('');
const CONFUSED_STREETLINE = new RegExp(`(?<![0-9A-Za-z])\\d{1,6}(?:-\\d{1,4}|-?[A-Za-z])?\\s+(?:[A-Za-z0-9.'|-]+\\s+){1,6}(?:${SUFFIXES.filter((w) => w.includes('l')).map(cs).join('|')})(?![A-Za-z0-9])(?=\\.?[ \\t]*(?:[,#;]|$)|[ \\t]+[A-Z][A-Za-z.'-]*(?:[ \\t]+[A-Z][A-Za-z.'-]*){0,2}[ \\t]*(?:,|[ \\t][A-Z]{2}[ \\t]+\\d{5})|\\.?[ \\t]+(?:${['apt', 'apartment', 'unit', 'suite', 'ste', 'fl', 'floor', 'rm', 'room', 'bldg', 'n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw', 'north', 'south', 'east', 'west'].map(cs).join('|')})(?![A-Za-z]))`);
// Business evidence: a company word or a seller label. Weak signals ('#123', a URL, 'Phone') are not evidence.
// #2945 L3e r2: OCR-misread 'LLC' / 'Inc' ('LIC', 'L1C', 'lnc') are NOT evidence here: 'Driver Lic.' / 'Driver Lic, CA'
// above a street escaped through them. D10 stays exactly as strict as base b2f1da0 (a misread vendor line holds).
const BUSINESS = /(?<![A-Za-z])(?:llc|l\.l\.c|inc|corp|corporation|co(?!\s+\d{5})|company|ltd|llp|pllc|store|market|mart|hardware|clinic|pharmacy|bank|hospital|cafe|restaurant|shop|supply|center|centre|practice|associates|partners|medical|dental|health|insurance|services|f?ein|sold\s+by|remit\s+to|seller|merchant|return\s+to|pay\s+to)(?![a-z])/i;
// a person label is a label ('Patient:', 'Customer name'), not a word in a title ('Patient Statement')
// #2945 L3e r2: also the address labels the rules (3f) anchor on ('Shipping address:', 'Home address', 'Mailing address')
const PERSON = /(?<![a-z])(?:ship(?:ped|ping)?\s*to|bill(?:ed|ing)?\s*to|deliver(?:ed|y)?\s+to|sold\s+to|mail\s+to|attn|(?:patient|customer|recipient|member)\s*(?:name|address)?\s*:|name\s*:|(?:shipping|billing|home|mailing|residential|residence|insured'?s?)\s+address)/i;
const PERSON_NAME = /^[A-Z][a-z'-]+(?:\s+[A-Z]\.?)?(?:\s+[A-Z][a-z'-]+){0,2}$/;

/**
 * Is there a person-shaped street line in the text? Lines split on line and page breaks; each line on column gaps
 * (2+ spaces). A street segment is the business's own (not a residual) only when what sits directly before it — the
 * previous segment on its line, else the whole previous line — shows business evidence, and no person label is near.
 * The street segment's own words never count ('42 Market St'). Under the top line, a top line that is not a person's
 * name ('TARGET', 'EXAMPLE CO') counts as the business header.
 */
export function hasPersonStreetLine(text) {
  const t = normalise(text).replace(ANY_MASK, ' ');
  const lines = t.split(/\n|\f/).map((l) => l.trim()).filter(Boolean);
  for (let li = 0; li < lines.length; li++) {
    const segs = lines[li].split(/ {2,}/).map((x) => x.trim()).filter(Boolean);
    for (let si = 0; si < segs.length; si++) {
      const near = [...lines.slice(Math.max(0, li - 2), li), ...segs.slice(0, si)];
      const person = near.some((l) => PERSON.test(l)) || PERSON.test(segs[si]);
      if (!STREETLINE.test(segs[si]) && !STREETLINE.test(foldConfusions(segs[si]))) {
        if (person && CONFUSED_STREETLINE.test(segs[si])) return true;
        continue;
      }
      if (person) return true;
      const prev = si > 0 ? segs[si - 1] : li > 0 ? lines[li - 1] : '';
      if (BUSINESS.test(prev)) continue;
      // Header zone (the first three lines, first column only): business evidence above — store numbers, phones and URLs
      // count here — and no name-like line or column anywhere above it in the zone (#2945 L3e r2: 'Taylor Example' /
      // 'Tel ...' / street is a person's header). A top line with no evidence is a name.
      if (li <= 2 && si === 0 && headerEvidence(lines.slice(0, li))) continue;
      return true;
    }
  }
  return false;
}
const WEAK_BUSINESS = /#\s?\d+|www\.|\.com\b|(?<![a-z])(?:tel|phone|fax)(?![a-z])/i;
const NAME_LIKE = /^(?:(?:mr|mrs|ms|dr)\.?\s+)?[A-Za-z][A-Za-z.'-]*(?:\s+(?:&\s+)?[A-Za-z][A-Za-z.'-]*){1,3}$/i;
const COMMA_NAME = /^[A-Za-z][A-Za-z'-]+,\s*[A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*)?$/; // 'Example, Taylor'
const nameLike = (x) => NAME_LIKE.test(x) || PERSON_NAME.test(x) || COMMA_NAME.test(x);
/**
 * Lines above a header-zone street. BOTH must hold (lib#143 T2 r3: at least as strict as base b2f1da0):
 *  - base: walking up whole lines, a business line comes before any name-like line ('TAYLOR  EXAMPLE' is a name);
 *  - r2: no column of any line without evidence is name-like.
 */
function headerEvidence(above) {
  return baseHeaderEvidence(above) && !nameColumnAbove(above);
}
function baseHeaderEvidence(above) {
  for (let k = above.length - 1; k >= 0; k--) {
    const l = above[k];
    if (BUSINESS.test(l) || WEAK_BUSINESS.test(l)) return true;
    if (nameLike(l)) return false;
  }
  return false;
}
function nameColumnAbove(above) {
  for (const l of above) {
    for (const seg of l.split(/ {2,}|\t/).map((x) => x.trim()).filter(Boolean)) {
      if (BUSINESS.test(seg) || WEAK_BUSINESS.test(seg)) continue;
      if (nameLike(seg)) return true;
    }
  }
  return false;
}

// ── default tesseract (re-reads the ORIGINAL bytes, locally, network denied) ────────────────────────
const DENY_NET = '(version 1)(allow default)(deny network*)';
function run(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const child = execFileCb(cmd, args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: opts.timeout ?? 120_000 },
      (err, stdout) => (err ? reject(new Error('local OCR failed')) : resolve(stdout)));
    if (opts.input) { child.stdin.end(opts.input); }
  });
}
/** tesseract via sandbox-exec. PDFs are rendered page by page with pdftoppm into a 0700 temp dir first. */
export async function tesseractRead(buffer, { kind = 'image', bin = 'tesseract', pdftoppm = 'pdftoppm', timeout } = {}) {
  if (kind !== 'pdf') {
    return (await run('sandbox-exec', ['-p', DENY_NET, bin, 'stdin', 'stdout', '--psm', '6'], { input: buffer, timeout })).toString('utf8');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-verify-'));
  fs.chmodSync(dir, 0o700);
  try {
    const pdfPath = path.join(dir, 'in.pdf');
    fs.writeFileSync(pdfPath, buffer, { mode: 0o600 });
    await run('sandbox-exec', ['-p', DENY_NET, pdftoppm, '-r', '300', '-png', pdfPath, path.join(dir, 'p')], { timeout });
    const pages = fs.readdirSync(dir).filter((f) => f.endsWith('.png')).sort();
    if (!pages.length) throw new Error('no pages rendered');
    const texts = [];
    for (const p of pages) {
      texts.push((await run('sandbox-exec', ['-p', DENY_NET, bin, path.join(dir, p), 'stdout', '--psm', '6'], { timeout })).toString('utf8'));
    }
    return texts.join('\f');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * @param {{buffer:Buffer, redactedText:string, kind?:'pdf'|'image', docClass?:string, streetLineCheck?:boolean,
 *   deps?:{tesseract?:(buf:Buffer, o:{kind:string})=>Promise<string>}}} a
 * @returns {Promise<{ok:boolean, residual:{kind:string, surface:string}[]}>}
 */
export async function verifyLocal(args = {}) {
  try {
    return await verifyInner(args);
  } catch {
    return { ok: false, residual: [{ kind: 'unknown', surface: 'verifier_unavailable' }] };
  }
}

/** Steps 1-2 of the verifier (the redacted text alone: private values left in it, and D10 street lines). */
function checkRedactedText(text, streetLineCheck, push) {
  const unmasked = text.replace(ANY_MASK, (m) => ' '.repeat(m.length));
  // 1. anything private left in the redacted text itself
  for (const v of findPrivateValues(unmasked)) push(v.kind, 'redacted_text');
  // the first five SSN digits left visible beside an SSN mask make the whole number
  const nt = normalise(text);
  if (/(?<!\d)\d{3}[ ._-]\d{2}[ ._-]{0,3}X{3}-X{2}-\d{4}/.test(nt)
      || /(?:ssn|social\s+security|ss\s*#)[^\n]{0,12}(?<!\d)\d{5}[ ._-]{0,3}X{3}-X{2}-\d{4}/i.test(nt)) push('ssn', 'redacted_text');
  // 2. D10: a person's street line in cloud-bound text
  if (streetLineCheck && hasPersonStreetLine(text)) push('address', 'street_line');
  return unmasked;
}

/**
 * The text-only half of verifyLocal (#2945 L4b.2): the checks that need no original to re-read. The cloud-text call
 * (ocr.js extractFromRedactedText) runs it as a last check before anything is sent. Sync; never throws; fails closed.
 * @returns {{ok:boolean, residual:{kind:string, surface:string}[]}}
 */
export function verifyRedactedText(redactedText, { streetLineCheck = true } = {}) {
  const residual = [];
  const push = (k, surface) => { if (!residual.some((r) => r.kind === k && r.surface === surface)) residual.push({ kind: k, surface }); };
  try {
    checkRedactedText(String(redactedText ?? ''), streetLineCheck, push);
  } catch {
    push('unknown', 'verifier_unavailable');
  }
  return { ok: residual.length === 0, residual };
}

async function verifyInner({ buffer, redactedText, kind = 'pdf', streetLineCheck = true, deps = {} }) {
  const residual = [];
  const push = (k, surface) => { if (!residual.some((r) => r.kind === k && r.surface === surface)) residual.push({ kind: k, surface }); };
  const text = String(redactedText ?? '');
  const unmasked = checkRedactedText(text, streetLineCheck, push);

  // 3. cross-OCR: tesseract re-reads the original; each value it finds must be gone AND masked. An empty re-read
  //    (no pages, blank output) proves nothing: fail closed.
  let original;
  try {
    const read = deps.tesseract ?? ((b, o) => tesseractRead(b, o));
    original = await read(buffer, { kind });
    if (typeof original !== 'string' || !original.replace(/\s/g, '').length) throw new Error('no text');
  } catch {
    push('unknown', 'verifier_unavailable');
    return { ok: false, residual };
  }
  // Compare per digit RUN, never against all digits joined: a joined string matches short values by coincidence.
  const redactedRuns = [...foldConfusions(unmasked).matchAll(/\d(?:[ ,./-]{0,2}\d)*/g)].map((m) => onlyDigits(m[0]));
  // Every substring of each redacted digit run, for the value lengths we will look up (runs up to 64 digits; longer
  // runs are searched directly) — linear in the text, not values x text.
  const values = findPrivateValues(original);
  const lens = new Set(values.filter((v) => /^\d+$/.test(v.value)).map((v) => v.value.length));
  const subs = new Set();
  const longRuns = [];
  for (const r of redactedRuns) {
    if (r.length > 64) { longRuns.push(r); continue; }
    for (const L of lens) for (let i = 0; i + L <= r.length; i++) subs.add(r.slice(i, i + L));
  }
  const redactedAlnum = normalise(unmasked).toUpperCase().replace(/[^0-9A-Z]/g, '');
  const byKind = {};
  for (const v of values) (byKind[v.kind] ??= []).push(v);
  for (const [k, vs] of Object.entries(byKind)) {
    for (const v of vs) {
      const hit = /^\d+$/.test(v.value) ? (subs.has(v.value) || longRuns.some((r) => r.includes(v.value))) : redactedAlnum.includes(v.value);
      if (v.value.length >= 4 && hit) push(k, 'cross_ocr');
    }
    const maskRe = MASK_TOKENS[k];
    const masks = maskRe ? [...text.matchAll(maskRe)] : [];
    if (k === 'ssn' || k === 'card') {
      // each value needs a mask of its kind showing the same last 4
      for (const v of vs) if (!masks.some((m) => m[1] === v.value.slice(-4))) push(k, 'cross_ocr');
    } else if (masks.length < vs.length) {
      push(k, 'cross_ocr'); // every value needs its own mask
    }
  }
  // An SSN/TIN label the re-read sees, with no SSN mask anywhere in the redacted text and no value found:
  if (/(?<![A-Za-z])(?:ssn|social\s+security)(?![a-z])/i.test(original) && !byKind.ssn
      && /\d{4}/.test(original.slice(original.search(/ssn|social\s+security/i))) && !HAS_SSN_MASK.test(text)) {
    push('ssn', 'cross_ocr');
  }
  return { ok: residual.length === 0, residual };
}
