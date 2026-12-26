// #4225 review round 1 (66a775a6): a value before a sentence mark, a numbered street behind a mask, item lines under
// Ship to / Bill to. SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { maskText } from '../../pii-rules.js';
import { verifyRedactedText } from '../../pii-local-verify.js';
import { cpuGrowth4x } from './support/scaling.mjs';

const AFTER = ['', '.', ',', ';', ':', ')', '?', '!', '"', "'", '\u2019', '.\n', '. Thanks', ', due'];
const clear = (t) => maskText(t).text.replace(/X[X-]*-\d{4}(?!\d)/g, 'M');

describe('#4225 r1: the new shapes before punctuation and at the end of the text', () => {
  it.each([
    'SSN   Account\n987654321-1234 5678 9012',
    'SSN   Account\n987-65-4329-55',
    'PIN 12345-4111 1111 1111 1111',
    'DOB 01/02/1980-4111 1111 1111 1111',
    'Account 000123456789 4111 1111 1111 1111',
    'SSN 000123456789 987-65-4321',
  ])('%j', (t) => {
    for (const p of AFTER) expect(clear(t + p), JSON.stringify(t + p)).not.toMatch(/\d/);
  });
  it.each(['12 Main St', '12 5th Ave', '12 34th St'])('second and masked-lead street: %s', (street) => {
    for (const p of AFTER) {
      expect(clear(`Ship to:\n9 Oak Rd\n${street}${p}`), p).not.toMatch(/\d/);
      expect(clear(`Ship to: 94105 4111 1111 1111 1111 ${street}${p}`).replace('94105', ''), p).not.toMatch(/\d/);
    }
  });
  it('an amount or a date after the dash is not the rest of the cell', () => {
    expect(maskText('SSN   Account\n987654321-1234.56\n').text).toContain('1234.56');
  });
});

describe('#4225 r1: item lines under an address label keep their names', () => {
  const ITEMS = ['Qty 1 Lightning to USB Cable 2 Way', 'Qty 4 Piece Round Cake Pan Set Place', '2 EGGS LARGE 12 CT', '3 AA Batteries 4 Way',
    'Qty: 2 Oak Shelf Row', '4 Piece Round Cake Pan Set Place', '6 pk Paper Towels Row'];
  it.each(ITEMS)('%s', (item) => {
    for (const t of [`Ship to:\n12 Main St\n${item}`, `Bill to: Pat Example\n12 Main St\n${item}\nTotal 5.00`, `Ship to: 12 Main St\nSpringfield\n${item}`,
      `Ship to: 12 Main St\n14 Oak Ave\n${item}`]) {
      const out = maskText(t).text;
      expect(out).toContain(item);
      expect(out).not.toContain('12 Main St');
      expect(out).not.toContain('14 Oak Ave');
    }
  });
  it("a seller's street that is not directly under the masked one stays, with the words before it", () => {
    const t = 'Bill to:\n12 Main St, Springfield, IL 62704   Acme Store 900 Market St\nTotal 5.00';
    expect(maskText(t).text).toContain('62704   Acme Store 900 Market St');
  });
  it.each(['55 W 42 St', '1200 NW 5 Ct', '12 34th St', '12 Box Elder Way', '- 14 Oak Ave Apt 3'])('a second street line is still masked: %s', (street) => {
    expect(maskText(`Ship to:\n12 Main St\n${street}`).text).not.toMatch(/\d/);
  });
});

describe('#4225 r1: the verifier holds a 10- to 17-digit number after an SSN label', () => {
  it.each(['SSN 000123456789', 'SSN: 000123456789 x', 'Social Security Number: 12345678901234567', 'SSN\n000123456789', 'SSN - 1234567890'])('held: %j', (t) => {
    expect(verifyRedactedText(t).ok).toBe(false);
  });
  it.each(['SSN XXX-XX-4321 Phone 4155550100', 'SSN: XXX-XX-4321 4155550100', 'SSN XXX-XX-4321\n4155550100', 'EIN 12-3456789 Order 1234567890', 'SSN on file. Tracking 123456789012'])('passes: %j', (t) => {
    expect(verifyRedactedText(t)).toEqual({ ok: true, residual: [] });
  });
});

describe('#4225 r2: many streets or items on one long line under a masked street stay linear', () => {
  it.each([
    ['Ship to: 12 Main St, ', '2 EGGS LARGE 12 CT, '],
    ['Ship to: 12 Main St, ', '12 Main St, '],
    ['Ship to:\n12 Main St\n', 'x 14 Oak Ave, '],
  ])('%j + %j repeated, 40 KB -> 160 KB: about 4x the CPU time (it was 10x)', (head, unit) => {
    let best = Infinity; // the best of 3: a busy runner slows some measurements, a quadratic pass slows all
    for (let k = 0; k < 3 && best >= 5; k++) best = Math.min(best, cpuGrowth4x(maskText, (n) => head + unit.repeat(Math.ceil(n / unit.length)), 40_000));
    expect(best).toBeLessThan(6);
  }, 60_000);
});
