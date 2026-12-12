/**
 * pii-ssn-sweep.js — #3743 / #3744 (Paul 2026-12-12): the FINAL fail-closed SSN dash-chain sweep.
 *
 * KEEP IN STEP WITH Intake's own copy (intake src/lib/pii-redact.js ssnSweepEdits). Intake's
 * tests/pii-ssn-sweep-parity-3743.test.js (added with Intake's lib-pin move) runs SSN_SWEEP_VECTORS plus a seeded fuzz
 * through BOTH and requires identical
 * edits, so the two cannot drift silently. maskText (pii-rules.js) applies it LAST, on its own output.
 * Pure, synchronous, linear. Returns edits {s, e, repl, cls: 'ssn'|'account', complete} on the input's offsets.
 */
const SSN_VALID_GROUP = /^(?!000)\d{3}-(?!00)\d{2}-(?!0000)\d{4}$/;
const last4 = (digits) => digits.slice(-4);

export const isDateTriple = (a, b, c) => {
  const ymd = /^(19|20)\d\d$/.test(a) && /^\d{1,2}$/.test(b) && /^\d{1,2}$/.test(c) && +b >= 1 && +b <= 12 && +c >= 1 && +c <= 31;
  const mdy = /^\d{1,2}$/.test(a) && /^\d{1,2}$/.test(b) && /^(19|20)\d\d$/.test(c) && +a >= 1 && +a <= 12 && +b >= 1 && +b <= 31;
  return ymd || mdy;
};

