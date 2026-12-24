// tasks.db #3998 (from #3581 / #3566), the FAIL-OPEN group: labelled private values that stayed readable because of what
// sits between the label and the value ('**', '=', '/', quotes, 'No') or how the value is written (dotted, undelimited).
// The new pass (pii-rules.js 3h) only ADDS masks: it runs after everything else and claims only what nothing else claimed.
// lib#148 changed the existing rules in place and uncovered digits base masked; the differential below pins that this
// change cannot. SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { detectPii, maskText } from '../../pii-rules.js';
import { detectPii as baseDetect, maskText as baseMask } from './support/pii-rules-main-72c558e.mjs';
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
  it('seeded fuzz: 60,000 mixes of labels, new fillers and values; masking is idempotent where main is', () => {
    let seed = 3998;
    const r = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const pick = (a) => a[Math.floor(r() * a.length)];
    const atoms = ['SSN', 'Account', 'Acct', 'Account Number', 'Routing', 'DOB', 'dateOfBirth', 'Name/DOB', 'Jane Doe', 'MRN', 'Member ID', 'PIN', 'No',
      'Passport', 'DL', 'on file', 'value', '123456789', '987-65-4321', '987 65 4321', '021000021', '1234567890', '9876.5432', '1234567.890123', '12345',
      '4111 1111 1111 1111', '12/03/1980', '12 / 03 / 1980', '19801203', '1980-12-03', '2024', '1234', 'XXX-XX-6789', '****1234', '***-**-6789', 'Ship to: 42 Maple Ave', 'x'];
    const seps = [' ', '\n', '**', ':** ', '** ', '*', '=', '="', '"', '/', '-', ' - ', ': ', '.', '_', ' | ', ''];
    const bad = [];
    for (let i = 0; i < 60_000; i++) {
      let t = '';
      const k = 2 + Math.floor(r() * 7);
      for (let j = 0; j < k; j++) t += pick(atoms) + pick(seps);
      if (lost(t) || unmasks(t)) bad.push(['unmask', t]);
      // KNOWN LIMIT on main, not from this pass (pinned below): a card dash-glued to a date is found only once the date is gone
      if (/(?:1980|\d{8}|-03)[^\S\n]*-[^\S\n]*4111/.test(t)) continue;
      const again = (f) => clearDigits(f(f(t).text).text) !== clearDigits(f(t).text);
      if (again(maskText) && !again(baseMask)) bad.push(['idempotence', t]);
    }
    expect(bad.length, JSON.stringify([...new Set(bad.map(String))].slice(0, 6))).toBe(0);
  }, 180_000);
  it('known limit, same as main: a card dash-glued to a date needs a second call (the verifier holds the first)', () => {
    const t = 'DOB: 12/03/1980-4111 1111 1111 1111';
    expect(maskText(t).text).toBe(baseMask(t).text);
    expect(verifyRedactedText(maskText(t).text).ok).toBe(false);
  });
  it('linear on long crafted input', () => {
    for (const unit of ['**Account:** ', 'dob=/', 'Name/DOB: Jane ', 'Acct 123.456.', '**SSN:** 123456789-', '*', 'account="']) {
      expect(growth4x((t) => maskText(t), (n) => unit.repeat(Math.ceil(n / unit.length)), 20_000), unit).toBeLessThan(LINEAR_4X_MAX);
    }
  }, 180_000);
});
