// #2945 L3b — lib#112 Tier 2 round-1 findings (Sonnet + Opus + Fable), pinned before the fixes. SYNTHETIC values only.
// The re-read stub returns a neutral, non-empty page so every case tests the redacted-text scan itself (an empty
// re-read is now 'verifier_unavailable' on its own).
import { describe, it, expect } from 'vitest';
import { verifyLocal } from '../../pii-local-verify.js';

const NEUTRAL = 'EXAMPLE CO\nTHANK YOU';
const HDR = 'Acme Clinic LLC\nStatement of services\nPatient copy\n';
const run = (redactedText, o = {}) => verifyLocal({ buffer: Buffer.from('x'), redactedText, kind: 'image', streetLineCheck: true,
  deps: { tesseract: async () => o.read ?? NEUTRAL }, ...o.extra });
const held = async (body) => (await run(HDR + body)).ok === false;
const clean = async (body, read) => (await run(body, { read: read ?? body })).ok === true;

describe('r1 CRITICAL: masks glued to digits never blank the digits', () => {
  it.each(['SSN: XXX-XX-987654321', 'Card XXXX-XXXX-XXXX-4111111111111111', 'Ref XXX-XX-43219876543'])('%j', async (b) => {
    expect(await held(b)).toBe(true);
  });
  it('...also when the re-read sees the real SSN', async () => {
    const r = await run(`${HDR}SSN: XXX-XX-987654321`, { read: `${HDR}SSN: 987-65-4321` });
    expect(r.ok).toBe(false);
  });
});

describe('r1 CRITICAL: "ending in" / mask-looking context never whitelists a full number', () => {
  it.each(['Account ending in 000123456789', 'Account (pending) 000123456789', 'Acct ** 000123456789',
    'Account: [REDACTED-BANK] xx 000123456789', 'SSN: XX987-65-4321'])('%j', async (b) => { expect(await held(b)).toBe(true); });
  it('a real last-4 stays clean', async () => { expect(await clean(`${HDR}Card ending in 4321\nAccount ending 1234`)).toBe(true); });
});

describe('r1 CRITICAL: invisible / combining characters inside a value', () => {
  it.each(['SSN: 9️87-65-4321', 'SSN 987\u{E0020}-65-4321', 'SSN: 987-65-432́1', '4111️1111️1111️1111',
    '987‍-65-4321'])('%j', async (b) => { expect(await held(b)).toBe(true); });
});

describe('r1 CRITICAL: cross-script confusables inside a value', () => {
  it.each(['SSN: 987-65-432О', '4111 1111 1111 111І', 'SSN: 987-65-З321'.replace('З', '4'), 'SSN: 98٢-65-4321'])('%j',
    async (b) => { expect(await held(b)).toBe(true); });
  it('a non-ASCII letter inside a long digit token is held', async () => { expect(await held('Ref 98765б4321')).toBe(true); });
});

describe('r1 CRITICAL: OCR folding works on tokens glued to labels and punctuation', () => {
  it.each(['SSN:9B7-65-4321', 'ID 987-65-432l.', '(9B7-65-4321)', '4111 1111 llll llll', 'SSN: 987-65-A321',
    'SSN: 9b7-65-4321', 'SSN: 987-65-432!'])('%j', async (b) => { expect(await held(b)).toBe(true); });
});

describe('r1 CRITICAL: separators and grouping', () => {
  it.each(['SSN: 987.65.4321', 'SSN: 987_65_4321', 'SSN 987/65/4321', 'SSN 987~65~4321', 'Ref X987-65-4321', '987\n65\n4321',
    '4111 1111\n1111 1111', '4111.1111.1111.1111', '4111    1111    1111    1111', '41111 11111 111111', '411111111111 1111',
    '4111/1111/1111/1111'])('%j', async (b) => { expect(await held(b)).toBe(true); });
  it('amounts and dotted dates do not read as cards', async () => {
    expect(await clean('EXAMPLE CO\nQty 1234.56 7890.12 3456.78 9012.34\n2026.11.02 1234.5678\nTOTAL $30.91')).toBe(true);
  });
});

describe('r1 HIGH: empty re-read fails closed', () => {
  it.each(['', '   \n\f  '])('%j', async (read) => {
    const r = await run('EXAMPLE CAFE TOTAL $4.25', { read });
    expect(r).toEqual({ ok: false, residual: [{ kind: 'unknown', surface: 'verifier_unavailable' }] });
  });
});

