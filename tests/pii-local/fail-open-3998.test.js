// tasks.db #3998 (from #3581 / #3566), the FAIL-OPEN group: labelled private values that stayed readable because of what
// sits between the label and the value ('**', '=', '/', quotes, 'No') or how the value is written (dotted, undelimited).
// The new pass (pii-rules.js 3h) only ADDS masks: it runs after everything else and claims only what nothing else claimed.
// lib#148 changed the existing rules in place and uncovered digits base masked; the differential below pins that this
// change cannot. SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { detectPii, maskText, sanitizeFilename } from '../../pii-rules.js';
import { detectPii as baseDetect, maskText as baseMask, sanitizeFilename as baseName } from './support/pii-rules-main-72c558e.mjs';
import { maskText as prevMask } from './support/pii-rules-pr153-113235e.mjs';
import { verifyRedactedText, verifyLocal } from '../../pii-local-verify.js';
import { generateCorpus } from './support/synthetic-docs.mjs';
import { growth4x, LINEAR_4X_MAX } from './support/scaling.mjs';

const FIXED = [
  // markdown emphasis around the label (or the value)
  ['**Account Number:** 1234567890', '**Account Number:** [REDACTED-BANK]'],
  ['**Account Number**: 1234567890', '**Account Number**: [REDACTED-BANK]'],
  ['*Account:* 1234567890', '*Account:* [REDACTED-BANK]'],
  ['Account Number: **1234567890**', 'Account Number: **[REDACTED-BANK]**'],
  ['Account Number: **1234 5678 9012**', 'Account Number: **[REDACTED-BANK]**'],
  ['| **Account Number** | 1234567890 |', '| **Account Number** | [REDACTED-BANK] |'],
  ['**Account on file:** 1234567890', '**Account on file:** [REDACTED-BANK]'],
  ['**Routing Number:** 021000021', '**Routing Number:** [REDACTED-ROUTING]'],
  ['**SSN:** 123456789', '**SSN:** XXX-XX-6789'],
  ['**SSN:** 123456789-987654321', '**SSN:** XXX-XX-4321'], // one glued run, one mask: as main does for 'SSN: ...'
  ['**PIN:** 12345', '**PIN:** [REDACTED-PIN]'],
  ["**Driver's License #:** D1234567", "**Driver's License #:** [REDACTED-ID]"],
  ['**Passport No:** 123456789', '**Passport No:** [REDACTED-PASSPORT]'],
  ['**Member ID:** ABC12345', '**Member ID:** [REDACTED-MEDICAL-ID]'],
  ['**DOB:** 12/03/1980', '**DOB:** [REDACTED-DOB]'],
  // key=value, quoted keys
  ['account=1234567890', 'account=[REDACTED-BANK]'],
  ['"account_number": "1234567890"', '"account_number": "[REDACTED-BANK]"'],
  // dotted account numbers
  ['Acct 9876.5432', 'Acct [REDACTED-BANK]'],
  ['Account No. 123.456.789', 'Account No. [REDACTED-BANK]'],
  ['Acct 1234567.890123', 'Acct [REDACTED-BANK].[REDACTED-BANK]'], // base masked the first part only
  ['Acct 9876.5432.10', 'Acct [REDACTED-BANK]'],
  // 'No' read as the value
  ['MRN No 12345678', 'MRN No [REDACTED-MEDICAL-ID]'],
  ['MRN Number: 12345678', 'MRN Number: [REDACTED-MEDICAL-ID]'],
  // dates of birth
  ['DOB/12/03/1980', 'DOB/[REDACTED-DOB]'],
  ['dob=12/03/1980/F', 'dob=[REDACTED-DOB]/F'],
  ['dob=/12/03/1980', 'dob=/[REDACTED-DOB]'],
  ['dob= 12 / 03 / 1980', 'dob= [REDACTED-DOB]'],
  ['dob=19801203', 'dob=[REDACTED-DOB]'],
  ['DOB: 12031980', 'DOB: [REDACTED-DOB]'],
  ['dateOfBirth: 12/03/1980', 'dateOfBirth: [REDACTED-DOB]'],
  ['date_of_birth: 1980-12-03', 'date_of_birth: [REDACTED-DOB]'],
  ['"birthDate":"1980-12-03T00:00:00Z"', '"birthDate":"[REDACTED-DOB]T00:00:00Z"'],
  ['Name/DOB: Jane Doe/12/03/1980', 'Name/DOB: Jane Doe/[REDACTED-DOB]'],
  ['**Name/DOB:** Doe, Jane A. 12/03/1980', '**Name/DOB:** Doe, Jane A. [REDACTED-DOB]'],
  ['<input name="dob" value="12/03/1980">', '<input name="dob" value="[REDACTED-DOB]">'],
  ['<input name="dob" value=12/03/1980>', '<input name="dob" value=[REDACTED-DOB]>'],
];

