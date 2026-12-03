/**
 * pii-labelled-ssn.js — the LABELLED-SSN canonicaliser (tasks.db #3568, #2945 L4d). Moved here from Intake's
 * pii-guard (intake#416) so the lib is the single detector; Intake's guard and its local-gate residual scan call
 * countLabelledSsn instead of keeping their own copy.
 *
 * What it answers: "after an SSN / TIN / ITIN / Social Security label, is there a full SSN, or one with 5+ of its 9
 * digits still visible?" It is recall-biased on purpose (the caller refuses or holds on a hit; it never masks).
 * Pure, no I/O. Returns a count only, never a value or an offset.
 *
 * How it reads a value:
 *  1. Fold the text with the lib's foldText (NFKC, Unicode digits, every dash, zero-width / soft hyphen dropped) and
 *     map bullets (U+25CF, U+2022) to '*', a mask character.
 *  2. After each label, skip up to 12 non-digit characters (whitespace incl. a line break, punctuation, a word) and
 *     start at the first digit / mask character / '#' not inside a word. Read up to 32 characters of digits, mask
 *     characters and separators, and split on separators (whitespace . / - _ ( ) [ ] " ' #).
 *  3. Extra candidates (union, the plain reading is always tried too): a '#' / '*' label decoration followed by ':'
 *     or a space ('SSN #:', '**SSN:**', 'SSN*:') is skipped; '*emphasis*' around the value is stripped.
 *  4. Hit when the first groups add up to EXACTLY 9 digit / mask characters with 5+ digits (a single first group of 9+
 *     counts), or a 1-2 digit area + 2 + 4 digits that is not a valid MM-DD-YYYY / DD-MM-YYYY date.
 *  5. Not a hit: a value that starts with a date (M-D-YYYY, D-M-YYYY, YYYY-M-D with 1-2 digit month and day), so a
 *     trailing hour is never summed in; a 2-7 EIN after a BARE TIN label ('PAYER'S TIN 98-7654321'; after SSN /
 *     Social Security / ITIN a 2-7 value is an SSN); a 4-digit group right after 'ending' / 'last 4' (a last-4,
 *     never the start of a sum).
 */
import { foldText } from './pii-rules.js';

const SSN_LABEL = /(?<![a-z0-9])(?:ssn|ss\s*#|social\s+security(?:\s+(?:no\.?|number|#))?|itin|tin)(?![a-z])/gi;
const LABEL_GAP = /^[^\d]{0,12}?(?<![a-z])(?=[\dX*#])/i;
const VALUE_RUN = /^[\dX*#\s./\-_()[\]"']*/i;
const VALUE_SEP = /[\s./\-_()[\]"'#]+/;
const MARKER_SKIP = /^[#*]+(?=[\s:])[\s:#*]*/;
const EMPHASIS = /^(\*{1,3})([\dX][^*\n]*?)\1(?!\*)/i;
const LAST4_CUE = /(?<![a-z])(?:ending|ends?\s+(?:in|with)|last\s*(?:4|four))(?![a-z])/i;
const DM = /^\d{1,2}$/;
const YEAR = /^(?:19|20)\d\d$/;

const dateParts = (m, d, y) => +m >= 1 && +m <= 12 && +d >= 1 && +d <= 31 && YEAR.test(y);
const isDate = (a, b, y) => dateParts(a, b, y) || dateParts(b, a, y);
const startsWithDate = ([a = '', b = '', c = '']) =>
  (DM.test(a) && DM.test(b) && isDate(a, b, c)) || (DM.test(b) && DM.test(c) && YEAR.test(a) && dateParts(b, c, a));

/** The first consecutive groups whose lengths add up to exactly 9 (a first group of 9+ also counts), else null. */
function nineOf(groups) {
  if (groups[0]?.length >= 9) return groups[0].slice(0, 9);
  let acc = '';
  for (const g of groups) {
    acc += g;
    if (acc.length === 9) return acc;
    if (acc.length > 9) return null;
  }
  return null;
}

function hit(run, { bareTin, last4 }) {
  const groups = run.split(VALUE_SEP).filter(Boolean);
  if (startsWithDate(groups)) return false;
  const ein = bareTin && /^\d{2}$/.test(groups[0] || '') && /^\d{7}$/.test(groups[1] || '');
  const nine = ein || (last4 && /^\d{4}$/.test(groups[0] || '')) ? null : nineOf(groups);
  if (nine && /^[\dX*]{9}$/i.test(nine) && (nine.match(/\d/g) || []).length >= 5) return true;
  const [a, b, c] = groups;
  return /^\d{1,2}$/.test(a || '') && /^\d{2}$/.test(b || '') && /^\d{4}$/.test(c || '') && !isDate(a, b, c);
}

/**
 * Number of labelled SSN-class values in `text` that are unmasked or keep 5+ digits visible.
 * @param {unknown} text  anything; non-strings are read with String(), null / undefined as ''
 * @returns {number}
 */
export function countLabelledSsn(text) {
  const t = foldText(String(text ?? '')).s.replace(/[●•]/g, '*');
  let n = 0;
  for (const lm of t.matchAll(SSN_LABEL)) {
    const after = lm.index + lm[0].length;
    const rest = t.slice(after, after + 48);
    const gap = rest.match(LABEL_GAP);
    if (!gap) continue;
    const at = rest.slice(gap[0].length);
    const runs = [at.slice(0, 32).match(VALUE_RUN)[0]];
    const skip = at.match(MARKER_SKIP);
    if (skip) runs.push(at.slice(skip[0].length, skip[0].length + 32).match(VALUE_RUN)[0]);
    for (const r of [...runs]) { const e = r.match(EMPHASIS); if (e) runs.push(e[2]); }
    const opts = { bareTin: /^tin$/i.test(lm[0]), last4: LAST4_CUE.test(gap[0]) };
    if (runs.some((r) => hit(r, opts))) n += 1;
  }
  return n;
}
