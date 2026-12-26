// #2945 L3b — lib#112 Tier 2 round-2 re-check findings, pinned before the fixes. SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { verifyLocal } from '../../pii-local-verify.js';

const NEUTRAL = 'EXAMPLE CO\nTHANK YOU';
const run = (redactedText, read = NEUTRAL) => verifyLocal({ buffer: Buffer.from('x'), redactedText, kind: 'image', streetLineCheck: true,
  deps: { tesseract: async () => read } });
const HDR = 'Acme Clinic LLC\nStatement of services\nPatient copy\n';
const held = async (body) => (await run(HDR + body)).ok === false;

describe('r2 HIGH: D10 business evidence must be on the line above, never in the street line itself', () => {
  it.each([
    'ACME LLC\nInvoice 5\nJane Q\n42 Elm St #4',
    'ACME LLC\nInvoice 5\nJane Q\n42 Center St',
    'ACME LLC\nInvoice 5\nJane Q\n42 Market St',
    'ACME LLC\nInvoice 5\nJane Q\nPhone 555-0100\n42 Elm St',
    'ACME LLC\nInvoice 5\nOrder #10045\n42 Elm St',
    'ACME LLC\nInvoice 5\njane@example.com\n42 Elm St',
    'ACME LLC\nJane Q\n42 Elm St',
  ])('%j', async (t) => { expect((await run(t)).residual).toContainEqual({ kind: 'address', surface: 'street_line' }); });
  it.each([
    'EXAMPLE HARDWARE #0412\n500 Market Ave, Springfield, IL 62701\nTOTAL $3.00',
    'EXAMPLE CO\n123 Market St\nTOTAL $3.00',
  ])('business header still kept: %j', async (t) => { expect((await run(t, t)).residual).toEqual([]); });
});

describe('r2 HIGH: stacked header labels read the value in their own column', () => {
  it.each([
    'Account Number      Routing Number\n000123456789        123456780',
    'DOB          Member ID\n01/02/1980   W123456789',
  ])('%j', async (b) => {
    const r = await run(HDR + b);
    expect(r.ok).toBe(false);
  });
  it('account under its header is found (not only the routing)', async () => {
    const r = await run(`${HDR}Account Number      Routing Number\n000123456789        [REDACTED-ROUTING]`);
    expect(r.residual).toContainEqual({ kind: 'bank_account', surface: 'redacted_text' });
  });
  it('a correctly masked two-column table verifies clean against its original', async () => {
    const orig = 'EXAMPLE BANK\nAccount Number      Routing Number\n000123456789        021000021';
    const red = 'EXAMPLE BANK\nAccount Number      Routing Number\n[REDACTED-BANK]        [REDACTED-ROUTING]';
    expect(await run(red, orig)).toEqual({ ok: true, residual: [] });
  });
});

describe('r2 MEDIUM: no false card holds on phones, UPCs, order numbers, dotted amounts', () => {
  it('none of 400 seeded clean lines is held', async () => {
    let seed = 7;
    const r = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const dig = (n) => Array.from({ length: n }, () => Math.floor(r() * 10)).join('');
    let heldN = 0;
    const seen = new Set();
    for (let i = 0; i < 400; i++) {
      for (const line of [`UPC 1${dig(11)} 3 8.28`, `Tel ${dig(10)} ${dig(5)}`, `Order ${dig(8)} 12 01 2026`, `${dig(4)}.${dig(4)} ${dig(4)}.${dig(4)}`]) {
        const t = `EXAMPLE CO\n${line}\nTOTAL $1.00`;
        seen.add(line);
        if (!(await run(t, t)).ok) heldN += 1;
      }
    }
    expect(seen.size, 'distinct lines').toBe(1600);
    expect(heldN).toBe(0);
  });
  it.each(['4111~1111~1111~1111', '4111 1111\n\n1111 1111', '4111     1111     1111     1111'])('still held: %j', async (b) => {
    expect(await held(b)).toBe(true);
  });
});

