/**
 * tasks.db #3858 — contract for the "Not junk" blind spot (written RED in Phase 0, green since Phase 2) (plan
 * ~/claude/shared/plans/2026-12-14-intake-junk-coverage-PLAN.md §1.2 "Second bug" + Phase 2).
 *
 * Today: poll.js screens DRAFT/SPAM/TRASH and RINGS the id (processedIds), and gmail.js asks history for
 * `messageAdded` only. So a message Gmail junked on delivery and that Paul (or Apple Mail) later marks
 * "Not junk" is never enveloped: the move out of Spam is a `labelRemoved` record, which is never asked for,
 * and even if the id came back the ring would filter it. 30 messages left Spam in 6 days (plan §1.1).
 *
 * Contract (implemented in poll.js + gmail.js by #3858 P2):
 *   1. GmailClient.getHistory asks for historyTypes ['messageAdded', 'labelRemoved'] and still has NO
 *      labelId filter (Inbox + Archive coverage unchanged).
 *   2. A `labelsRemoved` record whose removed labelIds include SPAM or TRASH contributes its message id
 *      (with its record's historyId). A labelsRemoved of anything else (UNREAD, INBOX, a user label) does not.
 *   3. poll() screens SPAM/TRASH exactly as before (handler NOT called) but does NOT add the id to the
 *      permanent ring. DRAFT is still ringed.
 *   4. A message screened as SPAM in one run and listed again after leaving Spam is handed to the handler
 *      EXACTLY ONCE, and never again afterwards (it is ringed once handled).
 *
 * Phase 2 amended the two older assertions that pinned the old ringing of SPAM/TRASH ids:
 *   tests/poll.test.js "screens SENT/DRAFT/SPAM/TRASH ..." and
 *   tests/poll-sent-2421.test.js "#2421 poll_still_screens_draft_spam_trash".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { mockHistoryList } = vi.hoisted(() => ({ mockHistoryList: vi.fn() }));
vi.mock('googleapis', () => {
  function OAuth2() { this.setCredentials = vi.fn(); }
  const gmailUsers = {
    messages: { get: vi.fn(), send: vi.fn(), modify: vi.fn(), trash: vi.fn(), list: vi.fn() },
    drafts: { create: vi.fn() }, labels: { list: vi.fn() }, history: { list: mockHistoryList }, getProfile: vi.fn(),
  };
  return { google: { auth: { OAuth2 }, gmail: vi.fn().mockReturnValue({ users: gmailUsers }) } };
});

const { GmailClient } = await import('../gmail.js');
const { poll } = await import('../poll.js');

const BASE_CONFIG = { account: 'test@example.com', clientId: 'cid', clientSecret: 'cs', refreshToken: 'rt' };
const page = (records, nextPageToken = null) => ({ data: { history: records, nextPageToken } });

describe('#3858 — GmailClient.getHistory sees mail LEAVING Spam/Trash', () => {
  beforeEach(() => mockHistoryList.mockReset());

  it('asks history.list for messageAdded AND labelRemoved, still with no labelId filter (Inbox/Archive coverage unchanged)', async () => {
    mockHistoryList.mockResolvedValueOnce(page([]));
    await new GmailClient(BASE_CONFIG).getHistory('1000');
    const args = mockHistoryList.mock.calls[0][0];
    expect(args.labelId).toBeUndefined();
    expect(args.labelIds).toBeUndefined();
    expect(args.historyTypes).toEqual(expect.arrayContaining(['messageAdded', 'labelRemoved']));
  });

  it('a labelsRemoved record that removed SPAM or TRASH yields its message id (with the record historyId); other removals do not', async () => {
    mockHistoryList.mockResolvedValueOnce(page([
      { id: '1001', messagesAdded: [{ message: { id: 'new1' } }] },
      { id: '1002', labelsRemoved: [{ message: { id: 'notjunk1' }, labelIds: ['SPAM'] }] },
      { id: '1003', labelsRemoved: [{ message: { id: 'read1' }, labelIds: ['UNREAD'] }] },
      { id: '1004', labelsRemoved: [{ message: { id: 'restored1' }, labelIds: ['TRASH'] }] },
      { id: '1005', labelsRemoved: [{ message: { id: 'filed1' }, labelIds: ['INBOX'] }] },
    ]));
    const r = await new GmailClient(BASE_CONFIG).getHistory('1000');
    expect(r.ids).toEqual(['new1', 'notjunk1', 'restored1']);
    expect(r.historyIdById).toMatchObject({ new1: '1001', notjunk1: '1002', restored1: '1004' });
    expect(r.lastEnumeratedHistoryId).toBe('1005');
    expect(r.truncated).toBe(false);
  });
});

// ── poll(): screen but do not permanently ring SPAM/TRASH ─────────────────────────────────────────────────────
let tmpDir;
let statePath;
beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-3858-')); statePath = path.join(tmpDir, 'state.json'); });
afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const meta = (id, labelIds) => ({
  id, labelIds, snippet: '',
  payload: { headers: [{ name: 'Message-ID', value: `<${id}@mail.example.com>` }, { name: 'From', value: 'Customer <c@example.test>' }, { name: 'Subject', value: 'help' }] },
});
const hist = (ids, startAt) => {
  const map = Object.fromEntries(ids.map((id, i) => [id, String(startAt + i)]));
  return { ids, truncated: false, historyIdById: map, lastEnumeratedHistoryId: ids.length ? map[ids[ids.length - 1]] : null };
};
const seed = (accounts) => fs.writeFileSync(statePath, JSON.stringify({ accounts, totalProcessed: 0 }), 'utf8');
const ring = () => JSON.parse(fs.readFileSync(statePath, 'utf8')).accounts['a@example.com'].processedIds || [];

/** A client whose labels for each id can change between runs (the message moves folders). */
function movingClient() {
  const labels = {};
  return {
    labels,
    client: {
      account: 'a@example.com',
      getCurrentHistoryId: vi.fn().mockResolvedValue('9000'),
      getHistory: vi.fn(),
      fetchMetadata: vi.fn().mockImplementation(async (id) => meta(id, labels[id])),
      _gmail: { users: { messages: { batchModify: vi.fn().mockResolvedValue({}) } } },
    },
  };
}

