/**
 * Unit tests for poll.js — poll()
 *
 * Focus: dry-run semantics. dryRun must skip BOTH state writes and the
 * handler (the historical bug: state writes were gated but the handler
 * still ran, so "dry" runs forwarded real email). invokeHandlerInDryRun
 * is the explicit opt-in for handlers that gate their own side effects.
 *
 * Gmail is fully mocked — clients are plain objects with the methods
 * poll() touches: account, getCurrentHistoryId, getHistory, fetchMetadata.
 *
 * getHistory returns {ids, truncated, historyIdById, lastEnumeratedHistoryId}
 * as of 2026-08-23. Build mock returns with historyResult() below — a bare
 * array is the OLD contract and mocking it is how poll.js was able to break
 * against real gmail.js while this suite stayed green.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { poll } from '../poll.js';

let tmpDir;
let statePath;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-test-'));
  statePath = path.join(tmpDir, 'state.json');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeMeta({ id, messageId, from = 'Sender <s@example.com>', subject = 'Test', labelIds = ['INBOX', 'UNREAD'] }) {
  return {
    id,
    labelIds,
    snippet: '',
    payload: {
      headers: [
        { name: 'Message-ID', value: messageId ?? `<${id}@mail.example.com>` },
        { name: 'From', value: from },
        { name: 'Subject', value: subject },
      ],
    },
  };
}

function makeClient({ account = 'a@example.com', messages = [], currentHistoryId = '2000' } = {}) {
  const metaById = Object.fromEntries(messages.map(m => [m.id, m]));
  return {
    account,
    getCurrentHistoryId: vi.fn().mockResolvedValue(currentHistoryId),
    getHistory: vi.fn().mockResolvedValue(historyResult(messages.map(m => m.id))),
    fetchMetadata: vi.fn().mockImplementation(async id => metaById[id]),
    // Stub for archiveAfterProcess — batchModify is never called in these tests
    // (archiveAfterProcess defaults to false), but the field must exist.
    _gmail: { users: { messages: { batchModify: vi.fn().mockResolvedValue({}) } } },
  };
}

function seedState(accounts) {
  fs.writeFileSync(statePath, JSON.stringify({ accounts, totalProcessed: 0 }), 'utf8');
}

function readStateFile() {
  return JSON.parse(fs.readFileSync(statePath, 'utf8'));
}


/**
 * Build a getHistory() return value. Assigns each id a synthetic ascending
 * historyId unless one is supplied, mirroring Gmail's ordering guarantee.
 */
function historyResult(ids, { truncated = false, startAt = 100, historyIdById } = {}) {
  const map = historyIdById || Object.fromEntries(ids.map((id, i) => [id, String(startAt + i)]));
  const last = ids.length ? map[ids[ids.length - 1]] : null;
  return { ids, truncated, historyIdById: map, lastEnumeratedHistoryId: last, labelRemovedOnly: [], removedIds: [] };
}

describe('poll — first run (no historyId)', () => {
  it('seeds historyId and writes state without calling handler', async () => {
    const client = makeClient({ currentHistoryId: '1234' });
    const handler = vi.fn();

    const stats = await poll({ clients: [{ client, label: 'A' }], statePath }, handler);

    expect(handler).not.toHaveBeenCalled();
    expect(stats).toEqual({ fetched: 0, processed: 0, errors: 0, messageErrors: 0, accountErrors: 0, forwarded: 0, archived: 0 , truncated: 0 , quarantined: 0, historyExpired: 0, maxStalledRuns: 0, sentIngested: 0, sentSkippedAuto: 0, sentSkippedSelf: 0, sentSilentAccounts: 0, sentShadowWouldIngest: 0, sentShadowWouldSkip: 0, junkReentryHandled: 0, labelRemovedSkippedNotScreened: 0 });
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('1234');
  });

  it('does NOT write the seeded state in dry-run', async () => {
    const client = makeClient({ currentHistoryId: '1234' });

    await poll({ clients: [{ client, label: 'A' }], statePath, dryRun: true }, vi.fn());

    expect(fs.existsSync(statePath)).toBe(false);
  });
});

