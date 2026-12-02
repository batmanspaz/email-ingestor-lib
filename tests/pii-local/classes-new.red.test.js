// #2945 L1 RED — R3 new PII classes in the RULES layer (pii-redact.js detectPii/maskText), plan §2, Paul D3/D4.
// New kinds: card (Luhn, last 4 kept), passport, a PERSON's street line (city/state/ZIP kept), medical identifiers
// (member/subscriber, group, claim, MRN, patient account, Rx, Medicare MBI), diagnosis/procedure codes (ICD-10/CPT).
// The rules layer handles labelled and format-anchored values; unlabelled addresses and diagnosis prose are the local
// model's job (R6/R8), so they are NOT asserted here.
// Masks: card XXXX-XXXX-XXXX-<last4>; [REDACTED-PASSPORT]; [REDACTED-ADDRESS]; [REDACTED-MEDICAL-ID]; [REDACTED-DX].
// COUNT_KEYS grows from ssn|bank|dob|pin|id to ssn|bank|card|dob|pin|id|passport|address|medical (a contract change:
// the two exact-shape assertions in tests/pii-redact/{detect,reporter}.red.test.js were updated in the same commit).
// SYNTHETIC values only (published test cards, fictional streets, generated ids). Expected now: every test fails —
// the stub throws E_NOT_IMPLEMENTED, or (constants) the declared sets have not been extended yet.
import { describe, it, expect } from 'vitest';
import { detectPii, maskText, PII_KINDS, COUNT_KEYS } from '../../pii-redact.js';
import { COUNT_KEYS_2945 } from './support/synthetic-docs.mjs';

const one = (input, want, kind, countKey) => {
  const r = maskText(input);
  expect(r.text).toBe(want);
  expect(r.findings.map((f) => f.kind)).toEqual([kind]);
  expect(r.counts[countKey]).toBe(1);
};

describe('R3.0 declared sets are extended', () => {
  it('PII_KINDS includes card, passport, address, medical_id, diagnosis (and keeps the 10-15 kinds)', () => {
    for (const k of ['ssn', 'itin', 'bank_account', 'routing', 'dob', 'efile_pin', 'agi', 'dl_id', 'card', 'passport', 'address', 'medical_id', 'diagnosis']) {
      expect(PII_KINDS, k).toContain(k);
    }
  });
  it('COUNT_KEYS is exactly the #2945 roll-up list, in order', () => {
    expect(COUNT_KEYS).toEqual([...COUNT_KEYS_2945]);
  });
  it('maskText counts always carry every COUNT_KEY, zero when nothing was found', () => {
    expect(maskText('nothing private here').counts).toEqual(Object.fromEntries(COUNT_KEYS_2945.map((k) => [k, 0])));
  });
});

describe('R3.1 card numbers: Luhn-valid 13-19 digits, last 4 kept', () => {
  const cases = [
    ['Visa spaced', 'VISA 4111 1111 1111 1111', 'VISA XXXX-XXXX-XXXX-1111'],
    ['Visa dashed', 'Card 4012-8888-8888-1881 charged', 'Card XXXX-XXXX-XXXX-1881 charged'],
    ['Mastercard unseparated', 'MC 5555555555554444', 'MC XXXX-XXXX-XXXX-4444'],
    ['Amex 4-6-5', 'AMEX 3782 822463 10005', 'AMEX XXXX-XXXX-XXXX-0005'],
    ['Discover, no label', 'paid with 6011111111111117 today', 'paid with XXXX-XXXX-XXXX-1117 today'],
  ];
  for (const [name, input, want] of cases) it(`masks ${name}`, () => one(input, want, 'card', 'card'));

  it('a 16-digit run that FAILS Luhn is not a card', () => {
    expect(detectPii('Ref 4111 1111 1111 1112').filter((f) => f.kind === 'card')).toEqual([]);
  });
  it('already-masked forms are left alone', () => {
    for (const s of ['VISA ************1111', 'Card XXXX-XXXX-XXXX-1111', 'card ending in 1111', 'MC x4444']) {
      expect(maskText(s).text, s).toBe(s);
    }
  });
});

describe('R3.2 passport numbers (label-anchored)', () => {
  it('masks a labelled passport number', () => one('Passport No. X12345678 issued 2020', 'Passport No. [REDACTED-PASSPORT] issued 2020', 'passport', 'passport'));
  it('masks a 9-digit passport number after "PASSPORT"', () => one('PASSPORT 912345678', 'PASSPORT [REDACTED-PASSPORT]', 'passport', 'passport'));
  it('does not mask a passport-shaped order number without the label', () => {
    expect(maskText('Order X12345678 shipped').text).toBe('Order X12345678 shipped');
  });
});

