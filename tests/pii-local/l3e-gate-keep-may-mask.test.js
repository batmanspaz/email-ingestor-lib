// #2945 L3e — gate keep list after Paul's 2026-12-14 21:12 PT decision (lib#143 fail-closed code accepted).
// The fail-closed lib masks every model-reported card span (a bare card last 4 included) and every model-reported street
// line (a merchant/vendor street included). Paul accepted that: a card's last 4 and a business/vendor street MAY be
// masked, so the gate no longer counts them as "must keep". The 98% bar is unchanged and no exemption is re-added in the
// lib. Every OTHER keep string still counts: masked card forms ("XXXX-XXXX-XXXX-1111"), city/state/ZIP, amounts, dates,
// order/invoice numbers, EIN, NPI. SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { generateL3eDoc, generateL3eCorpus } from './support/synthetic-docs-l3e.mjs';
import * as score from './bench/l3e-score.mjs';

const { scoreDoc } = score;
const blank = (text, s) => text.split(s).join('#'.repeat(s.length));

describe('L3e gate keep list: card last 4 + business street may be masked (Paul 2026-12-14)', () => {
  it('exports the may-mask kinds explicitly, and only these two', () => {
    expect(score.GATE_MAY_MASK).toEqual(['card_last4', 'business_street']);
    expect(Object.isFrozen(score.GATE_MAY_MASK)).toBe(true);
  });

  it('keepKind labels the kinds the summary reports (masked card form and city/state/ZIP are NOT may-mask)', () => {
    const d = generateL3eDoc('order_confirmation', 7);
    const last4 = d.fields.card_last4;
    expect(score.keepKind(last4, d)).toBe('card_last4');
    expect(score.keepKind('123 Market Ave', d)).toBe('business_street');
    expect(score.keepKind('456 Commerce Pkwy, Suite 210', d)).toBe('business_street');
    expect(score.keepKind('XXXX-XXXX-XXXX-1111', d)).toBe('masked_card_form');
    expect(score.keepKind('Springfield, IL 62701', d)).toBe('city_state_zip');
    expect(score.keepKind('98-1234567', d)).toBe('ein');
    expect(score.keepKind('$37.97', d)).toBe('amount');
  });

  it('a 4-digit keep string is card_last4 only when it is a card\'s last 4 in that document', () => {
    const d = generateL3eDoc('order_confirmation', 7);
    const other = d.fields.card_last4 === '0000' ? '0001' : '0000';
    expect(score.keepKind(other, d)).toBe('last4_other');
    expect(score.GATE_MAY_MASK).not.toContain('last4_other');
  });

  it('scoreDoc: masking the card last 4 is NOT a keep loss; it is reported as may-mask masked', () => {
    const d = generateL3eDoc('order_confirmation', 7); // "ending in NNNN": the last 4 stands alone
    const last4 = d.fields.card_last4;
    expect(d.mustKeep).toContain(last4);
    const r = scoreDoc(d, { ok: true, route: 'cloud_text', text: blank(d.text, last4) }, d.text);
    expect(r.keep.lost).toEqual([]);
    expect(r.keep.inOcrAndFinal).toBe(r.keep.inOcr);
    expect(r.keep.total).toBe(d.mustKeep.length - r.keep.mayMask.total);
    expect(r.keep.mayMask.masked).toEqual([last4]);
  });

  it('scoreDoc: masking the vendor street is NOT a keep loss; it is reported as may-mask masked', () => {
    const d = generateL3eDoc('receipt', 11);
    const street = d.mustKeep.find((k) => score.keepKind(k, d) === 'business_street');
    expect(street).toBeTruthy();
    const r = scoreDoc(d, { ok: true, route: 'cloud_text', text: blank(d.text, street) }, d.text);
    expect(r.keep.lost).toEqual([]);
    expect(r.keep.mayMask.masked).toEqual([street]);
  });

  it('scoreDoc: masking a masked card form or city/state/ZIP IS still a keep loss (not covered by the decision)', () => {
    const d = generateL3eDoc('order_confirmation', 7);
    const city = d.mustKeep.find((k) => score.keepKind(k, d) === 'city_state_zip');
    expect(city).toBeTruthy();
    const r = scoreDoc(d, { ok: true, route: 'cloud_text', text: blank(d.text, city) }, d.text);
    expect(r.keep.lost).toEqual([city]);
    const m = generateL3eCorpus({ seed: 2945, perCloudClass: 30, perLocalKind: 6 })
      .find((x) => x.mustKeep.some((k) => score.keepKind(k, x) === 'masked_card_form'));
    const form = m.mustKeep.find((k) => score.keepKind(k, m) === 'masked_card_form');
    const r2 = scoreDoc(m, { ok: true, route: 'cloud_text', text: blank(m.text, form) }, m.text);
    expect(r2.keep.lost).toContain(form);
  });

  it('full 1200-doc corpus: every may-mask string is a card last 4 of its own doc or a street line with a house number', () => {
    const c = generateL3eCorpus({ seed: 2945, perCloudClass: 300, perLocalKind: 60 });
    let l4 = 0; let st = 0;
    for (const d of c) for (const k of d.mustKeep) {
      const kind = score.keepKind(k, d);
      if (kind === 'card_last4') {
        l4 += 1;
        const cardEnds = d.fields?.card_last4 === k || d.spans.some((s) => s.kind === 'card' && String(s.value).replace(/\D/g, '').endsWith(k))
          || d.mustKeep.some((x) => score.keepKind(x, d) === 'masked_card_form' && x.endsWith(k));
        expect(cardEnds, `${d.id} ${k}`).toBe(true);
      }
      if (kind === 'business_street') {
        st += 1;
        expect(k, d.id).toMatch(/^\d+ [A-Z][a-z]+( [A-Z][a-z]+)*(, Suite \d+)?$/);
        // a person's street is a private span, never a keep string
        expect(d.spans.some((s) => s.kind === 'address' && String(s.value).includes(k)), d.id).toBe(false);
      }
    }
    expect(l4).toBeGreaterThan(0);
    expect(st).toBeGreaterThan(0);
  });

  it('the gate still fails below 98% on the kinds that remain must-keep', () => {
    const d = generateL3eDoc('order_confirmation', 7);
    const city = d.mustKeep.find((k) => score.keepKind(k, d) === 'city_state_zip');
    const lossy = scoreDoc(d, { ok: true, route: 'cloud_text', text: blank(d.text, city) }, d.text);
    expect(lossy.keep.inOcrAndFinal).toBeLessThan(lossy.keep.inOcr);
  });
});

