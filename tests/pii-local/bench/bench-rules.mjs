// #2945 L2 BENCH PROTOTYPE — NOT the L3 implementation of pii-redact.js / pii-local-verify.js.
// A deliberately small rules layer + an independent residual scanner, written only so the L2 benchmark can report
// "hybrid" (rules ∪ model) recall and residual-after-verify. L3 builds the real modules test-first against the REDs.

const luhn = (d) => {
  let s = 0;
  for (let i = 0; i < d.length; i++) { let n = +d[d.length - 1 - i]; if (i % 2) { n *= 2; if (n > 9) n -= 9; } s += n; }
  return d.length >= 13 && s % 10 === 0;
};
const aba = (d) => d.length === 9 && (3 * (+d[0] + +d[3] + +d[6]) + 7 * (+d[1] + +d[4] + +d[7]) + (+d[2] + +d[5] + +d[8])) % 10 === 0;
const MBI = /\b[1-9][AC-HJKMNP-RT-Y][AC-HJKMNP-RT-Y0-9]\d-?[AC-HJKMNP-RT-Y][AC-HJKMNP-RT-Y0-9]\d-?[AC-HJKMNP-RT-Y]{2}\d{2}\b/g;

/** Bench rules: returns [{kind,start,end}] over the text. Label-anchored + format/checksum, no context reasoning. */
export function benchRules(text) {
  const out = [];
  const add = (kind, m, group = 0) => {
    const v = m[group]; const start = m.index + m[0].indexOf(v);
    out.push({ kind, start, end: start + v.length });
  };
  for (const m of text.matchAll(/(?<![\d-])\d{3}[- ]\d{2}[- ]\d{4}(?![\d-])/g)) add('ssn', m);
  for (const m of text.matchAll(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g)) if (luhn(m[0].replace(/\D/g, ''))) add('card', m);
  for (const m of text.matchAll(/routing(?: number)?[:#]?\s+(\d{9})\b/gi)) if (aba(m[1])) add('routing', m, 1);
  for (const m of text.matchAll(/\b(?:account(?: number)?|acct)[:#]?\s+(\d{6,17})\b/gi)) add('bank_account', m, 1);
  for (const m of text.matchAll(/\bDOB[:]?\s+(\d{2}\/\d{2}\/\d{4})/g)) add('dob', m, 1);
  for (const m of text.matchAll(/\bPIN[:]?\s+(\d{5})\b/g)) add('efile_pin', m, 1);
  for (const m of text.matchAll(/Prior-year AGI\s+([\d,]+)/g)) add('agi', m, 1);
  for (const m of text.matchAll(/\bDL[:#]?\s+([A-Z]\d{7})\b/g)) add('dl_id', m, 1);
  for (const m of text.matchAll(/Passport No\.?\s+([A-Z]?\d{8,9})\b/gi)) add('passport', m, 1);
  for (const m of text.matchAll(/(?:Member ID|Group No\.|Claim number|MRN)\s+([A-Z0-9-]{4,})/g)) add('medical_id', m, 1);
  for (const m of text.matchAll(MBI)) add('medical_id', m);
  for (const m of text.matchAll(/\bDx\s+([A-TV-Z]\d{2}(?:\.\d{1,4})?)/g)) add('diagnosis', m, 1);
  for (const m of text.matchAll(/\bCPT\s+(\d{5})\b/g)) add('diagnosis', m, 1);
  for (const m of text.matchAll(/(?:Ship to: [^,\n]+, |Patient address: |Home address: )(\d+ [A-Z][a-z]+ (?:St|Ave|Rd|Blvd|Ln|Way)(?: Apt \d+)?)/g)) add('address', m, 1);
  return out;
}

const FOLD = { O: '0', o: '0', l: '1', I: '1', S: '5', B: '8', Z: '2' };
// Fold OCR confusions only inside tokens that already contain a digit (so labels like "DOB" stay intact).
const fold = (s) => s.replace(/\S+/g, (tok) => (/\d/.test(tok) ? tok.replace(/[OolISBZ]/g, (c) => FOLD[c]) : tok));

/** Independent residual scan (different patterns from benchRules, OCR-confusion folding). Returns kinds found. */
export function benchVerify(redacted) {
  const t = fold(redacted);
  const hits = [];
  if (/(?<![\dX])\d{3}[- ]\d{2}[- ]\d{4}(?!\d)/.test(t)) hits.push('ssn');
  for (const m of t.matchAll(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g)) if (luhn(m[0].replace(/\D/g, ''))) { hits.push('card'); break; }
  if (/(?:routing(?: number)?|account(?: number)?|acct)[:#]?\s+\d{6,17}/i.test(t)) hits.push('bank');
  if (/\b(?:DOB|Date of birth)\D{0,4}\d{1,2}\/\d{1,2}\/\d{2,4}/i.test(t)) hits.push('dob');
  if (/(?:Member ID|Group No\.?|Claim (?:number|#)|MRN)\s+[A-Z0-9-]*\d{3,}/i.test(t)) hits.push('medical_id');
  if (MBI.test(redacted)) hits.push('medical_id');
  MBI.lastIndex = 0;
  if (/\b(?:Passport|DL)\b\D{0,6}[A-Z]?\d{7,9}\b/i.test(t)) hits.push('id');
  return [...new Set(hits)];
}
