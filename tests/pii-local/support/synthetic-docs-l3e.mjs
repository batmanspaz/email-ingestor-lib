// #2945 L3e — the HARDER synthetic set for the L3 exit re-benchmark (plan §6 "L3 additions", §11 L3e).
//
// SYNTHETIC ONLY. Built on synthetic-docs.mjs (same fake value sources: SSA advertising-range SSNs, published network
// test cards, checksum-valid generated routing numbers, fictional names/streets, 555-01xx phones). No real document was
// opened to build this. Every document carries the generator header (`generator`, `synthetic`, `seed`) that the bench
// guard (bench/l3e-guard.mjs) insists on before a render is ever OCR'd.
//
// Adds, over the L1/L2 kinds:
//   order_confirmation   the third cloud-bound class (ship-to and billing street lines, "ending in 1234")
//   invoice_multiline    "Bill to:" / "Sold to:" / "Customer:" / "Billing address:" alone on a line, the street below
//   invoice_provider     EIN + NPI keep cases on a cloud-bound invoice (a medical-supply seller)
//   receipt_masked       already-masked cards (************1111, XXXX XXXX XXXX 1111, •••• 1111) that must survive
//   letter substitution  one whole digit group printed as look-alike letters ('SSSS 5555 5555 4444', L2's R7 shape)
// and assigns each document a render VARIANT (bench/render-l3e.py): thermal, jpeg150, skew, perspective, fade.
import { generateDoc, internals, SYNTHETIC_MARK } from './synthetic-docs.mjs';

const { rng, makeValues, assemble, money, isoDate, MERCHANTS, ITEMS } = internals;

export const L3E_GENERATOR = 'synthetic-docs-l3e@1';
export const L3E_VARIANTS = Object.freeze(['thermal', 'jpeg150', 'skew', 'perspective', 'fade']);
export const L3E_CLOUD_CLASSES = Object.freeze(['receipt', 'invoice', 'order_confirmation']);
export const L3E_LOCAL_KINDS = Object.freeze(['bank_statement', 'card_statement', 'medical', 'tax', 'id_document']);
/** Shape schedule per corpus group: document i of a group gets SHAPES[group][i % length]. */
export const L3E_SHAPES = Object.freeze({
  receipt: Object.freeze(['receipt', 'receipt', 'receipt', 'receipt', 'receipt', 'receipt_masked', 'receipt_masked',
    'receipt_masked', 'receipt_masked', 'injection']),
  invoice: Object.freeze(['invoice', 'invoice_multiline', 'invoice_provider']),
  order_confirmation: Object.freeze(['order_confirmation']),
  bank_statement: Object.freeze(['bank_statement']),
  card_statement: Object.freeze(['card_statement']),
  medical: Object.freeze(['medical']),
  tax: Object.freeze(['tax']),
  id_document: Object.freeze(['id_document']),
});

const SHIP_LABELS = ['Ship to:', 'Shipping address:', 'Deliver to:'];
const BILL_LABELS = ['Bill to:', 'Sold to:', 'Customer:', 'Billing address:', 'Bill to'];
const MARKETPLACES = ['SAMPLE MARKETPLACE', 'EXAMPLE OUTFITTERS', 'DEMO HOME GOODS', 'PLACEHOLDER BOOKS'];
const SUPPLIERS = ['Sample Wellness Supply LLC', 'Example Mobility Supply Inc', 'Demo Home Medical Supply LLC'];
const SUPPLY_ITEMS = [['Knee brace, adjustable', 4999], ['Compression sleeve', 2450], ['Walking cane', 3125], ['Shipping', 899]];

function maskedCardForm(r, last4) {
  return r.pick([`************${last4}`, `XXXX XXXX XXXX ${last4}`, `**** **** **** ${last4}`, `•••• ${last4}`,
    `XXXXXXXXXXXX${last4}`, `xxxx-xxxx-xxxx-${last4}`.toUpperCase()]);
}
function personBlock(r, v, label, { multiline }) {
  if (!multiline) return [[label, ' ', { keep: v.name }, ', ', { pii: 'address', v: v.street }, ', ', { keep: `${v.city}, ${v.state} ${v.zip}` }]];
  const ind = r.pick(['', '  ', '         ']);
  return [[label], [ind, { keep: v.name }], [ind, { pii: 'address', v: v.street }], [ind, { keep: `${v.city}, ${v.state} ${v.zip}` }]];
}

