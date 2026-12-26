// #4225: the verifier deleted a lone carriage return, so a card at the end of a CR-ended line was glued to the number on the
// next line ('4111111111111111\r01/02/1980' read as 411111111111111101) and passed. A lone CR is a line break; the old
// reading (deleted) stays too, so nothing it held before passes now. SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { verifyLocal, verifyRedactedText, hasPersonStreetLine } from '../../pii-local-verify.js';

describe('#4225 the verifier reads a lone CR as a line break', () => {
  it.each([
    'x\rXXXX-XXXX-XXXX-1111  PIN\n\n[REDACTED-PIN]-4111111111111111\r01/02/1980  x-',
    'Card 4111 1111 1111 1111\r5 items',
    '987-65-4321\r2 items',
    'Account 000123456789\r000000000000 ref',
  ])('held: %j', (t) => { expect(verifyRedactedText(t).ok).toBe(false); });
  it('held by verifyLocal too', async () => {
    const redactedText = '[REDACTED-PIN]-4111111111111111\r01/02/1980';
    const v = await verifyLocal({ buffer: Buffer.from('x'), redactedText, deps: { tesseract: async () => 'PIN 12345-4111111111111111\r01/02/1980' } });
    expect(v.ok).toBe(false);
  });
  it('a value split by a lone CR is still held', () => { expect(verifyRedactedText('SSN 98\r7-65-4321').ok).toBe(false); });
  it('a street line after a lone CR is held', () => { expect(hasPersonStreetLine('Pat x\r12 Main St')).toBe(true); });
  it.each(['XXX-XX-4321\r01/02/2026\rTotal 12.00', 'Total 12.00\r\nQty 2\r\n', 'Order 88231\rXXXX-XXXX-XXXX-1111\r'])('clean text passes: %j', (t) => {
    expect(verifyRedactedText(t)).toEqual({ ok: true, residual: [] });
  });
});
