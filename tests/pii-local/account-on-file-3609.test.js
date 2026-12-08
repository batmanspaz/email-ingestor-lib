// tasks.db #3609. SYNTHETIC values only.
//
// 'Account on file: 12345678' was left in clear by the rules layer: the bank_account label matched 'Account', but the
// filler between a label and its value allowed a bare 'on' and stopped at 'file', so no value was found. The verifier
// backstop caught it. Fix: 'on file' / 'on record' count as filler (for every label), nothing else changes.
// The differential pins that every finding of lib main 10658c6 is kept unchanged and that new findings only follow
// an 'on file' / 'on record' phrase.
import { describe, it, expect } from 'vitest';
import { detectPii, maskText } from '../../pii-rules.js';
import { detectPii as mainDetect } from './support/pii-rules-main-10658c6.mjs';
import { generateCorpus } from './support/synthetic-docs.mjs';

const key = (f) => `${f.kind}@${f.start}-${f.end}`;
function added(text) {
  const head = detectPii(text);
  const headKeys = new Set(head.map(key));
  const main = mainDetect(text);
  for (const f of main) if (!headKeys.has(key(f))) throw new Error(`main finding lost: ${key(f)} in ${JSON.stringify(text)}`);
  const mainKeys = new Set(main.map(key));
  return head.filter((f) => !mainKeys.has(key(f)));
}
const afterOnFile = (t, f) => /on[\s-]*(?:(?:our|your|the|my)[ \t]+)?(?:file|records?)(?:[ \t]+with[ \t]+(?:us|you))?[\s:#.|$\-]*$/i.test(t.slice(Math.max(0, f.start - 48), f.start));

describe('#3609: a labelled value after "on file" / "on record" is masked on pass 1', () => {
  it.each([
    ['Account on file: 12345678', 'Account on file: [REDACTED-BANK]'],
    ['Account on file 12345678', 'Account on file [REDACTED-BANK]'],
    ['Acct. on file: 1234567890123', 'Acct. on file: [REDACTED-BANK]'],
    ['ACCOUNT ON FILE - 000123456789', 'ACCOUNT ON FILE - [REDACTED-BANK]'],
    ['Account number on file: 12345678', 'Account number on file: [REDACTED-BANK]'],
    ['Account on record: 12345678', 'Account on record: [REDACTED-BANK]'],
    ['Routing on file: 021000021', 'Routing on file: [REDACTED-ROUTING]'],
    ['SSN on file: 123-45-6789', 'SSN on file: XXX-XX-6789'],
    // lib#133 r1: common variants
    ['Account on file with us: 12345678', 'Account on file with us: [REDACTED-BANK]'],
    ['Account on our file: 12345678', 'Account on our file: [REDACTED-BANK]'],
    ['Account on your file: 12345678', 'Account on your file: [REDACTED-BANK]'],
    ['Account on the file: 12345678', 'Account on the file: [REDACTED-BANK]'],
    ['Account on-file: 12345678', 'Account on-file: [REDACTED-BANK]'],
    ['Account on\nfile: 12345678', 'Account on\nfile: [REDACTED-BANK]'],
    ['Account on records: 12345678', 'Account on records: [REDACTED-BANK]'],
    ['Account on file:\n12345678', 'Account on file:\n[REDACTED-BANK]'],
    // lib#133 r1: medical_id read the word 'on' as a candidate value and gave up before the filler ran
    ['MRN on file: 12345678', 'MRN on file: [REDACTED-MEDICAL-ID]'],
    ['Member ID on file: ABC123456', 'Member ID on file: [REDACTED-MEDICAL-ID]'],
    ['Group # on file 1234567', 'Group # on file [REDACTED-MEDICAL-ID]'],
    ['Rx # on file: 1234567', 'Rx # on file: [REDACTED-MEDICAL-ID]'],
    ['Patient account on file: 12345678', 'Patient account on file: [REDACTED-MEDICAL-ID]'],
    // lib#133 r2: separator variants FILLER accepts without the phrase ('Account: #12345678', 'Account:\n\n1234...')
    ['Account on file: #12345678', 'Account on file: #[REDACTED-BANK]'],
    ['Account on file #: 12345678', 'Account on file #: [REDACTED-BANK]'],
    ['Account on file: # 12345678', 'Account on file: # [REDACTED-BANK]'],
    ['Account on file:- 12345678', 'Account on file:- [REDACTED-BANK]'],
    ['Account on file -- 12345678', 'Account on file -- [REDACTED-BANK]'],
    ['Account on file | 12345678', 'Account on file | [REDACTED-BANK]'],
    ['Account on file (checking): 12345678', 'Account on file (checking): [REDACTED-BANK]'],
    ['Account on file:\n\n12345678', 'Account on file:\n\n[REDACTED-BANK]'],
    ['Account on file:\r\n\r\n12345678', 'Account on file:\r\n\r\n[REDACTED-BANK]'],
    ['Member ID on file: #A1234567', 'Member ID on file: #[REDACTED-MEDICAL-ID]'],
    // lib#133 r1: every labelled kind goes through the same skip (each of these is clear on main 10658c6)
    ['SSN on file: 123456789', 'SSN on file: XXX-XX-6789'],
    ['ITIN on file: 912345678', 'ITIN on file: XXX-XX-5678'],
    ['Passport on file: 123456789', 'Passport on file: [REDACTED-PASSPORT]'],
    ['Driver license on file: D1234567', 'Driver license on file: [REDACTED-ID]'],
    ['DOB on file: 01/02/1980', 'DOB on file: [REDACTED-DOB]'],
    ['PIN on file: 12345', 'PIN on file: [REDACTED-PIN]'],
    ['Prior year AGI on file: $45,000', 'Prior year AGI on file: [REDACTED-AGI]'],
    ['Diagnosis on file: E11.9', 'Diagnosis on file: [REDACTED-DX]'],
    ['CPT on file: 99213', 'CPT on file: [REDACTED-DX]'],
  ])('%j', (input, want) => {
    const once = maskText(input).text;
    expect(once).toBe(want);
    expect(maskText(once).findings).toEqual([]);
  });
});

describe('#3609: the RED cases above are real (clear on lib main 10658c6)', () => {
  it.each(['Account on file: 12345678', 'MRN on file: 12345678', 'SSN on file: 123456789', 'Passport on file: 123456789',
    'DOB on file: 01/02/1980', 'Prior year AGI on file: $45,000', 'CPT on file: 99213'])('%j', (t) => {
    expect(mainDetect(t)).toEqual([]);
    expect(detectPii(t).length).toBe(1);
  });
});

describe('lib#133 r2: a value that itself looks like the phrase keeps main behaviour', () => {
  it.each(['Member ID: ON-FILE1234', 'Member ID: ON-FILE-1234', 'Member ID: ONFILE1234'])('%j: same findings as main', (t) => {
    expect(added(t)).toEqual([]);
    expect(detectPii(t).map(key)).toEqual(mainDetect(t).map(key));
  });
});

describe('#3609 pinned negatives: unchanged from lib main', () => {
  it.each([
    'Account on file ending 1234',
    'Account on file ends in 6789',
    'Account on file: last 4 1234',
    'Account on file: 2024',
    'Profile on file: 12345678',
    'on file: 12345678',
    'Account online 12345678 hours',
    'Account onfile 12345678',
    // lib#133 r1: 'on file' ends a sentence or a line: the next number is not the account's value
    'Keep your account on file. 1-800-555-0199',
    'Charged to the account on file.\n94107-1234 is your ZIP',
    'We have your account on file\n555-123-4567 call us',
    'Account on file\n20241203',
    'MRN on file. 12345678',
  ])('%j adds nothing to lib main', (t) => {
    expect(added(t)).toEqual([]);
  });
});

describe('#3609 differential: every lib main finding kept; additions only after "on file" / "on record"', () => {
  // The corpus writes labels mostly WITHOUT a colon ('Account number 000531257456', 'SSN 987-65-4320'), so the
  // rewrite inserts ' on file' after the label whatever follows. lib#133 r1: the first version required a colon and
  // rewrote 0 docs; the counters below make sure this test can never be vacuous again.
  const LABEL = /(?<![A-Za-z])(Account(?:[ \t]+(?:number|no\.?))?|Acct\.?(?:[ \t]*#)?|Routing(?:[ \t]+number)?|SSN|MRN|Member[ \t]+ID)(?=[ \t]*:?[ \t]*[0-9A-Z])/gi;
  const countBy = (fs) => fs.reduce((c, f) => ((c[f.kind] = (c[f.kind] ?? 0) + 1), c), {});
  it('synthetic corpus (noise 0 and 0.15) + an "on file" rewrite of every label', () => {
    const fails = [];
    let rewritten = 0, additions = 0;
    const check = (t) => {
      const extra = added(t);
      additions += extra.length;
      const bad = extra.filter((f) => !afterOnFile(t, f));
      if (bad.length && fails.length < 5) fails.push({ t: t.slice(0, 200), extra: bad.map(key) });
    };
    for (const noise of [0, 0.15]) {
      for (const d of generateCorpus({ perClass: 200, seed: 3609, noise })) {
        check(d.text);
        const r = d.text.replace(LABEL, '$1 on file');
        if (r === d.text) continue;
        rewritten += 1;
        check(r);
        // the rewrite must not lose coverage: per kind, head finds at least as much in the rewritten doc
        const before = countBy(detectPii(d.text)), after = countBy(detectPii(r));
        for (const k of Object.keys(before)) if ((after[k] ?? 0) < before[k] && fails.length < 5) fails.push({ lost: k, t: r.slice(0, 200) });
      }
    }
    expect(fails).toEqual([]);
    expect(rewritten).toBeGreaterThan(1000);
    expect(additions).toBeGreaterThan(1000);
  }, 120_000);
});
