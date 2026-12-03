// lib#121 differential cases, shared by the runner (one process per verifier) and the test. Synthetic values only.
import { generateCorpus, idealRedaction } from './synthetic-docs.mjs';

// Inputs base held that head may pass: NONE. lib#121 is leak-fix only after review r3: all 3 original false holds
// ('Acme Hardware LLC 100 Industrial Way', 'being a member ... 12345678', 'Member Since 2019 ... AUTH 123456') stay
// held, as does the 'Member Since 2019' control (HOLD wins).
export const INTENDED_CLEARS = [];
const FALSE_HOLDS_KEPT = [
  'EXAMPLE CO\nAccount Rep: Sam\nMember Since 2019\nAUTH 123456\nTOTAL 3.00',
  'EXAMPLE CO\nMember Since 2019\nTOTAL 3.00',
];

const HDR = 'Acme Clinic LLC\nStatement of services\nPatient copy\n';
const NEUTRAL = 'EXAMPLE CO\nTHANK YOU';
export const BODIES = [
  // lib#121 review r1 + r2 repros
  'Jane Smith Health Center 100 Main St', 'Mary Jones Store 12 Oak Ave', 'Bob Smith Co 12 Oak Ave',
  'Jane Smith\nHealth Center 100 Main St', 'Jane Smith 100 Main St', 'Jane Smith LLC Services 100 Main St',
  'Jane Smith LLC 100 Main St', 'Jane Smith Inc 100 Main St',
  'Card 378282246310005 0126', 'Card 378282246310005 12/27', '36227206271667 1234', '4111111111111 12',
  'MEMBER\nW12345678', 'Member     Group\nW12345678  G9988', 'Member - W12345678', 'Member.  W12345678',
  'Member (ID) W12345678', 'Member Identification W12345678', 'Member W12345678', 'Member XYZ123456789',
  'Member Nbr 12345678', 'Member Num 12345678', 'Member\nXYZ123', 'Member: 12345678', 'Member 12345678',
  'Member since: W12345678', 'Member Since 2019   Member ID W12345678', 'You are a member: W12345678',
  'a member #12345678', 'Tel 4155550100 12344', 'Tel 4155550100 12345',
  'Rx 1  Tax ID: 987654321', 'Claim 7  Social: 987654321', 'Claim 2 of 3   Birth Dt 01/02/1980',
  'Rx 1  Date of Birth 01/02/1980', 'Medigap Plan A Member W12345678', 'Medicare Part A Member W12345678',
  'Group A Member W12345678', 'Member Since 2019 W12345678', 'Medigap Plan A Member Since 2019 W12345678',
  'Member Since W12345678', 'Member Since 2019\nW12345678',
  // lib#121 review r3: a member ID on the line after 'Member Since <date>', and the SHOULD's next-line variants
  'Member Since 2019\nID: W12345678', 'Member Since 2019\nID W12345678', 'Member Since 2019\n#W12345678',
  'Member Since 2019\nNo. W12345678', 'Member Since 2019\n(W12345678)', 'Member Since 2019\n*W12345678',
  'Member Since 2019\nW 1234 5678', 'Member Since 2019\n  ID 12345678', 'Member Since 2019\nJane Roe W12345678',
  'Member Since 2019\nJANE ROE\nW12345678', 'Member Since Jan 2019\nPlan: XYZ123456789',
  'Member Since 01/2019\nIdentification W12345678', 'Member Since 2019\nW 12345678', 'Member Since 2019\n\fW12345678',
  // #3550 pinned leaks
  '987 65/4321', '987\n65\n1987', '41111111 11111111', '4111111111 111111', '4111-1111-1111.1111',
  'SSN: 987:65:4321', 'SSN 987 = 65 = 4321', 'SSN 987    65    4321', 'Social: 987654321', 'Tax ID 987654321',
  'DOB 01JAN1980', 'B-day 01/02/1980', 'Birth Dt 01/02/1980', 'DLN D1234567', 'Patient ID 12345678',
  'Chart # 1234567', 'IBAN GB82WEST12345698765432', 'Ship to: PO Box 4471, Springfield IL 62704',
];
const WHOLE = [
  ...FALSE_HOLDS_KEPT,
  'Acme Hardware LLC 100 Industrial Way\nTOTAL 3.00',
  'EXAMPLE CO\nThank you for being a member\n\n12345678 items\nTOTAL 3.00',
  'EXAMPLE CO\nMember Name: Jane Roe   DOB: [REDACTED-DOB]\nTOTAL 3.00',
  'EXAMPLE CO\nAccount Holder: Jane Roe   SSN: XXX-XX-4321\nTOTAL 3.00',
  'ACME HARDWARE\nwww.acme.example\n100 Industrial Way\nTOTAL 3.00',
  'EXAMPLE CO\nTax ID 12-3456789\nTOTAL 3.00',
  'EXAMPLE CO\nRemit to: PO Box 4471, Springfield IL 62704\nTOTAL 3.00',
  'ACME SUPPLY CO\nPO Box 4471\nTOTAL 3.00',
  'EXAMPLE CO\nStore 452 12/2026\nTOTAL 3.00',
  'EXAMPLE CO\n104\n12\n2026\nTOTAL 3.00',
  'EXAMPLE CO\n6005.4831 4924.6282\nTOTAL 3.00',
  'EXAMPLE CO\nSocial media @example\nTOTAL 3.00',
];

/** [{ id, redactedText, read, streetLineCheck }] */
export function diffCases() {
  const out = [];
  for (const b of BODIES) {
    out.push({ id: `hdr:${b}`, redactedText: HDR + b, read: NEUTRAL, streetLineCheck: true });
    out.push({ id: `bare:${b}`, redactedText: b, read: b, streetLineCheck: true });
  }
  for (const t of WHOLE) out.push({ id: t, redactedText: t, read: t, streetLineCheck: true });
  for (const noise of [0, 0.15]) {
    for (const d of generateCorpus({ perClass: 100, seed: 77, noise })) {
      const cloud = ['receipt', 'invoice'].includes(d.docClass);
      out.push({ id: `ideal:${noise}:${d.id}`, redactedText: idealRedaction(d), read: d.text, streetLineCheck: cloud });
      if (d.spans.length) out.push({ id: `raw:${noise}:${d.id}`, redactedText: d.text, read: 'EXAMPLE CO THANK YOU', streetLineCheck: cloud });
    }
  }
  return out;
}