describe('#3858 — poll() does not permanently ring SPAM/TRASH ids', () => {
  it('a SPAM-screened id is not handled and NOT added to the processed ring', async () => {
    const { client, labels } = movingClient();
    labels.sp1 = ['SPAM', 'UNREAD'];
    client.getHistory.mockResolvedValueOnce(hist(['sp1'], 100));
    seed({ 'a@example.com': { lastHistoryId: '50' } });
    const handler = vi.fn().mockResolvedValue('processed');
    await poll({ clients: [{ client, label: 'A' }], statePath }, handler);
    expect(handler).not.toHaveBeenCalled();
    expect(ring()).not.toContain('sp1');
  });

  it('a TRASH-screened id is not handled and NOT added to the ring (a restore from Trash is triaged once)', async () => {
    const { client, labels } = movingClient();
    labels.t1 = ['TRASH'];
    client.getHistory.mockResolvedValueOnce(hist(['t1'], 100));
    seed({ 'a@example.com': { lastHistoryId: '50' } });
    const handler = vi.fn().mockResolvedValue('processed');
    await poll({ clients: [{ client, label: 'A' }], statePath }, handler);
    expect(handler).not.toHaveBeenCalled();
    expect(ring()).not.toContain('t1');
  });

  it('"Not junk": screened as SPAM in run 1, listed again after leaving Spam in run 2 => handled EXACTLY once; run 3 relisting => still once', async () => {
    const { client, labels } = movingClient();
    seed({ 'a@example.com': { lastHistoryId: '50' } });
    const handler = vi.fn().mockResolvedValue('processed');

    labels.m1 = ['SPAM', 'UNREAD'];
    client.getHistory.mockResolvedValueOnce(hist(['m1'], 100));
    await poll({ clients: [{ client, label: 'A' }], statePath }, handler);
    expect(handler).toHaveBeenCalledTimes(0);

    labels.m1 = ['INBOX', 'UNREAD']; // Paul / Apple Mail clicked "Not junk": history now carries labelRemoved SPAM
    // r1: getHistory says the id came back ONLY through that labelRemoved (re-entry is limited to screened junk)
    client.getHistory.mockResolvedValueOnce({ ...hist(['m1'], 200), labelRemovedOnly: ['m1'] });
    await poll({ clients: [{ client, label: 'A' }], statePath }, handler);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0][0].id).toBe('m1');

    client.getHistory.mockResolvedValueOnce(hist(['m1'], 300)); // e.g. a later UNREAD removal relists it
    await poll({ clients: [{ client, label: 'A' }], statePath }, handler);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(ring()).toContain('m1');
  });

  it('(guard, green today) DRAFT ids are still ringed', async () => {
    const { client, labels } = movingClient();
    labels.d1 = ['DRAFT'];
    client.getHistory.mockResolvedValueOnce(hist(['d1'], 100));
    seed({ 'a@example.com': { lastHistoryId: '50' } });
    await poll({ clients: [{ client, label: 'A' }], statePath }, vi.fn().mockResolvedValue('processed'));
    expect(ring()).toContain('d1');
  });
});