describe('r2 MEDIUM: licence and CDL context', () => {
  it.each(['ACME PLUMBING LLC\nCA Lic # 1045678\nTOTAL $3.00', 'EXAMPLE CO\nCDL training course 120345\nTOTAL $3.00'])('no false hold: %j', async (t) => {
    expect((await run(t, t)).ok).toBe(true);
  });
  it.each(['Lic# D1234567', 'CDL: D1234567', "Driver's License 123 456 789"])('still held: %j', async (b) => { expect(await held(b)).toBe(true); });
});

describe('r2 MEDIUM: visible SSN digits beside an SSN mask', () => {
  it.each(['SSN: 987-65-XXX-XX-4321', 'SSN 98765 XXX-XX-4321'])('%j', async (b) => { expect(await held(b)).toBe(true); });
});

describe('r2 LOW: unknown-script rule and invisible fillers', () => {
  it.each(['EXAMPLE CO\nCafé#12345\nTOTAL $3.00', 'EXAMPLE CO\nMünchen-80331\nTOTAL $3.00'])('no false hold: %j', async (t) => {
    expect((await run(t, t)).ok).toBe(true);
  });
  it.each(['987⠀65⠀4321', '4000 0000 0000 \u0555002', '987ㅤ65ㅤ4321'])('held: %j', async (b) => { expect(await held(b)).toBe(true); });
});

describe('r2 LOW: cross-OCR compare stays linear', () => {
  it('8000 values against a long redacted text in under 1.5s', async () => {
    const vals = Array.from({ length: 8000 }, (_, i) => `Account ${String(100000000000 + i * 7919)}`).join('\n');
    const red = Array.from({ length: 8000 }, () => 'Account [REDACTED-BANK]').join('\n') + `\nRef ${'7'.repeat(5000)}`;
    const s = Date.now();
    await run(red, vals);
    expect(Date.now() - s).toBeLessThan(1500);
  });
});

describe('r2 (Fable) HIGH: table cut, wrapped SSN, blank line under a label, D10 state "CO"', () => {
  it.each([
    'Account   Routing\n000123456789   [REDACTED-BANK]',
    'DOB   SSN\n01/02/1980   XXX-XX-4321',
    'Account (ABA [REDACTED-ROUTING]) 000123456789',
    'SSN: 987-65-\n4321',
    '987-\n65-4321',
    'Date of Birth\n\n01/02/1980',
    'Account Number\n\n000123456789',
    'Pasport: 123456789',
  ])('%j', async (b) => { expect(await held(b)).toBe(true); });
  it('a person street line ending ", Denver, CO 80202" is held', async () => {
    const r = await run('ACME LLC\nInvoice 5\nNotes\nJane Roe\n742 Evergreen Terrace, Denver, CO 80202');
    expect(r.residual).toContainEqual({ kind: 'address', surface: 'street_line' });
  });
});

describe('r2 (Fable) MEDIUM: new false holds', () => {
  it.each([
    'EXAMPLE CO\nStore 452 12/2026\nTOTAL 3.00',
    'EXAMPLE CO\nQty\n104\n12\n2026\nTOTAL 3.00',
    'EXAMPLE CO\nMüller-12345\nTOTAL 3.00',
    'EXAMPLE CO\n3 TILE 12 SQ\n1 SEAT 4 ROW\nTOTAL 3.00',
  ])('%j', async (t) => { expect((await run(t, t)).ok).toBe(true); });
  it('300KB of SSNs re-read against 300KB of prices stays under 2s', async () => {
    const ssn = (i) => { const d = String(100000000 + i * 37); return `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}`; };
    const read = Array.from({ length: 20000 }, (_, i) => `SSN ${ssn(i)}`).join('\n');
    const red = Array.from({ length: 20000 }, (_, i) => `ITEM ${i} USD ${(i % 997) + 1}.${String(i % 100).padStart(2, '0')}`).join('\n');
    const s = Date.now();
    await run(red, read);
    expect(Date.now() - s).toBeLessThan(2000);
  });
});
