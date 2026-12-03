// #2945 L3b follow-ups (lib#112 hit the dev-rules §10.1 three-round cap), tasks.db #3550. Pinned RED from the round-3
// re-checks (Opus + Fable); GREEN since L4a. Synthetic values only.
import { describe, it, expect } from 'vitest';
import { verifyLocal, hasPersonStreetLine } from '../../pii-local-verify.js';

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

describe('must pass (never held at base either)', () => {
  it.each([
    'EXAMPLE CO\nMember Name: Jane Roe   DOB: [REDACTED-DOB]\nTOTAL 3.00',
    'EXAMPLE CO\nAccount Holder: Jane Roe   SSN: XXX-XX-4321\nTOTAL 3.00',
    'ACME HARDWARE\nwww.acme.example\n100 Industrial Way\nTOTAL 3.00',
  ])('ok: %j', async (t) => { expect((await run(t, t)).ok).toBe(true); });
});

describe('#3550 controls: the new rules add no false holds', () => {
  it.each([
    'EXAMPLE CO\nTax ID 12-3456789\nTOTAL 3.00', // a business EIN after 'Tax ID' stays
    'EXAMPLE CO\nRemit to: PO Box 4471, Springfield IL 62704\nTOTAL 3.00', // a business PO box
    'ACME SUPPLY CO\nPO Box 4471\nTOTAL 3.00',
    'EXAMPLE CO\nStore 452 12/2026\nTOTAL 3.00', // a store number and a month/year
    'EXAMPLE CO\n104\n12\n2026\nTOTAL 3.00', // a date column
    'EXAMPLE CO\n6005.4831 4924.6282\nTOTAL 3.00', // dotted amounts
    'EXAMPLE CO\nSocial media @example\nTOTAL 3.00',
    'EXAMPLE CO\nTel 4155550100 12344\nTOTAL 3.00', // a phone + 5 digits, 15 digits that pass Luhn: pins the 16-digit rule
  ])('ok: %j', async (t) => { expect((await run(t, t)).ok).toBe(true); });
  it.each(['Member: 12345678', 'Member 12345678', 'Social # 987654321'])('still held: %j', async (b) => { expect(await held(b)).toBe(true); });
});

// lib#121 Tier 2 review r1 (FIX-FIRST): the false-hold clears opened these leaks. A verifier: HOLD wins.
describe('lib#121 r1: the false-hold clears open no leak', () => {
  const STREETS = ['Jane Smith Health Center 100 Main St', 'Mary Jones Store 12 Oak Ave', 'Bob Smith Co 12 Oak Ave',
    'Jane Smith\nHealth Center 100 Main St', 'Jane Smith LLC 100 Main St', 'Jane Smith Inc 100 Main St'];
  it.each(STREETS)('a person street line, bare: %j', (s) => { expect(hasPersonStreetLine(s)).toBe(true); });
  it.each(STREETS)('a person street line, under a neutral header: %j', (s) => {
    expect(hasPersonStreetLine(`EXAMPLE CO\nTHANK YOU\nVisit again\n${s}`)).toBe(true);
  });
  it.each(STREETS)('held: %j', async (s) => { expect(await held(s)).toBe(true); });
  it.each([
    'Card 378282246310005 0126', 'Card 378282246310005 12/27', '36227206271667 1234', // Amex / Diners + expiry or digits
    'MEMBER\nW12345678', 'Member     Group\nW12345678  G9988', 'Member - W12345678', 'Member.  W12345678',
    'Member (ID) W12345678', 'Member Identification W12345678', 'Member W12345678', 'Member XYZ123456789',
    'Member Nbr 12345678',
  ])('held: %j', async (b) => { expect(await held(b)).toBe(true); });
});

// Coordinator decision (lib#121 r1): a single-member LLC is often the person's home address, and a business name
// cannot be told from a person's name without guessing. So a business word before the street on the same segment
// never clears the line, and this false hold stays (accepted).
describe('accepted false hold: HOLD wins', () => {
  // r2: 'being a member' + a number on a later line also stays held: the article exemption matched 'Plan A Member'.
  it.each([
    'Acme Hardware LLC 100 Industrial Way\nTOTAL 3.00',
    'EXAMPLE CO\nThank you for being a member\n\n12345678 items\nTOTAL 3.00',
    // r3: the 'Member Since' clear let a next-line member ID through; it is gone and base's bare 'member' label stays
    'EXAMPLE CO\nAccount Rep: Sam\nMember Since 2019\nAUTH 123456\nTOTAL 3.00',
    'EXAMPLE CO\nMember Since 2019\nTOTAL 3.00',
    'Acme Clinic LLC\nStatement of services\nPatient copy\nMember Since 2019\nID: W12345678',
  ])('held: %j', async (t) => { expect((await run(t, t)).ok).toBe(false); });
});