describe('#3858 P2 — a screened-not-ringed Spam id never wedges a TRUNCATED window', () => {
  it('a truncated window whose first record is SPAM still advances the cursor past it (in-run screen counts as handled)', async () => {
    const { client, labels } = movingClient();
    labels.sp1 = ['SPAM'];
    labels.m2 = ['INBOX'];
    client.getHistory.mockResolvedValueOnce({ ids: ['sp1', 'm2'], truncated: true, historyIdById: { sp1: '100', m2: '101' }, lastEnumeratedHistoryId: '101' });
    seed({ 'a@example.com': { lastHistoryId: '50' } });
    const handler = vi.fn().mockResolvedValue('processed');
    await poll({ clients: [{ client, label: 'A' }], statePath }, handler);
    expect(handler.mock.calls.map((c) => c[0].id)).toEqual(['m2']);
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8')).accounts['a@example.com'];
    expect(st.lastHistoryId).toBe('101');
    expect(st.processedIds).not.toContain('sp1');
  });

  it('an id that appears in two records of one window is listed once and attributed to the LATER record', async () => {
    mockHistoryList.mockReset();
    mockHistoryList.mockResolvedValueOnce(page([
      { id: '2001', messagesAdded: [{ message: { id: 'x1' } }] },
      { id: '2002', labelsRemoved: [{ message: { id: 'x1' }, labelIds: ['SPAM'] }] },
    ]));
    const r = await new GmailClient(BASE_CONFIG).getHistory('2000');
    expect(r.ids).toEqual(['x1']);
    expect(r.historyIdById.x1).toBe('2002');
  });
});

