// #2945 L3b follow-ups (lib#112 hit the dev-rules §10.1 three-round cap). RED by design: each is a reproduced
// verifier gap from the round-3 re-checks (Opus + Fable), synthetic values only. Tracked in tasks.db (see PR).
import { describe, it, expect } from 'vitest';
import { verifyLocal } from '../../pii-local-verify.js';

const NEUTRAL = 'EXAMPLE CO\nTHANK YOU';
const run = (redactedText, read = NEUTRAL) => verifyLocal({ buffer: Buffer.from('x'), redactedText, kind: 'image', streetLineCheck: true,
  deps: { tesseract: async () => read } });
const HDR = 'Acme Clinic LLC\nStatement of services\nPatient copy\n';
const held = async (body) => (await run(HDR + body)).ok === false;

describe('leaks still open', () => {
  it.each([
    '987 65/4321', '987\n65\n1987',                         // SSN separator / wrap shapes
    '41111111 11111111', '4111111111 111111', '4111-1111-1111.1111', // card group shapes
    'SSN: 987:65:4321', 'SSN 987 = 65 = 4321', 'SSN 987    65    4321',
    'Social: 987654321', 'Tax ID 987654321',
    'DOB 01JAN1980', 'B-day 01/02/1980', 'Birth Dt 01/02/1980',
    'DLN D1234567', 'Patient ID 12345678', 'Chart # 1234567', 'IBAN GB82WEST12345698765432',
    'Ship to: PO Box 4471, Springfield IL 62704',
  ])('held: %j', async (b) => { expect(await held(b)).toBe(true); });
});

describe('false holds still open', () => {
  it.each([
    'EXAMPLE CO\nMember Name: Jane Roe   DOB: [REDACTED-DOB]\nTOTAL 3.00',
    'EXAMPLE CO\nAccount Holder: Jane Roe   SSN: XXX-XX-4321\nTOTAL 3.00',
    'Acme Hardware LLC 100 Industrial Way\nTOTAL 3.00',
    'ACME HARDWARE\nwww.acme.example\n100 Industrial Way\nTOTAL 3.00',
    'EXAMPLE CO\nThank you for being a member\n\n12345678 items\nTOTAL 3.00',
    'EXAMPLE CO\nAccount Rep: Sam\nMember Since 2019\nAUTH 123456\nTOTAL 3.00',
  ])('ok: %j', async (t) => { expect((await run(t, t)).ok).toBe(true); });
});
