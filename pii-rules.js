/**
 * pii-rules.js — the deterministic RULES layer of PII redaction (#2945 L3a; 10-15 P0 contract + #2945 R3/R4).
 *
 * Pure functions, no I/O, no network, no model. Re-exported by pii-redact.js (detectPii / maskText /
 * sanitizeFilename), which is the public surface the tests and producers import.
 *
 * How it works:
 *  1. FOLD the text into a matching view: NFKC, every Unicode decimal digit -> ASCII, every dash-like character
 *     (incl. the middle dot base-14 fonts emit for an en dash) -> '-', NBSP-like spaces -> ' ', zero-width
 *     characters and soft hyphens dropped. Each folded character remembers which ORIGINAL character it came
 *     from, so every finding is reported (and masked) at its original offsets.
 *  2. Run the detectors in PRIORITY order over the folded view. A detector never claims a range that overlaps
 *     one a higher-priority detector already claimed (so "Patient account no." is a medical id, not a bank
 *     account, and an SSN found by its label is not found again by its format).
 *  3. maskText replaces each claimed ORIGINAL range with its mask, right to left.
 *
 * Masks (contract D11): ssn/itin XXX-XX-<last4>; card XXXX-XXXX-XXXX-<last4>; [REDACTED-BANK]; [REDACTED-ROUTING];
 * [REDACTED-DOB]; [REDACTED-PIN]; [REDACTED-AGI]; [REDACTED-ID]; [REDACTED-PASSPORT]; [REDACTED-ADDRESS];
 * [REDACTED-MEDICAL-ID]; [REDACTED-DX].
 *
 * Kept on purpose (negative controls in tests/pii-redact/detect + tests/pii-local/keep-list): merchant, dates,
 * amounts, last 4 of a card/account, invoice/order/receipt/confirmation/store numbers, phones, EIN (any NN-NNNNNNN),
 * NPI, business addresses (no person label), names, this year's AGI, tracking numbers.
 *
 * Findings never carry the matched value: {kind, start, end, length, mask} only.
 */

export const PII_KINDS = Object.freeze([
  'ssn', 'itin', 'bank_account', 'routing', 'dob', 'efile_pin', 'agi', 'dl_id',
  'card', 'passport', 'address', 'medical_id', 'diagnosis',
]);
/** Roll-up keys for events and reports (#2945 D11): ssn (ssn+itin), bank (account+routing), card, dob,
 * pin (efile_pin+agi), id (dl_id), passport, address, medical (medical_id+diagnosis). */
export const COUNT_KEYS = Object.freeze(['ssn', 'bank', 'card', 'dob', 'pin', 'id', 'passport', 'address', 'medical']);
export const COUNT_KEY_OF = Object.freeze({
  ssn: 'ssn', itin: 'ssn', bank_account: 'bank', routing: 'bank', card: 'card', dob: 'dob', efile_pin: 'pin', agi: 'pin',
  dl_id: 'id', passport: 'passport', address: 'address', medical_id: 'medical', diagnosis: 'medical',
});
/** Default distance (characters, folded view) between the end of a label and the start of its value. */
export const DEFAULT_LABEL_WINDOW = 60;

const FIXED_MASK = Object.freeze({
  bank_account: '[REDACTED-BANK]', routing: '[REDACTED-ROUTING]', dob: '[REDACTED-DOB]', efile_pin: '[REDACTED-PIN]',
  agi: '[REDACTED-AGI]', dl_id: '[REDACTED-ID]', passport: '[REDACTED-PASSPORT]', address: '[REDACTED-ADDRESS]',
  medical_id: '[REDACTED-MEDICAL-ID]', diagnosis: '[REDACTED-DX]',
});

// ── 1. folding ──────────────────────────────────────────────────────────────────────────────────────
const DASHES = new Set([0x2d, 0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212, 0xfe58, 0xfe63, 0xff0d, 0x00b7]);
const DROP = /[­​-‏⁠﻿]/;
const SPACEY = /[  -   　]/;

function digitValue(ch) {
  const cp = ch.codePointAt(0);
  for (let z = cp; z > cp - 10; z--) if (!/\p{Nd}/u.test(String.fromCodePoint(z - 1))) return String(cp - z);
  return ch;
}

/**
 * @param {string} text
 * @returns {{s:string, from:number[], to:number[]}} folded string; from[i]/to[i] = original [start,end) of folded char i
 */