// #3744 (intake#450 Tier 2 lenses B + C; Paul 2026-12-12): a FINAL fail-closed sweep for SSN dash chains the stages
// above miss. It reads a same-length view of the text (Unicode dashes U+2010-2015 / U+2212 / U+FE58 / U+FE63 / U+FF0D
// read as '-', NBSP / U+2007 / U+202F as a space, full-width digits as ASCII), so every offset maps 1:1 onto the input.
// Anchors:
//  - a RAW valid 3-2-4 SSN whose separators include at least one dash (up to 3 spaces / tabs around it), or a spaced
//    3 2 4 that is dash-glued to a following group. Masked (area + group to X, serial kept) even inside a longer
//    reference: 'Ref 234-56-7891-1234' -> 'Ref XXX-XX-7891-1234' (Paul (1), reverses the #3738 pinned-clear case).
//    A letter in front does not hide it ('TAX234-56-7891').
//  - an already MASKED SSN in any common shape: XXX-XX-1234, xxx-xx-1234, ***-**-1234, XXX XX 1234, XXXX1234, XXXXX1234,
//    ****1234 (not masked again).
// Around each anchor, digit groups glued by a dash (1-3 dashes, up to 8 spaces / tabs / line breaks around them) are
// read in both directions; a group may hold single spaces, commas or letters between its digits ('1234 56789',
// '1234a56789', '1234,56789'). When those groups hold 5+ digits between them, each is masked as #3741 does (9 digits
// XXXXX####, 5+ ****####, shorter ****). A valid date right after the anchor behind a SPACED dash is kept and ends the
// walk (Paul (2)). Linear: bounded quantifiers, one forward walk per anchor that starts past the previous walk, and a
// 160-char backward window.
const SWEEP_ROUNDS = 4;
const SWEEP_DASHES = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;
const SWEEP_SPACES = /[\u00A0\u2007\u202F]/g;
const SWEEP_WIDE = /[\uFF10-\uFF19]/g;
function sweepView(text) {
  return text.replace(SWEEP_DASHES, '-').replace(SWEEP_SPACES, ' ').replace(SWEEP_WIDE, (c) => String.fromCharCode(c.charCodeAt(0) - 0xff10 + 48));
}
const SWEEP_SEP = String.raw`(?:[ \t]{0,3}-[ \t]{0,3}|[ \t]{1,3})`;
const SWEEP_RAW = new RegExp(String.raw`(?<!\d)(\d{3})(${SWEEP_SEP})(\d{2})(${SWEEP_SEP})(\d{4})(?!\d)`, 'g');
const SWEEP_MASKED = /(?<![\d*])(?:[Xx*]{3}(?:[ \t]{0,3}-[ \t]{0,3}|[ \t]{1,3})[Xx*]{2}(?:[ \t]{0,3}-[ \t]{0,3}|[ \t]{1,3})|[Xx*]{4,5})(\d{4})(?!\d)/g;
const SWEEP_JOIN = /[ \t\r\n]{0,8}-{1,3}[ \t\r\n]{0,8}/y;
const SWEEP_GROUP = /\d+(?:(?:[ ,]|[A-Za-z])\d+)*/y; // after a RAW SSN: a tail split by one space / comma / letter
const SWEEP_GROUP_STRICT = /\d+/y; // after a masked value, and backward: digits only
const SWEEP_DATE = /([ \t\r\n]{0,8}-{1,3}[ \t\r\n]{0,8})(\d{1,4})-(\d{1,2})-(\d{1,4})(?![\d-]|[ \t\r\n]{0,8}-{1,3}[ \t\r\n]{0,8}\d)/y;
const SWEEP_BACK = /(?<!\d)(\d+)([ \t\r\n]{0,8}-{1,3}[ \t\r\n]{0,8})$/;
// The group is the serial of a masked SSN only when glued straight to the mask ('XXXX7891', 'XX-7891', 'XX 7891'); a
// word ending in x ('Tax ', 'Box ', 'Amex ') or a '* ' bullet is not a mask (T2 r1).
const SWEEP_AFTER_MASK = /(?:[Xx*]|[Xx*]{2}[ \t]{0,3}-?[ \t]{0,3})$/;
function tailMask(t) {
  const digits = t.replace(/\D/g, '');
  if (digits.length === 9) return { repl: `XXXXX${last4(digits)}`, cls: 'ssn' };
  if (digits.length >= 5) return { repl: `****${last4(digits)}`, cls: 'account' };
  return { repl: '****', cls: 'account' };
}
export function ssnSweepEdits(text, { normalize = false } = {}) {
  const edits = [];
  let ssn = 0;
  let account = 0;
  if (typeof text !== 'string' || text.length < 8) return { edits, ssn, account };
  const v = sweepView(text);
  if (!v.includes('-')) return { edits, ssn, account };
  const anchors = [];
  for (const m of v.matchAll(SWEEP_RAW)) {
    if (!SSN_VALID_GROUP.test(`${m[1]}-${m[3]}-${m[5]}`)) continue;
    const dashed = m[2].includes('-') || m[4].includes('-');
    const end = m.index + m[0].length;
    if (!dashed) { SWEEP_JOIN.lastIndex = end; const j = SWEEP_JOIN.exec(v); SWEEP_GROUP.lastIndex = j ? end + j[0].length : 0; if (!j || !SWEEP_GROUP.exec(v)) continue; }
    const a = m.index;
    // One edit over the whole SSN (so a rendering-union sees one member per SSN): area + group to X, separators kept as
    // written (in a tracked union run as '-', the form every other stage writes), serial kept.
    const sep1 = normalize ? '-' : text.slice(a + 3, a + 3 + m[2].length);
    const sep2 = normalize ? '-' : text.slice(a + 5 + m[2].length, a + 5 + m[2].length + m[4].length);
    const serial = normalize ? m[5] : text.slice(end - 4, end);
    anchors.push({ s: a, e: end, raw: `XXX${sep1}XX${sep2}${serial}` });
  }
  for (const m of v.matchAll(SWEEP_MASKED)) anchors.push({ s: m.index, e: m.index + m[0].length, raw: null });
  if (!anchors.length) return { edits, ssn, account };
  anchors.sort((x, y) => x.s - y.s);
  let walkedTo = 0;
  for (const an of anchors) {
    if (an.raw) { edits.push({ s: an.s, e: an.e, repl: an.raw, cls: 'ssn', complete: true }); ssn += 1; }
    if (an.s < walkedTo) continue;
    const groups = [];
    // forward
    let at = an.e;
    for (;;) {
      SWEEP_DATE.lastIndex = at;
      const d = SWEEP_DATE.exec(v);
      if (d && /^[ \t\r\n]+-{1,3}[ \t\r\n]+$/.test(d[1]) && isDateTriple(d[2], d[3], d[4])) break; // spaced BOTH sides (T2 r1)
      SWEEP_JOIN.lastIndex = at;
      const j = SWEEP_JOIN.exec(v);
      if (!j) break;
      const G = an.raw ? SWEEP_GROUP : SWEEP_GROUP_STRICT;
      G.lastIndex = at + j[0].length;
      const g = G.exec(v);
      if (!g) break;
      groups.push({ s: g.index, e: g.index + g[0].length });
      at = g.index + g[0].length;
    }
    walkedTo = at;
    // backward (bounded window)
    let left = an.s;
    for (let k = 0; k < 20; k++) {
      const lo = Math.max(0, left - 160);
      const b = SWEEP_BACK.exec(v.slice(lo, left));
      if (!b) break;
      const gs = lo + b.index;
      // the serial of a masked SSN (always exactly 4 digits), not a run (T2 r2: '**Tax** 123456789', 'TAX123456789')
      if (b[1].length === 4 && SWEEP_AFTER_MASK.test(v.slice(Math.max(0, gs - 8), gs))) break;
      groups.push({ s: gs, e: gs + b[1].length });
      left = gs;
    }
    let clear = 0;
    for (const g of groups) clear += (v.slice(g.s, g.e).match(/\d/g) || []).length;
    if (clear < 5) continue;
    for (const g of groups) {
      const { repl, cls } = tailMask(v.slice(g.s, g.e));
      edits.push({ s: g.s, e: g.e, repl, cls, complete: true });
      if (cls === 'ssn') ssn += 1; else account += 1;
    }
  }
  edits.sort((x, y) => x.s - y.s || x.e - y.e);
  const out = [];
  let last = -1;
  for (const ed of edits) { if (ed.s < last) continue; out.push(ed); last = ed.e; }
  return { edits: out, ssn, account };
}