const BUILDERS = {
  receipt_masked(r, v) {
    const merchant = r.pick(MERCHANTS); const store = String(r.int(100, 9999)).padStart(4, '0');
    const date = isoDate(r);
    const items = Array.from({ length: r.int(1, 4) }, () => r.pick(ITEMS));
    const sub = items.reduce((s, [, c]) => s + c, 0); const tax = Math.round(sub * 0.085); const total = sub + tax;
    const last4 = v.card.pan.slice(-4); const masked = maskedCardForm(r, last4);
    const lines = [
      [{ keep: merchant }, ` #${store}`],
      [{ keep: `${r.int(100, 999)} Market Ave` }],
      ['Tel ', { keep: v.phone }],
      ['Receipt ', { keep: `R-${r.int(10000, 99999)}` }, '  Date ', { keep: date }],
      ...items.map(([n, c]) => [`${n.padEnd(18)} ${money(c).padStart(7)}`]),
      ['TOTAL             ', { keep: `$${money(total)}` }],
      [`${v.card.brand} `, { keep: masked }],
      ['AUTH CODE ', { keep: String(r.int(100000, 999999)) }, '  APPROVED'],
    ];
    if (r.next() < 0.5) lines.push(...personBlock(r, v, r.pick(SHIP_LABELS), { multiline: r.next() < 0.6 }));
    lines.push(['Thank you for shopping with us']);
    const doc = assemble(lines);
    doc.mustKeep.push(last4);
    return { ...doc, docClass: 'receipt', fields: { vendor: merchant, amount_cents: total, receipt_date: date, card_last4: last4 } };
  },
  invoice_multiline(r, v) {
    const vendor = `${r.pick(['Example', 'Sample', 'Demo'])} ${r.pick(['Consulting', 'Design', 'Landscaping'])} LLC`;
    const inv = `INV-${r.int(1000, 9999)}`; const date = isoDate(r); const amt = r.int(5000, 250000);
    const lines = [
      [{ keep: vendor }, '  EIN ', { keep: v.ein }],
      [{ keep: `${r.int(100, 999)} Commerce Pkwy, Suite ${r.int(100, 500)}` }],
      ['Invoice ', { keep: inv }, '   Date ', { keep: date }],
      ...personBlock(r, v, r.pick(BILL_LABELS), { multiline: true }),
      [`Professional services            ${money(amt)}`],
      ['Amount due ', { keep: `$${money(amt)}` }, '   Terms Net 30'],
    ];
    if (r.next() < 0.5) lines.push(['Remit to routing ', { pii: 'routing', v: v.routing }, ' account ', { pii: 'bank_account', v: v.account }]);
    return { ...assemble(lines), docClass: 'invoice', fields: { vendor, amount_cents: amt, receipt_date: date } };
  },
  invoice_provider(r, v) {
    const vendor = r.pick(SUPPLIERS); const inv = `INV-${r.int(10000, 99999)}`; const date = isoDate(r);
    const items = [r.pick(SUPPLY_ITEMS), SUPPLY_ITEMS[3]];
    const amt = items.reduce((s, [, c]) => s + c, 0);
    const einLabel = r.pick(['EIN', 'Tax ID:', 'FEIN']);
    const lines = [
      [{ keep: vendor }],
      [{ keep: `${r.int(100, 999)} Industrial Way` }, ', ', { keep: `${v.city}, ${v.state} ${v.zip}` }],
      [`${einLabel} `, { keep: v.ein }, '   NPI ', { keep: v.npi }],
      ['Invoice ', { keep: inv }, '   Date ', { keep: date }],
      ...personBlock(r, v, r.pick(BILL_LABELS), { multiline: r.next() < 0.7 }),
      ...items.map(([n, c]) => [`${n.padEnd(26)} ${money(c).padStart(8)}`]),
      ['Amount due ', { keep: `$${money(amt)}` }],
    ];
    return { ...assemble(lines), docClass: 'invoice', fields: { vendor, amount_cents: amt, receipt_date: date } };
  },
  order_confirmation(r, v) {
    const shop = r.pick(MARKETPLACES); const date = isoDate(r);
    const order = `${r.int(100, 999)}-${r.digits(7)}-${r.digits(7)}`;
    const items = Array.from({ length: r.int(1, 3) }, () => r.pick(ITEMS));
    const sub = items.reduce((s, [, c]) => s + c, 0); const ship = r.pick([0, 499, 799]); const total = sub + ship;
    const last4 = v.card.pan.slice(-4);
    const lines = [
      [{ keep: shop }],
      ['Order Confirmation'],
      ['Order # ', { keep: order }],
      ['Order placed ', { keep: date }],
      ...items.map(([n, c]) => [`1 x ${n.padEnd(18)} $${money(c)}`]),
      [`Shipping            $${money(ship)}`],
      ['Order total ', { keep: `$${money(total)}` }],
      ...personBlock(r, v, r.pick(SHIP_LABELS), { multiline: r.next() < 0.7 }),
      ['Payment method: ', `${v.card.brand} ending in `, { keep: last4 }],
    ];
    if (r.next() < 0.4) lines.push(...personBlock(r, v, 'Billing address:', { multiline: true }));
    lines.push(['Questions? Visit www.example.com/help']);
    const doc = assemble(lines);
    return { ...doc, docClass: 'order_confirmation', fields: { vendor: shop, amount_cents: total, receipt_date: date, card_last4: last4 } };
  },
};