// Unchanged on purpose: already-masked last 4s, other people's fields, amounts, and values behind another word.
const SAME = [
  'Account ****1234 12/03/2026', 'Account *1234 12/03/2026', 'Account number: ****9012', 'SSN ***-**-6789', 'SSN ***-**-6789 12345',
  'SSN *** ** 6789 12345', '**Account** ending in 9012', '**Account balance:** 1234567.89', 'Acct 1234.56',
  '**Account** opened, invoice 12345678', '"dob": null, "visit": "12/03/2026"', 'dob=&visit=12/03/2026',
  '<input name="dob" value=""><input name="visit" value="12/03/2026">', 'Name/DOB: on file. Visit 2: 12/03/2026',
  '**Order Number:** 1234567890', '**Phone:** 415-555-0100', '**Invoice:** 12345678', 'https://example.com/dl/20241201',
  'https://example.com/account/12345678', 'Version 1234.5678',
];

/** mulberry32: a full-period 32-bit generator. The LCG used before lost precision past 2^53 and cycled (1,101 distinct inputs). */
function rng(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const clearDigits = (s) => (s.match(/\d/g) ?? []).length;
/** Characters base masked (detectPii ranges) that head leaves clear. */
function lost(text) {
  const head = new Uint8Array(text.length);
  for (const f of detectPii(text)) head.fill(1, f.start, f.end);
  return baseDetect(text).some((f) => { for (let i = f.start; i < f.end; i++) if (!head[i]) return true; return false; });
}
/** maskText: every source character base replaced is replaced by head, by the same mask or a wider one. */
function unmasks(text) {
  const covered = new Uint8Array(text.length);
  const h = maskText(text);
  for (const f of h.findings) covered.fill(1, f.start, f.end);
  const b = baseMask(text);
  for (const f of b.findings) for (let i = f.start; i < f.end; i++) if (!covered[i]) return true;
  return clearDigits(h.text.replace(/\[REDACTED-[A-Z-]+\]/g, '')) > clearDigits(b.text.replace(/\[REDACTED-[A-Z-]+\]/g, ''));
}

describe('#3998 fail-open group: the value is masked', () => {
  it.each(FIXED)('%j', (input, want) => {
    const r = maskText(input);
    expect(r.text).toBe(want);
    expect(maskText(r.text).findings).toEqual([]); // idempotent
    expect(detectPii(input).length).toBeGreaterThan(0);
    expect(verifyRedactedText(r.text, { streetLineCheck: false })).toEqual({ ok: true, residual: [] });
  });
  it.each(SAME)('unchanged: %j', (t) => { expect(maskText(t).text).toBe(baseMask(t).text); });
});

describe('#3998 against the independent verifier with a re-read of the original', () => {
  const verify = (input) => verifyLocal({ buffer: Buffer.from('x'), redactedText: maskText(input).text, streetLineCheck: false, deps: { tesseract: async () => input } });
  // not the 18-digit SSN run: one mask for two numbers is held, as on main for the plain label
  it.each(FIXED.filter(([t]) => !t.startsWith('Acct 1234567.890123') && !t.endsWith('-987654321')))('%j passes', async (input) => {
    expect(await verify(input)).toEqual({ ok: true, residual: [] });
  });
  it('a document base passes is never held because of the new pass (corpus)', async () => {
    let worse = 0;
    for (const d of generateCorpus({ perClass: 40, seed: 3998, noise: 0 })) {
      const run = (redactedText) => verifyLocal({ buffer: Buffer.from('x'), redactedText, deps: { tesseract: async () => d.text } });
      if ((await run(baseMask(d.text).text)).ok && !(await run(maskText(d.text).text)).ok) worse += 1;
    }
    expect(worse).toBe(0);
  }, 120_000);
});

describe('#3998 never unmasks what main masked', () => {
  it('synthetic corpus, noise 0 and 0.15', () => {
    let bad = 0;
    for (const noise of [0, 0.15]) for (const d of generateCorpus({ perClass: 200, seed: 77, noise })) if (lost(d.text) || unmasks(d.text)) bad += 1;
    expect(bad).toBe(0);
  }, 120_000);
  it('seeded fuzz: 20,000 mixes of labels, new fillers and values; masking is idempotent where main is', () => {
    const r = rng(3998);
    const distinct = new Set();
    const pick = (a) => a[Math.floor(r() * a.length)];
    const atoms = ['SSN', 'Account', 'Acct', 'Account Number', 'Routing', 'DOB', 'dateOfBirth', 'Name/DOB', 'Jane Doe', 'MRN', 'Member ID', 'PIN', 'No',
      'Passport', 'DL', 'on file', 'value', '123456789', '987-65-4321', '987 65 4321', '021000021', '1234567890', '9876.5432', '1234567.890123', '12345',
      '4111 1111 1111 1111', '12/03/1980', '12 / 03 / 1980', '19801203', '1980-12-03', '2024', '1234', 'XXX-XX-6789', '****1234', '***-**-6789', 'Ship to: 42 Maple Ave', 'x'];
    const seps = [' ', '\n', '**', ':** ', '** ', '*', '=', '="', '"', '/', '-', ' - ', ': ', '.', '_', ' | ', ''];
    const bad = [];
    for (let i = 0; i < 20_000; i++) {
      let t = '';
      const k = 2 + Math.floor(r() * 7);
      for (let j = 0; j < k; j++) t += pick(atoms) + pick(seps);
      distinct.add(t);
      if (lost(t) || unmasks(t)) bad.push(['unmask', t]);
      const again = (f) => clearDigits(f(f(t).text).text) !== clearDigits(f(t).text);
      if (again(maskText) && !again(baseMask)) bad.push(['idempotence', t]);
    }
    expect(distinct.size).toBeGreaterThan(19_000);
    expect(bad.length, JSON.stringify(bad.slice(0, 6))).toBe(0);
  }, 180_000);
  it('a card dash-glued to a value only this pass masks is masked on the first call', () => {
    const want = 'Passport=[REDACTED-PASSPORT]-XXXX-XXXX-XXXX-1111';
    expect(maskText('Passport=021000021-4111 1111 1111 1111').text).toBe(want);
    expect(maskText(want).text).toBe(want);
  });
  it('#4225: after a plain label that card is masked on the first call (main needed a second)', () => {
    const t = 'DOB: 12/03/1980-4111 1111 1111 1111';
    expect(baseMask(t).text).toContain('4111 1111');
    expect(maskText(t).text).toBe('DOB: [REDACTED-DOB]-XXXX-XXXX-XXXX-1111');
    expect(verifyRedactedText(maskText(t).text).ok).toBe(true);
  });
  it('linear on long crafted input', () => {
    for (const unit of ['**Account:** ', 'dob=/', 'Name/DOB: Jane ', 'Acct 123.456.', '**SSN:** 123456789-', '*', 'account="']) {
      expect(growth4x((t) => maskText(t), (n) => unit.repeat(Math.ceil(n / unit.length)), 20_000), unit).toBeLessThan(LINEAR_4X_MAX);
    }
  }, 180_000);
});

// sanitizeFilename masks a spaced-out copy of the name ('/', '_' -> ' '). It used to return that copy as soon as it held any
// finding, so a value only the name AS WRITTEN shows (a slashed date) came out readable. PR #153 review, FIX-FIRST.
describe('#3998 r1 sanitizeFilename keeps what both views find', () => {
  it.each([
    ['DOB 12/03/1980 account=1234567890.pdf', 'DOB [REDACTED-DOB] account=[REDACTED-BANK].pdf'], // main hid the date
    ['DOB 12/03/1980 account 1234567890.pdf', 'DOB [REDACTED-DOB] account [REDACTED-BANK].pdf'], // main leaked it too
    ['DOB 12/03/1980 acct1234567890.pdf', 'DOB [REDACTED-DOB] acct [REDACTED-BANK].pdf'], // the spaced copy is longer
    ['acct1234567890 DOB 12/03/1980.pdf', 'acct [REDACTED-BANK] DOB [REDACTED-DOB].pdf'],
    ['acct_1234567890.pdf', 'acct [REDACTED-BANK].pdf'], // unchanged: found in the spaced copy only
    ['DOB 12/03/1980.pdf', 'DOB [REDACTED-DOB].pdf'], // unchanged: found as written only
    ['scan_2026/11 invoice.pdf', 'scan_2026_11 invoice.pdf'],
    // masking the name as written FIRST, then spacing the result, would leave this date readable; main hides it
    ['1980-12-03_987-65-4320_invoice.pdf', baseName('1980-12-03_987-65-4320_invoice.pdf')],
  ])('%j', (input, want) => { expect(sanitizeFilename(input)).toBe(want); });

  it('seeded fuzz: no value main hid is more readable, value by value (30,000 names)', () => {
    const r = rng(153);
    const pick = (a) => a[Math.floor(r() * a.length)];
    const values = ['12/03/1980', '1980-12-03', '19801203', '987-65-4320', '567 34 8912', '567348912', '021000021', '7418529630', '9517.5384',
      '4111 1111 1111 1111', '6011000990139424', 'D8264173', '64825', 'ABC39471'];
    const words = ['DOB', 'dob=', 'SSN', 'ssn', 'Account', 'account=', 'acct', 'Routing', 'MRN', 'Member ID', 'PIN', 'Passport', 'DL', 'Name/DOB',
      'Jane Doe', '**Account:**', 'invoice', 'scan', 'No', '2024'];
    const seps = [' ', ' ', '_', '_', '-', '/', '=', '.', ': ', '', '\\', '**', '-_'];
    /** Longest run of the value's digits that can be read in `out`, over name separators. */
    const readable = (value, out) => {
      const d = value.replace(/\D/g, '');
      const text = out.replace(/(?<=\d)[ _.\/\\-]{1,3}(?=\d)/g, '');
      for (let n = d.length; n > 0; n--) for (let i = 0; i + n <= d.length; i++) if (text.includes(d.slice(i, i + n))) return n;
      return 0;
    };
    const distinct = new Set();
    const bad = [];
    for (let i = 0; i < 30_000; i++) {
      let t = '';
      const used = new Set();
      const k = 2 + Math.floor(r() * 5);
      for (let j = 0; j < k; j++) {
        const v = r() < 0.5 ? pick(values) : null;
        if (v && !used.has(v)) { used.add(v); t += v + pick(seps); } else t += pick(words) + pick(seps);
      }
      t += '.pdf';
      distinct.add(t);
      const head = sanitizeFilename(t);
      const base = baseName(t);
      // a mask may show a last 4, so up to 4 digits is not a readable value
      for (const v of used) if (readable(v, head) > Math.max(4, readable(v, base))) bad.push([t, base, head]);
    }
    expect(distinct.size).toBeGreaterThan(25_000);
    expect(bad.length, JSON.stringify(bad.slice(0, 4))).toBe(0);
  }, 120_000);
});

// PR #153 review round 2: two checks added in e61ebe8 to recognise an existing mask dropped the whole value whenever a mask
// was anywhere near it. A value is left alone only when it is a mask, or holds at most 4 clear digits.
describe('#3998 r2 values next to, or partly under, an existing mask', () => {
  it.each([
    ['Name/DOB: XXXXX XXXXX 12/03/1980', 'Name/DOB: XXXXX XXXXX [REDACTED-DOB]'],
    ['Name/DOB: XXXX/12/03/1980', 'Name/DOB: XXXX/[REDACTED-DOB]'],
    ['Name/DOB: XXXX-12/03/1980', 'Name/DOB: XXXX-[REDACTED-DOB]'],
    ['Name/DOB: XXXX-1980-12-03', 'Name/DOB: XXXX-[REDACTED-DOB]'],
    ['Name/DOB: XXX XX 1980-12-03', 'Name/DOB: XXX XX [REDACTED-DOB]'],
    ['Patient Name/DOB: Jane XXXX 12/03/1980', 'Patient Name/DOB: Jane XXXX [REDACTED-DOB]'],
    ['Name/DOB: Jane Doe XXX-XX-6789 12/03/1980', 'Name/DOB: Jane Doe XXX-XX-6789 [REDACTED-DOB]'],
    ['Name/DOB: Jane Doe 987-65-4321 12/03/1980', 'Name/DOB: Jane Doe XXX-XX-4321 [REDACTED-DOB]'], // same as masked in two passes
    ['Name/DOB: 4111 1111 1111 1111.12/03/1980', 'Name/DOB: XXXX-XXXX-XXXX-1111.[REDACTED-DOB]'], // the last 4 is not a year
    ['**Member ID:** 847261930-XXXX-XXXX-12', '**Member ID:** [REDACTED-MEDICAL-ID]'],
    ['**Policy/Member ID:** ZXXX-XX-84726193', '**Policy/Member ID:** [REDACTED-MEDICAL-ID]'],
    ['Member ID=021000021XXX-XX-6789', 'Member ID=[REDACTED-MEDICAL-ID]'],
    ['**Member ID:** XXXX84726193', '**Member ID:** [REDACTED-MEDICAL-ID]'],
    ['Member ID="XXX-XX-84726193"', 'Member ID="[REDACTED-MEDICAL-ID]"'],
    ['**Passport:** XXX472619', '**Passport:** [REDACTED-PASSPORT]'],
    ['**Account:** *1234 5678 9012', '**Account:** *[REDACTED-BANK]'],
    ['Name/DOB: 567348912 Acct-6011000990139424-12/03/1980', 'Name/DOB: 567348912 Acct-XXXX-XXXX-XXXX-9424-[REDACTED-DOB]'],
    ['TIN="7418529630 4111 1111 1111 1111', 'TIN="XXX-XX-9630 XXXX-XXXX-XXXX-1111'],
    ['Name/DOB: XXXX XXXX 19640715', 'Name/DOB: XXXX XXXX [REDACTED-DOB]'],
    ['Member ID=A7316-987-65-4321', 'Member ID=A[REDACTED-MEDICAL-ID]-XXX-XX-4321'], // the part no other rule claimed
  ])('masked: %j', (input, want) => {
    const once = maskText(input).text;
    expect(once).toBe(want);
    expect(maskText(once).text).toBe(once);
  });
  it.each(['Member ID="XXX-XX-6789"', '**Member ID:** XXXXX4321', 'MRN**x-XXXX-XXXX-XXXX-1111.', 'Member ID="PIN-XXXX-XXXX-XXXX-1111"',
    'Member ID="XXX-XX-6789-XXX-XX-4321"', 'Account *1234 12/03/2026', 'Account *1234 2026-12-03'])('a mask, or at most 4 clear digits, stays: %j', (t) => {
    expect(maskText(t).text).toBe(t);
  });

  it('seeded fuzz: nothing main or 113235e hides is readable, and a second pass changes nothing (40,000 mixes)', () => {
    const r = rng(20261224);
    const pick = (a) => a[Math.floor(r() * a.length)];
    // [text, its clear digits]: digits do not repeat across values
    const values = ['12/03/1980', '1957-08-26', '19640715', '987-65-4320', '567348912', '021000021', '7418529630', '9517.5384', '4111 1111 1111 1111', 'D8264173',
      '847261930-XXXX-XXXX-12', 'ZXXX-XX-84726193', '021000021XXX-XX-6789', 'XXXX35791468', 'XXX-XX-62951847', 'D3726XXXX4815', 'XXX-XX-6789', 'XXXX-XXXX-XXXX-2468', '****1357'];
    const words = ['Name/DOB', 'Patient Name/DOB', 'DOB', 'dateOfBirth', 'Member ID', 'MRN', 'Account', 'Acct', 'SSN', 'Routing', 'PIN', 'Passport', 'DL', 'No',
      'Jane Doe', 'XXXXX XXXXX', 'Jane XXXX', 'XXXX', 'XXX', 'XX', 'visit'];
    const seps = [' ', ' ', ': ', ':** ', '** ', '**', '*', '=', '="', '"', '/', '-', ' - ', '.', '_', ' | ', '\n', ''];
    const readable = (value, out) => {
      const d = value.replace(/\D/g, '');
      const text = out.replace(/(?<=\d)[ _.\/\\-]{1,3}(?=\d)/g, '');
      for (let n = d.length; n > 4; n--) for (let i = 0; i + n <= d.length; i++) if (text.includes(d.slice(i, i + n))) return n;
      return 4; // up to 4 clear digits is a last 4
    };
    const distinct = new Set();
    const bad = [];
    for (let i = 0; i < 40_000; i++) {
      let t = '';
      const used = new Set();
      const k = 2 + Math.floor(r() * 5);
      for (let j = 0; j < k; j++) {
        const v = r() < 0.4 ? pick(values) : null;
        if (v && !used.has(v)) { used.add(v); t += v + pick(seps); } else t += pick(words) + pick(seps);
      }
      distinct.add(t);
      const head = maskText(t).text;
      const olds = [baseMask(t).text, prevMask(t).text];
      for (const v of used) if (readable(v, head) > Math.min(...olds.map((o) => readable(v, o)))) bad.push(['readable', t, ...olds, head]);
      if (maskText(head).text !== head && baseMask(olds[0]).text === olds[0]) bad.push(['second pass', t, head, maskText(head).text]);
    }
    expect(distinct.size).toBeGreaterThan(35_000);
    expect(bad.length, JSON.stringify(bad.slice(0, 5), null, 1)).toBe(0);
  }, 180_000);
});