export function foldText(text) {
  let s = '';
  const from = [];
  const to = [];
  let i = 0;
  for (const ch of String(text)) {
    const start = i;
    i += ch.length;
    const cp = ch.codePointAt(0);
    let out;
    if (DROP.test(ch)) out = '';
    else if (DASHES.has(cp)) out = '-';
    else if (SPACEY.test(ch)) out = ' ';
    else if (/\p{Nd}/u.test(ch)) out = digitValue(ch);
    else {
      out = ch.normalize('NFKC');
      if (out.length === 1 && DASHES.has(out.codePointAt(0))) out = '-';
      else out = out.replace(/\p{Nd}/gu, digitValue);
    }
    for (const c of out) { s += c; from.push(start); to.push(i); }
  }
  return { s, from, to };
}

// ── 2. value patterns + checksums ───────────────────────────────────────────────────────────────────
export function luhnValid(digits) {
  const d = String(digits).replace(/\D/g, '');
  if (d.length < 2) return false;
  let sum = 0;
  for (let k = 0; k < d.length; k++) {
    let n = Number(d[d.length - 1 - k]);
    if (k % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}
export function abaValid(n) {
  const d = String(n).split('').map(Number);
  if (d.length !== 9 || d.some(Number.isNaN)) return false;
  return (3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8])) % 10 === 0;
}
const isItin = (d) => {
  if (d[0] !== '9') return false;
  const mid = Number(d.slice(3, 5));
  return (mid >= 70 && mid <= 88) || (mid >= 90 && mid <= 92) || (mid >= 94 && mid <= 99);
};

// A run of digits joined by single spaces, or by a dash that may wrap to the next line. Never by a bare newline:
// that would glue the next line's numbers onto a value.
const DIGIT_TOKEN = /(?<![0-9A-Za-z])\d(?:(?:[ \t]{0,2}-[ \t]{0,2}(?:\n[ \t]*)?|[ \t]{1,2})?\d)*(?![0-9])/y;
const EIN_SHAPE = /^\d{2}-\d{7}$/;
const MBI_A = 'ACDEFGHJKMNPQRTUVWXY';
const MBI_RE = new RegExp(
  `(?<![0-9A-Za-z])[1-9][${MBI_A}][0-9${MBI_A}][0-9]-?[${MBI_A}][0-9${MBI_A}][0-9]-?[${MBI_A}][${MBI_A}][0-9][0-9](?![0-9A-Za-z])`, 'g',
);
const STREET_SUFFIX = 'St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Ln|Lane|Way|Dr|Drive|Ct|Court|Pl|Place|Pkwy|Parkway|Hwy|Highway|Ter|Terrace|Cir|Circle|Sq|Square|Trl|Trail|Loop|Row|Run|Pike';
const UNIT = String.raw`(?:,?[ \t]+(?:Apt|Apartment|Unit|Suite|Ste|Fl|Floor|Rm|Room|Bldg)\.?[ \t]*#?[ \t]*[A-Za-z0-9-]+|[ \t]*#[ \t]*[A-Za-z0-9-]+)?`;
export const STREET_RE_SOURCE = String.raw`(?<![0-9A-Za-z])\d{1,6}[A-Za-z]?[ \t]+(?:[A-Za-z0-9.'-]+[ \t]+){0,4}?(?:${STREET_SUFFIX})\b\.?${UNIT}`;
const STREET_RE = new RegExp(STREET_RE_SOURCE, 'g');

const SEP = String.raw`[ \t]*(?:[:#.]|No\.?|number|num\.?)?[ \t]*(?:[:#.][ \t]*)?`;

/**
 * Label-anchored detector specs, in priority order. `label` is matched on the folded text (case-insensitive);
 * the value is the FIRST match of `value` starting within `window` chars after the label (the first one only:
 * looking further is how values bleed into neighbouring fields). `accept(valueText)` returns a kind or null.
 */