// Shared vectors: the sweep ALONE on each input (generated from Intake's implementation, reviewed by hand).
export const SSN_SWEEP_VECTORS = Object.freeze([
  { input: "234-56-7891--123456789", want: "XXX-XX-7891--XXXXX6789" },
  { input: "SSN 234-56-7891 -- 123456789", want: "SSN XXX-XX-7891 -- XXXXX6789" },
  { input: "SSN 234-56-7891    -    123456789", want: "SSN XXX-XX-7891    -    XXXXX6789" },
  { input: "SSN 234-56-7891\t\t\t\t-\t\t\t\t123456789", want: "SSN XXX-XX-7891\t\t\t\t-\t\t\t\tXXXXX6789" },
  { input: "SSN 234-56-7891\n-123456789", want: "SSN XXX-XX-7891\n-XXXXX6789" },
  { input: "xxx-xx-7891-123456789", want: "xxx-xx-7891-XXXXX6789" },
  { input: "***-**-7891-123456789", want: "***-**-7891-XXXXX6789" },
  { input: "XXXX7891-123456789", want: "XXXX7891-XXXXX6789" },
  { input: "****7891-123456789", want: "****7891-XXXXX6789" },
  { input: "234-56-7891-1234 56789", want: "XXX-XX-7891-XXXXX6789" },
  { input: "234-56-7891-1234a56789", want: "XXX-XX-7891-XXXXX6789" },
  { input: "234-56-7891-1234,56789", want: "XXX-XX-7891-XXXXX6789" },
  { input: "234-56 7891-123456789", want: "XXX-XX 7891-XXXXX6789" },
  { input: "234 56 7891-123456789", want: "XXX XX 7891-XXXXX6789" },
  { input: "Ref 234-56-7891-1234", want: "Ref XXX-XX-7891-1234" },
  { input: "Order 123-45-6789-1234", want: "Order XXX-XX-6789-1234" },
  { input: "ITIN letter re: order 123-45-6789-0001", want: "ITIN letter re: order XXX-XX-6789-0001" },
  { input: "SSN 234\u201356\u20137891-123456789", want: "SSN XXX\u2013XX\u20137891-XXXXX6789" },
  { input: "SSN 234\u201456\u20137891", want: "SSN XXX\u2014XX\u20137891" },
  { input: "SSN 234\u221256\u22127891-123456789", want: "SSN XXX\u2212XX\u22127891-XXXXX6789" },
  { input: "SSN 234 \u2013 56 \u2013 7891", want: "SSN XXX \u2013 XX \u2013 7891" },
  { input: "\uff12\uff13\uff14-\uff15\uff16-\uff17\uff18\uff19\uff11", want: "XXX-XX-\uff17\uff18\uff19\uff11" },
  { input: "TAX234-56-7891-98765432", want: "TAXXXX-XX-7891-****5432" },
  { input: "BOX234-56-7891-98765432", want: "BOXXXX-XX-7891-****5432" },
  { input: "XXX XX XXX-XX-1234-98765", want: "XXX XX XXX-XX-1234-****8765" },
  { input: "Ref 123456789--234-56-7891", want: "Ref XXXXX6789--XXX-XX-7891" },
  { input: "W-2 XXX-XX-1234 - 2025-01-31", want: "W-2 XXX-XX-1234 - 2025-01-31" },
  { input: "W-2 123-45-6789 - 2025-01-31", want: "W-2 XXX-XX-6789 - 2025-01-31" },
  { input: "1099-NEC XXX-XX-1234 - 2025-01-31", want: "1099-NEC XXX-XX-1234 - 2025-01-31" },
  { input: "SSN 123-45-6789 - 01-31-2025", want: "SSN XXX-XX-6789 - 01-31-2025" },
  { input: "SSN 123-45-6789 -2025-01-31", want: "SSN XXX-XX-6789 -****-****-****" },
  { input: "SSN 123-45-6789-2025-01-31", want: "SSN XXX-XX-6789-****-****-****" },
  { input: "SSN 123-45-6789 - 2025-13-31", want: "SSN XXX-XX-6789 - ****-****-****" },
  { input: "SSN 123-45-6789 - 2025-01-31-98765", want: "SSN XXX-XX-6789 - ****-****-****-****8765" },
  { input: "Call 415-555-1234", want: "Call 415-555-1234" },
  { input: "Invoice 2024-12-08", want: "Invoice 2024-12-08" },
  { input: "Order 112-3456789-1234567", want: "Order 112-3456789-1234567" },
  { input: "EIN 12-3456789", want: "EIN 12-3456789" },
  { input: "ZIP 95020-1234", want: "ZIP 95020-1234" },
  { input: "Page 1 of 3 - 2025-01-31", want: "Page 1 of 3 - 2025-01-31" },
  { input: "000-12-3456-123456789", want: "000-12-3456-123456789" },
  { input: "123-45-678 is not an SSN", want: "123-45-678 is not an SSN" },
  { input: "Account 287-52-3518-695-11-5775-123456789", want: "Account XXX-XX-3518-****-****-****-XXXXX6789" },
  { input: "TAX234-56-7891 - 98765432", want: "TAXXXX-XX-7891 - ****5432" },
  { input: "Fedex234-56-7891 -- 123456789", want: "FedexXXX-XX-7891 -- XXXXX6789" },
  { input: "Tax 123456789--234-56-7891", want: "Tax XXXXX6789--XXX-XX-7891" },
  { input: "Max 987654321 \u2013 ****1234", want: "Max XXXXX4321 \u2013 ****1234" },
  { input: "box 12345 \u2013 67890 \u2013 234-56-7891", want: "box ****2345 \u2013 ****7890 \u2013 XXX-XX-7891" },
  { input: "SSN 123-45-6789- 01-31-1960", want: "SSN XXX-XX-6789- ****-****-****" },
  { input: "Passcode 482913\n- 123-45-6789", want: "Passcode ****2913\n- XXX-XX-6789" },
  { input: "Routing 021000021-234-56-7891-12345678901", want: "Routing XXXXX0021-XXX-XX-7891-****8901" },
  { input: "Ref 123-45-6789-12345678", want: "Ref XXX-XX-6789-****5678" },
]);
