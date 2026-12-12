// tasks.db #3738. SYNTHETIC values only (SSA advertising range 987-65-4320..4329, or 123-45-6789).
//
// A labelled complete SSN glued by a dash to a run that holds whitespace ('SSN: 123-45-6789-987 65 4321',
// 'SS # 123-45-6789-987 65 4321', 'SSN: 123-45-6789-12 34') was left in clear: the labelled rule found no
// whitespace-bounded 9-digit candidate in the joined run and declined, the format rule refuses a 3-2-4 followed by
// '-digit', and the spaced 3-2-4 tail is only masked with an SSN context word ('S.S.N.', 'SS #', 'Soc Sec' are not).
// Fix: the labelled SSN also takes a dash-bounded leading SSN (3-2-4 / 3 2 4 / 9 plain), and every further 9-digit
// link dash-glued to it is claimed too.
import { describe, it, expect } from 'vitest';
// #3744 (Paul 2026-12-12): 5+ clear digits dash-glued to an SSN are masked fail-closed by the final SSN dash-chain sweep
// (pii-ssn-sweep.js); outputs marked '#3744' below hide more digits than the earlier pins (never fewer).
import { detectPii, maskText } from '../../pii-rules.js';

describe('#3738: labelled SSN glued by a dash to more digits is masked on pass 1, every 9-digit link with it', () => {
  it.each([
    ['SSN: 123-45-6789-987 65 4321', 'SSN: XXX-XX-6789-XXX-XX-4321'],
    ['SSN: 123-45-6789-987 65 4321 2024', 'SSN: XXX-XX-6789-XXX-XX-4321 2024'],
    ['ITIN 912-70-1234-987 65 4321', 'ITIN XXX-XX-1234-XXX-XX-4321'],
    ['SS # 123-45-6789-987 65 4321', 'SS # XXX-XX-6789-XXX-XX-4321'],
    ['Soc Sec 123-45-6789-987 65 4321', 'Soc Sec XXX-XX-6789-XXX-XX-4321'],
    ['S.S.N. 123456789-987 65 4321', 'S.S.N. XXX-XX-6789-XXX-XX-4321'],
    ['S.S.# 123456789-987 65 4321 2024', 'S.S.# XXX-XX-6789-XXX-XX-4321 2024'],
    ['SSN: 123-45-6789-12 34', 'SSN: XXX-XX-6789-12 34'],
    ['SSN: 123-45-6789-1234-5678 90', 'SSN: XXX-XX-6789-****-****7890' /* #3744 */],
    ['SSN: 123-45-6789-987654321 2024', 'SSN: XXX-XX-6789-XXX-XX-4321 2024'],
    ['SSN: 123-45-6789-987-65-4321-987 65 4322', 'SSN: XXX-XX-6789-XXX-XX-4321-XXX-XX-4322'],
    // a link may mix its separators
    ['SSN: 123-45-6789-987-65 4321 2024', 'SSN: XXX-XX-6789-XXX-XX-4321 2024'],
    ['SSN: 123-45-6789-987 65-4321 2024', 'SSN: XXX-XX-6789-XXX-XX-4321 2024'],
    // a 10-digit link is not an SSN
    ['SSN: 123-45-6789-9876543210 1', 'SSN: XXX-XX-6789-****2101' /* #3744 */],
  ])('%j', (input, want) => {
    const once = maskText(input).text;
    expect(once).toBe(want);
    expect(maskText(once).findings).toEqual([]);
  });
});

describe('#3738 over-masking guards and pinned outputs', () => {
  it.each([
    ['EIN 12-3456789', 'EIN 12-3456789'],
    ['TIN 12-3456789-987-65-4321 2024', 'TIN ****-****6789-XXX-XX-4321 2024' /* #3744 */],
    ['TIN 12-3456789 2024-987-65-4321', 'TIN 12-3456789 2024-XXX-XX-4321'],
    ['SSN 1234567890123-987-65-4321 2024', 'SSN ****0123-XXX-XX-4321 2024' /* #3744 */],
    ['SSN 12345678-987 65 4321', 'SSN ****5678-XXX-XX-4321' /* #3744 */],
    ['Order 112-3456789-1234567 2024', 'Order 112-3456789-1234567 2024'],
    ['Order #123456789-987654321', 'Order #123456789-987654321'],
    ['Call 415-555-1234 or 415-555-1234-22', 'Call 415-555-1234 or 415-555-1234-22'],
    ['Tax year 2024-2025, invoice 2024-12-08', 'Tax year 2024-2025, invoice 2024-12-08'],
    ['Box 3 social security wages 8,444.04', 'Box 3 social security wages 8,444.04'],
    ['SSN 123-45-6789 2024', 'SSN XXX-XX-6789 2024'],
  ])('%j', (input, want) => {
    expect(maskText(input).text).toBe(want);
  });
});

describe('#3738 r1 (T2 review): lead / link shapes and dotted-label chains', () => {
  it.each([
    ['S.S.N. 123-45 6789-987 65 4321', 'S.S.N. XXX-XX-6789-XXX-XX-4321'], // mixed-separator lead
    ['SSN: 123  45  6789-987 65 4321 x', 'SSN: XXX-XX-6789-XXX-XX-4321 x'], // double-space lead
    ['S.S.N. 123-45-6789 - 987 65 4321', 'S.S.N. XXX-XX-6789 XXX-XX-4321'], // spaced dash after a 9-digit value
    ['S.S.# 123-45-6789 - 987654321', 'S.S.# XXX-XX-6789 XXX-XX-4321'],
    ['S.S.N. 123-45-6789-987  65 4321', 'S.S.N. XXX-XX-6789-XXX-XX-4321'], // double-space link
    ['S.S.N. 123-45-6789-987 65 4321-987 65 4322', 'S.S.N. XXX-XX-6789-XXX-XX-4321-XXX-XX-4322'], // walk past one link
    ['S.S.N. 123 45 6789-987 65 4321', 'S.S.N. XXX-XX-6789-XXX-XX-4321'], // spaced lead
    ['S.S.N. 123-45-6789-\n987 65 4321', 'S.S.N. XXX-XX-6789-\nXXX-XX-4321'], // link wrapped to the next line
  ])('%j', (input, want) => {
    const once = maskText(input).text;
    expect(once).toBe(want);
    expect(maskText(once).findings).toEqual([]);
  });

  it('an ITIN link is kind itin', () => {
    expect(detectPii('S.S.N. 123-45-6789-912 70 1234 x').map((f) => f.kind)).toEqual(['ssn', 'itin']);
  });
});

// (A 9-digit run glued to an SSN AFTER a link, 'SSN: 123456789 -987654321 987654322-987-65-4323': fixed in linear time
// by #3739, see ssn-glued-run-3739.test.js.)
describe('#3738 r2 (T2 re-check)', () => {
  it.each([
    // a dash-joined link after an after-dash link
    ['SSN: 123-45-6789 - 987 65 4321 - 987 65 4322', 'SSN: XXX-XX-6789 XXX-XX-4321 - XXX-XX-4322'],
    // a 10-digit run after a claimed joiner is not a link
    ['SSN: 123-45-6789 - 9876543210', 'SSN: XXX-XX-6789 ****3210' /* #3744 */],
    // a link may repeat its spaces
    ['SSN: 123-45-6789-987 65  4321 x', 'SSN: XXX-XX-6789-XXX-XX-4321 x'],
  ])('%j', (input, want) => {
    const once = maskText(input).text;
    expect(once).toBe(want);
    expect(maskText(once).findings).toEqual([]);
  });
});
