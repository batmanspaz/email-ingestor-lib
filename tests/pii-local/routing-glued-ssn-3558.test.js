// tasks.db #3558. SYNTHETIC values only.
//
// #3558: a routing / account number glued by a dash to an SSN ('Routing 021000021-987-65-4321') was left in clear on
// pass 1: the labelled rule read the whole dashed run as one value (too long, so no claim) and the SSN format rule then
// claimed only the 3-2-4 tail. Pass 2 masked it. The #3544 split that closed this was pulled from lib#120 because it
// SHRANK other rules' claims (r2 stole a card, r3 dropped a 3f address). The fix here runs LAST and only claims
// characters no rule claimed, so the differential test below pins that every finding of lib main a92f5fa is kept
// unchanged and the only new findings are that prefix.
//
import { describe, it, expect } from 'vitest';
import { detectPii, maskText, SSN_LABEL_ALTERNATION, dateLengthAt } from '../../pii-rules.js';
import { detectPii as mainDetect } from './support/pii-rules-main-a92f5fa.mjs';
import { generateCorpus } from './support/synthetic-docs.mjs';
import { verifyRedactedText } from '../../pii-local-verify.js';

const kinds = (t) => detectPii(t).map((f) => f.kind);
const key = (f) => `${f.kind}@${f.start}-${f.end}`;

/** Findings head has that lib main did not. Throws if head DROPPED or CHANGED any main finding. */
function added(text) {
  const head = detectPii(text);
  const headKeys = new Set(head.map(key));
  const main = mainDetect(text);
  // #3566 (deliberate), lib#148 r1: CHARACTER level, like l3a-coverage-vs-base. A main finding head no longer has is
  // excused only when every digit of it outside a valid date token is still covered by some head finding (a date after
  // an SSN label / 'account on' is passed over; the value after it may be re-read under another kind).
  const date = new Uint8Array(text.length);
  for (let k = 0; k < text.length; k++) { const l = dateLengthAt(text, k); if (l) date.fill(1, k, k + l); }
  const cover = new Uint8Array(text.length);
  for (const h of head) cover.fill(1, h.start, h.end);
  const onlyDatesLost = (f) => { for (let i = f.start; i < f.end; i++) if (/[0-9]/.test(text[i]) && !date[i] && !cover[i]) return false; return true; };
  for (const f of main) if (!headKeys.has(key(f)) && !onlyDatesLost(f)) throw new Error(`main finding lost: ${key(f)} in ${JSON.stringify(text)}`);
  const mainKeys = new Set(main.map(key));
  return head.filter((f) => !mainKeys.has(key(f)));
}

/** #3738: a labelled SSN chain. An added ssn / itin finding that is exactly one SSN-shaped group (3-2-4 / 3 2 4 / 9
 *  plain digits) and is either dash-glued to a digit after it (the chain's lead) or dash-glued to an ssn / itin finding
 *  before it (a link). */
const SSN_GROUP = /^(?:\d{3}(?:[ \t]{0,3}-[ \t]{0,3}|[ \t])\d{2}(?:[ \t]{0,3}-[ \t]{0,3}|[ \t])\d{4}|\d{9})$/;
const SSN_LABEL_BEFORE = new RegExp(`(?<![A-Za-z])(?:${SSN_LABEL_ALTERNATION})(?![a-z])[^0-9]{0,60}$`, 'i');
const SSN_LABEL_IN_RUN_BEFORE = new RegExp(`(?<![A-Za-z])(?:${SSN_LABEL_ALTERNATION})(?![a-z])[^0-9]{0,60}[0-9](?:[0-9 \\t]|-[ \\t]*(?:\\n[ \\t]*)?)*-[ \\t]*(?:\\n[ \\t]*)?$`, 'i');
function isGluedSsnChain(text, f, all) {
  if (!SSN_GROUP.test(text.slice(f.start, f.end))) return false;
  // lib#137 T2 r1: a lead only right after an SSN-family label (no digit between), so an unlabelled 'Order 123456789-1'
  // or 'Routing 021000021-55' gaining an ssn claim still fails this differential.
  if (/^[ \t]{0,3}-[ \t]{0,3}(?:\n[ \t]*)?\d/.test(text.slice(f.end))
    && SSN_LABEL_BEFORE.test(text.slice(Math.max(0, f.start - 120), f.start))) return true;
  const before = text.slice(0, f.start);
  // #3739 T2 r2: a valid dashed 3-2-4 that 3e refused (digits glued after it) is claimed when it sits, after a dash
  // joiner, in the digit run of an SSN-labelled value ('SSN: 123456789 2024-987-65-4321-987654324').
  if (/^(?!000)\d{3}-(?!00)\d{2}-(?!0000)\d{4}$/.test(text.slice(f.start, f.end))
    && SSN_LABEL_IN_RUN_BEFORE.test(text.slice(Math.max(0, f.start - 200), f.start))) return true;
  const ssnEndingAt = (end, dashInside) => all.some((g) => (g.kind === 'ssn' || g.kind === 'itin') && g.end === end
    && (!dashInside || /-[ \t]*$/.test(text.slice(g.start, g.end))));
  const gap = /[ \t]{0,3}-[ \t]{0,3}(?:\n[ \t]*)?$/.exec(before);
  if (gap && ssnEndingAt(f.start - gap[0].length, false)) return true;
  // the previous claim already took the joiner ('123456789-' then ' 987654321')
  const sp = /[ \t]{0,3}(?:\n[ \t]*)?$/.exec(before);
  return ssnEndingAt(f.start - sp[0].length, true);
}