describe('poll — normal run', () => {
  it('calls handler per message, counts stats, and advances historyId', async () => {
    const messages = [makeMeta({ id: 'm1' }), makeMeta({ id: 'm2' })];
    const client = makeClient({ messages, currentHistoryId: '3000' });
    seedState({ 'a@example.com': { lastHistoryId: '2000' } });

    const handler = vi.fn().mockResolvedValue('processed');
    const stats = await poll({ clients: [{ client, label: 'A' }], statePath }, handler);

    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenCalledWith(messages[0], client, { dryRun: false });
    expect(stats).toEqual({ fetched: 2, processed: 2, errors: 0, messageErrors: 0, accountErrors: 0, forwarded: 0, archived: 0 , truncated: 0 , quarantined: 0, historyExpired: 0, maxStalledRuns: 0, sentIngested: 0, sentSkippedAuto: 0, sentSkippedSelf: 0, sentSilentAccounts: 0, sentShadowWouldIngest: 0, sentShadowWouldSkip: 0, junkReentryHandled: 0, labelRemovedSkippedNotScreened: 0 });
    const state = readStateFile();
    expect(state.accounts['a@example.com'].lastHistoryId).toBe('3000');
    expect(state.totalProcessed).toBe(2);
  });

  it("counts 'forwarded' handler results", async () => {
    const client = makeClient({ messages: [makeMeta({ id: 'm1' })] });
    seedState({ 'a@example.com': { lastHistoryId: '2000' } });

    const stats = await poll(
      { clients: [{ client, label: 'A' }], statePath },
      vi.fn().mockResolvedValue('forwarded')
    );

    expect(stats.forwarded).toBe(1);
  });

  it('counts handler errors and keeps processing remaining messages', async () => {
    const client = makeClient({ messages: [makeMeta({ id: 'm1' }), makeMeta({ id: 'm2' })] });
    seedState({ 'a@example.com': { lastHistoryId: '2000' } });

    const handler = vi.fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce('processed');
    const stats = await poll({ clients: [{ client, label: 'A' }], statePath }, handler);

    expect(stats.errors).toBe(1);
    expect(stats.processed).toBe(1);
  });

  it('dedupes by Message-ID across accounts', async () => {
    const shared = '<dup@mail.example.com>';
    const clientA = makeClient({
      account: 'a@example.com',
      messages: [makeMeta({ id: 'a1', messageId: shared })],
    });
    const clientB = makeClient({
      account: 'b@example.com',
      messages: [makeMeta({ id: 'b1', messageId: shared })],
    });
    seedState({
      'a@example.com': { lastHistoryId: '2000' },
      'b@example.com': { lastHistoryId: '2000' },
    });

    const handler = vi.fn().mockResolvedValue('processed');
    const stats = await poll(
      { clients: [{ client: clientA, label: 'A' }, { client: clientB, label: 'B' }], statePath },
      handler
    );

    expect(handler).toHaveBeenCalledTimes(1);
    expect(stats.processed).toBe(1);
  });

  it('drains overflow across runs WITHOUT reprocessing (window does not shrink — producers no longer archive)', async () => {
    // 3 new messages, maxPerRun = 2. Under the single-writer contract nothing
    // leaves INBOX between runs, so getHistory returns the SAME window while
    // the cursor is parked. The durable processed-ring must prevent the
    // 2026-08-04 dup-storm (same first batch re-enveloped every run, forever).
    const metaById = {
      m1: makeMeta({ id: 'm1' }),
      m2: makeMeta({ id: 'm2' }),
      m3: makeMeta({ id: 'm3' }),
    };
    const client = {
      account: 'a@example.com',
      getCurrentHistoryId: vi.fn().mockResolvedValue('3000'),
      getHistory: vi.fn().mockImplementation(async (startId) =>
        startId === '2000' ? historyResult(['m1', 'm2', 'm3']) : historyResult([])),
      fetchMetadata: vi.fn().mockImplementation(async id => metaById[id]),
      _gmail: { users: { messages: { batchModify: vi.fn().mockResolvedValue({}) } } },
    };
    seedState({ 'a@example.com': { lastHistoryId: '2000' } });

    const processed = [];
    const handler = vi.fn().mockImplementation(async (meta) => {
      processed.push(meta.id);
      return 'processed';
    });

    // Run 1 — first 2 fit; cursor parks; ring records m1+m2 durably.
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 2 }, handler);
    expect(processed).toEqual(['m1', 'm2']);
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('2000');
    expect(readStateFile().accounts['a@example.com'].processedIds).toEqual(['m1', 'm2']);

    // Run 2 — SAME window returned; ring skips m1+m2; only m3 processed; cursor advances.
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 2 }, handler);
    expect(processed).toEqual(['m1', 'm2', 'm3']); // no duplicates, no loss
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('3000');

    // Run 3 — cursor advanced; nothing new; handler untouched.
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 2 }, handler);
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it('screens SENT/DRAFT/SPAM/TRASH out of the widened history window (labelId filter removed)', async () => {
    const messages = [
      makeMeta({ id: 'in1' }),
      makeMeta({ id: 's1', labelIds: ['SENT'] }),
      makeMeta({ id: 'sp1', labelIds: ['SPAM', 'UNREAD'] }),
      makeMeta({ id: 'arch1', labelIds: ['UNREAD'] }), // archived by triage — MUST still be enveloped
    ];
    const client = makeClient({ messages });
    seedState({ 'a@example.com': { lastHistoryId: '2000' } });

    const handler = vi.fn().mockResolvedValue('processed');
    await poll({ clients: [{ client, label: 'A' }], statePath }, handler);

    const handled = handler.mock.calls.map(c => c[0].id);
    expect(handled).toEqual(['in1', 'arch1']);
    // screened SENT ids land in the ring so they are never refetched. SPAM is screened but deliberately NOT ringed
    // (#3858 P2, "Not junk"): if it later leaves Spam, history lists it again and it is handled once
    // (tests/poll-not-junk-3858.test.js). Before #3858 this asserted 'sp1' in the ring, which is the bug itself.
    const ringNow = readStateFile().accounts['a@example.com'].processedIds;
    expect(ringNow).toEqual(expect.arrayContaining(['s1', 'in1', 'arch1']));
    expect(ringNow).not.toContain('sp1');
  });

  it('bounds the processed ring', async () => {
    const messages = Array.from({ length: 30 }, (_, i) => makeMeta({ id: 'm' + i }));
    const client = makeClient({ messages });
    seedState({ 'a@example.com': { lastHistoryId: '2000', processedIds: Array.from({ length: 995 }, (_, i) => 'old' + i) } });

    await poll({ clients: [{ client, label: 'A' }], statePath }, vi.fn().mockResolvedValue('processed'));

    const ring = readStateFile().accounts['a@example.com'].processedIds;
    expect(ring.length).toBeLessThanOrEqual(1000);
    expect(ring).toContain('m29');       // newest kept
    expect(ring).not.toContain('old0');  // oldest evicted
  });

  it('caps messages at maxPerRun', async () => {
    const messages = ['m1', 'm2', 'm3'].map(id => makeMeta({ id }));
    const client = makeClient({ messages });
    seedState({ 'a@example.com': { lastHistoryId: '2000' } });

    const handler = vi.fn().mockResolvedValue('processed');
    const stats = await poll(
      { clients: [{ client, label: 'A' }], statePath, maxPerRun: 2 },
      handler
    );

    expect(handler).toHaveBeenCalledTimes(2);
    expect(stats.fetched).toBe(2);
  });
});

describe('poll — per-account error isolation (tasks.db #1042)', () => {
  // Real production case: an account's OAuth token minted under the wrong
  // client makes EVERY Gmail API call for that account throw. Before this
  // fix, poll()'s per-client for-loop had no try/catch anywhere in the
  // per-account body, so that exception propagated straight out of poll(),
  // aborting the whole run before any later (healthy) account was touched
  // and before the caller's end-of-run health/telemetry reporting ever ran
  // for the healthy accounts either — one bad account blacked out
  // observability for the whole cycle.

  it('does not reject when the FIRST client throws on getCurrentHistoryId (first-run / no-cursor path), and still processes later clients', async () => {
    const badClient = makeClient({ account: 'bad@example.com' });
    badClient.getCurrentHistoryId = vi.fn().mockRejectedValue(
      new Error('invalid_grant: token minted under wrong OAuth client')
    );
    // No seeded state for bad@example.com => hits the first-run branch.

    const goodMessages = [makeMeta({ id: 'g1' })];
    const goodClient = makeClient({ account: 'good@example.com', messages: goodMessages, currentHistoryId: '5000' });
    seedState({ 'good@example.com': { lastHistoryId: '2000' } });

    const handler = vi.fn().mockResolvedValue('processed');

    let stats;
    let threw = false;
    try {
      stats = await poll(
        { clients: [{ client: badClient, label: 'BAD' }, { client: goodClient, label: 'GOOD' }], statePath },
        handler
      );
    } catch {
      threw = true;
    }

    expect(threw).toBe(false); // poll() must complete, not reject, on a per-account failure
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(goodMessages[0], goodClient, { dryRun: false });
    expect(stats.processed).toBe(1);
    expect(stats.errors).toBe(1);
  });

  it('does not reject when the FIRST client throws on getHistory (has-cursor path), and still processes later clients', async () => {
    const badClient = makeClient({ account: 'bad@example.com' });
    badClient.getHistory = vi.fn().mockRejectedValue(
      new Error('invalid_grant: token minted under wrong OAuth client')
    );

    const goodMessages = [makeMeta({ id: 'g1' })];
    const goodClient = makeClient({ account: 'good@example.com', messages: goodMessages, currentHistoryId: '5000' });
    seedState({
      'bad@example.com': { lastHistoryId: '2000' },
      'good@example.com': { lastHistoryId: '2000' },
    });

    const handler = vi.fn().mockResolvedValue('processed');

    let stats;
    let threw = false;
    try {
      stats = await poll(
        { clients: [{ client: badClient, label: 'BAD' }, { client: goodClient, label: 'GOOD' }], statePath },
        handler
      );
    } catch {
      threw = true;
    }

    expect(threw).toBe(false);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(goodMessages[0], goodClient, { dryRun: false });
    expect(stats.processed).toBe(1);
    expect(stats.errors).toBe(1);
  });
});

