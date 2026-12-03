// #2945 L3b — lib#112 round-3 (final) Fable re-check: regressions from the round-2 fixes, pinned before the fixes.
import { describe, it, expect } from 'vitest';
import { verifyLocal } from '../../pii-local-verify.js';

const NEUTRAL = 'EXAMPLE CO\nTHANK YOU';
const run = (redactedText, read = NEUTRAL) => verifyLocal({ buffer: Buffer.from('x'), redactedText, kind: 'image', streetLineCheck: true,
  deps: { tesseract: async () => read } });
const HDR = 'Acme Clinic LLC\nStatement of services\nPatient copy\n';
const held = async (body) => (await run(HDR + body)).ok === false;

describe('r3b: regressions closed', () => {
  it.each([
    '987-65-43ı1', '987-65-432Ө', '4111-1111-1111-111ı', // lookalike letters inside dashed values
    'CDL D1234567', 'CDL License D1234567',
    '987-65.4321',
    '98ㅤ7-65-4321', '98ᅟ7-65-4321', // fillers between digits
  ])('%j', async (b) => { expect(await held(b)).toBe(true); });
  it('a lone label reading the next line stays linear on 300KB', async () => {
    const t = `${'rx '.repeat(50000)}\n${'a '.repeat(37000)}`;
    const s = Date.now();
    await run(t, t);
    expect(Date.now() - s).toBeLessThan(2000);
  });
});