/** An added finding is allowed only as the #3558 prefix: routing / bank, then a dash, then an SSN / ITIN finding.
 *  #3730 widened 3g to the ssn label, so an ssn / itin prefix glued the same way is allowed too. */
function isGluedPrefix(text, f, all) {
  if (!['routing', 'bank_account', 'ssn', 'itin'].includes(f.kind)) return false;
  if ((f.kind === 'ssn' || f.kind === 'itin') && isGluedSsnChain(text, f, all)) return true;
  // #3730 r1: an ssn / itin prefix is exactly one group of 9 plain digits (never an EIN, year or longer run)
  if ((f.kind === 'ssn' || f.kind === 'itin') && !/^\d{9}$/.test(text.slice(f.start, f.end))) return false;
  const gap = /^[ \t]*-[ \t]*(?:\n[ \t]*)?/.exec(text.slice(f.end));
  if (!gap) return false;
  return all.some((g) => (g.kind === 'ssn' || g.kind === 'itin') && g.start === f.end + gap[0].length);
}

describe('#3558: a labelled routing / account number glued by a dash to an SSN is masked on pass 1', () => {
  it.each([
    ['Routing 021000021-987-65-4321', 'Routing [REDACTED-ROUTING]-XXX-XX-4321'],
    ['Routing Number - 021000021-987-65-4321', 'Routing Number - [REDACTED-ROUTING]-XXX-XX-4321'],
    ['ABA # 021000021-987-65-4321', 'ABA # [REDACTED-ROUTING]-XXX-XX-4321'],
    ['RTN: 021000021-987-65-\n4321', 'RTN: [REDACTED-ROUTING]-XXX-XX-4321'],
    // a labelled 9-digit routing number that fails the ABA checksum is still private (bank)
    ['Routing 123456789-987-65-4321', 'Routing [REDACTED-BANK]-XXX-XX-4321'],
    // account prefixes the whole-run reading rejected (more than 17 digits in all)
    ['Account No: 1234-5678-9012-987-65-4321', 'Account No: [REDACTED-BANK]-XXX-XX-4321'],
    ['Acct # 000123456789-987-65-4321', 'Acct # [REDACTED-BANK]-XXX-XX-4321'],
  ])('%j', (input, want) => {
    const once = maskText(input).text;
    expect(once).toBe(want);
    expect(maskText(once).findings).toEqual([]);
  });

  it('the kinds are the prefix and the SSN', () => {
    expect(kinds('Routing 021000021-987-65-4321')).toEqual(['routing', 'ssn']);
    expect(kinds('Account No: 1234-5678-9012-987-65-4321')).toEqual(['bank_account', 'ssn']);
  });
});

describe('#3558 pinned negatives: no new claim without a routing / account label, or for a prefix the label rejects', () => {
  it.each([
    // no label: the SSN-shaped tail is claimed exactly as on main, the prefix is not
    'Order 112-987-65-4321',
    'Ref 20241203-987-65-4321',
    'Invoice 2024-987-65-4321 paid',
    '021000021-987-65-4321',
    // a label, but the prefix is too short for an account (fewer than 6 digits) or not 9 digits after Routing
    'Account 2024-987-65-4321',
    'Routing 12345-987-65-4321',
    // the label is too far from the value (past the label window): unchanged
    `Routing ${'.'.repeat(70)} 021000021-987-65-4321`,
    // no SSN after the dash (a longer dashed number): nothing new
    'Routing 021000021-987-65-43210',
    'Account 000123456789-987-65-4321-5',
  ])('%j adds nothing to lib main', (t) => {
    expect(added(t)).toEqual([]);
  });
});