// ── tasks.db #1056: per-message and per-account errors are different units ──
//
// poll() incremented ONE `errors` counter from two places that mean different things: a message
// that failed to process (the inner per-message catch) and a whole account that threw before it
// listed anything (the per-account catch added by PR #55). computeProducerStatus then had to
// guess the unit from the sum, and on a busy run a dead account hides inside it —
// {fetched: 5, errors: 2} reads as "2 of 5 items had trouble", not "an entity's mail has stopped
// arriving". See tests/producer-health.test.js for the status-derivation half.
//
// `errors` is deliberately KEPT as the sum. The three consumer repos spread poll()'s return
// through producerHealthStats unchanged, so the new fields flow to telemetry with no consumer
// change, and nothing that reads `errors` today changes meaning.
describe('poll — errors are reported per-unit, not conflated (tasks.db #1056)', () => {
  it('counts a whole-account throw as an accountError, not a messageError', async () => {
    const badClient = makeClient({ account: 'bad@example.com' });
    badClient.getHistory = vi.fn().mockRejectedValue(new Error('invalid_grant: token is dead'));

    const goodMessages = [makeMeta({ id: 'g1' }), makeMeta({ id: 'g2' })];
    const goodClient = makeClient({ account: 'good@example.com', messages: goodMessages, currentHistoryId: '5000' });
    seedState({
      'bad@example.com': { lastHistoryId: '2000' },
      'good@example.com': { lastHistoryId: '2000' },
    });

    const stats = await poll(
      { clients: [{ client: badClient, label: 'BAD' }, { client: goodClient, label: 'GOOD' }], statePath },
      vi.fn().mockResolvedValue('processed'),
    );

    expect(stats.accountErrors).toBe(1);
    expect(stats.messageErrors).toBe(0);
    expect(stats.errors).toBe(1); // still the sum — no existing caller changes meaning
  });

  it('counts a failing handler as a messageError, not an accountError', async () => {
    const client = makeClient({ messages: [makeMeta({ id: 'm1' }), makeMeta({ id: 'm2' })] });
    seedState({ 'a@example.com': { lastHistoryId: '2000' } });

    const handler = vi
      .fn()
      .mockRejectedValueOnce(new Error('handler blew up'))
      .mockResolvedValue('processed');

    const stats = await poll({ clients: [{ client, label: 'A' }], statePath }, handler);

    expect(stats.messageErrors).toBe(1);
    expect(stats.accountErrors).toBe(0);
    expect(stats.errors).toBe(1);
  });

  it('keeps the two apart when BOTH happen in one run — the live shape a summed count hides', async () => {
    // One dead account plus one bad message on a healthy, busy account. Summed this is
    // {fetched: 2, errors: 2} and reads as "every fetched item failed"; split it is
    // "one account is gone AND one message failed", which are two different pages.
    const badClient = makeClient({ account: 'bad@example.com' });
    badClient.getHistory = vi.fn().mockRejectedValue(new Error('invalid_grant: token is dead'));

    const goodClient = makeClient({
      account: 'good@example.com',
      messages: [makeMeta({ id: 'g1' }), makeMeta({ id: 'g2' })],
      currentHistoryId: '5000',
    });
    seedState({
      'bad@example.com': { lastHistoryId: '2000' },
      'good@example.com': { lastHistoryId: '2000' },
    });

    const handler = vi
      .fn()
      .mockRejectedValueOnce(new Error('handler blew up'))
      .mockResolvedValue('processed');

    const stats = await poll(
      { clients: [{ client: badClient, label: 'BAD' }, { client: goodClient, label: 'GOOD' }], statePath },
      handler,
    );

    expect(stats.fetched).toBe(2);
    expect(stats.accountErrors).toBe(1);
    expect(stats.messageErrors).toBe(1);
    expect(stats.errors).toBe(2);
  });

  it('reports both counters at zero on a clean run — an absent counter is not evidence of absence', async () => {
    const client = makeClient({ messages: [makeMeta({ id: 'm1' })] });
    seedState({ 'a@example.com': { lastHistoryId: '2000' } });

    const stats = await poll({ clients: [{ client, label: 'A' }], statePath }, vi.fn().mockResolvedValue('processed'));

    expect(stats.messageErrors).toBe(0);
    expect(stats.accountErrors).toBe(0);
  });

  // tasks.db #1056 defect 2 (Opus + Fable, 3-model audit of PR #59, reproduced via execution).
  // The outer per-account catch wraps the ENTIRE account body — message loop, forwarding,
  // archiving, AND the post-processing getCurrentHistoryId() cursor read / writeState() — not
  // just pre-listing failures, contrary to poll.js's own JSDoc ("a whole account that threw
  // before listing anything"). Reproduced: every message fetched AND processed successfully,
  // then a single transient error on the post-processing cursor read -> the whole account was
  // counted as accountErrors:1 -> computeProducerStatus returned 'down'. Zero mail was lost, but
  // the producer paged as fully dead — the inverse failure mode of the bug #1056 exists to fix.
  it('does NOT count a post-listing failure (the cursor read) as an accountError — the account already contributed this run', async () => {
    const messages = [makeMeta({ id: 'm1' }), makeMeta({ id: 'm2' })];
    const client = makeClient({ messages });
    // Both messages are fetched and handled successfully; the failure happens strictly AFTER
    // that, in the post-processing cursor read (poll.js's `else if (!capped)` branch).
    client.getCurrentHistoryId = vi.fn().mockRejectedValue(new Error('transient: cursor read failed'));
    seedState({ 'a@example.com': { lastHistoryId: '2000' } });

    const handler = vi.fn().mockResolvedValue('processed');
    const stats = await poll({ clients: [{ client, label: 'A' }], statePath }, handler);

    expect(handler).toHaveBeenCalledTimes(2); // both messages were genuinely processed
    expect(stats.fetched).toBe(2);
    expect(stats.processed).toBe(2);
    expect(stats.accountErrors).toBe(0); // NOT a whole-account outage — mail is still arriving
    expect(stats.messageErrors).toBe(1); // the failure is real and must still be counted somewhere
    expect(stats.errors).toBe(1);
  });

  // Contrast case, pinned so the narrowing above cannot regress into "nothing is ever an
  // accountError": a failure BEFORE anything was listed for this account (this account's
  // getHistory() itself throws, contributing 0 to stats.fetched) must still count as a genuine
  // accountError — that account's mail really has stopped arriving.
  it('still counts a pre-listing failure as an accountError when the account contributed nothing this run', async () => {
    const client = makeClient({ account: 'dead@example.com' });
    client.getHistory = vi.fn().mockRejectedValue(new Error('invalid_grant: token is dead'));
    seedState({ 'dead@example.com': { lastHistoryId: '2000' } });

    const stats = await poll({ clients: [{ client, label: 'DEAD' }], statePath }, vi.fn());

    expect(stats.fetched).toBe(0);
    expect(stats.accountErrors).toBe(1);
    expect(stats.messageErrors).toBe(0);
  });

  // tasks.db #1056 round 2, DEFECT H-2 (Fable and Opus, both reproduced via execution
  // independently). The narrowing above was still incomplete: it inferred "this account listed
  // successfully" from `stats.fetched === fetchedBeforeAccount`, but a quiet, successful listing
  // (0 new mail) contributes 0 to `fetched` BY DESIGN — so the comparison could never tell a
  // genuinely quiet account apart from one that died before listing anything. Both zero-new-mail
  // exit paths (nothing in the window at all; everything already ringed) call getHistory()
  // successfully and THEN call nextCursor() -> getCurrentHistoryId() / writeState() — a transient
  // failure there was misclassified as an accountError purely because fetched never moved.
  it('does NOT count a transient failure after a quiet zero-new-mail listing as an accountError (H-2, quiet account alone)', async () => {
    const client = makeClient({ account: 'quiet@example.com', messages: [] });
    // getHistory() succeeds with 0 new messages (the zero-new-mail early-exit path,
    // poll.js ~264-273); the failure happens strictly AFTER that, in nextCursor()'s
    // getCurrentHistoryId() call.
    client.getCurrentHistoryId = vi.fn().mockRejectedValue(new Error('transient: cursor read failed'));
    seedState({ 'quiet@example.com': { lastHistoryId: '2000' } });

    const stats = await poll({ clients: [{ client, label: 'QUIET' }], statePath }, vi.fn());

    expect(client.getHistory).toHaveBeenCalledTimes(1); // the listing itself genuinely succeeded
    expect(stats.fetched).toBe(0); // quiet run — nothing to fetch is not evidence of failure
    expect(stats.accountErrors).toBe(0); // NOT a whole-account outage — it listed fine
    expect(stats.messageErrors).toBe(1); // the failure is real and must still be counted somewhere
    expect(stats.errors).toBe(1);
  });

  // Same bug, the live regression shape: one busy healthy account alongside one quiet account
  // hitting the identical post-listing transient failure. Pre-H-2 this misclassified the quiet
  // account as accountErrors:1 -> computeProducerStatus('down') for the WHOLE producer, even
  // though 3/3 messages on the busy account were fetched and processed cleanly — a regression vs
  // current main, which would have returned 'degraded' for this exact shape (a single errors:1
  // against fetched:3).
  it('keeps a quiet-account post-listing failure apart from a busy healthy account on the same run (H-2, mixed busy+quiet)', async () => {
    const busyMessages = [makeMeta({ id: 'b1' }), makeMeta({ id: 'b2' }), makeMeta({ id: 'b3' })];
    const busyClient = makeClient({ account: 'busy@example.com', messages: busyMessages, currentHistoryId: '9000' });

    const quietClient = makeClient({ account: 'quiet@example.com', messages: [] });
    quietClient.getCurrentHistoryId = vi.fn().mockRejectedValue(new Error('transient: cursor read failed'));

    seedState({
      'busy@example.com': { lastHistoryId: '2000' },
      'quiet@example.com': { lastHistoryId: '2000' },
    });

    const handler = vi.fn().mockResolvedValue('processed');
    const stats = await poll(
      { clients: [{ client: busyClient, label: 'BUSY' }, { client: quietClient, label: 'QUIET' }], statePath },
      handler,
    );

    expect(handler).toHaveBeenCalledTimes(3); // the busy account's 3 messages were genuinely processed
    expect(stats.fetched).toBe(3);
    expect(stats.processed).toBe(3);
    expect(stats.accountErrors).toBe(0); // REGRESSION CHECK: must not read as 'down' for the whole producer
    expect(stats.messageErrors).toBe(1);
    expect(stats.errors).toBe(1);
  });
});

