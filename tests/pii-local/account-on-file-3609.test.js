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
const afterOnFile = (t, f) => /on[ \t]+(?:file|record)[\s:#.|$\-]*$/i.test(t.slice(Math.max(0, f.start - 40), f.start));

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
  ])('%j', (input, want) => {
    const once = maskText(input).text;
    expect(once).toBe(want);
    expect(maskText(once).findings).toEqual([]);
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
  ])('%j adds nothing to lib main', (t) => {
    expect(added(t)).toEqual([]);
  });
});

describe('#3609 differential: every lib main finding kept; additions only after "on file" / "on record"', () => {
  it('synthetic corpus (2,400 docs, noise 0 and 0.15) + on-file variants', () => {
    const fails = [];
    const check = (t) => {
      const extra = added(t).filter((f) => !afterOnFile(t, f));
      if (extra.length && fails.length < 5) fails.push({ t, extra: extra.map(key) });
    };
    for (const noise of [0, 0.15]) {
      for (const d of generateCorpus({ perClass: 200, seed: 3609, noise })) {
        check(d.text);
        check(d.text.replace(/(Account|Acct\.?|Routing|SSN)(\s*(?:No\.?|Number|#)?)\s*:/gi, '$1$2 on file:'));
      }
    }
    expect(fails).toEqual([]);
  });
});
