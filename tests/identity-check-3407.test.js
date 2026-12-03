/**
 * #3407 (#408 / #110 Tier 2 r1, defence in depth): a WRITABLE GmailClient checks, once and before its first write, the
 * mailbox its token actually authenticates as (users.getProfile). If that mailbox is one of Amy's
 * (FORCED_READ_ONLY_ACCOUNTS), the write is refused: a copied or renamed Amy token, loaded under another account
 * name, can never write. Reads never trigger the check. Fails closed when the profile cannot be read.
 * googleapis is mocked; every value is synthetic.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { calls, profile } = vi.hoisted(() => ({ calls: [], profile: { email: 'paul@collagesoup.com', fail: false } }));

vi.mock('googleapis', () => {
  function OAuth2() { this.setCredentials = () => {}; }
  const gmail = vi.fn().mockImplementation(() => {
    const root = { context: { ok: true } };
    const users = {
      context: { ok: true },
      getProfile() {
        calls.push('getProfile');
        if (profile.fail) return Promise.reject(new Error('network'));
        return Promise.resolve({ data: { emailAddress: profile.email, historyId: '1' } });
      },
      messages: {
        context: { ok: true },
        modify(p) { calls.push('modify'); return Promise.resolve({ data: {} }); },
        get(p) { calls.push('get'); return Promise.resolve({ data: { id: p?.id } }); },
        list() { calls.push('list'); return Promise.resolve({ data: { messages: [] } }); },
      },
    };
    Object.defineProperty(root, 'users', { value: users, writable: false, configurable: false, enumerable: true });
    return root;
  });
  function GoogleApis() { this.auth = { OAuth2 }; this.gmail = gmail; }
  return { google: { auth: { OAuth2 }, gmail }, GoogleApis };
});

import { GmailClient } from '../gmail.js';

const cfg = (account) => ({ account, refreshToken: 'FAKE-refresh', clientId: 'FAKE-id', clientSecret: 'FAKE-secret' });

beforeEach(() => {
  calls.length = 0;
  profile.email = 'paul@collagesoup.com';
  profile.fail = false;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('writable client: the token\'s authenticated mailbox is checked before the first write', () => {
  for (const amy of ['emilee.stone@collagesoup.com', 'Charming.Sam.Studio@gmail.com']) {
    it(`a token that authenticates as ${amy.split('@')[0]} is refused (named as Paul's account)`, async () => {
      profile.email = amy;
      const c = new GmailClient(cfg('paul@collagesoup.com'));
      await expect(c.archive('m1')).rejects.toMatchObject({ code: 'READ_ONLY_ACCOUNT' });
      await expect(c._gmail.users.messages.modify({ userId: 'me', id: 'm1' })).rejects.toMatchObject({ code: 'READ_ONLY_ACCOUNT' });
      expect(calls).not.toContain('modify');
    });
  }
  it('Paul\'s token writes normally; the profile is fetched once per client', async () => {
    const c = new GmailClient(cfg('paul@collagesoup.com'));
    await c.archive('m1');
    await c.archive('m2');
    expect(calls.filter((x) => x === 'getProfile')).toHaveLength(1);
    expect(calls.filter((x) => x === 'modify')).toHaveLength(2);
  });
  it('reads never trigger the check', async () => {
    const c = new GmailClient(cfg('paul@collagesoup.com'));
    await c._gmail.users.messages.list({ userId: 'me' });
    await c._gmail.users.messages.get({ userId: 'me', id: 'm1' });
    expect(calls).toEqual(['list', 'get']);
  });
  it('fails closed: no write when the profile cannot be read', async () => {
    profile.fail = true;
    const c = new GmailClient(cfg('paul@collagesoup.com'));
    await expect(c.archive('m1')).rejects.toThrow();
    expect(calls).not.toContain('modify');
  });
});
