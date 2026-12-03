// #2945 L3a — Tier 2 review round 1 (lib#111 @76f5d43): one test per confirmed leak. SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { maskText, sanitizeFilename } from '../../pii-rules.js';

const digits = (s) => s.replace(/\D/g, '');
/** The private value must be gone: its digits do not appear in any digit run of the output. */
function gone(input, value) {
  const out = maskText(input).text;
  const runs = (out.match(/\d(?:[ \t,./-]{0,3}\d)*/g) ?? []).map(digits);
  expect(runs.some((r) => r.includes(digits(value))), `${JSON.stringify(input)} -> ${JSON.stringify(out)}`).toBe(false);
  return out;
}

describe('CRIT 1 astral characters do not shift the masks', () => {
  it('an emoji before an SSN', () => {
    expect(maskText('\u{1F600} SSN: 987-65-4321 ok').text).toBe('\u{1F600} SSN: XXX-XX-4321 ok');
  });
  it('several emoji and two values: exact output, idempotent', () => {
    const r = maskText('\u{1F4DE}\u{1F4DE}\u{1F4DE} SSN: 987-65-4321 \u{1F600} Card 4111111111111111 end');
    expect(r.text).toBe('\u{1F4DE}\u{1F4DE}\u{1F4DE} SSN: XXX-XX-4321 \u{1F600} Card XXXX-XXXX-XXXX-1111 end');
    expect(maskText(r.text).findings).toEqual([]);
  });
  it('a CJK Ext-B character before a routing number', () => {
    expect(maskText('\u{20000} Routing: 021000021 x').text).toBe('\u{20000} Routing: [REDACTED-ROUTING] x');
  });
});

describe('HIGH 2 card shapes', () => {
  it.each([
    ['followed by an expiry', 'Card 4111 1111 1111 1111 12/26', '4111111111111111'],
    ['followed by a CVV', '4111-1111-1111-1111 123', '4111111111111111'],
    ['unseparated + expiry', '4111111111111111 12/27', '4111111111111111'],
    ['glued to a word', 'Visa4111111111111111', '4111111111111111'],
    ['glued after', '4111111111111111x', '4111111111111111'],
    ['mixed separators', '4111-1111 1111-1111', '4111111111111111'],
    ['double spaces', '4111  1111  1111  1111', '4111111111111111'],
    ['Diners 4-6-4', '3056 930902 5904', '30569309025904'],
    ['19 digits 4-4-4-4-3', '6011 0000 0000 0000 001', '6011000000000000001'],
  ])('%s', (_, input, pan) => {
    const out = gone(input, pan);
    expect(out).toContain(`XXXX-XXXX-XXXX-${pan.slice(-4)}`);
  });
  it('a quantity after a card does not shift the last 4', () => {
    expect(maskText('Card 4111 1111 1111 1111 2 items').text).toBe('Card XXXX-XXXX-XXXX-1111 2 items');
  });
});

describe('HIGH 3 two-column table headers pair by column', () => {
  it('Routing Number / Account Number header, values on the next row', () => {
    const out = maskText('Routing Number   Account Number\n021000021        000123456789').text;
    expect(out).toBe('Routing Number   Account Number\n[REDACTED-ROUTING]        [REDACTED-BANK]');
  });
  it('SSN / DOB header', () => {
    const input = 'SSN          DOB\n123456789    01/02/1980';
    gone(input, '123456789');
    gone(input, '01/02/1980');
  });
  it('Member ID / Group No. header', () => {
    gone('Member ID      Group No.\nW123456789     987654', '987654');
  });
});

describe('HIGH 4 label window and vocabulary', () => {
  it.each([
    ['(SSN) qualifier', 'Social Security No. (SSN): 123456789', '123456789'],
    ['(MM/DD/YYYY) qualifier', 'Date of Birth (MM/DD/YYYY): 01/02/1980', '01021980'],
    ['(CA) qualifier', "Driver's License (CA): D1234567", '1234567'],
    ['routing + account on one line: routing', 'Routing & Account No.: 021000021 1234567890', '021000021'],
    ['routing + account on one line: account', 'Routing & Account No.: 021000021 1234567890', '1234567890'],
    ['plural account', 'Account numbers: 1234567890', '1234567890'],
    ['plural routing', 'Routing numbers: 021000021', '021000021'],
    ['SS#', 'SS# 987654323', '987654323'],
    ['Soc. Sec. No.', 'Soc. Sec. No. 987654323', '987654323'],
    ['Birthday', 'Birthday: 03/03/1980', '03031980'],
    ['Born on', 'Born on 3/3/1980', '331980'],
    ['DOB ordinal', 'DOB: March 3rd, 1980', '1980'],
    ['DOB slashed ISO', 'DOB: 1980/03/03', '19800303'],
  ])('%s', (_, input, value) => { gone(input, value); });
});

