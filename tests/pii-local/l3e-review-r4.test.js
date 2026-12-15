// #2945 L3e — extra review of lib#143 @ 52e453b: the F4 last-4 cue exception let mask-like separators between card
// groups ('**', '##', 'xx', '••', a glued 'x') count as a cue, so card groups went out readable. Paul: fail closed —
// no last-4 drop at all (as base b2f1da0); every model-reported card span is masked. Pinned RED before the fix
// (dev-rules §4), through rules -> model span -> post-filter -> mask -> verifyRedactedText. SYNTHETIC values only.
import { describe, it, expect } from 'vitest';
import { createLocalPipeline } from '../../ocr-local-first.js';
import { maskText } from '../../pii-rules.js';
import { verifyRedactedText } from '../../pii-local-verify.js';

/** every 4-digit run after 'Card' reported as its own card span (the model reporting a card in groups) */
const cardGroups = (t) => {
  const from = t.indexOf('Card');
  return [...t.slice(from).matchAll(/\d{4}/g)].map((m) => ({ kind: 'card', start: from + m.index, end: from + m.index + 4 }));
};
async function run(ocrText) {
  const pipe = createLocalPipeline({
    localOcr: async () => ({ ok: true, engine: 'vision', text: ocrText, pages: [{ page: 1 }], osBuild: '25G342' }),
    rules: (t) => maskText(t),
    model: { detect: async (t) => ({ ok: true, spans: cardGroups(t), docClass: 'receipt', confidence: 0.95, unresolved: 0 }) },
    verify: async ({ redactedText }) => verifyRedactedText(redactedText),
  });
  return pipe(Buffer.from('synthetic'), { kind: 'image' });
}

describe('r4 (F4): mask-like separators between card groups never keep a group readable', () => {
  it.each([
    'Card 4111**1111**1111**1111',
    'Card 4111x1111x1111x1111',
    'Card 4111 ## 1111 ## 1111 ## 1111',
    'Card 4111 xx 1111 xx 1111 xx 1111',
    'Card 4111••1111••1111••1111',
    'Card 4111XX1111XX1111XX1111',
    'Card x4111 x1111 x1111 x1111',
    'Card **4111 **1111 **1111 **1111',
  ])('%s', async (line) => {
    const r = await run(`SAMPLE GROCERY #1234\n${line}\nTOTAL $5.00\n`);
    if (r.ok) {
      expect(r.text).not.toContain('4111');
      expect(r.text).not.toContain('1111');
    }
  });
});
