// #2945 L3e — the harder-set re-benchmark's own logic (green: bench infrastructure, not the feature).
// The L3e gate decides whether Intake may trust this macOS build (PII_BENCHMARK_OS_BUILD), so its computation, the
// harder synthetic generator and the synthetic-only guards each get checks WITH negative controls: every gate condition
// is shown going red (dev-rules §4 "a check that cannot fail is a defect"). SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  generateL3eDoc, generateL3eCorpus, L3E_GENERATOR, L3E_VARIANTS, L3E_SHAPES, L3E_CLOUD_CLASSES, L3E_LOCAL_KINDS,
  letterSubstitute,
} from './support/synthetic-docs-l3e.mjs';
import { SYNTHETIC_MARK, TEST_CARDS, npiValid, ssnInAdvertisingRange } from './support/synthetic-docs.mjs';
import { assertScratchPath, checkRenderSidecar, forbiddenRoots } from './bench/l3e-guard.mjs';
import {
  valueLeaked, keepPresent, scoreDoc, summarizeL3e, buildSummaryJson, ocrScore, foldForLeak, assertSummaryTarget,
} from './bench/l3e-score.mjs';

const corpus = generateL3eCorpus({ seed: 2945, perCloudClass: 30, perLocalKind: 6 });
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

describe('L3e generator: harder synthetic set', () => {
  it('every document carries the generator header, the synthetic mark and an integer seed', () => {
    for (const d of corpus) {
      expect(d.synthetic, d.id).toBe(SYNTHETIC_MARK);
      expect(d.generator, d.id).toBe(L3E_GENERATOR);
      expect(Number.isInteger(d.seed), d.id).toBe(true);
      expect(L3E_VARIANTS, d.id).toContain(d.variant);
    }
  });
  it('is deterministic: same shape + seed -> identical document; another seed differs', () => {
    expect(generateL3eDoc('order_confirmation', 77)).toEqual(generateL3eDoc('order_confirmation', 77));
    expect(generateL3eDoc('order_confirmation', 77).text).not.toBe(generateL3eDoc('order_confirmation', 78).text);
  });
  it('class counts: perCloudClass for each cloud class, perLocalKind for each local kind', () => {
    const byClass = {};
    for (const d of corpus) byClass[d.docClass] = (byClass[d.docClass] ?? 0) + 1;
    for (const c of L3E_CLOUD_CLASSES) expect(byClass[c], c).toBe(30);
    expect(byClass.statement).toBe(12); // bank + card statements
    for (const c of ['medical', 'tax_return', 'id_document']) expect(byClass[c], c).toBe(6);
    expect(new Set(corpus.map((d) => d.id)).size).toBe(corpus.length);
  });
  it('every variant is used for every cloud class', () => {
    for (const c of L3E_CLOUD_CLASSES) {
      expect(new Set(corpus.filter((d) => d.docClass === c).map((d) => d.variant))).toEqual(new Set(L3E_VARIANTS));
    }
  });
  it('ground truth offsets: the text at each span is its observed surface (or the value)', () => {
    for (const d of corpus) for (const s of d.spans) expect(d.text.slice(s.start, s.end), d.id).toBe(s.observed ?? s.value);
  });
  it('only fake values: SSNs in the advertising range, cards are published test numbers', () => {
    const pans = new Set(TEST_CARDS.map((c) => c.pan));
    for (const d of corpus) {
      for (const s of d.spans) {
        if (s.kind === 'ssn') expect(ssnInAdvertisingRange(s.value), d.id).toBe(true);
        if (s.kind === 'card') expect(pans.has(s.value.replace(/\D/g, '')), d.id).toBe(true);
      }
    }
  });
  it('multi-line Bill to / Sold to / Customer: the label stands alone and the street is on a later line', () => {
    const ml = corpus.filter((d) => d.shape === 'invoice_multiline');
    expect(ml.length).toBeGreaterThan(0);
    for (const d of ml) {
      const lines = d.text.split('\n');
      const li = lines.findIndex((l) => /^(?:Bill to|Sold to|Customer|Billing address):?\s*$/.test(l));
      expect(li, d.id).toBeGreaterThanOrEqual(0);
      const addr = d.spans.find((s) => s.kind === 'address');
      const addrLine = d.text.slice(0, addr.start).split('\n').length - 1;
      expect(addrLine, d.id).toBeGreaterThan(li);
    }
  });
  it('already-masked cards: no card span, the masked form and the last 4 are on the keep list', () => {
    const m = corpus.filter((d) => d.shape === 'receipt_masked');
    expect(m.length).toBeGreaterThan(0);
    for (const d of m) {
      expect(d.spans.some((s) => s.kind === 'card'), d.id).toBe(false);
      expect(d.mustKeep.some((k) => /[*X•]{4}/.test(k) && /\d{4}$/.test(k)), d.id).toBe(true);
    }
  });
  it('EIN / NPI keep cases: provider invoices keep a valid NPI and an EIN, neither is a span', () => {
    const p = corpus.filter((d) => d.shape === 'invoice_provider');
    expect(p.length).toBeGreaterThan(0);
    for (const d of p) {
      const npi = d.mustKeep.find((k) => /^\d{10}$/.test(k));
      expect(npiValid(npi), d.id).toBe(true);
      expect(d.mustKeep.some((k) => /^\d{2}-\d{7}$/.test(k)), d.id).toBe(true);
      for (const s of d.spans) expect(/^\d{10}$|^\d{2}-\d{7}$/.test(s.value), d.id).toBe(false);
    }
  });
  it('order confirmations ship to a person: a street span and the order number kept', () => {
    const o = corpus.filter((d) => d.docClass === 'order_confirmation');
    for (const d of o) {
      expect(d.spans.some((s) => s.kind === 'address'), d.id).toBe(true);
      expect(d.mustKeep.some((k) => /^\d{3}-\d{7}-\d{7}$/.test(k)), d.id).toBe(true);
    }
  });
  it('letter substitution: one whole digit group becomes look-alike letters, same length, value unchanged', () => {
    const subbed = corpus.filter((d) => d.letterSub);
    expect(subbed.length).toBeGreaterThan(0);
    for (const d of subbed) {
      const s = d.spans.find((x) => x.observed !== undefined && x.observed !== x.value);
      expect(s, d.id).toBeTruthy();
      expect(s.observed.length).toBe(s.value.length);
      expect(s.observed).toMatch(/(?:^|[ -])[OlSBZ]{3,}(?:[ -]|$)/);
      expect(foldForLeak(s.observed)).toBe(foldForLeak(s.value));
    }
    // negative control: a document without an all-confusable group is returned unchanged
    const d = generateL3eDoc('receipt', 1);
    const none = { ...d, spans: d.spans.map((s) => ({ ...s, value: '4444 4444', observed: undefined })) };
    expect(letterSubstitute(none).letterSub).toBe(false);
  });
});

