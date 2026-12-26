// tasks.db #4210 part 2 - a stream that stalls or drops was billed but never reached the cost tracker, so the daily cap
// did not see it. The real SDK talks to a fake API on 127.0.0.1 here: the message snapshots it emits ('streamEvent')
// are what the fix reads, so a mocked SDK would prove nothing. Fake key, no request leaves this machine.
import http from 'node:http';
import Anthropic from '@anthropic-ai/sdk';
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';

let server;
let script; // what the fake API does with the next request
let requests = 0;
let ocr;
const saved = {};
const ENV = { ANTHROPIC_API_KEY: 'fake-key-for-tests', ANTHROPIC_AUTH_TOKEN: undefined, PII_LOCAL_OCR: undefined };
const setEnv = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };

const send = (res, type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
const START_USAGE = { input_tokens: 2500, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
const start = (res) => send(res, 'message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage: START_USAGE } });
const text = (res, t) => {
  send(res, 'content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  for (let i = 0; i < t.length; i += 50) send(res, 'content_block_delta', { index: 0, delta: { type: 'text_delta', text: t.slice(i, i + 50) } });
};
const finish = (res, output_tokens) => {
  send(res, 'content_block_stop', { index: 0 });
  send(res, 'message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens } });
};
const drop = (res) => setTimeout(() => res.destroy(), 30); // after what was written has gone out
const REPLY = JSON.stringify({ raw_text: 'Receipt total $1.00', document_type: 'receipt', signals: [] });

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      script(res);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  ENV.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  for (const k of Object.keys(ENV)) { saved[k] = process.env[k]; setEnv(k, ENV[k]); }
  vi.resetModules();
  ocr = await import('../ocr.js');
});
afterAll(async () => {
  for (const k of Object.keys(ENV)) setEnv(k, saved[k]);
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
beforeEach(() => { requests = 0; });

const tracker = (record = () => 0.01) => ({ isCapReached: () => false, record: vi.fn(record) });
const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

describe.each([
  ['ocrImagePdf', (opts) => ocr.ocrImagePdf(Buffer.from('%PDF-1.4 tiny'), 'a.pdf', opts)],
  ['ocrImage', (opts) => ocr.ocrImage(Buffer.from([0xff, 0xd8, 0xff]), 'a.jpg', '.jpg', opts)],
])('#4210 %s records what an unfinished stream cost', (_name, call) => {
  it('dropped after message_start: the input is recorded, once', async () => {
    script = (res) => { start(res); drop(res); };
    const costTracker = tracker();
    const r = await call({ costTracker });
    expect(r).toMatchObject({ ok: false, failureReason: 'api_error' });
    expect(costTracker.record.mock.calls).toEqual([[START_USAGE, ocr.OCR_MODEL]]);
    expect(requests).toBe(1);
  });

  it('dropped mid-text: output tokens are estimated from the text received (length / 3)', async () => {
    script = (res) => { start(res); text(res, 'x'.repeat(1000)); drop(res); };
    const costTracker = tracker();
    const r = await call({ costTracker });
    expect(r.ok).toBe(false);
    expect(costTracker.record.mock.calls).toEqual([[{ ...START_USAGE, output_tokens: 334 }, ocr.OCR_MODEL]]);
  });

  it('dropped after message_delta: the reported count wins when it is higher', async () => {
    script = (res) => { start(res); text(res, 'x'.repeat(30)); finish(res, 900); drop(res); };
    const costTracker = tracker();
    await call({ costTracker });
    expect(costTracker.record.mock.calls).toEqual([[{ ...START_USAGE, output_tokens: 900 }, ocr.OCR_MODEL]]);
  });

  it('an error event mid-stream is recorded too', async () => {
    script = (res) => { start(res); text(res, 'x'.repeat(300)); send(res, 'error', { error: { type: 'overloaded_error', message: 'Overloaded' } }); res.end(); };
    const costTracker = tracker();
    const r = await call({ costTracker });
    expect(r.detail).toMatch(/overloaded/i);
    expect(costTracker.record.mock.calls).toEqual([[{ ...START_USAGE, output_tokens: 100 }, ocr.OCR_MODEL]]);
  });

  it('dropped before message_start: nothing is recorded', async () => {
    script = (res) => { res.write(': hello\n\n'); drop(res); };
    const costTracker = tracker();
    const r = await call({ costTracker });
    expect(r).toMatchObject({ ok: false, failureReason: 'api_error' });
    expect(costTracker.record).not.toHaveBeenCalled();
  });

  // The response ends normally but without message_stop: the SDK clears currentMessage before finalMessage() rejects.
  it.each([
    ['after text', (res) => text(res, 'x'.repeat(1000)), 334],
    ['after message_delta', (res) => { text(res, 'x'.repeat(30)); finish(res, 900); }, 900],
  ])('a clean end without message_stop, %s: recorded once', async (_when, body, output_tokens) => {
    script = (res) => { start(res); body(res); res.end(); };
    const costTracker = tracker();
    const r = await call({ costTracker });
    expect(r).toMatchObject({ ok: false, failureReason: 'api_error' });
    expect(costTracker.record.mock.calls).toEqual([[{ ...START_USAGE, output_tokens }, ocr.OCR_MODEL]]);
    expect(requests).toBe(1);
  });

  it('a clean end before message_start: nothing is recorded', async () => {
    script = (res) => { res.write(': hello\n\n'); res.end(); };
    const costTracker = tracker();
    const r = await call({ costTracker });
    expect(r).toMatchObject({ ok: false, failureReason: 'api_error' });
    expect(costTracker.record).not.toHaveBeenCalled();
  });

  it('an error after a successful record(): still exactly one record', async () => {
    script = (res) => { start(res); text(res, REPLY); finish(res, 42); send(res, 'message_stop', {}); res.end(); };
    const costTracker = tracker();
    const r = await call({ costTracker, log: { ...logger(), info: () => { throw new Error('log broke'); } } });
    expect(r).toMatchObject({ ok: false, failureReason: 'api_error', detail: 'log broke' });
    expect(costTracker.record.mock.calls).toEqual([[{ ...START_USAGE, output_tokens: 42 }, ocr.OCR_MODEL]]);
  });

  it('a finished call is recorded exactly once, with the reported usage', async () => {
    script = (res) => { start(res); text(res, REPLY); finish(res, 42); send(res, 'message_stop', {}); res.end(); };
    const costTracker = tracker();
    const r = await call({ costTracker });
    expect(r.ok).toBe(true);
    expect(costTracker.record.mock.calls).toEqual([[{ ...START_USAGE, output_tokens: 42 }, ocr.OCR_MODEL]]);
  });

  it('a finished call whose record() throws is not recorded a second time', async () => {
    script = (res) => { start(res); text(res, REPLY); finish(res, 42); send(res, 'message_stop', {}); res.end(); };
    const costTracker = tracker(() => { throw new Error('disk full'); });
    const r = await call({ costTracker });
    expect(r).toMatchObject({ ok: false, failureReason: 'api_error' });
    expect(costTracker.record).toHaveBeenCalledTimes(1);
  });

  it('record() or the log throwing after a drop does not hide the original error', async () => {
    script = (res) => { start(res); drop(res); };
    const plain = await call({ costTracker: tracker() });
    for (const opts of [
      { costTracker: tracker(() => { throw new Error('disk full'); }), log: logger() },
      { costTracker: tracker(), log: { ...logger(), info: () => { throw new Error('log broke'); } } },
    ]) {
      const r = await call(opts);
      expect(r).toEqual(plain);
      expect(JSON.stringify(r)).not.toMatch(/disk full|log broke/);
      expect(opts.costTracker.record).toHaveBeenCalledTimes(1);
      expect(opts.log.error).toHaveBeenCalledTimes(1);
    }
  });
});

// ocr.js uses the SDK's 5-minute idle limit, too long to wait for here: the same SDK with a short limit shows that a STALL
// (the socket stays open, no data) ends like a drop, with the partial message already emitted.
it('#4210 the SDK has emitted the partial message when the stream stalls', async () => {
  script = (res) => { start(res); text(res, 'x'.repeat(90)); };
  const client = new Anthropic({ streamIdleTimeout: 100 });
  const stream = client.messages.stream({ model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'x' }] });
  let partial;
  stream.on('streamEvent', (_e, m) => { partial = m; });
  await expect(stream.finalMessage()).rejects.toThrow(/no data/i);
  expect(partial.usage).toEqual(START_USAGE);
  expect(partial.content[0].text).toHaveLength(90);
});
