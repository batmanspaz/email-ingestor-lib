// tasks.db #3730. SYNTHETIC values only.
//
// An SSN label whose value is a 9-digit prefix dash-glued to a 3-2-4 SSN, followed by a trailing number
// ('S.S.N. 021000021-987-65-4321 2024'): the labelled SSN rule saw no 9-digit candidate (the joined run has 18 digits)
// and declined; the format rule then masked only the 3-2-4 tail, leaving the 9-digit prefix in clear on pass 1.
// Fix: the 3g glued-prefix pass (#3558) also covers the ssn label, so the prefix is claimed when it passes the
// SSN spec's own accept() (exactly 9 digits) and is followed by a dash and an SSN / ITIN claim.
import { describe, it, expect } from 'vitest';
// #3744 (Paul 2026-12-12): 5+ clear digits dash-glued to an SSN are masked fail-closed by the final SSN dash-chain sweep
// (pii-ssn-sweep.js); outputs marked '#3744' below hide more digits than the earlier pins (never fewer).
import { detectPii, maskText } from '../../pii-rules.js';

describe('#3730: SSN label + 9-digit prefix glued by a dash to an SSN is fully masked on pass 1', () => {
  it.each([
    ['S.S.N. 021000021-987-65-4321 2024', 'S.S.N. XXX-XX-0021-XXX-XX-4321 2024'],
    ['SSN 123456789-987-65-4321 2024', 'SSN XXX-XX-6789-XXX-XX-4321 2024'],
  ])('%j', (input, want) => {
    const once = maskText(input).text;
    expect(once).toBe(want);
    expect(maskText(once).findings).toEqual([]);
  });

  it.each([
    'S.S.N. 021000021-987-65-4321 2024',
    'SSN: 123456789-987-65-4321', // already fully masked on main (one joined value); must stay so
    'Social Security Number 123456789 - 987-65-4321 2023',
  ])('%j: no 9-digit run or 3-2-4 SSN left in clear', (input) => {
    const out = maskText(input).text;
    expect(out).not.toMatch(/\d{9}/);
    expect(out).not.toMatch(/\d{3}-\d{2}-\d{4}/);
  });
});

describe('#3730 r1: only the last group, exactly 9 plain digits; an EIN / year / longer number before it stays as on main', () => {
  it.each([
    ['TIN 12-3456789 1-987-65-4321', 'TIN 12-3456789 1-XXX-XX-4321'],
    ['TIN 12-3456789 021000021-987-65-4321', 'TIN 12-3456789 XXX-XX-0021-XXX-XX-4321'],
    ['TIN 12-3456789 2024-987-65-4321', 'TIN 12-3456789 2024-XXX-XX-4321'],
    ['SSN 2024 021000021-987-65-4321 2024', 'SSN 2024 XXX-XX-0021-XXX-XX-4321 2024'],
    ['SSN 1234567890123-987-65-4321 2024', 'SSN ****0123-XXX-XX-4321 2024' /* #3744 */],
    ['TIN 12-3456789-987-65-4321 2024', 'TIN ****-****6789-XXX-XX-4321 2024' /* #3744 */],
  ])('%j', (input, want) => {
    expect(maskText(input).text).toBe(want);
  });
});

describe('#3730 pinned negatives', () => {
  it.each([
    'SSN 12345678-987-65-4321', // 8-digit prefix: the ssn spec rejects it, so 3g claims nothing new
    'SSN ending in 4321',
    'Order 021000021-987-65-4321', // no SSN label: unchanged behaviour (format rule only)
  ])('%j: no ssn claim on a non-9-digit or unlabelled prefix', (input) => {
    const prefixStart = input.search(/\d/);
    const prefix = detectPii(input).filter((f) => f.start === prefixStart && /^\d{8,9}$/.test(input.slice(f.start, f.end)));
    expect(prefix).toEqual([]);
  });
});
