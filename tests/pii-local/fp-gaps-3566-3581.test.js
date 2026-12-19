// tasks.db #3566 (false positives) + #3581 (fail-open gaps). SYNTHETIC values only.
//
// #3566: values the rules (and the verifier) read as private when they are not. lib#148 r2: only the SSN-label date
// fix survived review (see the dropped block at the end). A rules-only fix would turn an
// over-mask into a HOLD (the verifier would still flag the value in the original and find it unmasked), so each
// false-positive fix lands in BOTH pii-rules.js and pii-local-verify.js findPrivateValues.
//  - a DATE right after an SSN / account / routing label is passed over, never read as (part of) the value
//    ('SSN 12-03-2026 9am', 'account on 12-03-2026'); a real value after the date is still found.
//  - a toll-free phone after an SSN label ('call SSA 1-800-772-1213') is a phone, not an SSN.
//  - a carrier tracking number (a leading run of 4-digit groups longer than 19 digits, no card IIN) never yields a
//    card from a group inside that run ('9400 1000 0000 0000 0000 00').
//  - a labelled PARTIAL SSN ('SSN: 3-45-6789', 'SSN 12345XXXX') is masked (it was left in clear; Intake's guard held it).
// #3581: gaps where the rules left a labelled value in clear (the verifier holds them, so these only add masking):
//  - markdown bold / '=' / '/' between a label and its value ('**Account Number:** ...', 'dob=...', 'DOB/...').
//  - dotted bank numbers ('Acct 9876.5432'), 'MRN No 1234567', 'Member ID/Card #: XYZ12345', camelCase / snake_case
//    'dateOfBirth' / 'date_of_birth', undelimited 'dob=19801203'.
import { describe, it, expect } from 'vitest';
import { maskText } from '../../pii-rules.js';
import { findPrivateValues, verifyRedactedText } from '../../pii-local-verify.js';

const kinds = (t) => maskText(t).findings.map((f) => f.kind);
const vkinds = (t) => findPrivateValues(t).map((v) => v.kind);

describe('#3566 false positives: rules AND verifier both leave these alone', () => {
  it.each([
    'SSN 12-03-2026 9am',
    'SSN 12/03/2026 9am',
    'Your SSN appointment is set. SSN 2026-12-03 9:30',
    'account on 12/03/2026',
    'Routing change effective 12-03-2026 10am',
    'Questions about your SSN? Call SSA 1-800-772-1213',
    'SSN 1 800 772 1213',
  ])('%j: no finding, verifier silent', (t) => {
    expect(kinds(t)).toEqual([]);
    expect(vkinds(t)).toEqual([]);
  });
});

describe('#3566: the real value is still found (no new leak)', () => {
  it.each([
    ['SSN 123-45-6789', 'SSN XXX-XX-6789'],
    ['SSN 123-456-7890', 'SSN XXX-XX-7890'], // lib#130 r1: a non-toll-free 3-3-4 after an SSN label stays masked
    ['SSN: 1-123-45-6789', null],
    ['SSN 12/03/1980 123456789', 'SSN 12/03/1980 XXX-XX-6789'], // a date (DOB) then the SSN
    ['SSN 12-03-1980 123-45-6789', 'SSN 12-03-1980 XXX-XX-6789'],
    ['Account on 12/03/2026: 12345678', 'Account on 12/03/2026: [REDACTED-BANK]'],
    ['Account 12345678', 'Account [REDACTED-BANK]'],
    ['4111 1111 1111 1111 1234', 'XXXX-XXXX-XXXX-1111 1234'], // a card + more groups (IIN 4) is still a card
    ['Card 4111 1111 1111 1111', 'Card XXXX-XXXX-XXXX-1111'],
  ])('%j', (t, want) => {
    const out = maskText(t);
    expect(out.findings.length).toBeGreaterThan(0);
    if (want) expect(out.text).toBe(want);
    // whatever the verifier finds in the original, the redacted text no longer shows
    expect(verifyRedactedText(out.text, { streetLineCheck: false }).ok).toBe(true);
  });
  it('a date-led SSN value is still found by the verifier after the date', () => {
    expect(vkinds('SSN 12/03/1980 123456789')).toContain('ssn');
    expect(vkinds('Account on 12/03/2026: 12345678')).toContain('bank_account');
  });
});

describe('#3566: labelled partial SSN is masked', () => {
  it.each([
    ['SSN: 3-45-6789', 'SSN: XXX-XX-6789'],
    ['SSN 12-34-5678', 'SSN XXX-XX-5678'],
    ['SSN 12345XXXX', 'SSN XXX-XX-XXXX'],
    ['SSN: 123-45-XXXX', 'SSN: XXX-XX-XXXX'],
    ['SSN 12345****', 'SSN XXX-XX-XXXX'],
  ])('%j -> %j', (t, want) => {
    const out = maskText(t);
    expect(out.text).toBe(want);
    expect(out.findings.map((f) => f.kind)).toEqual(['ssn']);
    expect(maskText(out.text).findings).toEqual([]); // idempotent
  });
  it.each(['SSN 1-12-2026', 'SSN XXX-XX-6789', 'SSN ending in 6789', 'SSN XXX-XX-XXXX'])('%j stays as is', (t) => {
    expect(maskText(t).text).toBe(t);
  });
});

