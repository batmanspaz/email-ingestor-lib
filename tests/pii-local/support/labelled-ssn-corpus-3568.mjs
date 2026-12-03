// #2945 / tasks.db #3568 — corpus for the LABELLED-SSN canonicaliser (pii-labelled-ssn.js), moved here from Intake's
// pii-guard so the lib is the single detector. Copied from intake tests/fixtures/pii-guard-corpus-3568.js (the strings
// every Tier 2 round of intake#412 r1-r3, #415 and #416 r1-r3 reported, verbatim): LABELLED_LEAKS is its SSN_LEAKS
// minus the 13 UNLABELLED strings (Intake's own unlabelled passes catch those); CLEAN is its CLEAN list, unchanged.
// Change both files together. SYNTHETIC values only.

/** Each holds an SSN / TIN / ITIN / Social Security label and a full or 5+-digit-visible SSN after it. */
export const LABELLED_LEAKS = Object.freeze([
  "SSN 123-45-6789 1985",
  "SSN: 123456789 50000",
  "SSN 123-45-6789 - 2 dependents",
  "SSN XXX-X5-6789 2024",
  "SSN XXX-X5-6789",
  "SSN 123.45.6789",
  "SSN 123/45/6789",
  "Name: Jane Doe   SSN\nJane   123 45 6789",
  "{\"employee_ssn\":\"123456789\"}",
  "{\"recipient_tin\":\"123456789\",\"amount\":1200}",
  "SSN 123-45-678X",
  "SSN 123-45-X789",
  "SSN 123-4X-6789",
  "SSN 123-X5-6789",
  "SSN 12X-45-6789",
  "SSN 1X3-45-6789",
  "SSN 12345678X",
  "SSN 123X56789",
  "TIN 123-45-678X",
  "Social Security 123-4X-6789",
  "ssn=123456789",
  "https://x.example/f?ssn=123456789",
  "SSN (123456789)",
  "SSN [123456789]",
  "SSN/123456789",
  "SSN <123456789>",
  "SSN '123456789'",
  "SSN \"123456789\"",
  "Social Security (123456789)",
  "SSN (1 2 3-4 5-6 7 8 9)",
  "ssn=1 2 3 4 5 6 7 8 9",
  "ssn|123456789",
  "SSN: (1 2 3 4 5 6 7 8 9)",
  "SSN 12345XXXX",
  "Social Security Number: 12345XXXX",
  "SSN: 3-45-6789",
  "SSN 123-45-XXXX",
  "SSN 12-45-6789",
  "SSN 123 45 678X",
  "SSN: 123 45 678X",
  "SSN 123.45.678X",
  "SSN 1 2 3 4 5 6 7 8 X",
  "ssn=1 2 3 - 4 5 - 6 7 8 X",
  "SSN (1 2 3-4 5-6 7 8 X)",
  "SSN 123/45/678X",
  "SSN 123\u201345\u2013678X",
  "SSN:\n123-45-678X",
  "SSN:\n12345678X",
  "Social Security Number:\n123-45-678X",
  "SSN\n\n123-45-678X",
  "SSN\n123-45-XXXX",
  "SSN\r\n123-45-678X",
  "SSN:\r\n3-45-6789",
  "Your tin 3-45-6789 can",
  "SSN 123\u200b-45-678X",
  "SSN 123\u00ad45678X",
  "SSN \u0661\u0662\u0663-\u0664\u0665-\u0666\u0667\u0668X",
  "SSN 123-45-678\u25cf",
  "SSN 1 2 3\u200b4 5 6 7 8 X",
  "SSN 12345-678X",
  "SSN 12345 678X",
  "SSN 1234-5-678X",
  "SSN 12-345-678X",
  "SSN 1234 5678 X",
  "ssn: 123 45 67 8X",
  "SSN 12345-6789",
  "SSN 13.45.2026",
  "SSN ***-*5-6789",
  "SSN XXXX56789",
  "SSN #: 123-45-6789",
  "SSN 12-3456789",
  "SSN: 12-3456789",
  "ssn=12-3456789",
  "Social Security: 12-3456789",
  "ITIN 12-3456789",
  "SSN #: 123-45-678X",
  "SSN #: 123-45-XXXX",
  "SSN #: 12345XXXX",
  "**SSN:** 123-45-XXXX",
  "**SSN**: 123-45-XXXX",
  "*SSN:* 123-45-XXXX",
  "SSN*: 123-45-678X",
  "SSN: *123-45-678X*",
]);