describe('#3558 differential: every lib main finding is kept; the only additions are glued prefixes', () => {
  const check = (t, fails) => {
    const all = detectPii(t);
    // #3566 / lib#148 r1: a new finding is allowed only when a date the rules now pass over ends right before it (at most
    // 4 filler characters: 'TIN01/02/1980\t123456789'), or it holds a date that used to block it.
    const afterDate = (f) => {
      for (let k = Math.max(0, f.start - 16); k < f.end; k++) {
        const l = dateLengthAt(t, k);
        if (l && (k >= f.start || (k + l <= f.start && f.start - (k + l) <= 4))) return true;
      }
      return false;
    };
    const extra = added(t).filter((f) => !isGluedPrefix(t, f, all) && !afterDate(f));
    if (extra.length && fails.length < 5) fails.push({ t, extra: extra.map(key) });
  };

  it('synthetic corpus (2,400 docs, noise 0 and 0.15)', () => {
    const fails = [];
    for (const noise of [0, 0.15]) for (const d of generateCorpus({ perClass: 200, seed: 58, noise })) check(d.text, fails);
    expect(fails).toEqual([]);
  });

  it('seeded fuzz: 60,000 mixes of labels, glued prefixes, SSNs, cards, addresses', () => {
    let seed = 3558;
    const r = () => { seed = (seed + 0x6d2b79f5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
    const pick = (a) => a[Math.floor(r() * a.length)];
    const atoms = ['Routing', 'Routing Number', 'ABA #', 'RTN:', 'Account', 'Acct #', 'Account No:', 'Member ID', 'SSN', 'DOB',
      'Mailing address', 'Ship to:', '12 Main St', '021000021-', '123456789-', '000123456789-', '1234-5678-9012-', '4111-1111-',
      '4111111111117-', '2024-', '12345-', '987-65-4321', '987-65-', '4321', '987-65-4321-5', '4111 1111 1111 1111',
      '01/02/1980', '2026-11-02', 'Routing Number   Account Number', 'Order', 'x', '55', 'TIN', '12-3456789',
      '1234567890123-']; // #3730 r1 atoms. 'S.S.N.' is left out: on current main it re-kinds a92f5fa's bank_account as ssn (both masked)
    const seps = ['', '', ' ', '  ', '\n', '\t', '-', ' - ', ': '];
    const fails = [];
    for (let i = 0; i < 60000; i++) {
      let t = '';
      const k = 2 + Math.floor(r() * 6);
      for (let j = 0; j < k; j++) t += pick(atoms) + pick(seps);
      check(t, fails);
    }
    expect(fails).toEqual([]);
  }, 120_000);
});

// #3566's SSA-phone item was taken OUT of this PR (lib#130 r1): a rules-only exemption left a dashed 3-3-4 value after an
// SSN label in clear, and the verifier then held SSA letters main passed. It needs a paired rules + verifier change
// after L5 shadow. These pins hold main's behaviour.
describe('#130 r1 pins: a dashed 3-3-4 after an SSN label stays masked; SSA lines pass the verifier as on main', () => {
  it.each([
    ['SSN 123-456-7890', 'SSN XXX-XX-7890'],
    ['SSN 123-45-6789', 'SSN XXX-XX-6789'],
    ['SSN 123-456-789', 'SSN XXX-XX-6789'],
    ['SSN 1234567890', 'SSN XXX-XX-7890'],
  ])('%j is masked', (input, want) => {
    expect(maskText(input).text).toBe(want);
  });
  it.each(['Your account SSN 1-800-772-1213', 'my Social Security account. SSN: 1-800-772-1213', 'Social Security Number 800-772-1213 01/02/1980'])(
    '%j: masked text passes the verifier', (input) => {
      expect(verifyRedactedText(maskText(input).text).ok).toBe(true);
    });
});

describe('#3558 3g stays linear', () => {
  it('many glued routing / account lines: 4x the input costs under 8x the time', async () => {
    const { growth4x, LINEAR_4X_MAX } = await import('./support/scaling.mjs');
    const line = 'Routing 021000021-987-65-4321 Account No: 1234-5678-9012-987-65-4321\n';
    expect(growth4x(maskText, (n) => line.repeat(Math.ceil(n / line.length)), 73_000)).toBeLessThan(LINEAR_4X_MAX);
  });
});

describe('lib#137 T2 r1: the #3738 chain allowance needs an SSN label before the lead', () => {
  it.each(['Order 123456789-1', 'Routing 021000021-55', 'Tracking 940011189-922-1'])('%j: an unlabelled lead is not allowed', (t) => {
    const f = { kind: 'ssn', start: t.search(/\d/), end: t.search(/\d/) + 9 };
    expect(isGluedPrefix(t, f, [f])).toBe(false);
  });
  it('a labelled lead is allowed', () => {
    const t = 'SSN: 123-45-6789-12 34';
    const f = { kind: 'ssn', start: 5, end: 16 };
    expect(isGluedPrefix(t, f, [f])).toBe(true);
  });
});

describe('lib#148 r1 pins: every character lib main masked is still masked (no date / tracking / toll-free excuse)', () => {
  it.each([
    'Ref 9012 4111 1111 1111 1111', 'Order 9876 4111 1111 1111 1111', '9400 4111 1111 1111 1111',
    'Acct 05-01-2019', 'Account 2026-12-03', 'Account 12-03-2026 1234',
    'Account: 888-123-4567', 'Account # 1-877-555-0123', 'Acct 866 555 0199',
  ])('%j', (t) => {
    const cover = new Uint8Array(t.length);
    for (const f of detectPii(t)) cover.fill(1, f.start, f.end);
    const lostChars = mainDetect(t).flatMap((f) => [...Array(f.end - f.start).keys()].map((i) => f.start + i)).filter((i) => !cover[i] && /\S/.test(t[i]));
    expect(lostChars).toEqual([]);
  });
});