const LABELLED = [
  {
    name: 'medical_id',
    label: /(?<![A-Za-z])(?:member[ \t]*(?:id|#|no\.?|number)|subscriber[ \t]*(?:id|#|no\.?|number)|group[ \t]*(?:no\.?|number|#|id)|claim[ \t]*(?:no\.?|number|#|id)|mrn|medical[ \t]+record[ \t]*(?:no\.?|number|#)?|patient[ \t]+account[ \t]*(?:no\.?|number|#)?|rx[ \t]*(?:#|no\.?|number)|prescription[ \t]*(?:#|no\.?|number)|(?:medicare[ \t]+)?mbi)(?![a-z])/gi,
    value: /(?<![0-9A-Za-z])[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?![0-9A-Za-z])/y,
    accept: (v) => ((v.match(/\d/g) ?? []).length >= 3 && v.length >= 4 && v.length <= 24 ? 'medical_id' : null),
  },
  {
    name: 'ssn',
    label: /(?<![A-Za-z])(?:social[ \t]+security[ \t]+(?:number|no\.?|#)|ssn[ \t]*\/[ \t]*itin|ssn|itin|tin|taxpayer[ \t]+id(?:entification)?[ \t]+(?:number|no\.?))(?![a-z])/gi,
    value: DIGIT_TOKEN,
    accept: (v) => {
      if (EIN_SHAPE.test(v.replace(/[ \t\n]/g, ''))) return null; // a payer's EIN after a TIN label stays visible
      const d = v.replace(/\D/g, '');
      if (d.length < 9) return null; // "SSN ending in 6789", already-masked forms
      return d.length === 9 && isItin(d) ? 'itin' : 'ssn';
    },
  },
  {
    name: 'passport',
    label: /(?<![A-Za-z])passport(?:[ \t]*(?:no\.?|number|#))?(?![a-z])/gi,
    value: /(?<![0-9A-Za-z])[A-Za-z0-9]{6,12}(?![0-9A-Za-z])/y,
    accept: (v) => ((v.match(/\d/g) ?? []).length >= 5 ? 'passport' : null),
  },
  {
    name: 'dl_id',
    label: /(?<![A-Za-z])(?:driver'?s?[ \t]+licen[cs]e(?:[ \t]*(?:no\.?|number|#))?|dl[ \t]*#?|state[ \t]+id(?:[ \t]*(?:no\.?|number|#))?|id[ \t]+card[ \t]*(?:no\.?|number|#))(?![a-z])/gi,
    value: /(?<![0-9A-Za-z])[A-Za-z]{0,2}\d[0-9A-Za-z-]{3,16}(?![0-9A-Za-z])/y,
    accept: (v) => ((v.match(/\d/g) ?? []).length >= 5 ? 'dl_id' : null),
  },
  {
    name: 'dob',
    label: /(?<![A-Za-z])(?:date[ \t]+of[ \t]+birth|birth[ \t]*date|dob|d\.o\.b\.|born)(?![a-z])/gi,
    value: /(?<![0-9])(?:\d{1,2}[\/.-]\d{1,2}[\/.-](?:\d{4}|\d{2})|\d{4}-\d{1,2}-\d{1,2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?[ \t]+\d{1,2},?[ \t]+\d{4}|\d{1,2}[ \t]+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?[ \t]+\d{4})(?![0-9])/iy,
    accept: () => 'dob',
  },
  {
    name: 'efile_pin',
    label: /(?<![A-Za-z])(?:self[ \t-]*select[ \t]+pin|practitioner[ \t]+pin|taxpayer[ \t]+pin|ip[ \t]+pin|identity[ \t]+protection[ \t]+pin|e-?file[ \t]+pin|pin)(?![a-z])/gi,
    value: /(?<![0-9])\d{5,6}(?![0-9])/y,
    accept: () => 'efile_pin',
  },
  {
    name: 'agi',
    label: /(?<![A-Za-z])(?:prior[ \t-]*year(?:'s)?|py|last[ \t-]*year(?:'s)?)[ \t]+(?:agi|adjusted[ \t]+gross[ \t]+income)(?![a-z])/gi,
    value: /(?<![0-9])\$?[ \t]*\d{1,3}(?:[, ]\d{3})+(?:\.\d{2})?(?![0-9])|(?<![0-9])\$?[ \t]*\d+(?:\.\d{2})?(?![0-9])/y,
    accept: () => 'agi',
  },
  {
    name: 'routing',
    label: /(?<![A-Za-z])(?:routing(?:[ \t]*(?:transit)?[ \t]*(?:no\.?|number|#))?|rtn|aba(?:[ \t]*(?:no\.?|number|#))?)(?![a-z])/gi,
    value: DIGIT_TOKEN,
    accept: (v) => {
      const d = v.replace(/\D/g, '');
      if (d.length !== 9) return null;
      return abaValid(d) ? 'routing' : 'bank_account'; // a labelled 9-digit routing that fails the checksum is still private
    },
  },
  {
    name: 'bank_account',
    label: /(?<![A-Za-z])(?:account|acct\.?|a\/c|dan)(?![a-z])(?![ \t]*(?:ending|ends|last))(?:[ \t]*(?:no\.?|number|#|num\.?))?/gi,
    value: DIGIT_TOKEN,
    accept: (v) => {
      const d = v.replace(/\D/g, '');
      return d.length >= 6 && d.length <= 17 ? 'bank_account' : null;
    },
  },
  {
    name: 'diagnosis',
    label: /(?<![A-Za-z])(?:icd[ \t-]*10(?:[ \t-]*cm)?(?:[ \t]*code)?|diagnosis(?:[ \t]+code)?|dx(?:[ \t]+code)?)(?![a-z])/gi,
    value: /(?<![0-9A-Za-z])[A-TV-Z]\d[0-9AB](?:\.[0-9A-Z]{1,4})?(?![0-9A-Za-z])/y,
    accept: () => 'diagnosis',
  },
  {
    name: 'cpt',
    label: /(?<![A-Za-z])(?:cpt|hcpcs|procedure[ \t]+code)(?:[ \t]*code)?(?![a-z])/gi,
    value: /(?<![0-9A-Za-z])(?:\d{4}[0-9FTU]|[A-V]\d{4})(?![0-9A-Za-z])/y,
    accept: () => 'diagnosis',
  },
];

// Address labels: a PERSON's street line follows (same line after a name, or on the next line).
const ADDRESS_LABEL = /(?<![A-Za-z])(?:ship(?:ping)?[ \t]*to|bill(?:ing)?[ \t]*to|sold[ \t]*to|deliver(?:ed|y)?[ \t]*to|(?:patient|home|mailing|billing|shipping|residential|residence|member|customer|street|insured'?s?)[ \t]+address)(?![a-z])[ \t]*:?/gi;

// ── 3. detection ────────────────────────────────────────────────────────────────────────────────────
function overlaps(claimed, a, b) {
  for (const [x, y] of claimed) if (a < y && x < b) return true;
  return false;
}

// Between a label and its value only punctuation, whitespace and filler words may appear ("No.", "number", "is").
// Anything else (a word, another label) ends the search: looking further is how values bleed between fields.
const FILLER = /^(?:[\s:#.|$\-]|no\.?(?![a-z])|number(?![a-z])|num\.?(?![a-z])|is(?![a-z]))/i;

/** The value starting within `window` folded chars after p, or null. */
function valueAfter(s, p, window, valueRe) {
  let k = p;
  while (k <= p + window && k < s.length) {
    valueRe.lastIndex = k;
    const m = valueRe.exec(s);
    if (m) return { start: k, end: k + m[0].length, text: m[0] };
    const f = FILLER.exec(s.slice(k, k + 8));
    if (!f) return null;
    k += f[0].length;
  }
  return null;
}

function trimRange(s, a, b) {
  while (a < b && /\s/.test(s[a])) a++;
  while (b > a && /\s/.test(s[b - 1])) b--;
  return [a, b];
}

/**
 * Pure detector. Finds private values in plain text.
 * @param {string} text
 * @param {{labelWindow?:number}} [opts]
 * @returns {{kind:string,start:number,end:number,length:number,mask:string}[]} sorted by start, ORIGINAL offsets
 */
export function detectPii(text, opts = {}) {
  const src = String(text ?? '');
  const window = Number.isFinite(opts.labelWindow) ? opts.labelWindow : DEFAULT_LABEL_WINDOW;
  const { s, from, to } = foldText(src);
  const claimed = [];
  const out = [];
  const claim = (kind, a, b) => {
    [a, b] = trimRange(s, a, b);
    if (b <= a || overlaps(claimed, a, b)) return false;
    claimed.push([a, b]);
    out.push({ kind, a, b });
    return true;
  };

  // 3a. MBI by format alone (CMS format is distinctive; letters S L O I B Z never appear).
  for (const m of s.matchAll(MBI_RE)) claim('medical_id', m.index, m.index + m[0].length);

  // 3b. Medical ids by label (before cards: a 13-19 digit claim number can pass Luhn by chance).
  const runLabelled = (spec) => {
    for (const lm of s.matchAll(spec.label)) {
      const v = valueAfter(s, lm.index + lm[0].length, window, spec.value);
      if (!v) continue;
      const kind = spec.accept(v.text);
      if (kind) claim(kind, v.start, v.end);
    }
  };
  runLabelled(LABELLED[0]);

  // 3c. Cards by format + Luhn (no label needed): 4-4-4-1..7 groups, Amex 4-6-5, or a plain 13-19 digit run.
  const CARD = /(?<![0-9A-Za-z])(?:\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}|\d{4}([ -])\d{6}\2\d{5}|\d{13,19})(?![0-9A-Za-z]|[ -]\d)/g;
  for (const m of s.matchAll(CARD)) {
    const d = m[0].replace(/\D/g, '');
    if (d.length >= 13 && d.length <= 19 && luhnValid(d)) claim('card', m.index, m.index + m[0].length);
  }

  // 3d. The other label-anchored kinds, in priority order.
  for (const spec of LABELLED.slice(1)) runLabelled(spec);

  // 3e. Formatted SSN/ITIN without a label: 3-2-4 joined by dashes (a dash may wrap to the next line).
  const SSN_FMT = /(?<![0-9A-Za-z-])\d{3}[ \t]*-[ \t]*(?:\n[ \t]*)?\d{2}[ \t]*-[ \t]*(?:\n[ \t]*)?\d{4}(?![0-9]|-\d)/g;
  for (const m of s.matchAll(SSN_FMT)) {
    const d = m[0].replace(/\D/g, '');
    claim(isItin(d) ? 'itin' : 'ssn', m.index, m.index + m[0].length);
  }

  // 3f. A person's street line after an address label: rest of the label line, or the next line.
  for (const lm of s.matchAll(ADDRESS_LABEL)) {
    const p = lm.index + lm[0].length;
    const nl1 = s.indexOf('\n', p);
    const nl2 = nl1 < 0 ? -1 : s.indexOf('\n', nl1 + 1);
    const end = nl1 < 0 ? s.length : (nl2 < 0 ? s.length : nl2);
    STREET_RE.lastIndex = p;
    const m = STREET_RE.exec(s);
    if (m && m.index < end) claim('address', m.index, Math.min(m.index + m[0].length, end));
  }

  return out
    .sort((x, y) => x.a - y.a)
    .map(({ kind, a, b }) => {
      const start = from[a];
      const end = to[b - 1];
      return { kind, start, end, length: end - start, mask: maskFor(kind, s.slice(a, b)) };
    });
}

function maskFor(kind, foldedValue) {
  const d = foldedValue.replace(/\D/g, '');
  if (kind === 'ssn' || kind === 'itin') return `XXX-XX-${d.slice(-4)}`;
  if (kind === 'card') return `XXXX-XXXX-XXXX-${d.slice(-4)}`;
  return FIXED_MASK[kind];
}

export function emptyCounts() {
  return Object.fromEntries(COUNT_KEYS.map((k) => [k, 0]));
}

/**
 * Pure masker. Idempotent: maskText(maskText(x).text).findings is empty.
 * @returns {{text:string, findings:object[], counts:Record<string,number>}}
 */
export function maskText(text, opts) {
  const src = String(text ?? '');
  const findings = detectPii(src, opts);
  let out = src;
  for (const f of [...findings].sort((a, b) => b.start - a.start)) out = out.slice(0, f.start) + f.mask + out.slice(f.end);
  const counts = emptyCounts();
  for (const f of findings) counts[COUNT_KEY_OF[f.kind]] += 1;
  return { text: out, findings, counts };
}

/**
 * Make a file or archive-member NAME safe to show/store: every PII pattern maskText would mask is masked; path
 * separators, '..' and control characters are neutralised; the extension is kept. Pure.
 */
export function sanitizeFilename(name) {
  let n = String(name ?? '');
  // An unseparated value glued to its label ("SSN123456789") has no boundary for the label window: split it first.
  n = n.replace(/(?<![A-Za-z])(SSN|ITIN|TIN)(?=[\d０-９])/gi, '$1 ');
  n = maskText(n).text;
  n = n.replace(/[\u0000-\u001f\u007f\/\\]/g, '_').replace(/\.{2,}/g, '.');
  return n.length ? n : '_';
}
