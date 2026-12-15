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
    client.getHistory.mockResolvedValueOnce(hist(['m1'], 200));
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