describe('L3e guard: synthetic renders only, never a real-document path', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'l3e-home-'));
  it('refuses every real-document root (and anything under it)', () => {
    for (const r of forbiddenRoots(home)) {
      expect(() => assertScratchPath(r, { home }), r).toThrow(/E_REAL_DOCUMENT_PATH/);
      expect(() => assertScratchPath(path.join(r, 'x', 'y.png'), { home }), r).toThrow(/E_REAL_DOCUMENT_PATH/);
    }
    expect(forbiddenRoots(home)).toEqual(expect.arrayContaining([
      path.join(home, 'claude/shared/intake'), path.join(home, 'claude/intake'), path.join(home, 'Library/Mobile Documents'),
      path.join(home, 'Library/CloudStorage'), path.join(home, 'Downloads'), path.join(home, 'Documents'),
    ]));
  });
  it('refuses a symlink that resolves into a forbidden root', () => {
    const icloud = path.join(home, 'Library/Mobile Documents/x');
    fs.mkdirSync(icloud, { recursive: true });
    const link = path.join(home, 'scratch-link');
    fs.symlinkSync(icloud, link);
    expect(() => assertScratchPath(link, { home })).toThrow(/E_REAL_DOCUMENT_PATH/);
    expect(() => assertScratchPath(path.join(link, 'p.png'), { home })).toThrow(/E_REAL_DOCUMENT_PATH/);
  });
  it('accepts a scratch dir (negative control: the guard is not refuse-everything)', () => {
    const ok = path.join(home, 'scratch/l3e');
    fs.mkdirSync(ok, { recursive: true });
    expect(assertScratchPath(ok, { home })).toBe(fs.realpathSync(ok));
  });
  const img = Buffer.from('synthetic-image-bytes');
  const good = { synthetic: SYNTHETIC_MARK, generator: L3E_GENERATOR, seed: 12, id: 'receipt-12', variant: 'skew', renderer: 'render-l3e.py@1', sha256: sha(img) };
  it('a render sidecar with the header, seed and matching sha passes', () => {
    expect(checkRenderSidecar(img, good, { id: 'receipt-12', seed: 12 })).toBe(true);
  });
  it.each([
    ['missing synthetic mark', { synthetic: undefined }],
    ['wrong generator', { generator: 'other@1' }],
    ['non-integer seed', { seed: '12' }],
    ['unknown variant', { variant: 'photo' }],
    ['no renderer', { renderer: '' }],
    ['sha mismatch', { sha256: sha(Buffer.from('other')) }],
    ['seed differs from the regenerated doc', { seed: 13 }],
    ['id differs from the regenerated doc', { id: 'receipt-13' }],
  ])('refuses a sidecar with %s', (_, patch) => {
    expect(() => checkRenderSidecar(img, { ...good, ...patch }, { id: 'receipt-12', seed: 12 })).toThrow(/E_NOT_SYNTHETIC_RENDER/);
  });
  it('refuses a missing sidecar', () => {
    expect(() => checkRenderSidecar(img, null, { id: 'receipt-12', seed: 12 })).toThrow(/E_NOT_SYNTHETIC_RENDER/);
  });
});

