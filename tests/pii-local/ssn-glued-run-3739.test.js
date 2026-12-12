// tasks.db #3739. SYNTHETIC values only (SSA advertising range 987-65-4320..4329, 123-45-6789; 021000021 is a public
// routing number).
//
// Follow-up to #3738 (lib#137). In a labelled SSN value, 3g stopped at the FIRST dash that sits before an SSN claim.
// When that dash belonged to a #3738 link that was already claimed, a later 9-digit run dash-glued to a 3-2-4 SSN stayed
// in clear: 'SSN: 123456789 -987654321 987654322-987-65-4323' kept 987654322 readable, and so did the second routing-
// shaped run in 'SSN: 021000021-987-65-4321 021000021-987-65-4322'. The lib#137 r2 fix (continue past a claimed dash)
// sliced the prefix and ran an end-anchored regex over it at every dash: quadratic, 3.6 s on a 100KB chain (T2 r3),
// reverted. This fix walks back over at most 10 digits from the dash instead, so each dash costs O(1).
import { describe, it, expect } from 'vitest';
import { detectPii, maskText } from '../../pii-rules.js';
import { growth4x, LINEAR_4X_MAX } from './support/scaling.mjs';

describe('#3739: a 9-digit run dash-glued to an SSN after a claimed link is masked on pass 1', () => {
  it.each([
    ['SSN: 123456789 -987654321 987654322-987-65-4323', 'SSN: XXX-XX-6789 -XXX-XX-4321 XXX-XX-4322-XXX-XX-4323'],
    ['SSN: 123456789-987654321 987654322-987-65-4323', 'SSN: XXX-XX-6789-XXX-XX-4321 XXX-XX-4322-XXX-XX-4323'],
    ['SSN: 021000021-987-65-4321 021000021-987-65-4322', 'SSN: XXX-XX-0021-XXX-XX-4321 XXX-XX-0021-XXX-XX-4322'],
    ['SSN: 123456789 -987654321 -987654322 987654323-987-65-4324', 'SSN: XXX-XX-6789 -XXX-XX-4321 -XXX-XX-4322 XXX-XX-4323-XXX-XX-4324'],
    // every such run, not just the first one taken
    ['SSN: 123456789 -987654321 987654322-987-65-4323 987654324-987-65-4325', 'SSN: XXX-XX-6789 -XXX-XX-4321 XXX-XX-4322-XXX-XX-4323 XXX-XX-4324-XXX-XX-4325'],
    ['SSN: 021000021-987-65-4321 021000021-987-65-4322 021000021-987-65-4323', 'SSN: XXX-XX-0021-XXX-XX-4321 XXX-XX-0021-XXX-XX-4322 XXX-XX-0021-XXX-XX-4323'],
  ])('%j', (input, want) => {
    const once = maskText(input).text;
    expect(once).toBe(want);
    expect(maskText(once).findings).toEqual([]);
  });

  it.each([
    // only exactly 9 plain digits before the dash are taken, never a longer run or a short group
    ['SSN: 123456789 -987654321 9987654322-987-65-4323', 'SSN: XXX-XX-6789 -XXX-XX-4321 9987654322-XXX-XX-4323'],
    ['SSN: 123456789 -987654321 4322-987-65-4323', 'SSN: XXX-XX-6789 -XXX-XX-4321 4322-XXX-XX-4323'],
    // no label: the run before an SSN stays as on main
    ['Ref 987654322-987-65-4323', 'Ref 987654322-XXX-XX-4323'],
  ])('%j stays as on main', (input, want) => {
    expect(maskText(input).text).toBe(want);
  });
});

describe('#3739 r1 (T2 review): links after a 3-2-4 the chain reached, and an SSN glued on both sides', () => {
  it.each([
    [
      'SSN: 123456789 -987654321 987654322-987-65-4323 -987654321 987654322-987-65-4323',
      'SSN: XXX-XX-6789 -XXX-XX-4321 XXX-XX-4322-XXX-XX-4323 -XXX-XX-4321 XXX-XX-4322-XXX-XX-4323',
    ],
    ['SSN: 123456789 987654322-987-65-4323-987654324', 'SSN: XXX-XX-6789 XXX-XX-4322-XXX-XX-4323-XXX-XX-4324'],
  ])('%j', (input, want) => {
    const once = maskText(input).text;
    expect(once).toBe(want);
    expect(maskText(once).findings).toEqual([]);
  });
  it.each([
    // a short or long group after a claimed SSN is not a link
    ['SSN: 123456789 987654322-987-65-4323-12', 'SSN: XXX-XX-6789 XXX-XX-4322-XXX-XX-4323-12'],
    ['SSN: 123456789 -987654321 -9876543210', 'SSN: XXX-XX-6789 -XXX-XX-4321 -9876543210'],
    // the run before the dash must be whitespace-bounded (space or tab)
    ['SSN: 123456789 -987654321 55-987654322-987-65-4323', 'SSN: XXX-XX-6789 -XXX-XX-4321 55-987654322-XXX-XX-4323'],
    ['SSN: 123456789 -987654321\t987654322-987-65-4323', 'SSN: XXX-XX-6789 -XXX-XX-4321\tXXX-XX-4322-XXX-XX-4323'],
    // a short group glued to an SSN does not end the search (fail closed)
    ['SSN: 123456789 2024-987-65-4321 987654322-987-65-4323', 'SSN: XXX-XX-6789 2024-XXX-XX-4321 XXX-XX-4322-XXX-XX-4323'],
  ])('%j', (input, want) => {
    expect(maskText(input).text).toBe(want);
  });
});