describe('r1 HIGH: format gaps', () => {
  it.each(['DOB: 2 January 1980', 'Date of Birth: 02-Jan-1980', 'DOB: 01 02 1980', 'Date 0f Birth: 01/02/1980', 'DOB 01021980',
    'DL: 123 456 789', 'Lic# D1234567', 'CDL: D1234567', 'Passport No: 12345 6789', 'Member ID: XYZ 987 654 321', '1EG4.TE5.MK73',
    'ICD-10: F321', 'Dx: U07.1', 'dx: f32.1', 'ICD: F32.1', 'Diagnoses: F32.1', 'Procedure: 99213',
    'Account number for the primary checking deposit holder listed: 000123456789', 'R0uting: 021000021',
    '|:021000021|: 000123456789" 1001', 'SSN: 98-7654321', '000123456789 (account)',
    'Prior-year AGI 52,340'])('%j', async (b) => { expect(await held(b)).toBe(true); });
});

describe('r1 HIGH: D10 street lines', () => {
  it.each([
    'Jane Roe\n742 Evergreen Terrace\nSpringfield',
    'Acme Clinic  Statement  Jane Roe  742 Evergreen Terrace  Springfield',
    'Acme\nStatement\fJane Roe 742 Evergreen Terrace',
  ])('raw %j', async (t) => { expect((await run(t)).residual).toContainEqual({ kind: 'address', surface: 'street_line' }); });
  it.each(['Jane Roe\n742 EVERGREEN ST 12', 'Jane Roe\n742 Broadway', 'Jane Roe\n742 Maple Crescent',
    'Jane Roe\n1234 North Martin Luther King Jr Blvd', 'Jane Roe\n742-B Evergreen Terrace'])('%j', async (b) => {
    expect((await run(HDR + b)).residual).toContainEqual({ kind: 'address', surface: 'street_line' });
  });
  it.each([
    'EXAMPLE MARKET\nReceipt\nSold by: Example Market LLC\n500 Market Ave\nTOTAL $3.00',
    'EXAMPLE MARKET\nReceipt\nEGGS 12 CT   4.99\nTOTAL $4.99',
    'EXAMPLE MARKET\nReceipt\nVisit 3 Dr to see more\nTOTAL $4.99',
    'EXAMPLE MARKET\nwww.example.com\nExample Market Inc\n500 Market Ave, Springfield\nTOTAL $4.99',
  ])('no false hold: %j', async (t) => { expect((await run(t, { read: t })).residual).toEqual([]); });
});

describe('r1 MEDIUM: label windows stay on their line', () => {
  it.each([
    'EXAMPLE CO\nPIN VERIFIED\nAUTH 123456\nTOTAL $4.00',
    'EXAMPLE CO\nReturn Policy\n30 days 123456 store\nTOTAL $4.00',
    'EXAMPLE CO\nAccount: Jane Roe\nInvoice 100200300',
    'EXAMPLE CO\nGroup of 6 tickets 778899',
    'EXAMPLE CO\nDan 123456 hours',
  ])('no false hold: %j', async (t) => { expect(await clean(t)).toBe(true); });
  it('a label alone on its line still reads the value on the next line', async () => {
    expect(await held('Your social security number\nJohn A Doe 123 45 6789')).toBe(true);
  });
});

describe('r1 MEDIUM: masks and failures', () => {
  it('two bank numbers in the re-read need two bank masks', async () => {
    const r = await run(`${HDR}Account [REDACTED-BANK]\nSavings 1 more`, { read: `${HDR}Account 000123456789\nAccount 000987654321` });
    expect(r.ok).toBe(false);
  });
  it('a throw anywhere is verifier_unavailable, never a crash', async () => {
    const r = await verifyLocal({ buffer: Buffer.from('x'), redactedText: { toString() { throw new Error('boom'); } }, deps: { tesseract: async () => NEUTRAL } });
    expect(r.ok).toBe(false);
    expect(r.residual).toContainEqual({ kind: 'unknown', surface: 'verifier_unavailable' });
  });
  it('300KB of labelled accounts verifies in under 2s', async () => {
    const t = Array.from({ length: 12000 }, (_, i) => `Account ${String(100000000000 + i * 7919)}`).join('\n');
    const s = Date.now();
    await run(t, { read: t });
    expect(Date.now() - s).toBeLessThan(2000);
  });
});
