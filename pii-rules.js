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

import { ssnSweepEdits } from './pii-ssn-sweep.js';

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
const DASHES = new Set([0x2d, 0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212, 0xfe58, 0xfe63, 0xff0d, 0x00b7, 0x2043, 0x30fc, 0x02d7, 0x2027]);
const APOSTROPHES = /[\u2018\u2019\u02bc\u2032\uff07]/;
// Dropped: soft hyphen, zero-width chars, bidi controls, CGJ, Mongolian vowel separator, Arabic letter mark, and CR
// (CR is handled in foldText: dropped before LF, otherwise a line break).
const DROP = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u034f\u180e\u061c]/;
const SPACEY = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/;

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
  const src = String(text);
  for (const ch of src) {
    const start = i;
    i += ch.length;
    const cp = ch.codePointAt(0);
    let out;
    if (ch === '\r') out = src[i] === '\n' ? '' : '\n';
    else if (DROP.test(ch)) out = '';
    else if (DASHES.has(cp)) out = '-';
    else if (APOSTROPHES.test(ch)) out = "'";
    else if (SPACEY.test(ch)) out = ' ';
    else if (/\p{Nd}/u.test(ch)) { const n = ch.normalize('NFKC'); out = /^[0-9]$/.test(n) ? n : digitValue(ch); } // NFKC first: math digits
    else {
      out = ch.normalize('NFKC');
      if (out.length === 1 && DASHES.has(out.codePointAt(0))) out = '-';
      else out = out.replace(/\p{Nd}/gu, digitValue);
    }
    // One map entry per UTF-16 unit of the folded output (an astral char is 2 units): indices into s stay aligned.
    for (let j = 0; j < out.length; j++) { s += out[j]; from.push(start); to.push(i); }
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
const DIGIT_TOKEN = /(?<![0-9A-Za-z])\d(?:(?:[ \t]{0,3}-[ \t]{0,3}(?:\n[ \t]*)?|[ \t]{1,3})?\d)*(?![0-9])/y;
const EIN_SHAPE = /^\d{2}-\d{7}$/;
// #3738: a labelled SSN's leading 9 digits right before a dash, and one dash-glued 9-digit link after it (a link may
// mix its separators: '-987-65 4321'; a lead may too: '123-45 6789', '123  45  6789', T2 r1).
const SSN_GLUED_LEAD = /^(?:\d{3}(?:[ \t]{0,3}-[ \t]{0,3}|[ \t]{1,3})\d{2}(?:[ \t]{0,3}-[ \t]{0,3}|[ \t]{1,3})\d{4}|\d{9})(?=[ \t]{0,3}-[ \t]{0,3}(?:\n[ \t]*)?\d)/;
const SSN_GLUED_LINK = /[ \t]{0,3}-[ \t]{0,3}(?:\n[ \t]*)?(\d{3}(?:[ \t]{0,3}-[ \t]{0,3}|[ \t]{1,3})\d{2}(?:[ \t]{0,3}-[ \t]{0,3}|[ \t]{1,3})\d{4}|\d{9})(?![0-9])/y;
const SSN_DASHED_AT = /(?!000)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![0-9])/y; // #3739 T2 r1: a valid dashed 3-2-4 right here (r2: valid)
const SSN_LINK_AFTER_DASH = /[ \t]{0,3}(?:\n[ \t]*)?(\d{3}(?:[ \t]{0,3}-[ \t]{0,3}|[ \t]{1,3})\d{2}(?:[ \t]{0,3}-[ \t]{0,3}|[ \t]{1,3})\d{4}|\d{9})(?![0-9])/y; // the joiner already claimed
const MBI_A = 'ACDEFGHJKMNPQRTUVWXY';
const MBI_RE = new RegExp(
  `(?<![0-9A-Za-z])[1-9][${MBI_A}][0-9${MBI_A}][0-9][ -]?[${MBI_A}][0-9${MBI_A}][0-9][ -]?[${MBI_A}][${MBI_A}][0-9][0-9](?![0-9A-Za-z])`, 'gi', // any case, dash or space
);
// Suffixes that are clearly street words match in any case ('123 main street', '123 elm ave'); suffixes that are also
// everyday words ('2 items are on the way', 'a 5 mile run') match only in Title or UPPER case.
const ci = (w) => w.split('').map((c) => (/[a-z]/i.test(c) ? `[${c.toUpperCase()}${c.toLowerCase()}]` : c)).join('');
const CLEAR_SUFFIX = 'St|Street|Ave|Avenue|Av|Rd|Road|Blvd|Boulevard|Ln|Lane|Dr|Drive|Ct|Pkwy|Parkway|Hwy|Highway|Ter|Cir|Sq|Trl|Pl'.split('|');
const WORD_SUFFIX = 'Way|Court|Place|Terrace|Circle|Square|Trail|Loop|Row|Run|Pike'.split('|');
const STREET_SUFFIX = [...CLEAR_SUFFIX.map(ci), ...WORD_SUFFIX, ...WORD_SUFFIX.map((w) => w.toUpperCase())].join('|');
const UNIT = String.raw`(?:,?[ \t]+(?:${['Apt', 'Apartment', 'Unit', 'Suite', 'Ste', 'Fl', 'Floor', 'Rm', 'Room', 'Bldg'].map(ci).join('|')})\.?[ \t]*#?[ \t]*[A-Za-z0-9-]+|[ \t]*#[ \t]*[A-Za-z0-9-]+)?`;
const DIRECTIONAL = String.raw`(?:[ \t]+(?:N|S|E|W|NE|NW|SE|SW|North|South|East|West)\b\.?)?`;
// Greedy word chain (up to 6 words) so '1600 St Charles Ave' takes the LAST suffix; house numbers may be '45-12'.
export const STREET_RE_SOURCE = String.raw`(?<![0-9A-Za-z-])\d{1,6}(?:-\d{1,5})?[A-Za-z]?[ \t]+(?:[A-Za-z0-9.'-]+[ \t]+){0,6}(?:${STREET_SUFFIX})\b\.?${DIRECTIONAL}${UNIT}`;
const STREET_RE = new RegExp(STREET_RE_SOURCE, 'g');
// #2945 L3e F2: OCR reads the 'l' of a suffix as I, 1 or | ('Testing Ln' -> 'Testing In'). Those forms are ordinary words
// or numbers elsewhere ('Checked In', 'Bags In'), so they count ONLY after a person's address label (3f below) and only
// where a street line ends: a comma, the line end, '#', a unit word or a directional right after.
const CONFUSED_SUFFIX = [...CLEAR_SUFFIX, ...WORD_SUFFIX].filter((w) => /l/i.test(w))
  .map((w) => w.split('').map((c) => (/l/i.test(c) ? '[I1|]' : /[a-z]/i.test(c) ? `[${c.toUpperCase()}${c.toLowerCase()}]` : c)).join(''))
  .join('|');
const STREET_END = String.raw`(?=\.?[ \t]*(?:[,\n#;]|$)|[ \t]+[A-Z][A-Za-z.'-]*(?:[ \t]+[A-Z][A-Za-z.'-]*){0,2}[ \t]*(?:,|[ \t][A-Z]{2}[ \t]+\d{5})|\.?[ \t]+(?:${['Apt', 'Apartment', 'Unit', 'Suite', 'Ste', 'Fl', 'Floor', 'Rm', 'Room', 'Bldg', 'N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW', 'North', 'South', 'East', 'West'].map(ci).join('|')})(?![A-Za-z]))`;
/** A street whose suffix is ONLY an OCR-confused one: for the label-anchored person street pass (3f) only. */
const CONFUSED_STREET_RE_SOURCE = String.raw`(?<![0-9A-Za-z-])\d{1,6}(?:-\d{1,5})?[A-Za-z]?[ \t]+(?:[A-Za-z0-9.'|-]+[ \t]+){0,6}(?:${CONFUSED_SUFFIX})${STREET_END}(?![A-Za-z0-9])\.?${DIRECTIONAL}${UNIT}`;