describe('#3739 r2 (T2 re-check)', () => {
  it.each([
    // a dashed SSN 3e refused (more digits glued after it) is claimed inside an SSN-labelled value whatever precedes it
    ['SSN: 123456789 2024-987-65-4321-987654324', 'SSN: XXX-XX-6789 2024-XXX-XX-4321-XXX-XX-4324'],
    ['SSN: 123456789 1987654322-987-65-4323-5', 'SSN: XXX-XX-6789 1987654322-XXX-XX-4323-5'],
  ])('%j', (input, want) => {
    const once = maskText(input).text;
    expect(once).toBe(want);
    expect(maskText(once).findings).toEqual([]);
  });
  it.each([
    // only a VALID 3-2-4 that ends there
    ['SSN: 123456789 987654322-000-00-0000-5', 'SSN: XXX-XX-6789 987654322-000-00-0000-5'],
    ['SSN: 123456789 987654322-987-65-43230', 'SSN: XXX-XX-6789 987654322-987-65-43230'],
    // a link follows on only from an SSN / ITIN claim, not from a card
    ['SSN: 123-45-6789 4111111111111111-123456789', 'SSN: XXX-XX-6789 XXXX-XXXX-XXXX-1111-123456789'],
  ])('%j', (input, want) => {
    expect(maskText(input).text).toBe(want);
  });
  it('an ITIN-shaped link or glued SSN is kind itin', () => {
    expect(detectPii('SSN: 123456789 -912701234').map((f) => f.kind)).toEqual(['ssn', 'itin']);
    expect(detectPii('SSN: 123456789 987654322-912-70-1234-5').map((f) => f.kind)).toEqual(['ssn', 'ssn', 'itin']);
  });
});

describe('#3739 r3 (T2 re-check): mutation pins', () => {
  it.each([
    // an ITIN claim is an SSN-family claim the walk follows on from
    ['SSN: 123456789 2024-912-70-1234-987654324', 'SSN: XXX-XX-6789 2024-XXX-XX-1234-XXX-XX-4324'],
    // each validity check of the dashed 3-2-4 on its own
    ['SSN: 123456789 987654322-000-12-3456-5', 'SSN: XXX-XX-6789 987654322-000-12-3456-5'],
    ['SSN: 123456789 987654322-123-00-4567-5', 'SSN: XXX-XX-6789 987654322-123-00-4567-5'],
    ['SSN: 123456789 987654322-123-45-0000-5', 'SSN: XXX-XX-6789 987654322-123-45-0000-5'],
  ])('%j', (input, want) => {
    expect(maskText(input).text).toBe(want);
  });
  it('a 3g link of ITIN shape is kind itin', () => {
    expect(detectPii('SSN: 123456789 2024-987-65-4321-912701234').map((f) => f.kind)).toEqual(['ssn', 'ssn', 'itin']);
  });
});

describe('#3739 NIT pin (fail closed, LOW): a routing number glued after an SSN label is read as part of the SSN', () => {
  it('the whole glued run is one ssn finding: no routing digit is visible, it counts as ssn, not bank', () => {
    expect(detectPii('SSN: 021000021-987-65-4321').map((f) => f.kind)).toEqual(['ssn']);
    const r = maskText('SSN: 021000021-987-65-4321');
    expect(r.text).toBe('SSN: XXX-XX-4321');
    expect(r.counts.bank).toBe(0);
  });
});

describe('#3739 performance: 3g stays linear on 100KB link chains', () => {
  const mask = (s) => maskText(s);
  const shapes = [
    ['spaced-dash links', (n) => `SSN: 123456789${' -987654321'.repeat(Math.ceil(n / 11))}`],
    ['glued links', (n) => `SSN: 123456789${'-987654321'.repeat(Math.ceil(n / 10))}`],
    ['runs glued to SSNs after links', (n) => `SSN: 123456789${' -987654321 987654322-987-65-4323'.repeat(Math.ceil(n / 33))}`],
    ['many labelled chains', (n) => 'SSN: 123456789 -987654321 987654322-987-65-4323 x '.repeat(Math.ceil(n / 50))],
  ];
  it.each(shapes)('%s: 100KB well under 500ms', (_name, make) => {
    const s = make(100_000);
    expect(s.length).toBeGreaterThanOrEqual(100_000);
    mask(make(1000)); // warm up
    const t0 = performance.now();
    mask(s);
    expect(performance.now() - t0).toBeLessThan(500);
  });
  // CI flake 12-12 (run on lib main after dependabot merges): one shape measured 8.43 against the 8 limit, then passed
  // on rerun. A single growth measurement on a shared runner can catch a GC pause or noisy neighbour on the 4n timing.
  // Take the best of up to 3 independent measurements: linear work lands near 4-6 on at least one of them, while a
  // quadratic regression measures ~16 on EVERY attempt, so the guard keeps its strength. The limit itself is unchanged.
  it.each(shapes)('%s: linear growth', (_name, make) => {
    let best = Infinity;
    for (let attempt = 0; attempt < 3 && best >= LINEAR_4X_MAX; attempt++) {
      best = Math.min(best, growth4x(mask, make, 25_000));
    }
    expect(best).toBeLessThan(LINEAR_4X_MAX);
  });
});