describe('R3.3 a PERSON\'s street line (D3): street + unit masked, city/state/ZIP kept', () => {
  const cases = [
    ['ship-to', 'Ship to: Pat Example, 123 Example St Apt 4, Springfield, IL 62701', 'Ship to: Pat Example, [REDACTED-ADDRESS], Springfield, IL 62701'],
    ['patient address', 'Patient address: 45 Sample Ave, Salem, MA 01970', 'Patient address: [REDACTED-ADDRESS], Salem, MA 01970'],
    ['home address', 'Home address: 7 Placeholder Rd #12, Madison, WI 53703', 'Home address: [REDACTED-ADDRESS], Madison, WI 53703'],
    ['mailing address', 'Mailing address 900 Fictional Blvd Unit B, Riverton, WY 82501', 'Mailing address [REDACTED-ADDRESS], Riverton, WY 82501'],
    // L2 finding: every escape in the benchmark was this shape: the label is on the line ABOVE the street line.
    ['multi-line bill-to block', 'Bill to: Pat Example\n         4832 Mockup Way Apt 30\n         Salem, MA 01970', 'Bill to: Pat Example\n         [REDACTED-ADDRESS]\n         Salem, MA 01970'],
  ];
  for (const [name, input, want] of cases) it(`masks the ${name} street line`, () => one(input, want, 'address', 'address'));
  it('person names stay visible (10-15 decision unchanged)', () => {
    expect(maskText('Ship to: Pat Example, 123 Example St, Springfield, IL 62701').text).toContain('Pat Example');
  });
});

describe('R3.4 medical identifiers (D4)', () => {
  const cases = [
    ['member id', 'Member ID XQZ900112233', 'Member ID [REDACTED-MEDICAL-ID]'],
    ['subscriber id', 'Subscriber ID: W123456789', 'Subscriber ID: [REDACTED-MEDICAL-ID]'],
    ['group number', 'Group No. 009912', 'Group No. [REDACTED-MEDICAL-ID]'],
    ['claim number', 'Claim number CLM-55501234', 'Claim number [REDACTED-MEDICAL-ID]'],
    ['claim #', 'Claim # 2026110312345', 'Claim # [REDACTED-MEDICAL-ID]'],
    ['MRN', 'MRN 7700123', 'MRN [REDACTED-MEDICAL-ID]'],
    ['medical record number', 'Medical record number: 7700123', 'Medical record number: [REDACTED-MEDICAL-ID]'],
    ['patient account', 'Patient account no. 44556677', 'Patient account no. [REDACTED-MEDICAL-ID]'],
    ['prescription', 'Rx # 6012345', 'Rx # [REDACTED-MEDICAL-ID]'],
    ['labelled MBI', 'Medicare MBI 1EG4-TE5-MK73', 'Medicare MBI [REDACTED-MEDICAL-ID]'],
    ['UNLABELLED MBI (format alone is enough)', 'ref 1EG4-TE5-MK73 on file', 'ref [REDACTED-MEDICAL-ID] on file'],
    ['undashed MBI', 'beneficiary 1EG4TE5MK73', 'beneficiary [REDACTED-MEDICAL-ID]'],
  ];
  for (const [name, input, want] of cases) it(`masks ${name}`, () => one(input, want, 'medical_id', 'medical'));
  it('an MBI-shaped string with an excluded letter (S) is not an MBI', () => {
    expect(detectPii('ref 1SG4-TE5-MK73').filter((f) => f.kind === 'medical_id')).toEqual([]);
  });
});

describe('R3.5 diagnosis / procedure codes (D4)', () => {
  const cases = [
    ['Dx ICD-10', 'Dx E11.9', 'Dx [REDACTED-DX]'],
    ['ICD-10 label', 'ICD-10: J45.909', 'ICD-10: [REDACTED-DX]'],
    ['diagnosis code', 'Diagnosis code I10', 'Diagnosis code [REDACTED-DX]'],
    ['CPT', 'CPT 99213 Office visit', 'CPT [REDACTED-DX] Office visit'],
  ];
  for (const [name, input, want] of cases) it(`masks ${name}`, () => one(input, want, 'diagnosis', 'medical'));
  it('a ZIP that looks like a CPT code stays when there is no CPT label (Spokane, WA 99213)', () => {
    expect(maskText('Spokane, WA 99213').text).toBe('Spokane, WA 99213');
  });
});

describe('R3.6 contract carried over to the new kinds', () => {
  const mixed = 'VISA 4111 1111 1111 1111 / Passport No. X12345678 / Ship to: Pat Example, 123 Example St, Springfield, IL 62701 / Member ID XQZ900112233 / Dx E11.9';
  it('is idempotent', () => {
    const once = maskText(mixed).text;
    expect(maskText(once).findings).toEqual([]);
    expect(maskText(once).text).toBe(once);
  });
  it('never returns matched values in findings (positions + mask only)', () => {
    const blob = JSON.stringify(detectPii(mixed));
    for (const v of ['4111111111111111', '4111 1111 1111 1111', 'X12345678', '123 Example St', 'XQZ900112233', 'E11.9']) expect(blob).not.toContain(v);
  });
  it('counts roll up per key', () => {
    expect(maskText(mixed).counts).toMatchObject({ card: 1, passport: 1, address: 1, medical: 2 });
  });
});