describe('poll — dry-run', () => {
  it('does NOT call the handler by default', async () => {
    const client = makeClient({ messages: [makeMeta({ id: 'm1' }), makeMeta({ id: 'm2' })] });
    seedState({ 'a@example.com': { lastHistoryId: '2000' } });

    const handler = vi.fn();
    const stats = await poll(
      { clients: [{ client, label: 'A' }], statePath, dryRun: true },
      handler
    );

    expect(handler).not.toHaveBeenCalled();
    expect(stats).toEqual({ fetched: 2, processed: 2, errors: 0, messageErrors: 0, accountErrors: 0, forwarded: 0, archived: 0 , truncated: 0 , quarantined: 0, historyExpired: 0, maxStalledRuns: 0, sentIngested: 0, sentSkippedAuto: 0, sentSkippedSelf: 0, sentSilentAccounts: 0, sentShadowWouldIngest: 0, sentShadowWouldSkip: 0, junkReentryHandled: 0, labelRemovedSkippedNotScreened: 0 });
  });

  it('logs a "[DRY] would process" preview line per message', async () => {
    const client = makeClient({
      messages: [makeMeta({ id: 'm1', from: 'Jane <jane@example.com>', subject: 'Quarterly invoice' })],
    });
    seedState({ 'a@example.com': { lastHistoryId: '2000' } });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await poll({ clients: [{ client, label: 'A' }], statePath, dryRun: true }, vi.fn());

    const dryLines = logSpy.mock.calls.map(c => c[0]).filter(l => String(l).includes('[DRY] would process'));
    expect(dryLines).toHaveLength(1);
    expect(dryLines[0]).toContain('Quarterly invoice');
    logSpy.mockRestore();
  });

  it('does not touch the state file', async () => {
    const client = makeClient({ messages: [makeMeta({ id: 'm1' })], currentHistoryId: '3000' });
    seedState({ 'a@example.com': { lastHistoryId: '2000' } });
    const before = fs.readFileSync(statePath, 'utf8');

    await poll({ clients: [{ client, label: 'A' }], statePath, dryRun: true }, vi.fn());

    expect(fs.readFileSync(statePath, 'utf8')).toBe(before);
  });

  it('calls handler with { dryRun: true } when invokeHandlerInDryRun is set', async () => {
    const messages = [makeMeta({ id: 'm1' })];
    const client = makeClient({ messages });
    seedState({ 'a@example.com': { lastHistoryId: '2000' } });
    const before = fs.readFileSync(statePath, 'utf8');

    const handler = vi.fn().mockResolvedValue('processed');
    const stats = await poll(
      { clients: [{ client, label: 'A' }], statePath, dryRun: true, invokeHandlerInDryRun: true },
      handler
    );

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(messages[0], client, { dryRun: true });
    expect(stats.processed).toBe(1);
    // state still untouched even when the handler runs
    expect(fs.readFileSync(statePath, 'utf8')).toBe(before);
  });

  it('invokeHandlerInDryRun has no effect on normal runs', async () => {
    const client = makeClient({ messages: [makeMeta({ id: 'm1' })] });
    seedState({ 'a@example.com': { lastHistoryId: '2000' } });

    const handler = vi.fn().mockResolvedValue('processed');
    await poll(
      { clients: [{ client, label: 'A' }], statePath, invokeHandlerInDryRun: true },
      handler
    );

    expect(handler).toHaveBeenCalledWith(expect.anything(), client, { dryRun: false });
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('2000');
  });
});

