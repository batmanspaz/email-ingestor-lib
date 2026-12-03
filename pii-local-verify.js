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
/** NFKC, ASCII digits, dash-likes -> '-', odd spaces -> ' ', zero-width and soft hyphen removed. */
export function normalise(text) {
  let t = String(text ?? '').normalize('NFKC');
  t = t.replace(/[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\u034f\u180e\u061c\r]/g, '');
  // MICR (check line) symbols: transit, amount, on-us, dash become spaces so their numbers stand alone.
  t = t.replace(/[\u2446-\u2449]/g, ' ');
  t = t.replace(/[\u2010-\u2015\u2212\ufe58\ufe63\uff0d\u00b7\u2043\u30fc\u02d7]/g, '-');
  t = t.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000\t]/g, ' ');
  return asciiDigits(t);
}

const CONFUSABLE = { O: '0', o: '0', D: '0', Q: '0', l: '1', I: '1', i: '1', '|': '1', S: '5', s: '5', B: '8', Z: '2', z: '2', G: '6', T: '7', g: '9', q: '9' };
const CONF_CHARS = Object.keys(CONFUSABLE).join('').replace(/[|\\\]^-]/g, '\\$&');
const GROUP_RE = new RegExp(`[0-9${CONF_CHARS}]+`, 'g');

/**
 * OCR-confusion folding over WHOLE digit groups. A token (split on spaces and dashes) made only of digits and
 * confusable letters is folded to digits when it contains a digit itself, or when a neighbouring token (one
 * space or dash away) is mostly digits. That second rule is the L2 finding: OCR can turn a whole 4-digit group
 * of a card into letters ('SSSS 5555 5555 4444'), and folding only tokens that already hold a digit misses it.
 * Length-preserving, so line structure is kept.
 */
export function foldConfusions(text) {
  const t = normalise(text);
  const toks = [];
  const re = /[^\s-]+/g;
  let m;
  while ((m = re.exec(t))) toks.push({ s: m[0], i: m.index });
  const fullConf = new RegExp(`^[0-9${CONF_CHARS},./]*[0-9${CONF_CHARS}]$`); // '1Z3,456' and '0l/02/1980' are digit groups too
  const digitish = (tok) => tok && fullConf.test(tok.s) && /\d/.test(tok.s) && (tok.s.match(/\d/g).length / tok.s.length) >= 0.5;
  const out = t.split('');
  toks.forEach((tok, k) => {
    if (!fullConf.test(tok.s)) return;
    const gapPrev = k > 0 ? t.slice(toks[k - 1].i + toks[k - 1].s.length, tok.i) : null;
    const gapNext = k < toks.length - 1 ? t.slice(tok.i + tok.s.length, toks[k + 1].i) : null;
    const near = (gap) => gap !== null && /^[ -]{1,3}$/.test(gap);
    const fold = /\d/.test(tok.s) || (near(gapPrev) && digitish(toks[k - 1])) || (near(gapNext) && digitish(toks[k + 1]));
    if (!fold) return;
    for (let j = 0; j < tok.s.length; j++) {
      const c = tok.s[j];
      if (CONFUSABLE[c] !== undefined) out[tok.i + j] = CONFUSABLE[c];
    }
  });
  return out.join('');
}