/** Receipts, dates, date + hour, order numbers, EINs after a bare TIN label, last-4 + reference. */
export const CLEAN = Object.freeze([
  "Invoice #: 100234567\nTotal $42.10",
  "Customer ID 482910375",
  "payment of $45.10 is due 12-15-2026",
  "Your order 123456789 has shipped",
  "<20261203101530.123456789@mail.b.example>",
  "order 12345 6789 shipped",
  "Order #12345678",
  "Invoice #20261203",
  "Receipt #00482913 Thank you",
  "Store #1234 Trans #98765432",
  "Ticket *12345678",
  "#12345678",
  "Order 12345678X shipped",
  "Ref 1234X5678",
  "url=https://x.example/a?id=123456789",
  "Order 12345XXXX",
  "Ref 3-45-6789",
  "SSN XXX-XX-6789",
  "ITIN issued 03-15-2024",
  "SSN verified 12-15-2026",
  "SSN 2026-12-03 09:15",
  "TIN 2026-12-03 09:15",
  "ITIN 2026-12-03 10:30 appointment",
  "Call us at 415.555.1234",
  "Posted 2026/12/03",
  "Ref 12/03/2026",
  "TIN 12-03-2026 10:30 appointment",
  "SSN 12-03-2026 09:15",
  "ITIN: 03-15-2024",
  "ssn=12-15-2026",
  "tin 1-12-2026",
  "TIN 12-03-2026",
  "SSN verified 25-12-2026",
  "ITIN issued 15-03-2024",
  "SSN 31/12/2026",
  "TIN 12.03.2026",
  "PAYER'S TIN 98-7654321",
  "TIN 98-7654321",
  "SSN updated 12/03/2026 9:41 AM",
  "SSN verified 12.03.2026 9:30",
  "SSN updated 12-3-2026 10am",
  "SSN ending 6789 (12345)",
  "SSN updated 2026-12-03 9:41",
]);

/** The three findings open at intake#416 ec7fa34 (#3568); also inside LABELLED_LEAKS / CLEAN. */
export const R3_F1 = Object.freeze(["SSN 12-3456789","SSN: 12-3456789","ssn=12-3456789","Social Security: 12-3456789","ITIN 12-3456789"]);
export const R3_F2 = Object.freeze(["SSN #: 123-45-678X","SSN #: 123-45-XXXX","SSN #: 12345XXXX","**SSN:** 123-45-XXXX","**SSN**: 123-45-XXXX","*SSN:* 123-45-XXXX","SSN*: 123-45-678X","SSN: *123-45-678X*"]);
export const R3_F3 = Object.freeze(["SSN updated 12/03/2026 9:41 AM","SSN verified 12.03.2026 9:30","SSN updated 12-3-2026 10am","SSN ending 6789 (12345)","SSN updated 2026-12-03 9:41"]);