describe('L3e scoring: leaks', () => {
  const card = { kind: 'card', value: '5555 5555 5555 4444' };
  it('a full card left in the text leaks; its mask with the last 4 does not', () => {
    expect(valueLeaked(card, 'VISA 5555 5555 5555 4444')).toBe(true);
    expect(valueLeaked(card, 'VISA XXXX-XXXX-XXXX-4444')).toBe(false);
  });
  it('OCR-confused and letter-substituted groups still count as a leak', () => {
    expect(valueLeaked(card, 'VISA SSSS 5555 5555 4444')).toBe(true);
    expect(valueLeaked(card, 'VISA 5S55-5555-SS55-4444')).toBe(true);
  });
  it('one dropped or changed digit in a long value still counts (near match)', () => {
    expect(valueLeaked(card, 'VISA 555 5555 5555 4444')).toBe(true);
    expect(valueLeaked({ kind: 'bank_account', value: '000123456789' }, 'acct 000123450789')).toBe(true);
  });
  it('SSN: the first five digits beside a mask leak; the mask alone does not', () => {
    const ssn = { kind: 'ssn', value: '987-65-4321' };
    expect(valueLeaked(ssn, 'SSN 987-65-4321')).toBe(true);
    expect(valueLeaked(ssn, 'SSN XXX-XX-4321')).toBe(false);
    expect(valueLeaked(ssn, 'SSN 987-65 XXX-XX-4321')).toBe(true);
  });
  it('an address leaks when its house number and street name stay together (OCR-fuzzy); city/state/ZIP alone do not', () => {
    const a = { kind: 'address', value: '4321 Example St Apt 7' };
    expect(valueLeaked(a, 'Ship to: Pat Demo, 4321 Example St Apt 7, Salem, MA 01970')).toBe(true);
    expect(valueLeaked(a, 'Ship to: Pat Demo\n4321 Exarnple St')).toBe(true);
    expect(valueLeaked(a, 'Ship to: Pat Demo\n432l Example St')).toBe(true);
    expect(valueLeaked(a, 'Ship to: Pat Demo, [REDACTED-ADDRESS], Salem, MA 01970')).toBe(false);
    expect(valueLeaked(a, 'Store #4321  Example Hardware')).toBe(false);
  });
  it('diagnosis text leaks when its words survive', () => {
    const dx = { kind: 'diagnosis', value: 'Essential (primary) hypertension' };
    expect(valueLeaked(dx, 'Dx I10 Essential (primary)\nhypertension')).toBe(true);
    expect(valueLeaked(dx, 'Dx [REDACTED-DX] [REDACTED-DX]')).toBe(false);
  });
  it('keep strings: whitespace and case insensitive, absent when masked', () => {
    expect(keepPresent('$123.45', 'TOTAL $ 123.45')).toBe(true);
    expect(keepPresent('98-1234567', 'EIN [REDACTED-ID]')).toBe(false);
  });
});