// ── Truncated-window cursor safety ──────────────────────────────────────────
// The 2026-08-23 mail-loss incident. getHistory hard-caps at 500 ids; before
// this work it returned a bare array, so poll() could not tell 500-of-500 from
// 500-of-5000 and advanced its cursor to NOW once the listed batch was drained.
// Messages 501+ were never listed, never ringed, and fell behind the cursor.
// 44 real occurrences on personal.
//
// Note the second failure mode these tests also guard: simply PARKING on a
// truncated window deadlocks the producer. getHistory(startId) is
// deterministic, so the same 500 return every run; once all are ringed the
// filter yields empty forever and the cursor never moves again. The fix is
// neither "advance to now" nor "never advance" — it is advance to the last
// CONTIGUOUSLY handled message.

describe('poll() — truncated history windows must not lose or stall', () => {
  const win = ['w1', 'w2', 'w3', 'w4'];
  const hid = { w1: '10', w2: '20', w3: '30', w4: '40' };
  const metaFor = (id) => makeMeta({ id });

  function truncatedClient(ids = win) {
    return {
      account: 'a@example.com',
      getCurrentHistoryId: vi.fn().mockResolvedValue('99999'), // "now" — must NOT be used
      getHistory: vi.fn().mockResolvedValue(
        historyResult(ids, { truncated: true, historyIdById: hid }),
      ),
      fetchMetadata: vi.fn().mockImplementation(async (id) => metaFor(id)),
      _gmail: { users: { messages: { batchModify: vi.fn().mockResolvedValue({}) } } },
    };
  }

  it('does NOT advance the cursor to now when the window was truncated', async () => {
    // THE INCIDENT. Everything listed gets handled, so the old code read
    // "caught up" and jumped to 99999, orphaning everything past the cap.
    const client = truncatedClient();
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 100 },
      vi.fn().mockResolvedValue('processed'));
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).not.toBe('99999');
  });

  it('advances to the last CONTIGUOUSLY handled historyId — not now, not parked', async () => {
    const client = truncatedClient();
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 100 },
      vi.fn().mockResolvedValue('processed'));
    // all four handled -> watermark is the last one
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('40');
  });

  it('stops the watermark at the FIRST unhandled message, not the last handled one', async () => {
    // maxPerRun 2 -> w1,w2 handled; w3,w4 deferred. Advancing to w4's historyId
    // would lose w3 and w4. The watermark must stop at w2.
    const client = truncatedClient();
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 2 },
      vi.fn().mockResolvedValue('processed'));
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('20');
  });

  it('a HOLE mid-window stops the watermark — not just an unhandled suffix', async () => {
    // Caught by mutation testing 2026-08-23: the previous "stops at the first
    // unhandled message" test only ever produced unhandled messages as a
    // SUFFIX, where `break` and `continue` yield the same watermark. A hole in
    // the MIDDLE is what distinguishes them: w2 fails, w3/w4 succeed. Skipping
    // the hole would advance past w2 and lose it permanently.
    const client = truncatedClient();
    client.fetchMetadata = vi.fn().mockImplementation(async (id) => {
      if (id === 'w2') throw new Error('network flake');
      return metaFor(id);
    });
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 100 },
      vi.fn().mockResolvedValue('processed'));
    // w1 handled, w2 NOT (errored), w3+w4 handled. Watermark must stop at w1.
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('10');
  });

  it('makes FORWARD PROGRESS across runs instead of deadlocking on the same window', async () => {
    // The failure mode "never advance on truncation" would introduce: the same
    // 500 return forever, all ringed, filter empty, cursor frozen.
    const seen = [];
    const client = truncatedClient();
    client.getHistory = vi.fn().mockImplementation(async (startId) => {
      // Emulate a real moving window: only records AFTER the cursor come back.
      const remaining = win.filter((id) => Number(hid[id]) > Number(startId));
      return historyResult(remaining, { truncated: true, historyIdById: hid });
    });
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    const handler = vi.fn().mockImplementation(async (m) => { seen.push(m.id); return 'processed'; });
    for (let i = 0; i < 4; i++) {
      await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 2 }, handler);
    }
    expect(seen).toEqual(win);                    // every message reached, none skipped
    expect(new Set(seen).size).toBe(seen.length); // and none duplicated
  });

  it('BLOCKER: never advances into a record whose sibling message is unhandled', async () => {
    // Found by two independent audits 2026-08-23, both with running repros.
    // A Gmail history record's messagesAdded is an ARRAY: one record can carry
    // several messages. The watermark was computed per-MESSAGE while the cursor
    // is per-RECORD, so a record holding one ringed and one unringed message
    // committed the cursor TO that record — and startHistoryId is exclusive, so
    // the unringed sibling was never listed again. Same bug class as the one
    // this branch exists to fix, one granularity finer.
    const ids = ['a1', 'a2', 'b1'];
    const shared = { a1: '10', a2: '10', b1: '20' }; // a1+a2 share record 10
    const client = {
      account: 'a@example.com',
      getCurrentHistoryId: vi.fn().mockResolvedValue('99999'),
      getHistory: vi.fn().mockResolvedValue(
        historyResult(ids, { truncated: true, historyIdById: shared }),
      ),
      fetchMetadata: vi.fn().mockImplementation(async (id) => makeMeta({ id })),
      _gmail: { users: { messages: { batchModify: vi.fn().mockResolvedValue({}) } } },
    };
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    // maxPerRun 1 -> only a1 handled; a2 shares its record and is NOT handled.
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 1 },
      vi.fn().mockResolvedValue('processed'));
    // Must park at 5, NOT advance to 10 — advancing would orphan a2 forever.
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('5');
  });

  it('advances past a record only once EVERY message in it is handled', async () => {
    const ids = ['a1', 'a2', 'b1'];
    const shared = { a1: '10', a2: '10', b1: '20' };
    const client = {
      account: 'a@example.com',
      getCurrentHistoryId: vi.fn().mockResolvedValue('99999'),
      getHistory: vi.fn().mockResolvedValue(
        historyResult(ids, { truncated: true, historyIdById: shared }),
      ),
      fetchMetadata: vi.fn().mockImplementation(async (id) => makeMeta({ id })),
      _gmail: { users: { messages: { batchModify: vi.fn().mockResolvedValue({}) } } },
    };
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    // maxPerRun 2 -> a1+a2 handled, record 10 complete; b1 not. Watermark = 10.
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 2 },
      vi.fn().mockResolvedValue('processed'));
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('10');
  });

  it('never moves the cursor BACKWARD, even if records arrive out of order', async () => {
    // A descending window would otherwise regress the cursor, enlarging the next
    // window, re-truncating, and re-deriving a smaller watermark — a self-
    // sustaining stall that also re-lists everything until the ring saturates.
    const ids = ['z', 'y'];
    const desc = { z: '30', y: '20' };
    const client = {
      account: 'a@example.com',
      getCurrentHistoryId: vi.fn().mockResolvedValue('99999'),
      getHistory: vi.fn().mockResolvedValue(
        historyResult(ids, { truncated: true, historyIdById: desc }),
      ),
      fetchMetadata: vi.fn().mockImplementation(async (id) => makeMeta({ id })),
      _gmail: { users: { messages: { batchModify: vi.fn().mockResolvedValue({}) } } },
    };
    seedState({ 'a@example.com': { lastHistoryId: '25' } });
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 100 },
      vi.fn().mockResolvedValue('processed'));
    const after = Number(readStateFile().accounts['a@example.com'].lastHistoryId);
    expect(after).toBeGreaterThanOrEqual(25);
  });

  it('THE INCIDENT BRANCH: truncated window already fully ringed must not jump to now', async () => {
    // Surviving mutation found by audit: every other truncation test processes
    // at least one message, so the post-filter-empty branch — the literal path
    // from the incident narrative — was never exercised with truncated:true.
    const client = truncatedClient();
    seedState({
      'a@example.com': { lastHistoryId: '5', processedIds: [...win] }, // all pre-ringed
    });
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 100 },
      vi.fn().mockResolvedValue('processed'));
    const after = readStateFile().accounts['a@example.com'].lastHistoryId;
    expect(after).not.toBe('99999');
    expect(after).toBe('40'); // the last fully-handled record
  });

  it('COUNTS truncated windows into stats so health can report them', async () => {
    // Caught by mutation testing: disabling the counter entirely left every
    // other poll test green. Without this the truncation health check would
    // always report a clean zero — "missing = healthy" rebuilt one layer up.
    const client = truncatedClient();
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    const stats = await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 100 },
      vi.fn().mockResolvedValue('processed'));
    expect(stats.truncated).toBe(1);
  });

  it('leaves the truncation counter at zero for a normal window', async () => {
    const client = truncatedClient();
    client.getHistory = vi.fn().mockResolvedValue(historyResult(win, { historyIdById: hid }));
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    const stats = await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 100 },
      vi.fn().mockResolvedValue('processed'));
    expect(stats.truncated).toBe(0);
  });

  it('parks the cursor when a truncated window yields nothing handled at all', async () => {
    const client = truncatedClient();
    client.fetchMetadata = vi.fn().mockRejectedValue(new Error('network flake'));
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 100 },
      vi.fn().mockResolvedValue('processed'));
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('5');
  });

  it('leaves the UNtruncated path exactly as it was — advances to now', async () => {
    const client = truncatedClient();
    client.getHistory = vi.fn().mockResolvedValue(
      historyResult(win, { truncated: false, historyIdById: hid }),
    );
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 100 },
      vi.fn().mockResolvedValue('processed'));
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('99999');
  });
});

