// #2945 L3b — the verifier is the backstop for the rules layer: every leak the L3a Tier 2 review found in the rules
// (lib#111 round 1) must be HELD by the verifier on its own, with tesseract seeing nothing extra. SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { verifyLocal } from '../../pii-local-verify.js';

const held = async (body) => {
  const r = await verifyLocal({ buffer: Buffer.from('x'), redactedText: `EXAMPLE CO\n123 Market St\n${body}`, streetLineCheck: true, deps: { tesseract: async () => '' } });
  return r.ok === false;
};

describe('verifier backstop: rules-layer review leaks are held', () => {
  it.each([
    ['Social Security No. (SSN): 123456789'],
    ['Date of Birth (MM/DD/YYYY): 01/02/1980'],
    ["Driver's License (CA): D1234567"],
    ['Account No.: Jane Q Doe 12345678'],
    ['Your social security number\nJohn A Doe 123 45 6789'],
    ['Employee SSN Wages\nJane Doe 123456789 50,000'],
    ['Routing Number    Account Number\n021000021         12345678'],
    ['Member ID      Group No.\nW123456789     987654'],
    ['Routing & Account No.: 021000021 1234567890'],
    ['⑆021000021⑆ 12345678⑈ 1001'],
    ['3056 930902 5904'],
    ['4111  1111  1111  1111'],
    ['6011 0000 0000 0000 001'],
    ['1EG4 TE5 MK73'],
    ['1eg4-te5-mk73'],
    ['Card 4111111111111111 12/26'],
    ['Visa4111111111111111'],
    ['4111-1111 1111-1111'],
    ['SS# 987654323'],
    ['DOB: March 3rd, 1980'],
    ['Birthday: 03/03/1980'],
    ['Ref-987-65-4321'],
    ['987 65 4321'],
    ['987-65-4‪321'],
    ['Ship to: Jane\n45-12 Main St'],
    ['\u{1F600} SSN: 987-65-4321 ok'],
  ])('%j', async (body) => { expect(await held(body)).toBe(true); });

  it('and it still passes a clean receipt with a phone, an order number, an invoice number and an EIN', async () => {
    const text = 'EXAMPLE HARDWARE #0412\n500 Market Ave, Springfield, IL 62701\nTel (415) 555-0134\nOrder #112-3456789-1234567\nInvoice number 246813579\nEIN 98-7654321\nDate 2026-11-03\nTOTAL $30.91\nVISA XXXX-XXXX-XXXX-1111';
    const r = await verifyLocal({ buffer: Buffer.from('x'), redactedText: text, streetLineCheck: true, deps: { tesseract: async () => text } });
    expect(r).toEqual({ ok: true, residual: [] });
  });
});