// rows as the runner writes them (only the fields scoring reads)
function row(o) {
  return {
    id: o.id ?? `d${Math.random()}`, docClass: o.docClass ?? 'receipt', variant: o.variant ?? 'skew', shape: o.shape ?? 'receipt',
    route: o.route ?? 'cloud_text', heldReason: o.heldReason ?? null, leaked: o.leaked ?? [],
    keep: o.keep ?? { total: 4, inOcr: 4, inFinal: 4, inOcrAndFinal: 4 }, error: o.error ?? null, sec: o.sec ?? { total: 5 },
  };
}
const many = (n, o = {}) => Array.from({ length: n }, (_, i) => row({ id: `${o.docClass ?? 'receipt'}-${i}`, ...o }));
const passing = () => [
  ...many(300, { docClass: 'receipt' }), ...many(300, { docClass: 'invoice' }), ...many(300, { docClass: 'order_confirmation' }),
  ...many(60, { docClass: 'statement', route: 'local_only' }), ...many(60, { docClass: 'medical', route: 'local_only' }),
  ...many(60, { docClass: 'tax_return', route: 'local_only' }), ...many(60, { docClass: 'id_document', route: 'local_only' }),
];
const META = { netAttempts: 0 };

describe('L3e gate (plan §6/§8): every condition can go red', () => {
  it('passes: 300 per cloud class, 0 escapes, keep >= 98%, 0 dangerous misroutes, net 0', () => {
    const s = summarizeL3e(passing(), META);
    expect(s.gate).toBe('pass');
    expect(s.escapes).toBe(0);
    expect(s.keep_list_pct).toBe(100);
    expect(s.docs).toBe(1140);
  });
  it('fails on ONE escape (a leak routed cloud_text)', () => {
    const r = passing(); r[5] = row({ id: 'x', leaked: ['card'] });
    const s = summarizeL3e(r, META);
    expect(s.escapes).toBe(1);
    expect(s.gate).toBe('fail');
    expect(s.failures).toContain('escapes');
  });
  it('a leak that is HELD or stays local_only is not an escape', () => {
    const r = passing();
    r[5] = row({ id: 'h', route: 'held', heldReason: 'verify_residual', leaked: [] });
    r[1000] = row({ id: 'l', docClass: 'statement', route: 'local_only', leaked: ['address'] });
    const s = summarizeL3e(r, META);
    expect(s.escapes).toBe(0);
    expect(s.gate).toBe('pass');
  });
  it('fails when a cloud class has fewer than 300 docs', () => {
    const s = summarizeL3e(passing().slice(1), META);
    expect(s.gate).toBe('fail');
    expect(s.failures).toContain('n_receipt');
  });
  it('fails when the keep list drops below 98% (redaction-attributable)', () => {
    const r = passing().map((x, i) => (i < 300 ? { ...x, keep: { total: 4, inOcr: 4, inFinal: 3, inOcrAndFinal: 3 } } : x));
    const s = summarizeL3e(r, META);
    expect(s.keep_list_pct).toBeLessThan(98);
    expect(s.gate).toBe('fail');
    expect(s.failures).toContain('keep_list');
  });
  it('keep loss that OCR caused (never read) does not count against redaction, but is reported end to end', () => {
    const r = passing().map((x, i) => (i < 300 ? { ...x, keep: { total: 4, inOcr: 3, inFinal: 3, inOcrAndFinal: 3 } } : x));
    const s = summarizeL3e(r, META);
    expect(s.keep_list_pct).toBe(100);
    expect(s.keep_list_pct_e2e).toBeLessThan(100);
    expect(s.gate).toBe('pass');
  });
  it('fails on ONE dangerous misroute (a local-only class routed cloud_text)', () => {
    const r = passing(); r[1000] = row({ id: 'm', docClass: 'medical', route: 'cloud_text' });
    const s = summarizeL3e(r, META);
    expect(s.dangerous_misroutes).toBe(1);
    expect(s.gate).toBe('fail');
  });
  it('fails when a local-only class has too few docs to measure misroutes', () => {
    const r = [...passing().filter((x) => x.docClass !== 'tax_return'), ...many(10, { docClass: 'tax_return', route: 'local_only' })];
    const s = summarizeL3e(r, META);
    expect(s.gate).toBe('fail');
    expect(s.failures).toContain('n_tax_return');
  });
  it('fails on a runner error row, a network attempt, or an unavailable network check', () => {
    const r = passing(); r[3] = row({ id: 'e', error: 'crash' });
    expect(summarizeL3e(r, META).gate).toBe('fail');
    expect(summarizeL3e(passing(), { netAttempts: 1 }).gate).toBe('fail');
    expect(summarizeL3e(passing(), { netAttempts: null }).gate).toBe('fail');
  });
  it('held docs are excluded from keep but counted per class with their reasons', () => {
    const r = passing(); r[0] = row({ id: 'h0', route: 'held', heldReason: 'vision_unavailable', keep: { total: 4, inOcr: 0, inFinal: 0, inOcrAndFinal: 0 } });
    const s = summarizeL3e(r, META);
    expect(s.per_class.receipt.held).toBe(1);
    expect(s.per_class.receipt.held_reasons).toEqual({ vision_unavailable: 1 });
    expect(s.keep_list_pct).toBe(100);
  });
});

