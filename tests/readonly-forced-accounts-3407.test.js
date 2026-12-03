/**
 * tasks.db #3407 P1 (Paul 2026-11-27: "yes"): Amy's mailboxes are read-only in the LIBRARY, whatever the caller passes.
 *
 * readOnly used to be opt-in per caller: a producer that forgot `readOnly: true` for one of Amy's mailboxes would get
 * a writable client (mark-read, label, archive, forward, draft, send, trash). The two addresses are now hard-coded in
 * readonly-guard.js, and GmailClient (constructor AND fromTokenFile) forces readOnly for every spelling of them:
 * the proxy guard plus the exact-gmail.readonly scope check. Every other account is unchanged.
 * googleapis + fs are mocked; every value is synthetic. No credential file is read.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { apiCalls, mockExistsSync, mockReadFileSync } = vi.hoisted(() => ({
  apiCalls: [], mockExistsSync: vi.fn(), mockReadFileSync: vi.fn(),
}));

vi.mock('googleapis', () => {
  function OAuth2() { this.setCredentials = () => {}; this.on = () => {}; }
  const modify = () => { apiCalls.push('users.messages.modify'); return Promise.resolve({}); };
  const gmail = vi.fn().mockImplementation(() => {
    const root = { context: { ok: true } };
    const users = { messages: { modify, list: () => { apiCalls.push('users.messages.list'); return Promise.resolve({ data: {} }); } } };
    Object.defineProperty(root, 'users', { value: users, writable: false, configurable: false, enumerable: true });
    return root;
  });
  function GoogleApis() { this.auth = { OAuth2 }; this.gmail = gmail; }
  return { google: { auth: { OAuth2 }, gmail }, GoogleApis };
});
vi.mock('fs', () => {
  const api = { existsSync: mockExistsSync, readFileSync: mockReadFileSync, appendFileSync: () => {}, mkdirSync: () => {} };
  return { default: api, ...api };
});

import { GmailClient } from '../gmail.js';
import { FORCED_READ_ONLY_ACCOUNTS, isForcedReadOnlyAccount, ReadOnlyScopeError } from '../readonly-guard.js';

const EMILEE = 'emilee.stone@collagesoup.com';
const CHARMING = 'charmingsamstudio@gmail.com';
const SPELLINGS = [
  EMILEE, ' Emilee.Stone@CollageSoup.com ', 'Collage Soup <emilee.stone@collagesoup.com>', 'emilee.stone+x@collagesoup.com',
  CHARMING, 'CharmingSamStudio@Gmail.com', 'charming.sam.studio@gmail.com', 'charmingsamstudio+shop@googlemail.com',
];
const OTHERS = ['paulallensteinberg@gmail.com', 'paul@collagesoup.com', 'collagesoup@gmail.com', 'pas@perfectcity.com', '', null, undefined];
const READONLY = 'https://www.googleapis.com/auth/gmail.readonly';
const MODIFY = 'https://www.googleapis.com/auth/gmail.modify';
const cfg = (account, extra = {}) => ({ account, refreshToken: 'FAKE-refresh', clientId: 'FAKE-id', clientSecret: 'FAKE-secret', ...extra });
const token = (scopes) => JSON.stringify({ refresh_token: 'FAKE', client_id: 'FAKE-id', client_secret: 'FAKE-secret', scopes });

beforeEach(() => {
  apiCalls.length = 0;
  mockExistsSync.mockReset().mockReturnValue(true);
  mockReadFileSync.mockReset().mockImplementation(() => token([READONLY]));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('the hard-coded list', () => {
  it('is exactly Amy\'s two addresses, frozen', () => {
    expect(Object.isFrozen(FORCED_READ_ONLY_ACCOUNTS)).toBe(true);
    expect([...FORCED_READ_ONLY_ACCOUNTS].sort()).toEqual([CHARMING, EMILEE]);
  });
  it('isForcedReadOnlyAccount knows every spelling, and no other mailbox (collagesoup@gmail.com is not Amy\'s)', () => {
    for (const a of SPELLINGS) expect(isForcedReadOnlyAccount(a), a).toBe(true);
    for (const a of OTHERS) expect(isForcedReadOnlyAccount(a), String(a)).toBe(false);
  });
});

describe('GmailClient constructor forces readOnly for her accounts', () => {
  for (const account of [EMILEE, CHARMING, 'Charming.Sam.Studio@googlemail.com']) {
    it(`${account.split('@')[0]}: readOnly with no option, and with readOnly:false; a write never reaches the API`, async () => {
      for (const extra of [{}, { readOnly: false }]) {
        const c = new GmailClient(cfg(account, extra));
        expect(c.readOnly).toBe(true);
        await expect(c.archive('m1')).rejects.toMatchObject({ code: 'READ_ONLY_ACCOUNT' });
      }
      expect(apiCalls).toEqual([]);
    });
  }
  it('control: any other account keeps the caller\'s choice (writable by default)', async () => {
    const c = new GmailClient(cfg('paul@collagesoup.com'));
    expect(c.readOnly).toBe(false);
    await c.archive('m1');
    expect(apiCalls).toEqual(['users.messages.modify']);
  });
});

describe('fromTokenFile forces readOnly AND the exact-gmail.readonly scope check for her accounts', () => {
  it('a gmail.readonly token builds a readOnly client with no option passed', async () => {
    const c = GmailClient.fromTokenFile(CHARMING, 'collagesoup');
    expect(c.readOnly).toBe(true);
    await expect(c.archive('m1')).rejects.toMatchObject({ code: 'READ_ONLY_ACCOUNT' });
    expect(apiCalls).toEqual([]);
  });
  it('a wider token is refused even when the caller passes readOnly:false', () => {
    mockReadFileSync.mockImplementation(() => token([MODIFY]));
    for (const opts of [undefined, {}, { readOnly: false }]) {
      expect(() => GmailClient.fromTokenFile(EMILEE, 'collagesoup', opts)).toThrow(ReadOnlyScopeError);
    }
  });
  it('control: another account with a modify token still builds a writable client', () => {
    mockReadFileSync.mockImplementation(() => token([MODIFY]));
    expect(GmailClient.fromTokenFile('paul@collagesoup.com', 'collagesoup').readOnly).toBe(false);
  });
});
