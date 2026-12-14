// #2945 L3e — failing shapes found by the harder-set re-benchmark (2026-12-14), pinned RED (like L2 did). Fixes are a
// later PR; each test turns green when its shape is fixed and is then renamed out of `.red` (tests/red-inventory.test.js).
// SYNTHETIC values only. Report: ~/claude/shared/orchestrator/day-2026-12-14/2945-L3e-BENCHMARK.md.
import { describe, it, expect } from 'vitest';
import { createLocalModelClient, llamaServerArgv } from '../../pii-local-model.js';

const okBody = { choices: [{ message: { content: JSON.stringify({ spans: [], doc_class: 'receipt', confidence: 0.9 }) } }] };

describe('L3e-F1: the 14B spends the page budget thinking (every page HELD local_model_timeout)', () => {
  // Measured on pc-server 2026-12-14 (llama.cpp 1.1.0, Qwen3-14B Q4_K_M, the lib's own manager + client, port 8099):
  // one short synthetic receipt took 18.7-20.3 s (~500 completion tokens, ~1,800 chars of reasoning_content) against
  // PIPELINE_LIMITS.pageMs = 15 s, so 16/16 smoke pages were held local_model_timeout. With thinking off: 1.8-3.7 s,
  // 48 completion tokens. llama-server 1.1.0 defaults to the jinja template with reasoning on; Qwen3 then thinks before
  // the grammar-constrained JSON. Fix: ask for no thinking, in the request (chat_template_kwargs.enable_thinking:false)
  // and/or the server argv (--reasoning off / --reasoning-budget 0).
  it('the local model is asked to answer without thinking', async () => {
    let body;
    const fetch = async (_u, o) => { body = JSON.parse(o.body); return { ok: true, json: async () => okBody }; };
    const r = await createLocalModelClient({ baseUrl: 'http://127.0.0.1:8099', fetch }).detect('EXAMPLE CAFE #12\nTOTAL $1.00');
    expect(r.ok).toBe(true);
    const argv = llamaServerArgv({ binary: '/opt/homebrew/bin/llama-server', modelPath: '/models/m.gguf', port: 8099, sandboxProfile: '(version 1)' });
    const after = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
    const off = body?.chat_template_kwargs?.enable_thinking === false || after('--reasoning') === 'off' || after('-rea') === 'off'
      || after('--reasoning-budget') === '0';
    expect(off).toBe(true);
  });
});
