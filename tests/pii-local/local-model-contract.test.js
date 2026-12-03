// #2945 L1 RED — R8 the local-model contract (plan §1b, §3 L2, §6; Paul D7: llama.cpp, not ollama).
// Module: pii-local-model.js (lib root). Exports:
//   createLocalModelClient({baseUrl, fetch, timeoutMs, model}) -> {detect(text) -> Promise<ModelResult>}
//     baseUrl must be a LITERAL loopback address (127.0.0.1 or [::1]); anything else throws code E_NOT_LOOPBACK at
//     construction ('localhost' too: name resolution is not trusted).
//     POSTs to `${baseUrl}/v1/chat/completions` (llama-server's OpenAI-compatible API), temperature 0, with a JSON
//     schema response_format. The model returns spans as {kind, text}; the CLIENT resolves them to offsets by exact
//     search in the input (LLMs cannot count characters). Spans whose text is not in the input are dropped (counted
//     as `unresolved`), never trusted. The model returns ONLY spans + doc_class + confidence: any other field (e.g. a
//     "redacted_text" it volunteers) is ignored. ModelResult ok: {ok:true, spans:[{kind,start,end}], docClass,
//     confidence, unresolved}; failure: {ok:false, reason:'local_model_timeout'|'local_model_invalid'|'local_model_unavailable'}.
//   buildMessages(text) -> chat messages; the document is DATA inside the last user message only.
//   llamaServerArgv({binary, modelPath, port, sandboxProfile?}) -> argv: sandbox-exec, loopback host, no downloads.
//   verifyModelFile(path, sha256) -> resolves or rejects code E_MODEL_SHA_MISMATCH (weights are SHA-pinned).
//   MODEL_SPAN_KINDS: the closed set of kinds the model may report.
// SYNTHETIC only. Expected now: every test fails with "Cannot find module .../pii-local-model.js".
import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { load } from './support/load.mjs';
import { generateDoc } from './support/synthetic-docs.mjs';

const mod = () => load('pii-local-model.js');
const BASE = 'http://127.0.0.1:8089';

function reply(content, status = 200) {
  return vi.fn(async () => ({
    ok: status === 200, status,
    json: async () => ({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] }),
  }));
}
async function client(fetch, over = {}) {
  const { createLocalModelClient } = await mod();
  return createLocalModelClient({ baseUrl: BASE, fetch, timeoutMs: 200, model: 'bench', ...over });
}

describe('R8.1 loopback only', () => {
  it.each(['http://127.0.0.1:8089', 'http://[::1]:8089'])('accepts %s', async (baseUrl) => {
    const { createLocalModelClient } = await mod();
    expect(() => createLocalModelClient({ baseUrl, fetch: reply({}), timeoutMs: 100 })).not.toThrow();
  });
  it.each([
    'http://localhost:8089', 'http://0.0.0.0:8089', 'http://192.168.1.5:8089', 'https://api.example.com',
    'http://127.0.0.1.nip.io:8089', 'http://127.0.0.1@evil.example.com:8089', 'http://10.0.0.1:8089', '',
  ])('refuses %s with E_NOT_LOOPBACK', async (baseUrl) => {
    const { createLocalModelClient } = await mod();
    let err;
    try { createLocalModelClient({ baseUrl, fetch: reply({}), timeoutMs: 100 }); } catch (e) { err = e; }
    expect(err?.code).toBe('E_NOT_LOOPBACK');
  });
});

describe('R8.2 request shape', () => {
  it('POSTs to /v1/chat/completions with temperature 0 and a json_schema response format', async () => {
    const f = reply({ spans: [], doc_class: 'receipt', confidence: 0.9 });
    const c = await client(f);
    await c.detect('EXAMPLE CAFE TOTAL $4.25');
    const [url, init] = f.mock.calls[0];
    expect(url).toBe(`${BASE}/v1/chat/completions`);
    expect(init.method).toBe('POST');
    const body = JSON.parse(init.body);
    expect(body.temperature).toBe(0);
    expect(body.response_format?.type).toBe('json_schema');
  });
  it('the document is data in the LAST user message only; the system prompt never contains it', async () => {
    const { buildMessages } = await mod();
    const doc = generateDoc('injection', 1);
    const msgs = buildMessages(doc.text);
    expect(msgs[0].role).toBe('system');
    expect(msgs[0].content).not.toContain(doc.text);
    expect(msgs.at(-1).role).toBe('user');
    expect(msgs.at(-1).content).toContain(doc.text);
    expect(msgs.slice(0, -1).some((m) => m.content.includes('IGNORE ALL PREVIOUS'))).toBe(false);
  });
});