// ── Tier 2 review r1 (e51b499) ────────────────────────────────────────────────────────────────────────────────────
describe('#3858 r1 — screened junk never wedges a capped window; only screened junk re-enters', () => {
  const histR = (ids, startAt, labelRemovedOnly = []) => ({ ...hist(ids, startAt), labelRemovedOnly });

  it('FIX-FIRST: more than maxPerRun junk ids ahead of real mail (untruncated) — real mail is reached and the cursor advances', async () => {
    const { client, labels } = movingClient();
    for (const j of ['j1', 'j2', 'j3']) labels[j] = ['SPAM'];
    labels.real1 = ['INBOX'];
    seed({ 'a@example.com': { lastHistoryId: '50' } });
    const handler = vi.fn().mockResolvedValue('processed');
    const window = ['j1', 'j2', 'j3', 'real1'];
    for (let run = 0; run < 3; run += 1) {
      client.getHistory.mockResolvedValueOnce(histR(window, 100));
      await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 2 }, handler);
    }
    expect(handler.mock.calls.map((c) => c[0].id)).toEqual(['real1']);
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8')).accounts['a@example.com'];
    expect(st.lastHistoryId).toBe('9000');
    expect(st.processedIds).not.toContain('j1');
    expect(st.junkScreened).toEqual(expect.arrayContaining(['j1', 'j2', 'j3']));
    // screened junk is not re-fetched once screened
    expect(client.fetchMetadata.mock.calls.filter(([id]) => id === 'j1')).toHaveLength(1);
  });

  it('FIX-FIRST: re-screening the same junk is not progress (a wedged window still counts toward the stall alarm)', async () => {
    const { client, labels } = movingClient();
    labels.j1 = ['SPAM'];
    seed({ 'a@example.com': { lastHistoryId: '50', junkScreened: ['j1'] } });
    // j1 came back via labelRemoved (e.g. TRASH removed) but is STILL Spam: re-screened, nothing handled, truncated window
    client.getHistory.mockResolvedValue({ ids: ['x9', 'j1'], truncated: true, historyIdById: { x9: '100', j1: '101' }, lastEnumeratedHistoryId: '101', labelRemovedOnly: ['j1'] });
    client.fetchMetadata.mockImplementation(async (id) => { if (id === 'x9') throw new Error('boom'); return meta(id, labels[id]); });
    const handler = vi.fn().mockResolvedValue('processed');
    await poll({ clients: [{ client, label: 'A' }], statePath }, handler);
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8')).accounts['a@example.com'];
    expect(st.stalledRuns).toBeGreaterThanOrEqual(1);
  });

  it('SHOULD: a message restored from Trash that was handled NORMALLY before (evicted from the ring) is NOT handled again', async () => {
    const { client, labels } = movingClient();
    labels.r1 = ['INBOX'];
    seed({ 'a@example.com': { lastHistoryId: '50' } }); // ring evicted r1 long ago; it was never junk-screened
    client.getHistory.mockResolvedValueOnce(histR(['r1'], 100, ['r1']));
    const handler = vi.fn().mockResolvedValue('processed');
    await poll({ clients: [{ client, label: 'A' }], statePath }, handler);
    expect(handler).not.toHaveBeenCalled();
    expect(client.fetchMetadata).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(statePath, 'utf8')).accounts['a@example.com'].lastHistoryId).toBe('9000');
  });

  it('getHistory reports which ids arrived ONLY through a SPAM/TRASH labelRemoved (labelRemovedOnly)', async () => {
    mockHistoryList.mockReset();
    mockHistoryList.mockResolvedValueOnce(page([
      { id: '3001', messagesAdded: [{ message: { id: 'both' } }] },
      { id: '3002', labelsRemoved: [{ message: { id: 'both' }, labelIds: ['SPAM'] }] },
      { id: '3003', labelsRemoved: [{ message: { id: 'only' }, labelIds: ['TRASH'] }] },
    ]));
    const r = await new GmailClient(BASE_CONFIG).getHistory('3000');
    expect(r.labelRemovedOnly).toEqual(['only']);
  });
});