// #4225 r1: an order line under an address label reads as a street ('Qty 1 Lightning to USB Cable 2 Way', '2 EGGS LARGE 12 CT',
// '4 Piece Round Cake Pan Set Place'). Only the re-read of maskText asks; '1200 NW 5 Ct' is a street.
const ITEM_COUNT = /^\d+[ \t]*(?:x|pcs?|pieces?|packs?|pk|ct|ea|each|pairs?|oz|lbs?|dozen)(?![A-Za-z])/i;
const ITEM_SIZE = /(?<![ \t](?:N|S|E|W|NE|NW|SE|SW|North|South|East|West)\.?)[ \t]\d+[ \t]+(?:Ct|Way|Row|Run|Loop)\.?$/i;
const QTY_BEFORE = /(?<![A-Za-z])(?:qty|quantity)[ \t.:#]*$/i;
const isItemLine = (before, street) => QTY_BEFORE.test(before) || ITEM_COUNT.test(street) || ITEM_SIZE.test(street);
const ADDRESS_MASK = '[REDACTED-ADDRESS]';
/**
 * May the re-read claim the street at slice[i..]? Under a masked street only the next line, from its start. The answers that
 * hold for a whole line are worked out once per line (matches come in order): per match it was quadratic on one long line (r2).
 */
function rereadStreets(slice) {
  const hasMask = slice.includes(ADDRESS_MASK);
  let ls = 0; // the current line, slice[ls..le)
  let le = -1;
  let from = 0; // a street may start up to here: nothing but blanks and marks before it, and the line above is masked
  return (i, street) => {
    if (i > le) {
      ls = slice.lastIndexOf('\n', i - 1) + 1;
      const nl = slice.indexOf('\n', i);
      le = nl < 0 ? slice.length : nl;
      const under = hasMask && ls > 0 && slice.slice(slice.lastIndexOf('\n', ls - 2) + 1, ls).includes(ADDRESS_MASK);
      from = under ? ls + slice.slice(ls, le).search(/[A-Za-z0-9]/) : -1;
    }
    if (isItemLine(slice.slice(Math.max(ls, i - 24), i), street)) return false;
    return !hasMask || i <= from; // no mask: the label's first street, hidden until now by the value beside it
  };
}

const SEP = String.raw`[ \t]*(?:[:#.]|No\.?|number|num\.?)?[ \t]*(?:[:#.][ \t]*)?`;

/**
 * Label-anchored detector specs, in priority order. `label` is matched on the folded text (case-insensitive);
 * the value is the FIRST match of `value` starting within `window` chars after the label (the first one only:
 * looking further is how values bleed into neighbouring fields). `accept(valueText)` returns a kind or null.
 */
/**
 * The SSN-class label, one source for both SSN detectors: this file's `ssn` rule and pii-labelled-ssn.js
 * (countLabelledSsn). Case-insensitive; callers add their own boundaries. lib#129 r1: dotted / abbreviated / dashed
 * forms (S.S.N., S-S-N, S.S. No., Soc. Sec. No., Soc-Sec-No, Social Sec. No.).
 */
// Between label words: spaces / tabs, or ONE line break with spaces around it ('Social\nSecurity', lib#129 r2).
// Compound labels joined by '/', one source (intake#419 r2): the labels below are built from these, and a consumer that
// splits text on '/' (Intake's key-normalised pass) keeps exactly these whole. No other label holds a '/'.
const SLASH_SSN_ITIN = String.raw`ssn[ \t]*\/[ \t]*itin`;
const SLASH_AC = String.raw`a\/c`;
export const SLASH_LABEL_SOURCES = Object.freeze([SLASH_SSN_ITIN, SLASH_AC]);
const LW = String.raw`(?:[ \t]*\r?\n[ \t]*|[ \t]+)`; // one or more
const LW0 = String.raw`(?:[ \t-]*\r?\n[ \t-]*|[ \t-]*)`; // zero or more (a '-' allowed: 'Soc-Sec-No')
export const SSN_LABEL_ALTERNATION = [
  String.raw`social${LW}sec(?:urity|\.)?(?:${LW0}(?:numbers?|no\.?|#))?`,
  String.raw`soc\.?${LW0}sec\.?(?:urity)?(?:${LW0}(?:no\.?|numbers?|#))?`,
  SLASH_SSN_ITIN,
  String.raw`s\.[ \t]?s\.${LW0}(?:no\.?|numbers?|#)`,
  String.raw`ss${LW0}#`,
  String.raw`s[.-]?s[.-]?n\.?`,
  String.raw`ssns?`,
  String.raw`itin`,
  String.raw`tin`,
  String.raw`taxpayer${LW}id(?:entification)?${LW}(?:number|no\.?)`,
].join('|');

const LABELLED = [
  {
    name: 'medical_id',
    label: /(?<![A-Za-z])(?:member[ \t]*(?:id|#|no\.?|number)|subscriber[ \t]*(?:id|#|no\.?|number)|group[ \t]*(?:no\.?|number|#|id)|claim[ \t]*(?:no\.?|number|#|id)|mrn|medical[ \t]+record[ \t]*(?:no\.?|number|#)?|patient[ \t]+account[ \t]*(?:no\.?|number|#)?|rx[ \t]*(?:#|no\.?|number)|prescription[ \t]*(?:#|no\.?|number)|(?:medicare[ \t]+)?mbi)(?![a-z])/gi,
    value: /(?<![0-9A-Za-z])[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?![0-9A-Za-z])/y,
    accept: (v) => ((v.match(/\d/g) ?? []).length >= 3 && v.length >= 4 && v.length <= 24 ? 'medical_id' : null),
  },
  {
    name: 'ssn',
    label: new RegExp(`(?<![A-Za-z])(?:${SSN_LABEL_ALTERNATION})(?![a-z])`, 'gi'),
    value: DIGIT_TOKEN,
    accept: (v) => {
      if (EIN_SHAPE.test(v.replace(/[ \t\n]/g, ''))) return null; // a payer's EIN after a TIN label stays visible
      const d = v.replace(/\D/g, '');
      if (d.length < 9) return null; // "SSN ending in 6789", already-masked forms
      return d.length === 9 && isItin(d) ? 'itin' : 'ssn';
    },
    prefer9: true, // "SSN 123-45-6789 2024": take the 9-digit value, not the year after it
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
    label: /(?<![A-Za-z])(?:date[ \t]+of[ \t]+birth|birth[ \t]*(?:date|day)|dob|d\.o\.b\.|born)(?![a-z])/gi,
    value: /(?<![0-9])(?:\d{1,2}[ \t]?[\/.-][ \t]?\d{1,2}[ \t]?[\/.-][ \t]?(?:\d{4}|\d{2})|\d{4}[\/.-]\d{1,2}[\/.-]\d{1,2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?[ \t]+\d{1,2}(?:st|nd|rd|th)?,?[ \t]+\d{4}|\d{1,2}[ \t]+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?[ \t]+\d{4})(?![0-9])/iy,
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
    label: /(?<![A-Za-z])(?:routing(?:[ \t]*(?:transit)?[ \t]*(?:no\.?|numbers?|#))?|rtn|aba(?:[ \t]*(?:no\.?|numbers?|#))?)(?![a-z])/gi,
    value: DIGIT_TOKEN,
    accept: (v) => {
      const d = v.replace(/\D/g, '');
      if (d.length !== 9) return null;
      return abaValid(d) ? 'routing' : 'bank_account'; // a labelled 9-digit routing that fails the checksum is still private
    },
  },
  {
    name: 'bank_account',
    label: new RegExp(String.raw`(?<![A-Za-z])(?:accounts?|acct\.?|${SLASH_AC}|dan)(?![a-z])(?![ \t]*(?:ending|ends|last))(?:[ \t]*(?:no\.?|numbers?|#|num\.?))?`, 'gi'),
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

/** #3558: the labels whose value may be glued by a dash to an SSN (3g). #3730: the ssn label too
 *  ('S.S.N. 021000021-987-65-4321 2024': the joined run has no 9-digit candidate, so prefer9 declined and only the
 *  3-2-4 tail was claimed). For ssn, 3g takes only the last whitespace-bounded group, and only exactly 9 plain digits (r1). */
const GLUED_PREFIX_SPECS = LABELLED.filter((spec) => spec.name === 'routing' || spec.name === 'bank_account' || spec.name === 'ssn');

// Address labels: a PERSON's street line follows (same line after a name, or on the next line).
const ADDRESS_LABEL = /(?<![A-Za-z])(?:ship(?:ping)?[ \t]*to|bill(?:ing)?[ \t]*to|sold[ \t]*to|deliver(?:ed|y)?[ \t]*to|(?:patient|home|mailing|billing|shipping|residential|residence|member|customer|street|insured'?s?)[ \t]+address)(?![a-z])[ \t]*:?/gi;

// ── 3. detection ────────────────────────────────────────────────────────────────────────────────────
// Claimed ranges never overlap each other, so kept sorted by start they are also sorted by end: a new [a, b) overlaps
// one iff its sorted neighbour before it ends after a, or the one after it starts before b. Binary search, so a long
// document with thousands of findings stays linear-ish (the old scan over every claim was quadratic, #3544).
function createClaims() {
  const starts = [];
  const ends = [];
  const lowerBound = (a) => {
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (starts[mid] < a) lo = mid + 1; else hi = mid; }
    return lo;
  };
  return {
    overlaps(a, b) {
      const i = lowerBound(a);
      return (i > 0 && ends[i - 1] > a) || (i < starts.length && starts[i] < b);
    },
    add(a, b) {
      const i = lowerBound(a);
      starts.splice(i, 0, a);
      ends.splice(i, 0, b);
    },
  };
}

// Between a label and its value only punctuation, whitespace and filler words may appear ("No.", "number", "is").
// Anything else (a word, another label) ends the search: looking further is how values bleed between fields.
// A short bracketed qualifier counts as filler: 'Social Security No. (SSN):', 'Date of Birth (MM/DD/YYYY):'.
const FILLER = /^(?:[\s:#.|$\-]|\([^)\n]{0,24}\)|no\.?(?![a-z])|numbers?(?![a-z])|num\.?(?![a-z])|is(?![a-z])|on(?![a-z]))/i;

// #3609: 'Account on file: 12345678'. An 'on file' / 'on record' phrase between a label and its value is skipped
// BEFORE the value regex runs (medical_id's value regex would otherwise read the word 'on' as its value and give up).
// Variants: 'on-file', 'on\nfile' (a wrapped line), 'on our/your/the/my file', 'on records', 'on file with us'.
// The phrase counts only when the value follows on the same line, after separators ':' '#' '|' '-' (and an optional
// '(qualifier)'); a line break (at most two, so a blank line) is allowed only after a separator. Prose like
// 'Keep your account on file. 1-800-555-0199' or 'account on file\n555-123-4567' must not pull the next number in
// (lib#133 r1). A value stacked under a bare phrase with no separator is left to the verifier.
// The trailing (?![0-9a-z]) keeps a value that itself starts with the phrase ('ON-FILE1234') a value (lib#133 r2).
const ON_FILE = /^on(?:[ \t]*-[ \t]*|[ \t]*\r?\n[ \t]*|[ \t]+)(?:(?:our|your|the|my)[ \t]+)?(?:file|records?)(?:[ \t]+with[ \t]+(?:us|you))?(?![0-9a-z])(?=[ \t]*(?:\([^)\n]{0,24}\)[ \t]*)?(?:(?:[:#|-][ \t]*)+(?:\r?\n[ \t]*){0,2})?[0-9A-Za-z$#])/i;

/** The value starting within `window` folded chars after p, or null. */
function valueAfter(s, p, window, valueRe) {
  let k = p;
  while (k <= p + window && k < s.length) {
    const of = ON_FILE.exec(s.slice(k, k + 48));
    if (of) {
      // A value token that runs past the phrase ('ON-FILE-1234') is the value itself, as on main.
      valueRe.lastIndex = k;
      const vm = valueRe.exec(s);
      if (!vm || vm[0].length <= of[0].replace(/\s+$/, '').length) { k += of[0].length; continue; }
    }
    valueRe.lastIndex = k;
    const m = valueRe.exec(s);
    if (m) return { start: k, end: k + m[0].length, text: m[0] };
    const f = FILLER.exec(s.slice(k, k + 32));
    if (!f) return null;
    k += f[0].length;
  }
  return null;
}

// ── 3h. The fail-open pass (#3998, from #3581) ──────────────────────────────────────────────────────────
// Labelled values the rules above leave readable because of what stands between label and value ('**Account:** 123456',
// 'dob=/12/03/1980', '"account": "123456"', 'MRN No 123456') or how the value is written ('9876.5432', '19801203').
// It is a separate pass, run after everything else, that claims only what is still clear. Loosening the rules in place
// (lib#148) let a wider value replace a narrower claim and uncovered digits; adding claims at the end cannot.
const EXTRA_FILLER = /^(?:[\s:#.|$\-="'`]|\([^)\n]{0,24}\)|_?(?:no\.?|numbers?|num\.?)(?![a-z0-9-])|(?:is|on)(?![a-z])|value(?=[ \t]*=))/i;
const EXTRA_ON_FILE = /^on[ \t-]+(?:file|records?)(?=[ \t*]*[:=])/i; // '**Account on file:** ...'
const EXTRA_DOB = {
  name: 'dob',
  slash: true, // only here: '/account/12345678' and '/dl/20241201' are URL paths
  label: /(?<![A-Za-z])(?:date[ \t_-]*of[ \t_-]*birth|birth[ \t_-]*(?:date|day)|dob|d\.o\.b\.?|born)(?![a-z])/gi,
  value: /(?<![0-9])(?:\d{1,2}[ \t]{0,3}[\/.-][ \t]{0,3}\d{1,2}[ \t]{0,3}[\/.-][ \t]{0,3}(?:\d{4}|\d{2})|\d{4}[\/.-]\d{1,2}[\/.-]\d{1,2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?[ \t]+\d{1,2}(?:st|nd|rd|th)?,?[ \t]+\d{4}|\d{1,2}[ \t]+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?[ \t]+\d{4}|(?:19|20)\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:19|20)\d\d)(?![0-9])/iy,
  accept: () => 'dob',
};
const BANK_SPEC = LABELLED.find((spec) => spec.name === 'bank_account');
// Groups of 3+ digits joined by dots, so an amount ('1234.56') is not one; a short last group goes with the rest.
const EXTRA_DOTTED_BANK = { ...BANK_SPEC, value: /(?<![0-9A-Za-z])\d{3,}(?:\.\d{3,})+(?:\.\d+)*(?![0-9])/y };
const EXTRA_SPECS = [...LABELLED.filter((spec) => spec.name !== 'dob'), EXTRA_DOB, EXTRA_DOTTED_BANK];
// 'Name/DOB: Jane Doe/12/03/1980': a name, and only a name, may stand between this label and the date.
const NAME_DOB_LABEL = /(?<![A-Za-z])name[ \t]*(?:\/|&|and)[ \t]*(?:dob|d\.o\.b\.?|date[ \t]+of[ \t]+birth)(?![a-z])/gi;
const NAME_DOB_DATE = new RegExp(EXTRA_DOB.value.source, 'gi');
const NAME_DOB_GAP = 80;
// An SSN or card, raw or masked, after the name: its last 4 must not read as the year of the date ('...-1111.12/03/1980').
const NAME_DOB_NUMBER = /^[A-Za-z.,'*:=\t |\/-]*?(?<![\dx])(?:[\dx]{3}[ \t]{0,3}[ \t-][ \t]{0,3}[\dx]{2}[ \t]{0,3}[ \t-][ \t]{0,3}|\d{5}|(?:[\dx]{4}[ -]?){3})\d{4}(?!\d)/i;
const YEAR_FIRST = /^(?:19|20)\d\d[\/.-](?:0?[1-9]|1[0-2])[\/.-](?:0?[1-9]|[12]\d|3[01])$/;

const SSN_CELL_TAIL = /[ \t]?-[ \t]?(\d{1,19}(?:[ -]\d{1,19}){0,5})(?![\d\/]|\.\d)/y; // a sentence period may follow, an amount or a date not

/** Is this value nothing but masks, or does it hold a mask and at most 4 clear digits? Anything else is still private (#3998 r2). */
function isMasked(v, next) {
  if (!/x{3}/i.test(v)) return false;
  const beside = v.replace(/(?:x{3}-x{2}-|x{4}-x{4}-x{4}-|x{4,5})\d{4}(?!\d)/gi, '');
  return !/\d/.test(beside) || (v.replace(/\D/g, '').length <= 4 && !/^ ?\d/.test(next)); // 'XXXX-345 67 8126' goes on
}

/** valueAfter with the wider fillers. Reads a '*' run as emphasis or as a mask; a mask ends the search. */
function extraValueAfter(s, p, window, spec) {
  let k = p;
  let starred = false; // the last thing before the value is an opening '*'
  while (k <= p + window && k < s.length) {
    if (s[k] === '*') {
      let n = 1;
      while (n < 4 && s[k + n] === '*') n += 1;
      // Emphasis touches what it wraps on one side: '**Account:** 12', '**12**'. '***-**-6789', '*** ** 6789' and any
      // run of 4+ are masks, and the digits after them are a last 4.
      const touches = (c) => c !== undefined && !/[\s*-]/.test(c);
      if (n > 3 || (!touches(s[k - 1]) && !touches(s[k + n]))) return null;
      k += n;
      starred = true;
      continue;
    }
    const at = s.slice(k, k + 32);
    const word = /^_?(?:no\.?|numbers?|num\.?)(?![a-z0-9-])/i.exec(at) ?? EXTRA_ON_FILE.exec(at);
    if (word) { k += word[0].length; starred = false; continue; } // before the value: 'MRN No 123' read 'No' as the id
    spec.value.lastIndex = k;
    const m = spec.value.exec(s);
    if (m) {
      if (isMasked(m[0], s.slice(k + m[0].length, k + m[0].length + 2))) return null;
      const end = k + m[0].length;
      // '*1234 12/03/2026': four digits or fewer behind an unclosed star are a masked number's last 4, unless more of the
      // number follows ('*1234 5678 9012')
      const last4 = starred && s[end] !== '*' && /^\d{1,4}(?!\d)[ \t]*/.exec(m[0]);
      if (last4) {
        const after = s.slice(k + last4[0].length, k + last4[0].length + 24);
        if (m[0].replace(/\D/g, '').length <= 8 || /^(?:\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2}|\d{4}[\/.-]\d{1,2}[\/.-]\d{1,2}(?!\d))/.test(after)) return null;
      }
      return { start: k, end, text: m[0] };
    }
    const f = EXTRA_FILLER.exec(at);
    if (f) k += f[0].length;
    else if (spec.slash && s[k] === '/') k += 1;
    else return null;
    starred = false;
  }
  return null;
}

/** `findings` plus the extra candidates, each only where nothing is claimed yet. Never changes or drops a finding. */
function addExtra(src, findings, extra) {
  const claimed = createClaims();
  for (const f of findings) claimed.add(f.start, f.end);
  const add = [];
  const take = (c, start, end) => {
    if (end <= start || claimed.overlaps(start, end)) return;
    claimed.add(start, end);
    add.push({ kind: c.kind, start, end, length: end - start, mask: c.mask });
  };
  for (const c of extra) {
    if (!claimed.overlaps(c.start, c.end)) { take(c, c.start, c.end); continue; }
    if (!c.rest) continue;
    // one unbroken value of which a rule claimed a part ('1234567.890123', 'A7316-987-65-4321'): the digits of the other parts
    for (const g of src.slice(c.start, c.end).matchAll(/\p{Nd}+/gu)) take(c, c.start + g.index, c.start + g.index + g[0].length);
  }
  return add.length ? [...findings, ...add].sort((x, y) => x.start - y.start) : findings;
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
  const { findings, extra } = scan(src, opts);
  return addExtra(src, findings, extra);
}

/** The rules' findings, and the fail-open pass's candidates (3h) not yet checked against them. */
function scan(src, opts = {}, { reread = false } = {}) {
  const window = Number.isFinite(opts.labelWindow) ? opts.labelWindow : DEFAULT_LABEL_WINDOW;
  const { s, from, to } = foldText(src);
  const claimed = createClaims();
  const ssnClaimed = createClaims(); // #3739 T2 r2: the ssn / itin claims alone, so 3g follows on only from an SSN
  const out = [];
  const claim = (kind, a, b) => {
    [a, b] = trimRange(s, a, b);
    if (b <= a || claimed.overlaps(a, b)) return false;
    claimed.add(a, b);
    if (kind === 'ssn' || kind === 'itin') ssnClaimed.add(a, b);
    out.push({ kind, a, b });
    return true;
  };

  // 3a. MBI by format alone (CMS format is distinctive; letters S L O I B Z never appear).
  for (const m of s.matchAll(MBI_RE)) claim('medical_id', m.index, m.index + m[0].length);

  // A value found after a label, cut back to the right length: a trailing group that starts a date ('12345678 01/02')
  // is dropped; for SSNs a 9-digit prefix wins over a longer join ('123-45-6789 2024'); otherwise the longest
  // whitespace-bounded prefix the spec accepts.
  const acceptValue = (spec, v) => {
    // Cap the value at 48 chars (cut at a space): a label followed by a huge digit run must stay linear.
    let text = v.text.length > 48 ? v.text.slice(0, 48).replace(/[ \t-]+\d*$/, '') : v.text;
    if (/^[\/.]\d/.test(s.slice(v.end, v.end + 2))) text = text.replace(/[ \t]+\d+$/, '');
    const cands = [text];
    for (const m of text.matchAll(/[ \t]+/g)) cands.push(text.slice(0, m.index));
    cands.sort((x, y) => y.length - x.length);
    if (spec.prefer9) {
      const nine = cands.find((c) => c.replace(/\D/g, '').length === 9 && spec.accept(c));
      // T2 r1: a whitespace-bounded 9-digit SSN may be dash-glued to links too ('123-45-6789 - 987 65 4321').
      if (nine) return { kind: spec.accept(nine), end: v.start + nine.length, chain: spec.name === 'ssn' };
      // #3738: a complete SSN dash-glued to a run that holds whitespace ('SSN: 123-45-6789-987 65 4321', '-12 34') has
      // no whitespace-bounded 9-digit prefix; it was declined and left in clear. Take the leading SSN up to the dash
      // (3-2-4 / 3 2 4 with the same separator twice, or 9 plain digits); tryValue then claims the glued 9-digit links.
      const lead = spec.name === 'ssn' && cands.length > 1 ? SSN_GLUED_LEAD.exec(text) : null;
      if (lead && spec.accept(lead[0])) return { kind: spec.accept(lead[0]), end: v.start + lead[0].length, chain: true };
      if (cands.length > 1) return null; // joined numbers with no 9-digit prefix: leave them to the format rules
    }
    for (const c of cands) { const kind = spec.accept(c); if (kind) return { kind, end: v.start + c.length }; }
    return null;
  };
  const tryValue = (spec, start, win) => {
    const v = valueAfter(s, start, win, spec.value);
    if (!v) return false;
    const r = acceptValue(spec, v);
    if (!r || !claim(r.kind, v.start, r.end)) return false;
    // #3738: every further 9-digit link dash-glued to a labelled SSN is the same chain ('-987 65 4321', '-987654321');
    // the walk stops at the first link that is not exactly 9 digits ('-12 34'), which stays as written.
    // A whitespace cut can end in the joiner ('123-45-6789 -'): then the first link needs no dash of its own.
    for (let at = r.end, re = /-[ \t]*$/.test(s.slice(v.start, r.end)) ? SSN_LINK_AFTER_DASH : SSN_GLUED_LINK; r.chain; re = SSN_GLUED_LINK) {
      re.lastIndex = at;
      const g = re.exec(s);
      if (!g) break;
      const a = at + g[0].length - g[1].length;
      if (!claim(isItin(g[1].replace(/\D/g, '')) ? 'itin' : 'ssn', a, at + g[0].length)) break;
      at += g[0].length;
    }
    return true;
  };
  const runLabelled = (spec) => {
    for (const lm of s.matchAll(spec.label)) tryValue(spec, lm.index + lm[0].length, window);
  };

  // 3a'. Table headers: a line with labels and no digits ('Routing Number   Account Number', 'SSN   DOB') pairs each
  // label with the value in the SAME COLUMN on the next line. Runs first, so a label never reaches across the
  // header into its neighbour's column.
  const ssnCells = []; // #4225: ends of the SSNs claimed at the start of a table cell
  if (!reread) {
    let lineStart = 0;
    while (lineStart < s.length) {
      const nl = s.indexOf('\n', lineStart);
      const lineEnd = nl < 0 ? s.length : nl;
      const line = s.slice(lineStart, lineEnd);
      // A header line is ONLY labels (2 or more) and whitespace/punctuation: 'Your Account Number' or
      // 'Bank Account Information' are prose, and pairing them would mask phones, EINs and order numbers.
      let labelHits = 0;
      let rest = line;
      if (nl >= 0 && !/\d/.test(line)) {
        for (const spec of LABELLED) {
          spec.label.lastIndex = 0;
          rest = rest.replace(spec.label, (m) => { labelHits += 1; return ' '.repeat(m.length); });
        }
      }
      if (nl >= 0 && labelHits >= 2 && labelHits <= 16 && !/[A-Za-z]/.test(rest)) {
        const labels = [];
        for (const spec of LABELLED) {
          spec.label.lastIndex = 0;
          for (const lm of line.matchAll(spec.label)) labels.push({ spec, col: lm.index, len: lm[0].length });
        }
        labels.sort((x, y) => x.col - y.col);
        // Every data row below, until a blank line; digit-free rows (a second header like '(ABA)  (checking)') are
        // skipped. Cells split on 2+ spaces pair by ORDER when their count matches the labels; otherwise by column.
        let rs = nl + 1;
        let dataRows = 0;
        let headerRows = 0;
        for (let row = 0; row < 200 && rs < s.length; row++) {
          const re = s.indexOf('\n', rs) < 0 ? s.length : s.indexOf('\n', rs);
          const rowText = s.slice(rs, re);
          if (!rowText.trim()) break;
          if (!/\d/.test(rowText) && dataRows > 0) break; // a digit-free row is a second header only BEFORE the data
          // At most 2 digit-free sub-header rows: a stack of header lines would otherwise rescan the same rows each time.
          if (!/\d/.test(rowText) && ++headerRows > 2) break;
          if (/\d/.test(rowText)) {
            const cells = [...rowText.matchAll(/\S+(?: \S+)*/g)].map((m) => ({ a: rs + m.index, col: m.index, len: m[0].length }));
            // Only the first data row may pair by column; later rows must have exactly one cell per label, or the
            // table has ended ('Order #  2468135790   Phone ...' under it is not a table row).
            if (dataRows > 0 && cells.length !== labels.length) break;
            dataRows += 1;
            const toks = [...rowText.matchAll(/\S+/g)].map((m) => ({ a: rs + m.index, col: m.index, len: m[0].length }));
            labels.forEach((l, k) => {
              const tok = cells.length === labels.length ? cells[k]
                : toks.find((t) => t.col <= l.col + l.len && t.col + t.len > l.col);
              if (tok && tryValue(l.spec, tok.a, 0) && l.spec.name === 'ssn') ssnCells.push(out.at(-1).b);
            });
          }
          if (re >= s.length) break;
          rs = re + 1;
        }
      }
      if (nl < 0) break;
      lineStart = nl + 1;
    }
  }

  // 3a''. 'Routing & Account No.: 021000021 1234567890' — one label, two values.
  for (const lm of s.matchAll(/(?<![A-Za-z])routing[ \t]*(?:&|and|\/)[ \t]*account[ \t]*(?:no\.?|numbers?|#)?(?![a-z])/gi)) {
    const v = valueAfter(s, lm.index + lm[0].length, window, DIGIT_TOKEN);
    if (!v) continue;
    const parts = [...v.text.matchAll(/\d+(?:-\d+)*/g)];
    if (parts.length >= 2 && parts[0][0].replace(/\D/g, '').length === 9) {
      claim(abaValid(parts[0][0].replace(/\D/g, '')) ? 'routing' : 'bank_account', v.start + parts[0].index, v.start + parts[0].index + parts[0][0].length);
      const rest = parts.slice(1);
      claim('bank_account', v.start + rest[0].index, v.start + rest.at(-1).index + rest.at(-1)[0].length);
    }
  }

  // 3b. Medical ids by label (before cards: a 13-19 digit claim number can pass Luhn by chance).
  runLabelled(LABELLED[0]);

  // 3c. Cards by format + Luhn (no label needed). A run of digit groups (any of space/tab/dash, up to 3, between
  // them; digit-only boundaries, so 'Visa4111...' counts) is cut at group boundaries; the LONGEST prefix of whole
  // groups with 13-19 digits that passes Luhn is the card. Trailing groups (expiry, CVV, quantity) stay visible.
  for (const m of s.matchAll(/(?<!\d)\d+(?:[ \t-]{1,3}\d+)*(?!\d)/g)) {
    const groups = [...m[0].matchAll(/\d+/g)];
    // A first group ATTACHED to a mask ('XXX-XX-4320', '****1111') is that mask's last 4: never a card start.
    const maskTail = groups[0][0].length <= 4 && /[X*]-?$/.test(s.slice(Math.max(0, m.index - 2), m.index));
    // Tracking numbers: the LEADING run of 4-digit groups (or the single first group) is longer than 19 digits.
    let lead = groups[0][0].length;
    if (lead === 4) for (let q = 1; q < groups.length && groups[q][0].length === 4; q++) lead += 4;
    // Any group can start a card ('Qty 2 4111...', '2026-11-02 4111 ...'), but only after whitespace (a group after a
    // dash belongs to the number before it) and only card-shaped: a 4-digit group, or one unbroken 13-19 digit group.
    // A run that starts with more than 19 digits of 4-digit groups is a tracking/reference number: left whole.
    for (let g = 0; g < groups.length; g++) {
      const gl = groups[g][0].length;
      if (gl !== 4 && (gl < 13 || gl > 19)) continue;
      if (g > 0 && !/\s/.test(m[0][groups[g].index - 1])) continue;
      // ...unless it starts with a card IIN (2-6): tracking numbers start 9 or 1, so '4111 1111 1111 1111 1228' is a card.
      if (g === 0 && (maskTail || (lead > 19 && !/^[2-6]/.test(groups[0][0])))) continue;
      let d = '';
      let best = null;
      let best1516 = null;
      for (let h = g; h < groups.length; h++) {
        d += groups[h][0];
        if (d.length > 19) break;
        if (d.length >= 13 && luhnValid(d)) {
          best = h;
          if (d.length === 15 || d.length === 16) best1516 = h; // prefer the common lengths: '... 1111 201' keeps 201
        }
      }
      const h = best1516 ?? best;
      if (h === null) continue;
      claim('card', m.index + groups[g].index, m.index + groups[h].index + groups[h][0].length);
      g = h;
    }
  }

  // 3d. The other label-anchored kinds, in priority order.
  for (const spec of LABELLED.slice(1)) runLabelled(spec);

  // 3e. Formatted SSN/ITIN without a label: 3-2-4 joined by dashes (a dash may wrap to the next line).
  // Not followed by '-<digit>' (the start of a longer dashed number), UNLESS what follows is itself a whole 3-2-4 SSN:
  // 'SSN-dash-SSN' must mask both, or the first one is left visible and a second pass finds it (#3544).
  const SSN_FMT = /(?<![0-9])\d{3}[ \t]*-[ \t]*(?:\n[ \t]*)?\d{2}[ \t]*-[ \t]*(?:\n[ \t]*)?\d{4}(?![0-9]|-(?!\d{3}[ \t]*-[ \t]*(?:\n[ \t]*)?\d{2}[ \t]*-[ \t]*(?:\n[ \t]*)?\d{4}(?![0-9]))\d)/g;
  for (const m of s.matchAll(SSN_FMT)) {
    const d = m[0].replace(/\D/g, '');
    claim(isItin(d) ? 'itin' : 'ssn', m.index, m.index + m[0].length);
  }
  // ... and 3 2 4 joined by single spaces, standing alone (not inside an amount or a longer number).
  // Only with an SSN / tax context word on the same line: spaced 3-2-4 is also a quantity, a store number, a split phone.
  // The line and its context word are looked up once per LINE, not once per match: many groups on one long line rescanned
  // that line for each of them (quadratic, #3740). Matches come in order, so only the current line is remembered.
  let lineEnd = -1;
  let lineHasContext = false;
  for (const m of s.matchAll(/(?<![\d,$\/])(?<!\d\.)\d{3} \d{2} \d{4}(?![\d,\/]|\.\d)/g)) {
    if (m.index > lineEnd) { // no match holds a line break, so it lies on the remembered line or on a later one
      const ls = s.lastIndexOf('\n', m.index) + 1;
      const nl = s.indexOf('\n', m.index);
      lineEnd = nl < 0 ? s.length : nl;
      lineHasContext = /(?<![A-Za-z])(?:ssn|ss#|social|security|taxpayer|tin|itin|w-?2|1040|1099|employee)(?![a-z])/i.test(s.slice(ls, lineEnd));
    }
    if (!lineHasContext) continue;
    const d = m[0].replace(/\D/g, '');
    claim(isItin(d) ? 'itin' : 'ssn', m.index, m.index + m[0].length);
  }

  // 3f. A person's street line after an address label: the rest of the label line or the next three lines
  // (label / name / c/o / street). Searched in that slice only, so many labels never scan the whole document.
  for (const lm of s.matchAll(ADDRESS_LABEL)) {
    const p = lm.index + lm[0].length;
    let end = p;
    for (let k = 0; k < 4 && end >= 0; k++) end = s.indexOf('\n', end + (k ? 1 : 0)); // label line + 3 (label / name / c/o / street)
    if (end < 0) end = s.length;
    const slice = s.slice(p, end);
    // #2945 L3e r2/r3: independent claims — the first clear-suffix street, and EVERY OCR-confused-suffix street (F2).
    // A vendor's clear street never shields a person's misread one, and a false 'Tower 1N' never shields a real
    // 'Testing In' under it. Over-masking a vendor street or a 'Tower 1N' costs keep %, never privacy.
    const clear = new RegExp(STREET_RE_SOURCE, 'g');
    let allowed = reread ? rereadStreets(slice) : null;
    for (let m = clear.exec(slice); m; m = clear.exec(slice)) {
      if (allowed && !allowed(m.index, m[0])) continue;
      if (claim('address', p + m.index, p + m.index + m[0].length)) break; // retry past an overlapping claim
    }
    const confused = new RegExp(CONFUSED_STREET_RE_SOURCE, 'g');
    allowed = reread ? rereadStreets(slice) : null; // from the first line again
    for (let m = confused.exec(slice); m; m = confused.exec(slice)) {
      if (!allowed || allowed(m.index, m[0])) claim('address', p + m.index, p + m.index + m[0].length);
    }
  }

  // 3g. #3558: a routing / account number glued by a dash to an SSN ('Routing 021000021-987-65-4321'). The labelled
  // rule (3d) read the whole dashed run as ONE value, which is too long, so it claimed nothing; 3e then claimed only the
  // 3-2-4 tail and the routing number stayed in clear until a second pass. This runs LAST and claims only characters no
  // other rule claimed, so it never shrinks, splits or steals another rule's claim (the lib#120 split did: r2 a card,
  // r3 a 3f address). The prefix must be the label's own value up to a dash right before an SSN / ITIN claim, and
  // must pass that label's own accept() (routing: 9 digits; account: 6-17 digits).
  {
    const ssnStarts = new Set(out.filter((f) => f.kind === 'ssn' || f.kind === 'itin').map((f) => f.a));
    if (ssnStarts.size) {
      for (const spec of GLUED_PREFIX_SPECS) {
        for (const lm of s.matchAll(spec.label)) {
          const v = valueAfter(s, lm.index + lm[0].length, window, spec.value);
          if (!v) continue;
          for (const dm of v.text.matchAll(/[ \t]*-[ \t]*(?:\n[ \t]*)?/g)) { // DIGIT_TOKEN's dash joiner
            const next = v.start + dm.index + dm[0].length;
            if (spec.name === 'ssn') {
              // #3730 r1: only the last whitespace-bounded group, and only exactly 9 plain digits, so an EIN, a year or a
              // longer number before it (DIGIT_TOKEN joins groups over spaces) is never swallowed into the SSN claim.
              // #3739: found by walking back over at most 10 digits from the dash (no prefix slice, no end-anchored
              // regex over it: that was quadratic on long link chains, lib#137 T2 r3), so each dash costs O(1).
              let g0 = dm.index;
              while (g0 > 0 && dm.index - g0 < 10 && v.text.charCodeAt(g0 - 1) >= 48 && v.text.charCodeAt(g0 - 1) <= 57) g0--;
              if (g0 < dm.index && ssnClaimed.overlaps(v.start + g0, v.start + dm.index)) {
                // #3739: a dash after an SSN / ITIN claim (the labelled value, a link, an SSN the chain reached; r2: not a
                // card or any other kind) is not the end of the value. T2 r1: a 9-digit link after it is the same chain, as in tryValue
                // ('... 987654322-987-65-4323 -987654321', '... 987-65-4323-987654324').
                SSN_LINK_AFTER_DASH.lastIndex = next;
                const g = SSN_LINK_AFTER_DASH.exec(s);
                if (g) claim(isItin(g[1].replace(/\D/g, '')) ? 'itin' : 'ssn', SSN_LINK_AFTER_DASH.lastIndex - g[1].length, SSN_LINK_AFTER_DASH.lastIndex);
                continue;
              }
              // T2 r1: what follows may also be a valid dashed 3-2-4 that 3e refused because more digits are glued after it
              // ('SSN: 123456789 987654322-987-65-4323-987654324'). In an SSN-labelled value it is claimed whatever
              // precedes it (T2 r2: '... 2024-987-65-4321-987654324'), so the walk goes on from it.
              SSN_DASHED_AT.lastIndex = next;
              const dashed = !ssnStarts.has(next) && SSN_DASHED_AT.exec(s);
              if (!ssnStarts.has(next) && !dashed) continue;
              if (dashed) claim(isItin(dashed[0].replace(/\D/g, '')) ? 'itin' : 'ssn', next, next + dashed[0].length);
              if (dm.index - g0 === 9 && (g0 === 0 || /[ \t]/.test(v.text[g0 - 1]))) {
                const kind = spec.accept(v.text.slice(g0, dm.index));
                if (kind) claim(kind, v.start + g0, v.start + dm.index);
              }
              // #3739 T2 r1: any other group (not 9 digits, not whitespace-bounded) is skipped, not the end of the search:
              // a later run glued to an SSN is still taken ('SSN: 123456789 2024-987-65-4321 987654322-987-65-4323').
              continue;
            }
            if (!ssnStarts.has(next)) continue;
            const kind = spec.accept(v.text.slice(0, dm.index));
            if (kind) claim(kind, v.start, v.start + dm.index);
            break;
          }
        }
      }
    }
  }

  const asOriginal = ({ kind, a, b }) => {
    const start = from[a];
    const end = to[b - 1];
    return { kind, start, end, length: end - start, mask: maskFor(kind, s.slice(a, b)) };
  };

  // 3h. The fail-open pass: candidates only, in priority order; addExtra keeps those nothing else claimed.
  const extra = [];
  for (const spec of EXTRA_SPECS) {
    for (const lm of s.matchAll(spec.label)) {
      const p = lm.index + lm[0].length;
      const v = extraValueAfter(s, p, window, spec);
      // the same value the rules above already read behind this label: they decided
      if (v && LABELLED.includes(spec) && valueAfter(s, p, window, spec.value)?.start === v.start) continue;
      const r = v && acceptValue(spec, v);
      if (!r) continue;
      const [a, b] = trimRange(s, v.start, r.end);
      // not for DIGIT_TOKEN: it joins groups over spaces, so the rest may be another number (an EIN beside a card)
      if (b > a) extra.push({ ...asOriginal({ kind: r.kind, a, b }), rest: spec.value !== DIGIT_TOKEN });
    }
  }
  // #4225: digits dash-glued to the SSN of a table cell are the rest of that cell ('987654321-1234 5678 9012', '987-65-4329-55').
  for (const at of ssnCells) {
    SSN_CELL_TAIL.lastIndex = at;
    const m = SSN_CELL_TAIL.exec(s);
    if (m) extra.push({ ...asOriginal({ kind: 'bank_account', a: at + m[0].length - m[1].length, b: at + m[0].length }), rest: true });
  }
  for (const lm of s.matchAll(NAME_DOB_LABEL)) {
    const p = lm.index + lm[0].length;
    const dateAfter = (from) => {
      const gap = /^[A-Za-z.,'*:=\t |\/-]*/.exec(s.slice(from, from + NAME_DOB_GAP))[0];
      NAME_DOB_DATE.lastIndex = from; // the date may start with a month name, which reads as part of the gap
      const d = NAME_DOB_DATE.exec(s.slice(0, from + gap.length + 32));
      return d && d.index <= from + gap.length ? d : null;
    };
    let d = null;
    let serial = null; // a last 4 read as a year: taken only when no real date follows
    for (let n = 0, from = p; n < 4; n++) { // past up to three numbers
      d = dateAfter(from);
      if (d && !(/^\d{4}[\/.-]/.test(d[0]) && !YEAR_FIRST.test(d[0]))) break;
      const number = NAME_DOB_NUMBER.exec(s.slice(from, from + NAME_DOB_GAP));
      if (!number) break;
      from += number[0].length;
      serial ??= d;
      d = null;
    }
    d ??= serial;
    if (d) extra.push({ ...asOriginal({ kind: 'dob', a: d.index, b: d.index + d[0].length }), rest: true });
  }

  return { findings: out.sort((x, y) => x.a - y.a).map(asOriginal), extra };
}

export function maskFor(kind, foldedValue) {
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
  const scanned = scan(src, opts);
  let findings = scanned.findings;
  // #3743 / #3744 (Paul 2026-12-12): the SSN dash-chain sweep (pii-ssn-sweep.js, the same code as Intake's
  // ssnSweepEdits; Intake's parity test checks the two give identical edits).
  // Round 0 reads the SOURCE (a finding may have swallowed the joiner: 'SSN 123-45-6789 - 2025-13-31' is claimed with
  // its ' -', which would hide the chain from a sweep of the output). An edit that overlaps no finding is added as is;
  // a raw SSN that a finding only partly covers (lib#140 T2 r1: a card claimed from its serial) still has every
  // digit the finding leaves clear hidden; a tail group a finding reaches is left to that finding.
  // Then rounds of the sweep over the masked OUTPUT, until nothing changes (bounded). An output edit maps back onto the
  // source; one that reaches into a mask absorbs that whole mask (its masked text kept).
  // KNOWN LIMIT (lib#140 T2 r1, SHOULD, no leak): a sweep mask can give detectPii new context on a second call
  // ('TIN 659-7\t85 670-742 62-8469*': a second maskText hides 9 more digits). The first call never shows a digit base
  // hid; a second call only hides more. Re-running detectPii here re-read unrelated context (table rows, years) and
  // broke pinned outputs, so it is not done.
  const asFinding = (kind, start, end, mask) => ({ kind, start, end, length: end - start, mask, source: 'ssn_sweep' });
  const kindOf = (cls) => (cls === 'ssn' ? 'ssn' : 'bank_account');
  {
    const add = [];
    let fi = 0;
    for (const e of ssnSweepEdits(src).edits) {
      while (fi < findings.length && findings[fi].end <= e.s) fi++;
      if (!(fi < findings.length && findings[fi].start < e.e)) { add.push(asFinding(kindOf(e.cls), e.s, e.e, e.repl)); continue; }
      const raw = /^XXX/.test(e.repl); // a raw SSN anchor: every uncovered digit hidden
      // a tail group a finding partly covers (lib#140 T2 r2): its uncovered part is hidden when it still holds 5+ digits
      // ('Ref 234-56-7891-1234 56789 4111 1111 1111 1111'); a year beside an SSN claim ('... 987654321 2024') stays.
      const min = raw ? 1 : 5;
      let at = e.s;
      for (let k = fi; k < findings.length && findings[k].start < e.e; k++) {
        if (findings[k].start > at) xClear(src, at, findings[k].start, kindOf(e.cls), add, asFinding, min);
        at = Math.max(at, findings[k].end);
      }
      if (at < e.e) xClear(src, at, e.e, kindOf(e.cls), add, asFinding, min);
    }
    if (add.length) findings = [...findings, ...add].sort((x, y) => x.start - y.start);
  }
  let out;
  ({ findings, out } = sweepOutput(src, findings, asFinding, kindOf));
  // #3998: the fail-open pass goes last, over what is still clear, so it cannot change what the steps above mask; its own
  // SSN masks can anchor a dash chain ('**SSN:** 123456789-987654321'), so the output is swept again.
  // Then the masked output is read again, as a second call would, until nothing is added (bounded): a mask can uncover the
  // next value ('Passport=021000021-4111 1111 1111 1111'). The older rules join in only once this pass has added a mask, so a
  // text it does not touch keeps exactly the output main gives.
  let cands = scanned.extra;
  let added = false;
  let last = null; // the latest re-read and the text it read: the #4225 loop below starts from it instead of reading twice
  for (let round = 0; round < 5; round++) {
    const next = addExtra(src, findings, cands);
    if (next !== findings) { added = true; ({ findings, out } = sweepOutput(src, next, asFinding, kindOf)); } else if (round) break;
    if (!findings.length) break; // nothing masked: the output is the source, and a second read would find the same nothing
    const again = scan(out, opts, { reread: !added });
    last = added ? null : { out, again };
    cands = toSource(out, findings, added ? [...again.findings, ...again.extra] : again.extra);
  }
  // #4225: a value beside another one ('PIN 12345-4111 1111 1111 1111', 'SSN 000123456789 987-65-4321', a second street
  // line under one label) is readable only once its neighbour is a mask, so every text is read again by all the rules
  // except the table pairing (3a'): the row under a table reads as another row once the row above is masked, and an order
  // or phone line there must stay. Add-only, like the loop above.
  for (let round = 0; findings.length && round < 8; round++) {
    const again = last?.out === out ? last.again : scan(out, opts, { reread: true });
    const next = addExtra(src, findings, toSource(out, findings, [...again.findings, ...again.extra]));
    if (next === findings) break;
    ({ findings, out } = sweepOutput(src, next, asFinding, kindOf));
  }
  const counts = emptyCounts();
  for (const f of findings) counts[COUNT_KEY_OF[f.kind]] += 1;
  return { text: out, findings, counts };
}

// The house number a street starts at: the name after it may itself be a number ('12 5th Ave', '12 34th St').
const STREET_AT_END = /(?<![0-9A-Za-z-])\d{1,6}(?:-\d{1,5})?[A-Za-z]?[ \t]+(?:[A-Za-z]|\d{1,3}(?:st|nd|rd|th)(?![A-Za-z])).*$/is;

/** Candidates found in the masked output, on source offsets: only what lies outside every mask, so digits still clear. */
function toSource(out, findings, cands) {
  const map = outMap(findings);
  const back = [];
  const push = (c, start, end) => {
    const [a, b] = [map.at(start), map.at(end - 1)];
    if (!a.inside && !b.inside && a.i === b.i) back.push({ ...c, start: map.toSrc(start), end: map.toSrc(end - 1) + 1 });
    // #4225: a street that reads from a number before a mask ('94105 XXXX-XXXX-XXXX-4444  12 Main St') is the part after it
    else if (c.kind === 'address' && !b.inside && b.i >= 0) {
      const tail = out.slice(map.outEnd[b.i], end);
      const street = STREET_AT_END.exec(tail);
      if (street && !isItemLine(tail.slice(0, street.index), street[0])) push(c, map.outEnd[b.i] + street.index, end);
    }
  };
  for (const c of cands) {
    if (!c.rest) { push(c, c.start, c.end); continue; }
    const [a, b] = [map.at(c.start), map.at(c.end - 1)];
    if (!a.inside && !b.inside && a.i === b.i) push(c, c.start, c.end);
    else for (const g of out.slice(c.start, c.end).matchAll(/\p{Nd}+/gu)) push(c, c.start + g.index, c.start + g.index + g[0].length);
  }
  return back;
}

/** Rounds of the SSN sweep over the masked output, until nothing changes (bounded). Returns {findings, out}. */
function sweepOutput(src, findings, asFinding, kindOf) {
  let out = applyFindings(src, findings);
  for (let round = 0; round < 4; round++) {
    const map = outMap(findings);
    const edits = [
      ...ssnSweepEdits(out).edits.map((e) => ({ s: e.s, e: e.e, repl: e.repl, kind: kindOf(e.cls) })),
    ].sort((x, y) => x.s - y.s || y.e - x.e);
    if (!edits.length) break;
    const add = [];
    const absorbed = new Set();
    let last = -1;
    for (const e of edits) {
      if (e.s < last) continue; // overlaps an edit already taken this round
      let A = e.s;
      let B = e.e;
      const ia = map.at(A);
      if (ia.inside) A = map.outStart[ia.i];
      const ib = map.at(B - 1);
      if (ib.inside) B = map.outEnd[ib.i];
      if (A < last) continue;
      const repl = out.slice(A, e.s) + e.repl + out.slice(e.e, B);
      if (repl === out.slice(A, B)) continue;
      let i0 = map.at(A).i; // first finding at or after A
      if (!map.at(A).inside) i0 += 1;
      const startSrc = map.toSrc(A);
      const endSrc = map.toSrc(B);
      for (let k = Math.max(0, i0); k < findings.length && map.outStart[k] < B; k++) absorbed.add(k);
      add.push(asFinding(e.kind, startSrc, endSrc, repl));
      last = B;
    }
    if (!add.length) break;
    findings = [...findings.filter((_, k) => !absorbed.has(k)), ...add].sort((x, y) => x.start - y.start);
    out = applyFindings(src, findings);
  }
  return { findings, out };
}

/** Mask every digit of src[a, b) left clear next to a finding (kept as one finding with its other characters). */
function xClear(src, a, b, kind, add, asFinding, min = 1) {
  const seg = src.slice(a, b);
  if ((seg.match(/\p{Nd}/gu) || []).length < min) return;
  add.push(asFinding(kind, a, b, seg.replace(/\p{Nd}/gu, 'X')));
}

// One pass left to right (findings never overlap and are sorted by start); re-slicing the whole string once per
// finding was quadratic on long documents (#3544).
function applyFindings(src, findings) {
  const parts = [];
  let at = 0;
  for (const f of findings) { parts.push(src.slice(at, f.start), f.mask); at = f.end; }
  parts.push(src.slice(at));
  return parts.join('');
}

/**
 * Output <-> source offsets for sorted, non-overlapping findings. at(o) binary-searches the last finding whose masked
 * text starts at or before output offset o (i = -1 when none) and says whether o is inside its mask; toSrc(o) maps an
 * output offset outside every mask, or a mask's start / end, to the source. O(log n) per lookup (lib#140 T2 r1: the
 * linear scan per edit was quadratic on dense input).
 */
function outMap(findings) {
  const n = findings.length;
  const outStart = new Array(n);
  const outEnd = new Array(n);
  const shiftAfter = new Array(n); // src - out, after finding k
  let shift = 0;
  for (let k = 0; k < n; k++) {
    const f = findings[k];
    outStart[k] = f.start - shift;
    outEnd[k] = outStart[k] + f.mask.length;
    shift += (f.end - f.start) - f.mask.length;
    shiftAfter[k] = shift;
  }
  const at = (o) => {
    let lo = 0;
    let hi = n - 1;
    let i = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (outStart[mid] <= o) { i = mid; lo = mid + 1; } else hi = mid - 1; }
    return { i, inside: i >= 0 && o < outEnd[i] };
  };
  const toSrc = (o) => {
    const { i, inside } = at(o);
    if (i < 0) return o;
    if (inside) return o === outStart[i] ? findings[i].start : findings[i].end; // only a mask's start is passed inside
    return o + shiftAfter[i];
  };
  return { outStart, outEnd, at, toSrc };
}

/** `first` as is, plus `second` wherever `first` leaves it clear: whole, or (where they overlap) its uncovered digits as X. */
function unionFindings(src, first, second) {
  const add = [];
  for (const f of second) {
    const over = first.filter((g) => g.start < f.end && g.end > f.start);
    if (!over.length) { add.push(f); continue; }
    const asFinding = (kind, start, end, mask) => ({ kind, start, end, length: end - start, mask });
    let at = f.start;
    for (const g of over) {
      if (g.start > at) xClear(src, at, g.start, f.kind, add, asFinding);
      at = Math.max(at, g.end);
    }
    if (at < f.end) xClear(src, at, f.end, f.kind, add, asFinding);
  }
  return [...first, ...add].sort((x, y) => x.start - y.start);
}

/**
 * Make a file or archive-member NAME safe to show/store: every PII pattern maskText would mask is masked; path
 * separators, '..' and control characters are neutralised; the extension is kept. Pure.
 */
export function sanitizeFilename(name) {
  let n = String(name ?? '').replace(/[\p{Cf}͏᠎]/gu, '');
  // Underscores, slashes and hyphens between fields hide values from the label window, and a label can be glued to
  // its value ('acct000123456789'): look at a spaced-out copy. If anything is found there, the masked spaced copy
  // is the result (its separators are spaces now, which is fine for a name).
  // Spacing also hides values ('12/03/1980' becomes '12 03 1980'), so what the name as written shows is masked in that copy
  // too (#3998 r1). Both views read the unmasked name: masking one first takes digits away from the other's match.
  const inserts = []; // offsets in n before which the spaced copy has one extra space
  const spaced = n.replace(/[_\/\\]/g, ' ')
    .replace(/(?<![A-Za-z])(ssn|itin|tin|acct|account|dob|routing|rtn|dl|passport|member|mrn)(?=\d)/gi, (label, _g, at) => { inserts.push(at + label.length); return `${label} `; })
    .replace(/(?<=\d)-(?=\d{4}-\d{2,3}-)/g, ' ');
  const viaSpaced = maskText(spaced).findings;
  const asWritten = maskText(n);
  if (viaSpaced.length) {
    const toSpaced = (i) => i + inserts.filter((p) => p <= i).length;
    const moved = asWritten.findings.map((f) => ({ ...f, start: toSpaced(f.start), end: toSpaced(f.end - 1) + 1 }));
    n = applyFindings(spaced, unionFindings(spaced, viaSpaced, moved));
  } else n = asWritten.text;
  n = n.replace(/[\u0000-\u001f\u007f\/\\]/g, '_').replace(/\.{2,}/g, '.');
  if (/^[._\s]*$/.test(n)) return '_';
  return n.length > 200 ? n.slice(0, 200 - (n.match(/\.[A-Za-z0-9]{1,8}$/)?.[0].length ?? 0)) + (n.match(/\.[A-Za-z0-9]{1,8}$/)?.[0] ?? '') : n;
}