// ── Wedge protection: a poison message must not freeze the cursor ───────────
// Audit repro 2026-08-23: one deterministically-failing message inside a
// truncated window breaks contiguity at index 0 forever, so the cursor never
// advances, everything past the 500-id cap is never listed, and after ~7 days
// Gmail's history expires and poll resets to now — 301 of 800 messages gone,
// silently. The fix converts immediate loss into delayed loss unless a stuck
// message can be retired.

describe('poll() — poison messages, stalls, and history expiry', () => {
  const win = ['p1', 'p2', 'p3'];
  const hid = { p1: '10', p2: '20', p3: '30' };

  function poisonClient(badId) {
    return {
      account: 'a@example.com',
      getCurrentHistoryId: vi.fn().mockResolvedValue('99999'),
      getHistory: vi.fn().mockResolvedValue(
        historyResult(win, { truncated: true, historyIdById: hid }),
      ),
      fetchMetadata: vi.fn().mockImplementation(async (id) => {
        if (id === badId) throw new Error('malformed MIME, every time');
        return makeMeta({ id });
      }),
      _gmail: { users: { messages: { batchModify: vi.fn().mockResolvedValue({}) } } },
    };
  }

  it('quarantines a message that keeps failing, so the cursor can move past it', async () => {
    const client = poisonClient('p1');
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    const handler = vi.fn().mockResolvedValue('processed');
    let everQuarantined = 0;
    for (let i = 0; i < 4; i++) {
      const s = await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 }, handler);
      everQuarantined += s.quarantined;
    }
    expect(everQuarantined).toBeGreaterThan(0);
    // Once p1 is retired the window is fully handled and the cursor advances.
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('30');
  });

  it('does NOT quarantine a message that fails once and then succeeds', async () => {
    let first = true;
    const client = poisonClient('never');
    client.fetchMetadata = vi.fn().mockImplementation(async (id) => {
      if (id === 'p1' && first) { first = false; throw new Error('transient'); }
      return makeMeta({ id });
    });
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    const handler = vi.fn().mockResolvedValue('processed');
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 }, handler);
    const stats = await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 }, handler);
    expect(stats.quarantined).toBe(0);
  });

  it('counts a history-expiry reset — a KNOWN-LOSS event, never silent', async () => {
    const client = {
      account: 'a@example.com',
      getCurrentHistoryId: vi.fn().mockResolvedValue('99999'),
      getHistory: vi.fn().mockResolvedValue(null), // 404 / expired
      fetchMetadata: vi.fn(),
      _gmail: { users: { messages: { batchModify: vi.fn() } } },
    };
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    const stats = await poll({ clients: [{ client, label: 'A' }], statePath }, vi.fn());
    expect(stats.historyExpired).toBe(1);
  });

  it('tracks consecutive runs where the cursor failed to advance', async () => {
    const client = poisonClient('p1');
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    const handler = vi.fn().mockResolvedValue('processed');
    const s1 = await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 }, handler);
    const s2 = await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 }, handler);
    expect(s2.maxStalledRuns).toBeGreaterThan(s1.maxStalledRuns);
  });

  it('resets the stall counter the moment the wedge clears', async () => {
    // The counter climbs while p1 blocks the record, then drops to 0 on the run
    // that quarantines it and lets the cursor advance. (It may climb again
    // afterwards in this fixture, because the mock returns a STATIC window that
    // never moves past the cursor — real Gmail's startHistoryId is exclusive,
    // so a drained window comes back empty. The reset is the property under
    // test, not the steady state.)
    const client = poisonClient('p1');
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    const handler = vi.fn().mockResolvedValue('processed');
    const seen = [];
    for (let i = 0; i < 4; i++) {
      const st = await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 }, handler);
      seen.push(st.maxStalledRuns);
    }
    expect(Math.max(...seen)).toBeGreaterThan(0);          // it did climb
    expect(seen.slice(1).some((n, i) => n < seen[i])).toBe(true); // and it came back down
  });

  it('does NOT count a healthy untruncated overflow drain as stalled', async () => {
    // An untruncated overflow parks the cursor BY DESIGN while the ring drains
    // forward. Counting that as a stall fails a producer doing exactly what it
    // should — and personal really did see 480/477/470-message bursts, so this
    // would have fired on live data. Alarm fatigue is the failure mode the
    // whole health effort exists to avoid; a check that reddens on healthy
    // behaviour is as broken as one that can never redden.
    const many = Array.from({ length: 40 }, (_, i) => `b${i}`);
    const client = {
      account: 'a@example.com',
      getCurrentHistoryId: vi.fn().mockResolvedValue('99999'),
      getHistory: vi.fn().mockResolvedValue(historyResult(many)), // untruncated
      fetchMetadata: vi.fn().mockImplementation(async (id) => makeMeta({ id })),
      _gmail: { users: { messages: { batchModify: vi.fn().mockResolvedValue({}) } } },
    };
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    const handler = vi.fn().mockResolvedValue('processed');
    let worst = 0;
    for (let i = 0; i < 8; i++) {
      const st = await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 5 }, handler);
      worst = Math.max(worst, st.maxStalledRuns);
    }
    expect(worst).toBeLessThan(6); // must never reach the fail threshold
  });

  it('does NOT stall an IDLE, fully caught-up account', async () => {
    // Third variant of the same alarm-fatigue defect. On a caught-up account
    // the empty-window path advances to getCurrentHistoryId(), which for an
    // idle mailbox EQUALS the stored cursor — it was set from that same profile
    // historyId on the last active run and does not move without activity. So
    // `advanced` is false, nothing was handled, and every quiet run counted as
    // a stall: 7 idle runs => fail => producer reported DOWN. At 2 runs/day
    // that is any account quiet for three days, which is collagesoup's normal
    // documented behaviour (0 messages across 703 log lines over 3 days).
    //
    // "Quiet" and "stuck" ARE distinguishable: by whether work remained. An
    // empty untruncated window means caught up, not wedged.
    const IDLE = '12345';
    const client = {
      account: 'a@example.com',
      getCurrentHistoryId: vi.fn().mockResolvedValue(IDLE), // unchanged: no activity
      getHistory: vi.fn().mockResolvedValue(historyResult([])),
      fetchMetadata: vi.fn(),
      _gmail: { users: { messages: { batchModify: vi.fn().mockResolvedValue({}) } } },
    };
    seedState({ 'a@example.com': { lastHistoryId: IDLE } });
    let worst = 0;
    for (let i = 0; i < 8; i++) {
      const st = await poll({ clients: [{ client, label: 'A' }], statePath }, vi.fn());
      worst = Math.max(worst, st.maxStalledRuns);
    }
    expect(worst).toBe(0);
  });

  it('parks rather than throwing when a record id is not numeric', async () => {
    // The module's stance elsewhere is "refuse rather than guess"; a BigInt on
    // a non-numeric id must not throw out of poll() and kill the whole run.
    // The non-numeric record must be UNHANDLED: only then does it reach the
    // lowestUnhandled comparison, which is where the unguarded BigInt lived.
    // An earlier version of this test used a handled record and passed against
    // the broken code (audit, round 3).
    const client = poisonClient('bad');
    client.getHistory = vi.fn().mockResolvedValue({
      ids: ['ok', 'bad'], truncated: true,
      historyIdById: { ok: '10', bad: 'not-a-number' }, lastEnumeratedHistoryId: '10',
    });
    client.fetchMetadata = vi.fn().mockImplementation(async (id) => {
      if (id === 'bad') throw new Error('flake');
      return makeMeta({ id });
    });
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    await expect(poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 },
      vi.fn().mockResolvedValue('processed'))).resolves.toBeDefined();
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('5');
  });

  it('counts a TRUNCATED all-ringed window that cannot advance as a stall, not caught-up', async () => {
    // Surviving mutation: flipping this path's caughtUp flag to `true` stayed
    // green. It is precisely the wedge state — everything listed is ringed, the
    // window was truncated, and the watermark is refused — so calling it
    // "caught up" would blind the stall detector to the very case it exists
    // for. That was the original round-2 finding, reintroduced by the round-3
    // idle-account fix if the flag is not conditioned on `truncated`.
    const client = poisonClient('none');
    client.getHistory = vi.fn().mockResolvedValue({
      ids: ['q1', 'q2'], truncated: true,
      historyIdById: { q1: '10' },              // q2 unattributable -> park
      lastEnumeratedHistoryId: '10',
    });
    seedState({ 'a@example.com': { lastHistoryId: '5', processedIds: ['q1', 'q2'] } });
    const st = await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 }, vi.fn());
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('5'); // parked
    expect(st.maxStalledRuns).toBe(1);                                        // and counted
  });

  it('clamps below the LOWEST unhandled record when several are out of order', async () => {
    // Surviving mutation: `BigInt(rec) < BigInt(lowestUnhandled)` -> `>` makes
    // lowestUnhandled the HIGHEST unhandled record, so the clamp guards the
    // wrong bound. Invisible with a single unhandled record, where min and max
    // coincide — this needs two, out of order.
    const ids = ['h30', 'u40', 'u20'];
    const map = { h30: '30', u40: '40', u20: '20' };
    const client = poisonClient('none');
    client.getHistory = vi.fn().mockResolvedValue(
      historyResult(ids, { truncated: true, historyIdById: map }),
    );
    client.fetchMetadata = vi.fn().mockImplementation(async (id) => {
      if (id.startsWith('u')) throw new Error('unhandled');
      return makeMeta({ id });
    });
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 }, vi.fn());
    // record 20 is unhandled, so the cursor must stay below it — never 30.
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('5');
  });

  it('evicts the OLDEST failure counts, keeping the newest strikes', async () => {
    // slice(0, N) instead of slice(-N) keeps stale entries and starves new
    // ones, so a fresh poison message can never reach 3 strikes and quarantine
    // never fires — the wedge returns permanently.
    const many = Array.from({ length: 60 }, (_, i) => `f${i}`);
    const client = {
      account: 'a@example.com',
      getCurrentHistoryId: vi.fn().mockResolvedValue('99999'),
      getHistory: vi.fn().mockResolvedValue(historyResult(many)),
      fetchMetadata: vi.fn().mockRejectedValue(new Error('all fail')),
      _gmail: { users: { messages: { batchModify: vi.fn().mockResolvedValue({}) } } },
    };
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 60 }, vi.fn());
    const kept = Object.keys(readStateFile().accounts['a@example.com'].messageFailures);
    expect(kept).toContain('f59');   // newest survives
    expect(kept).not.toContain('f0'); // oldest evicted
  });

  it('keeps the NEWEST quarantined ids — the most recent drops are the actionable ones', async () => {
    const client = poisonClient('p1');
    seedState({
      'a@example.com': {
        lastHistoryId: '5',
        quarantinedIds: Array.from({ length: 200 }, (_, i) => `old${i}`),
      },
    });
    for (let i = 0; i < 3; i++) {
      await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 },
        vi.fn().mockResolvedValue('processed'));
    }
    const q = readStateFile().accounts['a@example.com'].quarantinedIds;
    expect(q).toContain('p1');       // the new drop is recorded
    expect(q).not.toContain('old0'); // the oldest was evicted, not the newest
  });

  it('DOES count a genuine wedge — nothing handled and no advance', async () => {
    const client = poisonClient('p1');
    client.fetchMetadata = vi.fn().mockRejectedValue(new Error('everything fails'));
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    const s1 = await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 }, vi.fn());
    expect(s1.maxStalledRuns).toBe(1);
  });

  it('resets a stale stall count on an early-exit path that advances the cursor', async () => {
    // The early `continue` branches neither incremented nor reset the counter,
    // so a count accrued during a drain survived into a later quiet period and
    // could tip a healthy account over the threshold.
    const client = poisonClient('p1');
    seedState({ 'a@example.com': { lastHistoryId: '5', stalledRuns: 5 } });
    client.getHistory = vi.fn().mockResolvedValue(historyResult([])); // nothing new
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 }, vi.fn());
    expect(readStateFile().accounts['a@example.com'].stalledRuns).toBe(0);
  });

  it('records WHICH message was quarantined, so the only deliberate drop is auditable', async () => {
    const client = poisonClient('p1');
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    const handler = vi.fn().mockResolvedValue('processed');
    for (let i = 0; i < 3; i++) {
      await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 }, handler);
    }
    expect(readStateFile().accounts['a@example.com'].quarantinedIds).toContain('p1');
  });

  it('parks rather than advancing when an id cannot be attributed to a record', async () => {
    // Reachable from real gmail.js: it pushes item.message.id unconditionally
    // but only records historyIdById when record.id is truthy, so a record
    // without an id yields an unattributable message. Skipping it would let the
    // watermark advance past a position that was never handled — Blocker 1's
    // class, one layer down.
    const client = poisonClient('none');
    client.getHistory = vi.fn().mockResolvedValue({
      ids: ['p1', 'p2'], truncated: true,
      historyIdById: { p1: '10' },           // p2 unattributable
      lastEnumeratedHistoryId: '10',
    });
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 },
      vi.fn().mockResolvedValue('processed'));
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('5');
  });

  it('never advances past an unhandled record that sorts BELOW a handled one', async () => {
    // The BigInt clamp stops regression below the incoming cursor but not
    // skipping a lower unhandled record if the API ever returns out of order.
    // Clamping below the minimum unhandled record makes ordering irrelevant.
    const client = poisonClient('low');
    client.getHistory = vi.fn().mockResolvedValue(
      historyResult(['high', 'low'], { truncated: true, historyIdById: { high: '30', low: '20' } }),
    );
    client.fetchMetadata = vi.fn().mockImplementation(async (id) => {
      if (id === 'low') throw new Error('always fails');
      return makeMeta({ id });
    });
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 10 },
      vi.fn().mockResolvedValue('processed'));
    // record 30 is handled but record 20 is not — advancing to 30 orphans 20.
    expect(readStateFile().accounts['a@example.com'].lastHistoryId).toBe('5');
  });

  it('reports the WORST stalled account, not the last one polled', async () => {
    // Deployed shape is several accounts per run. Last-writer-wins would let a
    // healthy account mask a wedged one — invisible exactly where it matters.
    const wedged = poisonClient('p1');
    wedged.fetchMetadata = vi.fn().mockRejectedValue(new Error('all fail'));
    const healthy = {
      account: 'b@example.com',
      getCurrentHistoryId: vi.fn().mockResolvedValue('99999'),
      getHistory: vi.fn().mockResolvedValue(historyResult([])),
      fetchMetadata: vi.fn(),
      _gmail: { users: { messages: { batchModify: vi.fn().mockResolvedValue({}) } } },
    };
    seedState({
      'a@example.com': { lastHistoryId: '5', stalledRuns: 4 },
      'b@example.com': { lastHistoryId: '5' },
    });
    const stats = await poll({
      clients: [{ client: wedged, label: 'A' }, { client: healthy, label: 'B' }],
      statePath, maxPerRun: 10,
    }, vi.fn());
    expect(stats.maxStalledRuns).toBe(5); // the wedged account, not b's 0
  });

  it('bounds the persisted failure map so it cannot grow forever', async () => {
    const many = Array.from({ length: 60 }, (_, i) => `f${i}`);
    const client = {
      account: 'a@example.com',
      getCurrentHistoryId: vi.fn().mockResolvedValue('99999'),
      getHistory: vi.fn().mockResolvedValue(historyResult(many)),
      fetchMetadata: vi.fn().mockRejectedValue(new Error('all fail')),
      _gmail: { users: { messages: { batchModify: vi.fn().mockResolvedValue({}) } } },
    };
    seedState({ 'a@example.com': { lastHistoryId: '5' } });
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 60 }, vi.fn());
    const n = Object.keys(readStateFile().accounts['a@example.com'].messageFailures).length;
    expect(n).toBeLessThanOrEqual(50);
  });

  it('counts truncation PER ACCOUNT, not once per run', async () => {
    const mk = (acct) => ({
      account: acct,
      getCurrentHistoryId: vi.fn().mockResolvedValue('99999'),
      getHistory: vi.fn().mockResolvedValue(historyResult(win, { truncated: true, historyIdById: hid })),
      fetchMetadata: vi.fn().mockImplementation(async (id) => makeMeta({ id })),
      _gmail: { users: { messages: { batchModify: vi.fn().mockResolvedValue({}) } } },
    });
    seedState({ 'a@example.com': { lastHistoryId: '5' }, 'b@example.com': { lastHistoryId: '5' } });
    const stats = await poll({
      clients: [{ client: mk('a@example.com'), label: 'A' }, { client: mk('b@example.com'), label: 'B' }],
      statePath, maxPerRun: 10,
    }, vi.fn().mockResolvedValue('processed'));
    expect(stats.truncated).toBe(2);
  });
});
