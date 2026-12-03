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
 *  3. Extra starts (union, the plain reading is always tried too): a '#' / '*' label decoration followed by ':' or a
 *     space ('SSN #:', '**SSN:**', 'SSN*:') is skipped, never a '*' after it (that is the value's own emphasis or
 *     mask); up to three hops. Emphasis stars (1-3, balanced or not) are trimmed from the value's ends.
 *  4. Hit when the first groups add up to EXACTLY 9 digit / mask characters with 5+ digits (a single first group of 9+
 *     counts), or a 1-2 digit area + 2 + 4 digits that is not a valid MM-DD-YYYY / DD-MM-YYYY date.
 *  5. A leading date (M-D-YYYY, D-M-YYYY, YYYY-M-D with 1-2 digit month and day) is dropped and the groups after it
 *     are still read, so a trailing hour is never summed in but an SSN after the date still counts. Not a hit: a 2-7 EIN after a BARE TIN label ('PAYER'S TIN 98-7654321'; after SSN /
 *     Social Security / ITIN a 2-7 value is an SSN); a 4-digit group right after 'ending' / 'last 4' (the cue is read
 *     digit included; a last-4 is never the start of a sum).
 *  The label alternation is pii-rules.js SSN_LABEL_ALTERNATION, shared with the lib's own ssn rule.
 */
import { foldText, SSN_LABEL_ALTERNATION } from './pii-rules.js';

const SSN_LABEL = new RegExp(`(?<![a-z0-9])(?:${SSN_LABEL_ALTERNATION})(?![a-z])`, 'gi');
const LABEL_GAP = /^[^\d]{0,12}?(?<![a-z])(?=[\dX*#])/i;
const VALUE_RUN = /^[\dX*#\s./\-_()[\]"'|]*/i;
const VALUE_SEP = /[\s./\-_()[\]"'#|]+/;
// A '#' / '*' label decoration directly followed by ':' or a space ('SSN #:', '**SSN:**', 'SSN*:'). It never eats a
// '*' after the ':' / space: that is the value's own emphasis or mask (intake#418 r1 F1).
const MARKER_SKIP = /^[#*]+(?=[\s:])[\s:]*/;
const LAST4_CUE = /(?<![a-z])(?:ending|ends?\s+(?:in|with)|last\s*(?:4|four))(?![a-z])/i;
// The last-4 cue right after the label, digit included ('SSN last 4 6789'), so LABEL_GAP never stops on its '4'.
const LAST4_PREFIX = /^[^\d]{0,12}?(?<![a-z])(?:ending(?:\s+in)?|ends?\s+(?:in|with)|last\s*(?:4|four))(?![a-z\d])/i;
const DM = /^\d{1,2}$/;
const YEAR = /^(?:19|20)\d\d$/;
const MAX_EMPHASIS = 3; // '*' .. '***' around a value

const dateParts = (m, d, y) => +m >= 1 && +m <= 12 && +d >= 1 && +d <= 31 && YEAR.test(y);
const isDate = (a, b, y) => dateParts(a, b, y) || dateParts(b, a, y);
const startsWithDate = ([a = '', b = '', c = '']) =>
  (DM.test(a) && DM.test(b) && isDate(a, b, c)) || (DM.test(b) && DM.test(c) && YEAR.test(a) && dateParts(b, c, a));
const lead = (g = '') => g.replace(/^\*{1,3}/, '');
const trail = (g = '') => g.replace(/\*{1,3}$/, '');

/**
 * Every 9-character reading of the first groups: emphasis stars (up to 3) may be trimmed from the front of the first
 * group and from the end of the group that completes the nine. Trimming only removes '*', so it never adds a digit.
 */
function nines(groups) {
  const out = [];
  for (let k = 0; k <= MAX_EMPHASIS; k += 1) {
    if (k > 0 && !groups[0]?.startsWith('*'.repeat(k))) break;
    const gs = [groups[0]?.slice(k) ?? '', ...groups.slice(1)];
    if (gs[0].length >= 9) { out.push(gs[0].slice(0, 9)); continue; }
    let acc = '';
    for (const g of gs) {
      const before = acc;
      acc += g;
      if (acc.length === 9) { out.push(acc); break; }
      if (acc.length > 9) {
        const over = acc.length - 9;
        if (over <= MAX_EMPHASIS && g.endsWith('*'.repeat(over))) out.push((before + g).slice(0, 9));
        break;
      }
    }
  }
  return out;
}

function hit(run, { bareTin, last4 }) {
  let groups = run.split(VALUE_SEP).filter(Boolean);
  // A leading date (with its hour after it) is never summed in; it is DROPPED and the groups after it are still read,
  // so 'SSN 11/22/1999 123-45-6789' counts (lib#129 r1 F1).
  for (let i = 0; i < 3 && groups.length; i += 1) {
    const g = [lead(groups[0]), groups[1], groups[2]];
    if (startsWithDate(g)) { groups = groups.slice(3); continue; }
    // a bare emphasis group ('**' of '**SSN:** **12/03/2026 9:41**') in front of a date goes with it
    if (/^\*{1,3}$/.test(groups[0]) && startsWithDate(groups.slice(1, 4))) { groups = groups.slice(4); continue; }
    break;
  }
  if (!groups.length) return false;
  const g0 = lead(groups[0]);
  const ein = bareTin && /^\d{2}$/.test(g0) && /^\d{7}$/.test(trail(groups[1]));
  if (ein || (last4 && /^\d{4}$/.test(trail(g0)))) return false;
  if (nines(groups).some((n) => /^[\dX*]{9}$/i.test(n) && (n.match(/\d/g) || []).length >= 5)) return true;
  const [a, b, c] = [g0, groups[1], trail(groups[2])];
  return /^\d{1,2}$/.test(a) && /^\d{2}$/.test(b || '') && /^\d{4}$/.test(c || '') && !isDate(a, b, c);
}

/**
 * Where a value can start after a label: past the label gap, and again past each '#' / '*' label decoration (up to
 * three hops), each with whether a last-4 cue came before it.
 */
function valueStarts(rest) {
  const starts = [];
  let s = rest;
  let last4 = false;
  for (let hop = 0; hop < 3; hop += 1) {
    const cue = s.match(LAST4_PREFIX);
    if (cue) { last4 = true; s = s.slice(cue[0].length); }
    const gap = s.match(LABEL_GAP);
    if (!gap) break;
    last4 = last4 || LAST4_CUE.test(gap[0]);
    const at = s.slice(gap[0].length);
    starts.push({ at, last4 });
    const skip = at.match(MARKER_SKIP);
    if (!skip) break;
    s = at.slice(skip[0].length);
  }
  return starts;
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
    const bareTin = /^tin$/i.test(lm[0]);
    const starts = valueStarts(t.slice(after, after + 64));
    if (starts.some(({ at, last4 }) => hit(at.slice(0, 40).match(VALUE_RUN)[0], { bareTin, last4 }))) n += 1;
  }
  return n;
}