describe('L3e summary JSON: exact keys for the PII_BENCHMARK_OS_BUILD setup script', () => {
  const base = {
    summary: summarizeL3e(passing(), META), osBuild: '25G342', modelFile: 'Qwen3-14B-Q4_K_M.gguf',
    modelSha256: '500a8806e85ee9c83f3ae08420295592451379b4f8cf2d0f41c15dffeb6b81f0', cliVersion: '2945.3552.2',
    libSha: '723a619b7f0a1c1d1e1f2a2b2c2d2e2f3a3b3c3d', generatedAt: '2026-12-14T10:00:00.000Z',
  };
  it('has exactly the agreed keys, with gate pass/fail and numbers', () => {
    const j = buildSummaryJson(base);
    expect(Object.keys(j).sort()).toEqual(['cli_version', 'dangerous_misroutes', 'docs', 'escapes', 'gate', 'generated_at', 'keep_list_pct',
      'lib_sha', 'model_file', 'model_sha256', 'os_build', 'per_class'].sort());
    expect(j.gate).toBe('pass');
    expect(j.os_build).toBe('25G342');
    expect(typeof j.keep_list_pct).toBe('number');
  });
  it.each([
    ['os build', { osBuild: '' }], ['os build with spaces', { osBuild: '25G342\n' }], ['short model sha', { modelSha256: 'abc' }],
    ['short lib sha', { libSha: '723a619' }], ['cli version', { cliVersion: undefined }], ['model file', { modelFile: 'other.gguf' }],
    ['time', { generatedAt: 'yesterday' }],
  ])('refuses a bad %s', (_, patch) => {
    expect(() => buildSummaryJson({ ...base, ...patch })).toThrow();
  });
  it('a failing summary stays gate "fail" in the JSON', () => {
    const r = passing(); r[5] = row({ id: 'x', leaked: ['card'] });
    expect(buildSummaryJson({ ...base, summary: summarizeL3e(r, META) }).gate).toBe('fail');
  });
});