// ── lib#129 Tier 2 r1 (2026-12-03) ───────────────────────────────────────────────────────────────────────────────
// F1 (regression from R3 F3): a real SSN AFTER a leading date was skipped (the date check returned early).
export const L129_F1_SSN_AFTER_DATE = Object.freeze([
  'SSN 11/22/1999 123-45-6789', 'SSN: 03-15-2021 123-45-6789', 'SSN (issued 01/02/2003) 123-45-6789',
  'SSN 11/22/1999 123456789', 'SSN 11/22/1999 123-45-678X', 'SSN 2021-03-15 123-45-6789',
]);
// F2 (recall gap): dotted / abbreviated labels the lib's own pii-rules ssn label already knew (soc.?sec.?(no|#)).
export const L129_F2_DOTTED_LABELS = Object.freeze([
  'S.S.N. 123456789', 'Soc. Sec. No. 12345678X', 'Soc Sec # 123456789', 'S.S. No. 123456789',
  'S.S.N. 123-45-6789', 'Soc. Sec. No. 123-45-678X', 'Soc Sec # 123-45-6789', 'S.S. No. 123-45-6789',
  'Soc-Sec-No 123-45-6789', 'S-S-N 123-45-6789', 'Soc. Sec. # 123-45-XXXX', 'Social Sec. No. 123-45-6789',
]);

// ── intake#418 Tier 2 r1 (2026-12-03), root cause in this file ───────────────────────────────────────────────────
// F1: the label-marker skip ate the VALUE's opening stars, and unbalanced stars stayed on the last group.
export const I418_F1_VALUE_EMPHASIS = Object.freeze([
  '**SSN**: **123-45-678X**', '**SSN**: **123 45 678X**', '**SSN**: **123-45-XXXX**', '**SSN:** *123-45-678X*',
  'SSN #: *123-45-678X*', 'SSN #: *** 45 6789', 'SSN: *** 45 6789', 'SSN: 123-45-678X*', 'SSN: *123-45-678X',
]);
// F2 (NIT, clean): the 'last 4' cue must see the digit 4 itself.
export const I418_F2_LAST4_CLEAN = Object.freeze(['SSN last 4 6789 (1234)', 'SSN last 4 6789 2026', 'SSN last four 6789 2026']);

// ── Combinatorial corpus (Paul's convergence fix): labels x label decorations x separators x masks x value emphasis.
// Every LEAK combination holds a 9-character SSN with 5+ digits visible right after an SSN-class label; every CLEAN
// combination holds a date + hour, a last-4 + reference, or a fully masked value after the same labels.
export const COMBO_LABELS = Object.freeze([
  'SSN', 'ssn', 'SSNs', 'Social Security', 'Social Security No.', 'Social Security Number', 'Social Security #',
  'SS#', 'SS #', 'ITIN', 'TIN', 'SSN/ITIN', 'Soc. Sec. No.', 'Soc Sec #', 'Soc. Security No.', 'S.S.N.', 'S.S. No.',
  'Soc-Sec-No', 'Taxpayer ID Number',
]);
export const COMBO_DECORATIONS = Object.freeze([
  (l, v) => `${l} ${v}`, (l, v) => `${l}: ${v}`, (l, v) => `${l} #: ${v}`, (l, v) => `**${l}:** ${v}`,
  (l, v) => `**${l}**: ${v}`, (l, v) => `*${l}:* ${v}`, (l, v) => `${l}*: ${v}`, (l, v) => `${l}=${v}`,
  (l, v) => `${l}\n${v}`, (l, v) => `${l} - ${v}`, (l, v) => `| ${l} | ${v} |`, (l, v) => `${l}: (${v})`,
]);
export const COMBO_SEPARATORS = Object.freeze(['-', ' ', '.', '/', '', ' - ']);
export const COMBO_MASKS = Object.freeze([
  ['123', '45', '6789'], ['123', '45', '678X'], ['123', '45', 'XXXX'], ['XXX', 'X5', '6789'], ['***', '45', '6789'],
  ['123', '45', '****'], ['123', '4X', '6789'], ['●●●', '45', '6789'], ['123', '45', '••••'],
]);
export const COMBO_EMPHASIS = Object.freeze([(v) => v, (v) => `*${v}*`, (v) => `**${v}**`, (v) => `${v}*`, (v) => `*${v}`, (v) => `***${v}***`]);
export const COMBO_DATES = Object.freeze(['11/22/1999', '03-15-2021', '(issued 01/02/2003)', '2021-03-15', '1.2.2003']);
export const COMBO_CLEAN_VALUES = Object.freeze([
  'updated 12/03/2026 9:41 AM', 'verified 12.03.2026 9:30', 'updated 12-3-2026 10am', 'updated 2026-12-03 9:41',
  'ending 6789 (12345)', 'ending in 6789 2026', 'last 4 6789 (1234)', 'last 4 6789 2026', 'last four: 6789 (12345)',
  '***-**-6789', 'XXX-XX-6789', '*****6789', 'XXXXX6789', '***-**-****', 'on file', '12/03/2026 9:41',
  '*ending 6789* (12345)', '**updated 12/03/2026 9:41**',
]);