describe('HIGH 5 MBI spaced and lowercase', () => {
  it.each(['1EG4 TE5 MK73', '1eg4-te5-mk73', 'Medicare MBI 1EG4 TE5 MK73'])('%s', (input) => {
    expect(maskText(input).text).toContain('[REDACTED-MEDICAL-ID]');
    expect(maskText(input).text).not.toMatch(/MK73|mk73/);
  });
});

describe('HIGH 6 street lines', () => {
  it.each([
    ['upper case', 'SHIP TO: JANE ROE\n123 MAIN ST', 'SHIP TO: JANE ROE\n[REDACTED-ADDRESS]'],
    ['label, name line, street line', 'Ship To:\nJane Roe\n123 Main St', 'Ship To:\nJane Roe\n[REDACTED-ADDRESS]'],
    ['a street named St Charles', 'Ship to: 1600 St Charles Ave, Salem', 'Ship to: [REDACTED-ADDRESS], Salem'],
    ['hyphenated house number', 'Ship to: Jane\n45-12 Main St', 'Ship to: Jane\n[REDACTED-ADDRESS]'],
    ['directional suffix', 'Ship to: 1600 Pennsylvania Avenue NW, Washington', 'Ship to: [REDACTED-ADDRESS], Washington'],
  ])('%s', (_, input, want) => { expect(maskText(input).text).toBe(want); });
  it('many address labels do not scan quadratically', () => {
    const t0 = Date.now();
    maskText('Ship to: 1 a\n'.repeat(20000));
    expect(Date.now() - t0).toBeLessThan(800);
  });
});

describe('MED 7 a labelled SSN does not take in the next number', () => {
  it.each([
    ['SSN: 123-45-6789 2024 Form', 'SSN: XXX-XX-6789 2024 Form'],
    ['SSN 123-45-6789 987-65-4321', 'SSN XXX-XX-6789 XXX-XX-4321'],
  ])('%s', (input, want) => { expect(maskText(input).text).toBe(want); });
  it('an account number does not take in a date', () => {
    expect(maskText('Account 12345678 01/02/2024').text).toBe('Account [REDACTED-BANK] 01/02/2024');
  });
});

describe('MED 8 folding gaps', () => {
  it.each([
    ['CRLF dash-wrap', 'SSN:\r\n123-45-\r\n6789', '123456789'],
    ['curly apostrophe', 'Driver’s License: D1234567', '1234567'],
    ['bidi control inside', '987-65-4‪321', '987654321'],
    ['combining grapheme joiner', '987-65-4͏321', '987654321'],
    ['Mongolian vowel separator', '987-65-4᠎321', '987654321'],
    ['unlabelled SSN with spaces', 'taxpayer 987 65 4321 filed', '987654321'],
    ['labelled SSN, three spaces', 'SSN: 987   65   4321', '987654321'],
    ['dash lookalike U+2043', '987⁃65⁃4321', '987654321'],
  ])('%s', (_, input, value) => { gone(input, value); });
});

describe('MED 9 sanitizeFilename', () => {
  it.each([
    ['SSN_123456789.pdf', '123456789'],
    ['John_Doe_SSN_123456789.pdf', '123456789'],
    ['acct000123456789.pdf', '000123456789'],
    ['W2 123 45 6789.pdf', '123456789'],
    ['W2-2024-123-45-6789.pdf', '123456789'],
    ['DOB_01-02-1980.pdf', '01021980'],
  ])('%s', (name, value) => {
    const out = sanitizeFilename(name);
    expect(digits(out).includes(digits(value)), out).toBe(false);
    expect(out.endsWith('.pdf')).toBe(true);
  });
  it('drops bidi overrides and never returns a bare dot name', () => {
    expect(sanitizeFilename('a‮fdp.exe')).not.toMatch(/[‪-‮⁦-⁩]/);
    for (const n of ['..', '.', '...']) expect(sanitizeFilename(n), n).toBe('_');
  });
});

describe('keep list still holds after the fixes', () => {
  it.each([
    'Tel (415) 555-0134', 'Invoice number 246813579', 'EIN 98-7654321', 'Order #112-3456789-1234567',
    'Date 2026-11-03', 'TOTAL $30.91', 'Tracking 1Z999AA10123456784', 'Card ending in 1111', 'VISA ************1111',
    '500 Market Ave, Springfield, IL 62701', 'Provider NPI 1234567893', 'Zip 94105-1234', 'Page 123 of 456',
  ])('%s', (s) => { expect(maskText(s).text).toBe(s); });
});