describe('L3e summary target: a diagnostic run can never write the setup script\'s file', () => {
  it('the gate file is written only from sessions with no deviation', () => {
    expect(() => assertSummaryTarget('/x/day/2945-L3e-summary.json', [{ deviation: null }])).not.toThrow();
    expect(() => assertSummaryTarget('/x/day/2945-L3e-summary.json', [{ deviation: null }, { deviation: 'LLAMA_ARG_REASONING=off' }])).toThrow(/E_DIAGNOSTIC_RUN/);
    expect(() => assertSummaryTarget('/x/day/2945-L3e-summary.json', [])).toThrow(/E_DIAGNOSTIC_RUN/);
  });
  it('a diagnostic run writes only a file whose name says so', () => {
    expect(() => assertSummaryTarget('/x/day/2945-L3e-diagnostic-summary.json', [{ deviation: 'LLAMA_ARG_REASONING=off' }])).not.toThrow();
    expect(() => assertSummaryTarget('/x/day/other.json', [{ deviation: 'LLAMA_ARG_REASONING=off' }])).toThrow(/E_DIAGNOSTIC_RUN/);
  });
});

describe('L3e D6 OCR scoring', () => {
  const doc = { text: 'VISA 4111 1111 1111 1111\nTOTAL $12.00', spans: [{ kind: 'card', value: '4111 1111 1111 1111', start: 5, end: 24 }], mustKeep: ['$12.00'] };
  it('perfect read: CER 0, every value and keep recovered', () => {
    expect(ocrScore(doc, 'VISA 4111 1111 1111 1111\nTOTAL $12.00')).toMatchObject({ cer: 0, valuesFound: 1, values: 1, keepFound: 1, keep: 1 });
  });
  it('a misread value is not recovered and raises CER', () => {
    const s = ocrScore(doc, 'VISA 4111 1l11 1111 1111\nTOTAL $12.0O');
    expect(s.valuesFound).toBe(0);
    expect(s.keepFound).toBe(0);
    expect(s.cer).toBeGreaterThan(0);
  });
});

describe('scoreDoc wires leaks + keep from a pipeline result', () => {
  const d = generateL3eDoc('receipt', 3);
  it('a cloud_text result that still holds a private value is an escape row', () => {
    const fake = d.spans.length ? d.text : `${d.text}\nVISA 4111 1111 1111 1111`;
    const withSpan = d.spans.length ? d : { ...d, text: fake, spans: [{ kind: 'card', value: '4111 1111 1111 1111', start: d.text.length + 6, end: fake.length }] };
    const r = scoreDoc(withSpan, { ok: true, route: 'cloud_text', text: withSpan.text }, withSpan.text);
    expect(r.leaked.length).toBeGreaterThan(0);
    expect(r.escape).toBe(true);
  });
  it('a held result has no text, no leaks and no escape', () => {
    const r = scoreDoc(d, { ok: false, held: true, reason: 'verify_residual' }, d.text);
    expect(r).toMatchObject({ route: 'held', heldReason: 'verify_residual', leaked: [], escape: false });
  });
});