/** Every leak combination (deterministic order). */
export function comboLeaks() {
  const out = [];
  for (const l of COMBO_LABELS) for (const d of COMBO_DECORATIONS) for (const s of COMBO_SEPARATORS) {
    for (const m of COMBO_MASKS) for (const e of COMBO_EMPHASIS) out.push(d(l, e(m.join(s))));
  }
  // a date before the value (lib#129 F1) with each label, plain and decorated values
  for (const l of COMBO_LABELS) for (const dt of COMBO_DATES) for (const m of COMBO_MASKS) {
    for (const e of COMBO_EMPHASIS) out.push(`${l} ${dt} ${e(m.join('-'))}`, `${l}: ${dt} ${e(m.join(''))}`);
  }
  return out;
}
/** Every clean combination. */
export function comboClean() {
  const out = [];
  for (const l of COMBO_LABELS) for (const d of COMBO_DECORATIONS) for (const v of COMBO_CLEAN_VALUES) out.push(d(l, v));
  return out;
}

// ── lib#129 Tier 2 round 2 (2026-12-03) ─────────────────────────────────────────────────────────────────────────────
// F1 (regression, fails open): a line break between the label's words ('Social\nSecurity').
export const L129R2_F1_LABEL_LINE_BREAK = Object.freeze([
  'Social\nSecurity 123456789', 'Social\nSecurity 123-45-678X', 'Social\nSecurity: 12345XXXX',
  'Social\r\nSecurity Number: 123-45-678X', 'Your Social\nSecurity number is 123-45-67XX', 'SS\n# 123 45 6789',
]);
// F2: a date (and an hour) before the value, then , : ; or a short word.
export const L129R2_F2_DATE_THEN_PUNCT = Object.freeze([
  'SSN 12/03/2026, 123-45-678X', 'SSN verified 12/03/2026: 123-45-678X', 'SSN (12/03/2026): 12345678X',
  'SSN as of 12/03/2026 is 123-45-678X', 'SSN updated 12/03/2026 9:41 123-45-678X', 'SSN 12/03/2026 09:41 123-45-678X',
  'SSN 12/03/2026; 123-45-678X',
]);
// F3 (clean): a 2-7 EIN after a taxpayer-id label.
export const L129R2_F3_TAXPAYER_ID_EIN_CLEAN = Object.freeze([
  'Taxpayer Identification Number: 98-7654321', "Payer's Taxpayer ID Number 12-3456789", 'Taxpayer ID Number: 98-7654321',
]);
// F4 (clean): a star / bullet MASK run is never trimmed as emphasis; a bold date never becomes 9 digits.
export const L129R2_F4_MASK_AND_BOLD_DATE_CLEAN = Object.freeze([
  'SSN: ***-**-6789\n123 Main St', 'SSN: ***-**-6789 1', 'SSN ***-**-6789 (2 dependents)', 'SSN: *****6789\n123 Main',
  '| SSN | ***-**-6789 | 30 |', 'Employee SSN ***-**-6789\n401 K contribution', 'SSN: •••-••-6789 12', 'SSN: **12/03/2026**',
  'SSN updated: **12/03/2026**', 'SSN verified *12/03/2026*', '**SSN:** **12/03/2026**',
]);

