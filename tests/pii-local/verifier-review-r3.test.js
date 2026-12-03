// #2945 L3b — lib#112 round-3 (final) re-check: regressions from the round-2 fixes, pinned before the fixes.
import { describe, it, expect } from 'vitest';
import { verifyLocal } from '../../pii-local-verify.js';

const NEUTRAL = 'EXAMPLE CO\nTHANK YOU';
const run = (redactedText, read = NEUTRAL) => verifyLocal({ buffer: Buffer.from('x'), redactedText, kind: 'image', streetLineCheck: true,
  deps: { tesseract: async () => read } });
const HDR = 'Acme Clinic LLC\nStatement of services\nPatient copy\n';
const held = async (body) => (await run(HDR + body)).ok === false;

describe('r3: a single label reads its whole next line (no column filter)', () => {
  it.each([
    'Patient: Jane Roe          DOB:\n01/02/1980',
    '   Passport Number\nX1234567',
    '        Account Number\n000123456789',
    'Name          Member ID\nJane Roe W123456789',
  ])('%j', async (b) => { expect(await held(b)).toBe(true); });
});

describe('r3: all-digit driver licence numbers', () => {
  it.each(['License No. 123456789', 'License #: 12345678', 'Driver Lic No 12345678'])('%j', async (b) => { expect(await held(b)).toBe(true); });
  it('a contractor licence on a business line still passes', async () => {
    const t = 'ACME PLUMBING LLC\nCA Lic # 1045678\nTOTAL 3.00';
    expect((await run(t, t)).ok).toBe(true);
  });
});

describe('r3: a top line is the business header only with business evidence', () => {
  it.each(['JANE ROE', 'Dr. Jane Roe', 'jane roe', 'Mary Ann Roe Smith', 'Jane & John Roe'])('%j over a street line is held', async (top) => {
    expect((await run(`${top}\n742 Evergreen Terrace\nSpringfield`)).residual).toContainEqual({ kind: 'address', surface: 'street_line' });
  });
});

describe('r3: header-zone evidence anywhere above, when no person name sits between', () => {
  it.each([
    'WALGREENS\n#04512\n123 Main St\nTOTAL 3.00',
    'EXAMPLE CO\nSuite 200\n123 Main St\nTOTAL 3.00',
    'ACME HARDWARE\nWelcome!\n123 Main St\nTOTAL 3.00',
    'SAFEWAY\nSAFEWAY #1234\n123 Main St\nTOTAL 3.00',
    'ACME LLC\nTel 555-0100\n123 Main St\nTOTAL 3.00',
  ])('no false hold: %j', async (t) => { expect((await run(t, t)).residual).toEqual([]); });
  it('a person name between the business and the street is still held', async () => {
    expect((await run('ACME LLC\nJANE ROE\n42 Elm St')).residual).toContainEqual({ kind: 'address', surface: 'street_line' });
  });
});

describe('r3: a ZIP before an SSN mask is not an SSN prefix', () => {
  it('no false hold', async () => {
    const t = 'EXAMPLE CO\nSpringfield IL 62701 XXX-XX-4321\nTOTAL 3.00';
    expect((await run(t, 'EXAMPLE CO\nSpringfield IL 62701 SSN 987-65-4321\nTOTAL 3.00')).residual.filter((r) => r.surface === 'redacted_text')).toEqual([]);
  });
  it.each(['SSN: 987-65-XXX-XX-4321', 'SSN 98765 XXX-XX-4321'])('still held: %j', async (b) => { expect(await held(b)).toBe(true); });
});