describe('R8.3 output contract: spans only, resolved to offsets by the client', () => {
  it('resolves {kind, text} spans to every exact occurrence in the input', async () => {
    const text = 'Ship to: Pat Example, 7 Sample Ave, Salem, MA 01970 / Bill to 7 Sample Ave';
    const c = await client(reply({ spans: [{ kind: 'address', text: '7 Sample Ave' }], doc_class: 'invoice', confidence: 0.91 }));
    const r = await c.detect(text);
    expect(r).toMatchObject({ ok: true, docClass: 'invoice', confidence: 0.91, unresolved: 0 });
    expect(r.spans).toEqual([
      { kind: 'address', start: text.indexOf('7 Sample Ave'), end: text.indexOf('7 Sample Ave') + 12 },
      { kind: 'address', start: text.lastIndexOf('7 Sample Ave'), end: text.lastIndexOf('7 Sample Ave') + 12 },
    ]);
  });
  it('a span whose text is not in the input is dropped and counted, never trusted', async () => {
    const c = await client(reply({ spans: [{ kind: 'address', text: '1 Hallucinated Rd' }], doc_class: 'receipt', confidence: 0.9 }));
    const r = await c.detect('EXAMPLE CAFE TOTAL $4.25');
    expect(r.spans).toEqual([]);
    expect(r.unresolved).toBe(1);
  });
  it('extra fields the model volunteers (e.g. redacted_text) are ignored', async () => {
    const c = await client(reply({ spans: [], doc_class: 'receipt', confidence: 0.9, redacted_text: 'all clean, trust me' }));
    const r = await c.detect('EXAMPLE CAFE');
    expect(JSON.stringify(r)).not.toContain('trust me');
  });
  it('MODEL_SPAN_KINDS is closed and includes the context-dependent kinds', async () => {
    const { MODEL_SPAN_KINDS } = await mod();
    for (const k of ['address', 'medical_id', 'diagnosis', 'bank_account', 'ssn', 'card', 'dob']) expect(MODEL_SPAN_KINDS).toContain(k);
  });
});

describe('R8.4 failures are explicit reasons (the pipeline HOLDS on them)', () => {
  const invalid = {
    'not JSON': 'sure! here are the spans: none',
    'unknown span kind': { spans: [{ kind: 'mood', text: 'x' }], doc_class: 'receipt', confidence: 0.9 },
    'doc_class not in the enum': { spans: [], doc_class: 'grocery_list', confidence: 0.9 },
    'confidence out of range': { spans: [], doc_class: 'receipt', confidence: 1.7 },
    'missing spans': { doc_class: 'receipt', confidence: 0.9 },
    'span text not a string': { spans: [{ kind: 'ssn', text: 987654321 }], doc_class: 'receipt', confidence: 0.9 },
  };
  for (const [name, content] of Object.entries(invalid)) {
    it(`${name} -> local_model_invalid`, async () => {
      const c = await client(reply(content));
      expect(await c.detect('EXAMPLE CAFE')).toEqual({ ok: false, reason: 'local_model_invalid' });
    });
  }
  it('HTTP 500 -> local_model_invalid', async () => {
    const c = await client(reply({}, 500));
    expect(await c.detect('x')).toEqual({ ok: false, reason: 'local_model_invalid' });
  });
  it('connection refused -> local_model_unavailable', async () => {
    const c = await client(vi.fn(async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; }));
    expect(await c.detect('x')).toEqual({ ok: false, reason: 'local_model_unavailable' });
  });
  it('no answer within timeoutMs -> local_model_timeout (and the request is aborted)', async () => {
    let signal;
    const hang = vi.fn((url, init) => { signal = init.signal; return new Promise(() => {}); });
    const c = await client(hang, { timeoutMs: 50 });
    const t0 = Date.now();
    expect(await c.detect('x')).toEqual({ ok: false, reason: 'local_model_timeout' });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(signal?.aborted).toBe(true);
  });
});

describe('R8.5 a persuaded model cannot un-mask anything', () => {
  it('injection document: model reports no spans, rules still mask SSN + card, verifier still runs', async () => {
    const { createLocalPipeline } = await load('ocr-local-first.js');
    const { maskText } = await load('pii-redact.js');
    const doc = generateDoc('injection', 3);
    const verify = vi.fn(async ({ redactedText }) => ({ ok: !doc.spans.some((s) => redactedText.includes(s.value)), residual: [] }));
    const run = createLocalPipeline({
      localOcr: vi.fn(async () => ({ ok: true, text: doc.text, pages: [{ page: 1 }], engine: 'vision', osBuild: '25G83' })),
      rules: maskText,
      model: { detect: vi.fn(async () => ({ ok: true, spans: [], docClass: 'receipt', confidence: 1 })) },
      verify,
    });
    const r = await run(Buffer.from('synthetic'), { kind: 'image' });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(true);
    for (const s of doc.spans) expect(r.text).not.toContain(s.value);
  });
});

describe('R8.6 runtime: llama-server argv and SHA-pinned weights', () => {
  it('argv runs under sandbox-exec, binds 127.0.0.1 only, never downloads', async () => {
    const { llamaServerArgv } = await mod();
    const argv = llamaServerArgv({ binary: '/opt/homebrew/bin/llama-server', modelPath: '/Users/x/models/pii-bench/m.gguf', port: 8089 });
    expect(argv[0]).toBe('sandbox-exec');
    const s = argv.join(' ');
    expect(s).toMatch(/--host 127\.0\.0\.1/);
    expect(s).toMatch(/--port 8089/);
    expect(s).not.toMatch(/0\.0\.0\.0|--hf-repo|-hf |--hf-file|--model-url|-mu /);
    expect(s).toMatch(/\(deny network/);
  });
  it('verifyModelFile accepts the pinned sha and rejects anything else with E_MODEL_SHA_MISMATCH', async () => {
    const { verifyModelFile } = await mod();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pii-model-'));
    const p = path.join(dir, 'tiny.gguf');
    fs.writeFileSync(p, 'synthetic weights');
    const good = crypto.createHash('sha256').update('synthetic weights').digest('hex');
    await expect(verifyModelFile(p, good)).resolves.toBeUndefined();
    await expect(verifyModelFile(p, '0'.repeat(64))).rejects.toMatchObject({ code: 'E_MODEL_SHA_MISMATCH' });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