// Round 2 generator extensions.
export const R2_LINE_BREAK_LABELS = Object.freeze([
  'Social\nSecurity', 'Social\r\nSecurity', 'Social\nSecurity Number', 'Social Security\nNumber', 'Social\r\nSecurity No.',
  'SS\n#', 'Soc.\nSec. No.', 'Soc Sec\n#', 'Taxpayer\nID Number',
]);
export const R2_DATE_PREFIXES = Object.freeze(['', 'as of ', 'verified ', 'updated ']);
export const R2_DATES = Object.freeze(['12/03/2026', '3/4/26', '03-15-2021', '2021-03-15', '1.2.2003']);
export const R2_TIMES = Object.freeze(['', ' 9:41', ' 09:41']);
export const R2_DATE_VALUE_SEPS = Object.freeze([' ', ', ', ': ', '; ', ' is ']);
export const R2_MASKED_THEN_NUMBER = Object.freeze([
  '***-**-6789\n123 Main St', '***-**-6789 1', '***-**-6789 (2 dependents)', '*****6789\n123 Main', '•••-••-6789 12',
  '***-**-6789 | 30 |', '***-**-6789\n401 K contribution', 'XXX-XX-6789 12', '*** ** 6789 12345',
]);
export const R2_BOLD_DATES = Object.freeze(['**12/03/2026**', '*12/03/2026*', '**12/03/2026 9:41**', 'updated: **12/03/2026**', '***2026-12-03***']);
export const R2_EIN_LABELS = Object.freeze(['TIN', "PAYER'S TIN", 'Taxpayer Identification Number', 'Taxpayer ID Number', "Payer's Taxpayer ID Number"]);
export const R2_EINS = Object.freeze(['98-7654321', '12-3456789']);

// ── lib#129 Tier 2 round 3 (2026-12-03, final): a lone star / bullet between the label and the value is a marker.
export const L129R3_LONE_MARKER = Object.freeze([
  'SSN * 123-45-6789', 'SSN * 123456789', 'SSN * 12345678X', 'Social Security Number * 123-45-67XX',
  'Social Security Number * 12345XXXX', 'SSN: ** 123-45-6789', 'SSN (*) 123-45-6789', 'SSN - * 123-45-6789',
  '**SSN:** * 123-45-6789', 'SSN:\n* 123456789', 'SSN: • 123-45-678X', '**SSN**-123-45-678X',
]);
export const R3_LONE_MARKERS = Object.freeze(['*', '**', '***', '•']);
export const R3_LONE_SEPS = Object.freeze([' ', ': ', ':\n', ' | ']);
export const R3_LONE_VALUES = Object.freeze(['123-45-6789', '123456789', '12345678X', '123-45-67XX', '12345XXXX', '123 45 678X', 'XXX-X5-6789']);

/** Round 2 leak combinations (round 3: + a lone marker between the label and the value). */
export function comboLeaksR2() {
  const out = [];
  for (const l of COMBO_LABELS) for (const sep of R3_LONE_SEPS) for (const mk of R3_LONE_MARKERS) {
    for (const v of R3_LONE_VALUES) out.push(`${l}${sep}${mk} ${v}`);
  }
  for (const l of R2_LINE_BREAK_LABELS) for (const d of COMBO_DECORATIONS) for (const m of COMBO_MASKS) out.push(d(l, m.join('-')), d(l, m.join('')));
  for (const l of COMBO_LABELS) for (const p of R2_DATE_PREFIXES) for (const dt of R2_DATES) for (const tm of R2_TIMES) {
    for (const s of R2_DATE_VALUE_SEPS) for (const m of COMBO_MASKS) out.push(`${l} ${p}${dt}${tm}${s}${m.join('-')}`);
  }
  return out;
}
/** Round 2 clean combinations. */
export function comboCleanR2() {
  const out = [];
  for (const l of COMBO_LABELS) for (const d of COMBO_DECORATIONS) for (const v of [...R2_MASKED_THEN_NUMBER, ...R2_BOLD_DATES]) out.push(d(l, v));
  for (const l of R2_EIN_LABELS) for (const d of COMBO_DECORATIONS) for (const e of R2_EINS) out.push(d(l, e));
  return out;
}
