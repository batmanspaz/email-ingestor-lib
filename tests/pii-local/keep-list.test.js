// #2945 L1 RED — R4 keep-list: what redaction must NOT touch, so receipts still match ledger rows (plan §2 "Kept").
// Negative controls for over-redaction: merchant, dates, amounts, last 4 of a card/account, invoice/order/receipt/
// confirmation/store numbers, merchant phone, EIN, NPI, merchant (business) address, person names, this year's AGI,
// tracking numbers, and a ZIP that happens to look like a code.
// Plus a corpus check: on every SYNTHETIC receipt and invoice, rules-layer maskText keeps every ground-truth mustKeep
// string and every matcher field (vendor, date, total, card last 4).
// Expected now: every test fails with E_NOT_IMPLEMENTED from the pii-redact.js stub.
import { describe, it, expect } from 'vitest';
import { maskText } from '../../pii-redact.js';
import { generateCorpus } from './support/synthetic-docs.mjs';

const keeps = (s) => expect(maskText(s).text, s).toBe(s);

describe('R4.1 single-line keep list', () => {
  const lines = {
    merchant: 'EXAMPLE HARDWARE #0412',
    'ISO date': 'Date 2026-11-03',
    'US date': 'Date 11/03/2026',
    'total + tax': 'Subtotal 28.49 Tax 2.42 TOTAL $30.91',
    'big amount': 'Total tax $2,468,013.57',
    'last 4: ending': 'Checking account ending 1234',
    'last 4: ending in': 'Card ending in 1111',
    'last 4: X run': 'Acct XXXX1234',
    'last 4: star run': 'VISA ************1111',
    'last 4: dotted': 'Account ...1234',
    'invoice number (9 digits!)': 'Invoice number 246813579',
    'order number (3-7-7)': 'Order #112-3456789-1234567',
    'receipt number': 'Receipt R-22019',
    confirmation: 'Confirmation 8XK2-99QZ',
    'store number': 'Store #0412 Register 3',
    'merchant phone': 'Tel (415) 555-0134',
    EIN: 'EIN 98-7654321',
    NPI: 'Provider NPI 1234567893',
    'merchant address': '500 Market Ave, Springfield, IL 62701',
    'provider address': 'Example Clinic, 266 Health Center Dr, Madison, WI 53703',
    'person name': 'Customer: Pat Example',
    "this year's AGI": 'Adjusted gross income (line 11) 64,210',
    'UPS tracking': 'Tracking 1Z999AA10123456784',
    'ZIP that looks like CPT': 'Spokane, WA 99213',
    'filing date': 'Filing date 04/15/2026',
  };
  for (const [name, s] of Object.entries(lines)) it(`keeps ${name}`, () => keeps(s));
});

describe('R4.2 mixed line: only the private value goes', () => {
  it('a receipt line with a full card keeps everything except the middle digits', () => {
    const r = maskText('EXAMPLE HARDWARE #0412 2026-11-03 TOTAL $30.91 VISA 4111 1111 1111 1111 Order 88-1042');
    expect(r.text).toBe('EXAMPLE HARDWARE #0412 2026-11-03 TOTAL $30.91 VISA XXXX-XXXX-XXXX-1111 Order 88-1042');
  });
  it('a ship-to line keeps the name and city/state/ZIP', () => {
    const r = maskText('Ship to: Pat Example, 123 Example St Apt 4, Springfield, IL 62701');
    expect(r.text).toContain('Pat Example');
    expect(r.text).toContain('Springfield, IL 62701');
    expect(r.text).not.toContain('123 Example St');
  });
});

describe('R4.3 synthetic corpus: receipts + invoices keep their matcher fields', () => {
  const corpus = generateCorpus({ perClass: 25, seed: 4 }).filter((d) => d.docClass === 'receipt' || d.docClass === 'invoice');
  it('every mustKeep string survives', () => {
    for (const d of corpus) {
      const out = maskText(d.text).text;
      for (const k of d.mustKeep) expect(out.includes(k), `${d.id} lost "${k}"`).toBe(true);
    }
  });
  it('vendor, date, total and card last 4 are still present after redaction', () => {
    for (const d of corpus) {
      const out = maskText(d.text).text;
      expect(out, d.id).toContain(d.fields.vendor);
      expect(out, d.id).toContain(d.fields.receipt_date);
      expect(out, d.id).toContain((d.fields.amount_cents / 100).toFixed(2));
      if (d.fields.card_last4) expect(out, d.id).toContain(d.fields.card_last4);
    }
  });
  it('and labelled private values on those documents are gone (the keep list is not bought with leaks)', () => {
    for (const d of corpus) {
      const out = maskText(d.text).text;
      for (const s of d.spans.filter((x) => ['card', 'routing', 'bank_account', 'ssn'].includes(x.kind))) {
        expect(out.includes(s.value), `${d.id} leaks ${s.kind}`).toBe(false);
      }
    }
  });
});