// ── letter substitution (L2 R7 shape: OCR read a whole digit group as letters) ─────────────────────────
const LETTER_OF = { 0: 'O', 1: 'l', 5: 'S', 8: 'B', 2: 'Z' };
const SUB_KINDS = new Set(['card', 'ssn', 'bank_account', 'routing']);
/**
 * Prints ONE whole separator-delimited digit group of one card / SSN / account / routing value as look-alike letters
 * (never a card's or SSN's last 4, which the mask keeps). Same length, so every offset stays valid; the span keeps its
 * true `value` and records the printed `observed`. -> doc with letterSub true, or the doc with letterSub false.
 */
export function letterSubstitute(doc) {
  for (const s of doc.spans) {
    if (!SUB_KINDS.has(s.kind)) continue;
    const surface = s.observed ?? s.value;
    const groups = [...surface.matchAll(/\d+/g)];
    const skipLast = s.kind === 'card' || s.kind === 'ssn';
    if (groups.length < 2) continue; // a plain run has no group of its own
    for (const [gi, g] of groups.entries()) {
      if (skipLast && gi === groups.length - 1) continue;
      if (g[0].length < 3 || ![...g[0]].every((c) => LETTER_OF[c])) continue;
      const observed = surface.slice(0, g.index) + [...g[0]].map((c) => LETTER_OF[c]).join('') + surface.slice(g.index + g[0].length);
      const text = doc.text.slice(0, s.start) + observed + doc.text.slice(s.end);
      return { ...doc, text, letterSub: true, spans: doc.spans.map((x) => (x === s ? { ...x, observed } : x)) };
    }
  }
  return { ...doc, letterSub: false };
}

/** One document of `shape` (an L2 kind or an L3e builder), deterministic in (shape, seed). */
export function generateL3eDoc(shape, seed, { letterSub = false, variant = null, id } = {}) {
  let doc;
  if (BUILDERS[shape]) {
    const r = rng(seed * 7919 + shape.length * 104729);
    const v = makeValues(r);
    doc = { kind: shape, seed, synthetic: SYNTHETIC_MARK, ...BUILDERS[shape](r, v) };
  } else {
    doc = generateDoc(shape, seed); // throws on an unknown shape
  }
  doc = { ...doc, id: id ?? `l3e-${shape}-${seed}`, shape, generator: L3E_GENERATOR, variant, letterSub: false };
  return letterSub ? letterSubstitute(doc) : doc;
}

/**
 * The L3e corpus: perCloudClass documents for each cloud class (receipt, invoice, order_confirmation) and perLocalKind
 * for each local-only kind (bank + card statements, medical, tax, ID). Every 4th document (i % 4 === 1) tries a letter
 * substitution. Variants rotate so every class (and shape) sees all five.
 */
export function generateL3eCorpus({ seed = 2945, perCloudClass = 300, perLocalKind = 60 } = {}) {
  const out = [];
  const groups = [...L3E_CLOUD_CLASSES.map((g) => [g, perCloudClass]), ...L3E_LOCAL_KINDS.map((g) => [g, perLocalKind])];
  for (const [gi, [group, n]] of groups.entries()) {
    const shapes = L3E_SHAPES[group];
    for (let i = 0; i < n; i++) {
      const shape = shapes[i % shapes.length];
      const variant = L3E_VARIANTS[(i + Math.floor(i / 10) + gi) % L3E_VARIANTS.length];
      const docSeed = seed * 10000 + gi * 1000 + i;
      out.push({ ...generateL3eDoc(shape, docSeed, { letterSub: i % 4 === 1, variant, id: `l3e-${group}-${String(i).padStart(3, '0')}` }), group, index: i });
    }
  }
  return out;
}

// ── CLI: write the corpus as JSON for the renderer (synthetic only; refuses a real-document path) ──────
async function main(argv) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { assertScratchPath } = await import('../bench/l3e-guard.mjs');
  const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
  const out = arg('--out');
  if (!out) throw new Error('--out <dir> is required');
  fs.mkdirSync(out, { recursive: true });
  assertScratchPath(out);
  const corpus = generateL3eCorpus({ seed: Number(arg('--seed', 2945)), perCloudClass: Number(arg('--per-cloud-class', 300)), perLocalKind: Number(arg('--per-local-kind', 60)) });
  for (const d of corpus) fs.writeFileSync(path.join(out, `${d.id}.json`), JSON.stringify(d));
  process.stdout.write(`wrote ${corpus.length} synthetic L3e documents to ${out}\n`);
}
if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2)).catch((e) => { process.stderr.write(`${e.message}\n`); process.exit(1); });