describe('#3581 gaps: the rules now mask what the verifier already flagged', () => {
  it.each([
    ['**Account Number:** 1234567890', '**Account Number:** [REDACTED-BANK]'],
    ['**SSN:** 123456789', '**SSN:** XXX-XX-6789'],
    ['**Routing Number:** 021000021', '**Routing Number:** [REDACTED-ROUTING]'],
    ['**DOB:** 12/03/1980', '**DOB:** [REDACTED-DOB]'],
    ['Acct 9876.5432', 'Acct [REDACTED-BANK]'],
    ['Account no. 123.456.789', 'Account no. [REDACTED-BANK]'],
    ['MRN No 1234567', 'MRN No [REDACTED-MEDICAL-ID]'],
    ['MRN No. 7654321', 'MRN No. [REDACTED-MEDICAL-ID]'],
    ['Member ID/Card #: XYZ12345', 'Member ID/Card #: [REDACTED-MEDICAL-ID]'],
    ['Member ID Card #: XYZ12345', 'Member ID Card #: [REDACTED-MEDICAL-ID]'],
    ['dob=12/03/1980', 'dob=[REDACTED-DOB]'],
    ['dob=12/03/1980/F', 'dob=[REDACTED-DOB]/F'],
    ['DOB/12/03/1980', 'DOB/[REDACTED-DOB]'],
    ['dateOfBirth: 12/03/1980', 'dateOfBirth: [REDACTED-DOB]'],
    ['date_of_birth=12/03/1980', 'date_of_birth=[REDACTED-DOB]'],
    ['dob=19801203', 'dob=[REDACTED-DOB]'],
    ['Account=12345678', 'Account=[REDACTED-BANK]'],
  ])('%j -> %j', (t, want) => {
    const out = maskText(t);
    expect(out.text).toBe(want);
    expect(verifyRedactedText(out.text, { streetLineCheck: false }).ok).toBe(true);
  });
  it.each([
    'Account total 1234.56', // an amount, not a dotted account number
    'Account: $1,234.56',
    'Member ID: ABC12D', // fewer than 3 digits: as before
    'Driver License renewal due 2026',
  ])('%j stays as is', (t) => {
    expect(maskText(t).text).toBe(t);
  });
});

describe('#3566: the tracking skip never hides a card after a year or a reference', () => {
  it.each([
    ['01/02/1980 4111 1111 1111 1111', '01/02/1980 XXXX-XXXX-XXXX-1111'],
    ['1980 4111 1111 1111 1111', '1980 XXXX-XXXX-XXXX-1111'],
    ['1234-\t4111-1111-1111-1111', '1234-\tXXXX-XXXX-XXXX-1111'],
  ])('%j -> %j', (t, want) => {
    expect(maskText(t).text).toBe(want);
    expect(vkinds(t)).toContain('card');
  });
});

// lib#148 Tier-2 r1 FIX-FIRST: a false-positive fix must never turn a value base masked into clear text.
import { maskText as baseMask } from './support/pii-rules-base-86a7642.mjs';
describe('lib#148 r1: no new under-masking (each was masked on base 8de524e)', () => {
  it.each([
    // F1: the tracking skip must not swallow a card's own groups
    ['Ref 9012 4111 1111 1111 1111', 'card'],
    ['Order 9876 4111 1111 1111 1111', 'card'],
    ['9400 4111 1111 1111 1111', 'card'],
    // F2: a bare date-shaped value after an ACCOUNT label stays masked (only 'account on <date>' is passed over)
    ['Acct 05-01-2019', 'bank_account'],
    ['Account 2026-12-03', 'bank_account'],
    ['Account 12-03-2026 1234', 'bank_account'],
    // F3: no toll-free exemption on an account label
    ['Account: 888-123-4567', 'bank_account'],
    ['Account # 1-877-555-0123', 'bank_account'],
    ['Acct 866 555 0199', 'bank_account'],
  ])('%j stays masked (%s), and the verifier passes the masked text', (t, kind) => {
    const out = maskText(t);
    expect(out.findings.map((f) => f.kind)).toContain(kind);
    expect(out.text.replace(/\[REDACTED-[A-Z-]+\]|X{3}-X{2}-\d{4}|X{4}-X{4}-X{4}-\d{4}/g, '').match(/\d/g)?.length ?? 0)
      .toBeLessThanOrEqual(baseMask(t).text.replace(/\[REDACTED-[A-Z-]+\]|X{3}-X{2}-\d{4}|X{4}-X{4}-X{4}-\d{4}/g, '').match(/\d/g)?.length ?? 0);
    expect(verifyRedactedText(out.text, { streetLineCheck: false }).ok).toBe(true);
    expect(vkinds(t)).toContain(kind);
  });
});

// lib#148 r2 (last review round): these #3566 false-positive fixes were DROPPED, because every form of them that the rules
// and the verifier could agree on still left some real value in clear. They stay over-masked, exactly as on base.
describe('lib#148 r2: dropped FP fixes stay over-masked as on base', () => {
  it.each([
    ['Please verify the account on 12-03-2026 before noon', 'bank_account'],
    ['SSN 1-800-772-1213', 'ssn'],
    ['SSN: 800-772-1213', 'ssn'],
    ['Tracking 9400 1000 0000 0000 0000 00', 'card'],
  ])('%j is still masked (%s)', (t, kind) => {
    expect(kinds(t)).toContain(kind);
    expect(verifyRedactedText(maskText(t).text, { streetLineCheck: false }).ok).toBe(true);
  });
});
