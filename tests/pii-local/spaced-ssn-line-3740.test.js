// tasks.db #3740. SYNTHETIC values only. The unlabelled spaced 3-2-4 rule (3e) looked its whole line up again for every
// match, so one long line of spaced groups was quadratic: ~3.5 s at 400 KB on main (~16x for 4x the input).
import { describe, it, expect } from 'vitest';
import { detectPii, maskText } from '../../pii-rules.js';
import { growth4x, LINEAR_4X_MAX } from './support/scaling.mjs';

const fill = (unit, n) => unit.repeat(Math.ceil(n / unit.length));
const SHAPES = {
  'S: labelled, links with dashes': (n) => `SSN: 123456789${fill(' 987 65 4322 - 987 65 4323', n)}`,
  'X: labelled, one dash at the end': (n) => `SSN: 123456789${fill(' 987 65 4322', n)} - 987 65 4323`,
  'context word only at the end of the line': (n) => `note:${fill(' 987 65 4322', n)} SSN`,
  'no context word at all': (n) => `note:${fill(' 987 65 4322', n)}`,
};

describe('#3740: spaced 3-2-4 groups on one long line are linear', () => {
  it.each(Object.entries(SHAPES))('detectPii, %s', (_n, make) => {
    expect(growth4x(detectPii, make, 50_000)).toBeLessThan(LINEAR_4X_MAX);
  }, 120_000);
  it.each(Object.entries(SHAPES))('maskText, %s', (_n, make) => {
    expect(growth4x((t) => maskText(t), make, 50_000)).toBeLessThan(LINEAR_4X_MAX);
  }, 120_000);
});

describe('#3740: the context word is still looked up on the match\'s own line only', () => {
  it.each([
    ['SSN on file 987 65 4322 and 987 65 4323', 'SSN on file XXX-XX-4322 and XXX-XX-4323'],
    ['987 65 4322 and 987 65 4323 employee', 'XXX-XX-4322 and XXX-XX-4323 employee'],
    ['qty 987 65 4322\nemployee 987 65 4323\nqty 987 65 4324', 'qty 987 65 4322\nemployee XXX-XX-4323\nqty 987 65 4324'],
    ['employee\n987 65 4322', 'employee\n987 65 4322'],
    ['987 65 4322\n987 65 4323 employee\n\n987 65 4324', '987 65 4322\nXXX-XX-4323 employee\n\n987 65 4324'],
    ['987 65 4322\nemployee', '987 65 4322\nemployee'],
  ])('%j', (input, want) => { expect(maskText(input).text).toBe(want); });
});