// Masks the pipeline writes (contract D11). Removed before scanning so a mask never reads as a value.
const MASK_TOKENS = {
  ssn: /X{3}-X{2}-(\d{4})/g,
  card: /X{4}-X{4}-X{4}-(\d{4})/g,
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
const ANY_MASK = /X{3}-X{2}-\d{4}|X{4}-X{4}-X{4}-\d{4}|\[REDACTED-[A-Z-]+\]/g;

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

// Label sets (verifier's own wording; broader than the detector's).
const L = {
  ssn: /(?<![A-Za-z])(?:ssns?|s\.s\.n\.?|ss\s*#|soc\.?\s*sec|itin|tin|social\s+security(?:\s+(?:number|no\.?|#))?|taxpayer\s+id\w*)(?![a-z])/gi,
  routing: /(?<![A-Za-z])(?:routing|rtn|aba|transit)(?![a-z])/gi,
  bank_account: /(?<![A-Za-z])(?:account|acct|a\/c|dan)(?![a-z])/gi,
  dob: /(?<![A-Za-z])(?:dob|d\.o\.b|date\s+of\s+birth|birth\s*(?:date|day)|born)(?![a-z])/gi,
  medical_id: /(?<![A-Za-z])(?:member|subscriber|group|claim|mrn|medical\s+record|patient\s+account|rx|prescription|mbi|policy)(?![a-z])/gi,
  passport: /(?<![A-Za-z])passport(?![a-z])/gi,
  dl_id: /(?<![A-Za-z])(?:driver'?s?\s+licen[cs]e|dl|state\s+id|license\s+(?:no|number|#))(?![a-z])/gi,
  efile_pin: /(?<![A-Za-z])pin(?![a-z])/gi,
  agi: /(?<![A-Za-z])(?:prior[\s-]*year|py|last[\s-]*year'?s?)\s+(?:agi|adjusted\s+gross)/gi,
  diagnosis: /(?<![A-Za-z])(?:dx|icd[\s-]*10|diagnosis|cpt|procedure\s+code)(?![a-z])/gi,
};
const WINDOW = 48;
const VALUE = {
  ssn: { re: /(?<!\d)\d(?:[ -]{0,2}\d){8}(?!\d)/g, ok: (v) => !/^\d{2}-\d{7}$/.test(v.trim()) },
  routing: { re: /(?<!\d)\d(?:[ -]?\d){8}(?!\d)/g, ok: () => true },
  bank_account: { re: /(?<!\d)\d(?:[ -]?\d){5,16}(?!\d)/g, ok: () => true },
  dob: { re: /(?<!\d)(?:\d{1,2}\s?[/.-]\s?\d{1,2}\s?[/.-]\s?\d{2,4}|\d{4}[/.-]\d{1,2}[/.-]\d{1,2}|[A-Za-z]{3,9}\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4})(?!\d)/g, ok: () => true },
  medical_id: { re: /(?<![0-9A-Za-z])[A-Za-z0-9-]{4,24}(?![0-9A-Za-z])/g, ok: (v) => onlyDigits(v).length >= 3 },
  passport: { re: /(?<![0-9A-Za-z])[A-Za-z0-9]{6,12}(?![0-9A-Za-z])/g, ok: (v) => onlyDigits(v).length >= 5 },
  dl_id: { re: /(?<![0-9A-Za-z])[A-Za-z0-9-]{5,18}(?![0-9A-Za-z])/g, ok: (v) => onlyDigits(v).length >= 5 },
  efile_pin: { re: /(?<!\d)\d{5,6}(?!\d)/g, ok: () => true },
  agi: { re: /(?<![\d-])\d{1,3}(?:[, ]\d{3})+(?![\d-])|(?<![\d-])\d{4,7}(?![\d-])/g, ok: () => true }, // never an EIN's digits
  diagnosis: { re: /(?<![0-9A-Za-z])(?:[A-TV-Z]\d[0-9AB](?:\.[0-9A-Z]{1,4})?|\d{4}[0-9FTU])(?![0-9A-Za-z])/g, ok: () => true },
};
const MBI = /(?<![0-9A-Za-z])[1-9][AC-HJKMNP-RT-Y][0-9AC-HJKMNP-RT-Y]\d[ -]?[AC-HJKMNP-RT-Y][0-9AC-HJKMNP-RT-Y]\d[ -]?[AC-HJKMNP-RT-Y]{2}\d{2}(?![0-9A-Za-z])/g;
const SSN_SHAPE = /(?<![\dX])\d{3}[ -]{1,3}(?:\n\s*)?\d{2}[ -]{1,3}(?:\n\s*)?\d{4}(?![\d])/g;
// Any run of digit groups (1-3 spaces/dashes between), digit-only boundaries. Every span of whole groups with
// 13-19 digits is tried with Luhn, from every group start (broader than the rules layer on purpose).
const CARD_RUN = /(?<!\d)\d+(?:[ -]{1,3}\d+)*(?!\d)/g;

/**
 * Every private value in `text`, as {kind, value} where value is the comparison key (digits, or the MBI).
 * `text` should already be masked-out (masks replaced by spaces) when scanning redacted output.
 */
export function findPrivateValues(text) {
  const folded = foldConfusions(text);
  const raw = normalise(text);
  const found = [];
  const add = (kind, value) => { if (!found.some((f) => f.kind === kind && f.value === value)) found.push({ kind, value }); };

  for (const m of folded.matchAll(SSN_SHAPE)) {
    const d = onlyDigits(m[0]);
    if (!/^\d{2}-\d{7}$/.test(m[0])) add('ssn', d);
  }
  for (const m of folded.matchAll(CARD_RUN)) {
    const groups = m[0].match(/\d+/g);
    for (let g = 0; g < groups.length; g++) {
      // card-shaped spans only: they start on a 4-digit group (any group, so a garbled prefix does not hide the
      // card) or are one unbroken 13-19 digit group. Order numbers like 112-3456789-1234567 stay out.
      if (groups[g].length !== 4 && (groups[g].length < 13 || groups[g].length > 19)) continue;
      let d = '';
      for (let h = g; h < groups.length; h++) {
        d += groups[h];
        if (d.length > 19) break;
        if (d.length >= 13 && luhn(d)) add('card', d);
      }
    }
  }
  // A check's MICR line has no labels: the transit symbol marks routing + account numbers on that line.
  for (const line of String(text ?? '').split('\n')) {
    if (!/[\u2446-\u2449]/.test(line)) continue;
    for (const m of normalise(line).matchAll(/(?<!\d)\d{6,17}(?!\d)/g)) {
      add(m[0].length === 9 && aba(m[0]) ? 'routing' : 'bank_account', m[0]);
    }
  }
  for (const m of raw.toUpperCase().matchAll(MBI)) add('medical_id', m[0].replace(/[ -]/g, ''));

  for (const [kind, label] of Object.entries(L)) {
    const spec = VALUE[kind];
    for (const lm of raw.matchAll(label)) { // labels on the unfolded text: 'DOB' is all confusable letters
      const from = lm.index + lm[0].length;
      const win = folded.slice(from, from + WINDOW);
      // Use the label-free remainder of the window from the RAW text for alphanumeric kinds (letters matter).
      const src = ['medical_id', 'passport', 'dl_id', 'diagnosis'].includes(kind) ? raw.slice(from, from + WINDOW) : win;
      spec.re.lastIndex = 0;
      for (const vm of src.matchAll(spec.re)) {
        if (/ending|last\s*4|x{2,}|\*{2,}/i.test(src.slice(Math.max(0, vm.index - 12), vm.index))) continue;
        if (!spec.ok(vm[0])) continue;
        const key = kind === 'medical_id' || kind === 'passport' || kind === 'dl_id' || kind === 'diagnosis'
          ? vm[0].toUpperCase().replace(/-/g, '') : onlyDigits(vm[0]);
        if (kind === 'routing' && key.length !== 9) continue;
        if (kind === 'dl_id' && /^\d{1,2}\/\d/.test(vm[0])) continue; // a date after "DL ... DOB"
        add(kind === 'routing' ? 'routing' : kind, key);
      }
    }
  }
  return found;
}

// ── D10: person-shaped street lines ─────────────────────────────────────────────────────────────────
const SUFFIXES = ['st', 'street', 'ave', 'avenue', 'rd', 'road', 'blvd', 'boulevard', 'ln', 'lane', 'way', 'dr', 'drive',
  'ct', 'court', 'pl', 'place', 'pkwy', 'parkway', 'hwy', 'highway', 'ter', 'terrace', 'cir', 'circle', 'trl', 'trail', 'sq', 'loop'];
const STREETLINE = new RegExp(`(?<![0-9A-Za-z])\\d{1,6}[A-Za-z]?\\s+(?:[A-Za-z0-9.'-]+\\s+){0,4}(?:${SUFFIXES.join('|')})\\b`, 'i');
const HEADER_LINES = 2;

/** Is there a person-shaped street line below the business header (first two non-empty lines)? */
export function hasPersonStreetLine(text) {
  const lines = foldConfusions(text).split('\n') // OCR-garbled house numbers ('4B32') too
.filter((l) => l.trim().length);
  return lines.slice(HEADER_LINES).some((l) => STREETLINE.test(l.replace(ANY_MASK, ' ')));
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
export async function verifyLocal({ buffer, redactedText, kind = 'pdf', streetLineCheck = true, deps = {} } = {}) {
  const residual = [];
  const push = (k, surface) => { if (!residual.some((r) => r.kind === k && r.surface === surface)) residual.push({ kind: k, surface }); };
  const text = String(redactedText ?? '');
  const unmasked = text.replace(ANY_MASK, (m) => ' '.repeat(m.length));

  // 1. anything private left in the redacted text itself
  for (const v of findPrivateValues(unmasked)) push(v.kind === 'routing' ? 'routing' : v.kind, 'redacted_text');

  // 2. D10: a person's street line in cloud-bound text
  if (streetLineCheck && hasPersonStreetLine(text)) push('address', 'street_line');

  // 3. cross-OCR: tesseract re-reads the original; each value it finds must be gone AND masked
  let original;
  try {
    const read = deps.tesseract ?? ((b, o) => tesseractRead(b, o));
    original = await read(buffer, { kind });
    if (typeof original !== 'string') throw new Error('no text');
  } catch {
    push('unknown', 'verifier_unavailable');
    return { ok: false, residual };
  }
  // Compare per digit RUN, never against all digits joined: a joined string matches short values by coincidence.
  const redactedRuns = [...foldConfusions(unmasked).matchAll(/\d(?:[ ,./-]{0,2}\d)*/g)].map((m) => onlyDigits(m[0]));
  const redactedAlnum = normalise(unmasked).toUpperCase().replace(/[^0-9A-Z]/g, '');
  const values = findPrivateValues(original);
  const byKind = {};
  for (const v of values) (byKind[v.kind] ??= []).push(v);
  for (const [k, vs] of Object.entries(byKind)) {
    for (const v of vs) {
      const hit = /^\d+$/.test(v.value) ? redactedRuns.some((r) => r.includes(v.value)) : redactedAlnum.includes(v.value);
      if (v.value.length >= 4 && hit) push(k, 'cross_ocr');
    }
    const maskRe = MASK_TOKENS[k];
    const masks = maskRe ? [...text.matchAll(maskRe)] : [];
    if (k === 'ssn' || k === 'card') {
      // each value needs a mask of its kind showing the same last 4
      for (const v of vs) if (!masks.some((m) => m[1] === v.value.slice(-4))) push(k, 'cross_ocr');
    } else if (masks.length === 0) {
      push(k, 'cross_ocr');
    }
  }
  // An SSN/TIN label the re-read sees, with no SSN mask anywhere in the redacted text and no value found:
  if (/(?<![A-Za-z])(?:ssn|social\s+security)(?![a-z])/i.test(original) && !byKind.ssn
      && /\d{4}/.test(original.slice(original.search(/ssn|social\s+security/i))) && !MASK_TOKENS.ssn.test(text)) {
    push('ssn', 'cross_ocr');
  }
  MASK_TOKENS.ssn.lastIndex = 0;
  return { ok: residual.length === 0, residual };
}