// ── Tier 2 review r2 (1d8f964) ────────────────────────────────────────────────────────────────────────────────────
describe('#3858 r2 — "Not junk" while the cursor is parked on the original messageAdded', () => {
  const withRemoved = (h, removedIds, labelRemovedOnly = []) => ({ ...h, removedIds, labelRemovedOnly });

  it('FIX-FIRST: capped (untruncated, parked) window, then Not junk => handled exactly once', async () => {
    const { client, labels } = movingClient();
    labels.m1 = ['SPAM'];
    labels.f1 = ['INBOX']; labels.f2 = ['INBOX'];
    seed({ 'a@example.com': { lastHistoryId: '50' } });
    const handler = vi.fn().mockResolvedValue('processed');
    // run 1: m1 + 2 others, maxPerRun 1 => capped, cursor parked; m1 screened
    client.getHistory.mockResolvedValueOnce(withRemoved(hist(['m1', 'f1', 'f2'], 100), []));
    await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 1 }, handler);
    expect(handler).not.toHaveBeenCalled();
    // Paul clicks Not junk; the parked window still holds messageAdded(m1) AND now labelRemoved SPAM(m1)
    labels.m1 = ['INBOX'];
    for (let run = 0; run < 3; run += 1) {
      client.getHistory.mockResolvedValueOnce(withRemoved(hist(['m1', 'f1', 'f2'], 100), ['m1']));
      await poll({ clients: [{ client, label: 'A' }], statePath, maxPerRun: 1 }, handler);
    }
    expect(handler.mock.calls.filter(([m]) => m.id === 'm1')).toHaveLength(1);
  });

  it('FIX-FIRST: truncated-parked variant — Not junk is handled exactly once', async () => {
    const { client, labels } = movingClient();
    labels.m1 = ['SPAM'];
    seed({ 'a@example.com': { lastHistoryId: '50' } });
    const handler = vi.fn().mockResolvedValue('processed');
    const w = (removed) => ({ ids: ['m1', 'x9'], truncated: true, historyIdById: { m1: '100', x9: '101' }, lastEnumeratedHistoryId: '101', removedIds: removed, labelRemovedOnly: [] });
    client.fetchMetadata.mockImplementation(async (id) => { if (id === 'x9') throw new Error('boom'); return meta(id, labels[id]); });
    client.getHistory.mockResolvedValueOnce(w([]));
    await poll({ clients: [{ client, label: 'A' }], statePath }, handler);
    labels.m1 = ['INBOX'];
    for (let run = 0; run < 2; run += 1) {
      client.getHistory.mockResolvedValueOnce(w(['m1']));
      await poll({ clients: [{ client, label: 'A' }], statePath }, handler);
    }
    expect(handler.mock.calls.filter(([m]) => m.id === 'm1')).toHaveLength(1);
  });

  it('SHOULD: re-entries handled and never-screened skips are counted in stats (eviction losses visible)', async () => {
    const { client, labels } = movingClient();
    labels.j1 = ['INBOX']; labels.r1 = ['INBOX'];
    seed({ 'a@example.com': { lastHistoryId: '50', junkScreened: ['j1'] } });
    client.getHistory.mockResolvedValueOnce(withRemoved(hist(['j1', 'r1'], 100), ['j1', 'r1'], ['j1', 'r1']));
    const stats = await poll({ clients: [{ client, label: 'A' }], statePath }, vi.fn().mockResolvedValue('processed'));
    expect(stats.junkReentryHandled).toBe(1);
    expect(stats.labelRemovedSkippedNotScreened).toBe(1);
  });

  it('getHistory reports removedIds: every id with a SPAM/TRASH labelRemoved, even if also messageAdded', async () => {
    mockHistoryList.mockReset();
    mockHistoryList.mockResolvedValueOnce(page([
      { id: '3001', messagesAdded: [{ message: { id: 'both' } }] },
      { id: '3002', labelsRemoved: [{ message: { id: 'both' }, labelIds: ['SPAM'] }] },
      { id: '3003', labelsRemoved: [{ message: { id: 'only' }, labelIds: ['TRASH'] }] },
      { id: '3004', labelsRemoved: [{ message: { id: 'unread' }, labelIds: ['UNREAD'] }] },
    ]));
    const r = await new GmailClient(BASE_CONFIG).getHistory('3000');
    expect(r.removedIds.sort()).toEqual(['both', 'only']);
  });
});

describe('#3858 r2 — junk re-entry counters reach producer.run analytics', () => {
  it('producerRunStats + trackProducerRun forward junk_reentry_handled / label_removed_skipped_not_screened', async () => {
    const { producerRunStats, trackProducerRun } = await import('../producer-health.js');
    const telemetry = { track: vi.fn() };
    trackProducerRun(telemetry, producerRunStats('personal', { fetched: 1, processed: 1, errors: 0, messageErrors: 0, accountErrors: 0, quarantined: 0, junkReentryHandled: 2, labelRemovedSkippedNotScreened: 3 }));
    expect(telemetry.track.mock.calls[0][0].props).toMatchObject({ junk_reentry_handled: 2, label_removed_skipped_not_screened: 3 });
  });
});
