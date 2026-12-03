// lib#121 (#3550) base-vs-head differential. This is a verifier: a change that clears a false hold must not let
// anything else through. Everything the pre-PR verifier (frozen at 2050230, vendored under fixtures/verifier-base/)
// held must still be held, except the false holds this PR clears on purpose, listed here by name.
// Synthetic values only.
import { describe, it, expect } from 'vitest';
import { verifyLocal } from '../../pii-local-verify.js';
import { verifyLocal as verifyBase } from './fixtures/verifier-base/pii-local-verify.base-2050230.js';
import { generateCorpus, idealRedaction } from './support/synthetic-docs.mjs';

const buffer = Buffer.from('x');
const args = (redactedText, read, streetLineCheck = true) => ({ buffer, redactedText, kind: 'image', streetLineCheck,
  deps: { tesseract: async () => read } });

// The only inputs base held that head may pass: the two member false holds, plus the PR's own 'Member Since 2019'
// control (the same false hold without the AUTH line). 'Acme Hardware LLC 100 Industrial Way' stays held (HOLD wins).
const INTENDED_CLEARS = [
  'EXAMPLE CO\nThank you for being a member\n\n12345678 items\nTOTAL 3.00',
  'EXAMPLE CO\nAccount Rep: Sam\nMember Since 2019\nAUTH 123456\nTOTAL 3.00',
  'EXAMPLE CO\nMember Since 2019\nTOTAL 3.00',
];

const HDR = 'Acme Clinic LLC\nStatement of services\nPatient copy\n';
const NEUTRAL = 'EXAMPLE CO\nTHANK YOU';
const BODIES = [
  // lib#121 review r1 repros
  'Jane Smith Health Center 100 Main St', 'Mary Jones Store 12 Oak Ave', 'Bob Smith Co 12 Oak Ave',
  'Jane Smith\nHealth Center 100 Main St', 'Jane Smith 100 Main St', 'Jane Smith LLC Services 100 Main St',
  'Jane Smith LLC 100 Main St', 'Jane Smith Inc 100 Main St',
  'Card 378282246310005 0126', 'Card 378282246310005 12/27', '36227206271667 1234', '4111111111111 12',
  'MEMBER\nW12345678', 'Member     Group\nW12345678  G9988', 'Member - W12345678', 'Member.  W12345678',
  'Member (ID) W12345678', 'Member Identification W12345678', 'Member W12345678', 'Member XYZ123456789',
  'Member Nbr 12345678', 'Member Num 12345678', 'Member\nXYZ123', 'Member: 12345678', 'Member 12345678',
  'Member since: W12345678', 'Member Since 2019   Member ID W12345678', 'You are a member: W12345678',
  'a member #12345678', 'Tel 4155550100 12344', 'Tel 4155550100 12345',
  // #3550 pinned leaks
  '987 65/4321', '987\n65\n1987', '41111111 11111111', '4111111111 111111', '4111-1111-1111.1111',
  'SSN: 987:65:4321', 'SSN 987 = 65 = 4321', 'SSN 987    65    4321', 'Social: 987654321', 'Tax ID 987654321',
  'DOB 01JAN1980', 'B-day 01/02/1980', 'Birth Dt 01/02/1980', 'DLN D1234567', 'Patient ID 12345678',
  'Chart # 1234567', 'IBAN GB82WEST12345698765432', 'Ship to: PO Box 4471, Springfield IL 62704',
];
const WHOLE = [
  ...INTENDED_CLEARS,
  'Acme Hardware LLC 100 Industrial Way\nTOTAL 3.00',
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

function cases() {
  const out = [];
  for (const b of BODIES) {
    out.push({ id: `hdr:${b}`, a: args(HDR + b, NEUTRAL) });
    out.push({ id: `bare:${b}`, a: args(b, b) });
  }
  for (const t of WHOLE) out.push({ id: t, a: args(t, t) });
  for (const noise of [0, 0.15]) {
    for (const d of generateCorpus({ perClass: 100, seed: 77, noise })) {
      const cloud = ['receipt', 'invoice'].includes(d.docClass);
      out.push({ id: `ideal:${noise}:${d.id}`, a: args(idealRedaction(d), d.text, cloud) });
      if (d.spans.length) out.push({ id: `raw:${noise}:${d.id}`, a: args(d.text, 'EXAMPLE CO THANK YOU', cloud) });
    }
  }
  return out;
}

describe('lib#121 differential: nothing the base verifier held passes at head', () => {
  it('over the repro set and the 1,600-document corpus, only the intended clears change', async () => {
    const all = cases();
    expect(all.length).toBeGreaterThan(3000);
    const cleared = [];
    let baseHeld = 0;
    for (const { id, a } of all) {
      const base = await verifyBase(a);
      if (base.ok) continue;
      baseHeld++;
      if ((await verifyLocal(a)).ok) cleared.push(id);
    }
    expect(baseHeld).toBeGreaterThan(1000); // the check can fail: base holds every unredacted corpus doc
    expect(cleared.sort()).toEqual([...INTENDED_CLEARS].sort());
  }, 120_000);
});