describe('rescoreRows: re-score a finished run offline under the current gate keep list', () => {
  it('recomputes keep from the stored final text + primary OCR text and refuses rows whose route/leaks would change', () => {
    const d = generateL3eDoc('order_confirmation', 7);
    const last4 = d.fields.card_last4;
    const text = blank(d.text, last4);
    // route/leaks as the run recorded them (this synthetic text keeps the person's street, so it reports that leak too)
    const ran = scoreDoc(d, { ok: true, route: 'cloud_text', text: blank(d.text, last4) }, d.text);
    const old = { id: d.id, docClass: d.docClass, route: 'cloud_text', heldReason: null, leaked: ran.leaked, escape: ran.escape, dangerous: false,
      keep: { total: d.mustKeep.length, inOcr: d.mustKeep.length, inFinal: d.mustKeep.length - 1, inOcrAndFinal: d.mustKeep.length - 1, lost: [last4] },
      finalText: text };
    const [r] = score.rescoreRows([old], new Map([[d.id, d]]), new Map([[d.id, d.text]]));
    expect(r.keep.lost).toEqual([]);
    expect(r.keep.mayMask.masked).toEqual([last4]);
    expect(r.route).toBe('cloud_text');
    const drift = { ...old, escape: !old.escape, leaked: [...old.leaked, 'card'] };
    expect(() => score.rescoreRows([drift], new Map([[d.id, d]]), new Map([[d.id, d.text]]))).toThrow(/E_RESCORE_DRIFT/);
    const held = { ...old, route: 'held', heldReason: 'verify_residual', finalText: null, leaked: [], escape: false };
    const [h] = score.rescoreRows([held], new Map([[d.id, d]]), new Map([[d.id, d.text]]));
    expect(h.route).toBe('held');
    expect(h.heldReason).toBe('verify_residual');
  });
});
