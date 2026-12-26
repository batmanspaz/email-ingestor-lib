/**
 * gmail.js — GmailClient for email ingestors (ESM, OAuth2 refresh-token based)
 *
 * Two ways to construct:
 *   1. GmailClient.fromTokenFile(account, entity) — reads
 *      ~/claude/shared/config/credentials/{account}.json for the refresh token AND, when the
 *      token file carries them, for its own OAuth client_id/client_secret; otherwise falls back
 *      to the shared conductor_paul_client.json.
 *   2. new GmailClient({ account, refreshToken, clientId, clientSecret, entity }) — explicit
 */

import { google, GoogleApis } from 'googleapis';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { randomBytes } from 'crypto';
import {
  guardGmailApi, denyWrite, emitDenial, ReadOnlyScopeError, TokenFileInvalidError, TokenFileMissingError,
  RefreshTokenMissingError, OAuthClientFileError, READONLY_SCOPE, safeScopeList, isForcedReadOnlyAccount,
  InvalidAccountNameError, guardForcedIdentity, isSafeAccountName,
} from './readonly-guard.js';

const CRED_DIR = path.join(os.homedir(), 'claude/shared/config/credentials');
const CLIENT_FILE = path.join(CRED_DIR, 'conductor_paul_client.json');

/**
 * #2502: every forward this library sends is marked as machine-sent, so the forwarding account's
 * SENT copy is screened by poll()'s Sent screen (ingestSent) instead of being re-ingested as Paul's
 * own outbound mail (inbound -> forward -> "sent" loop). `Auto-Submitted: auto-forwarded` is the
 * RFC 3834 signal (the screen honours any value but "no"); the X- header is a distinctive marker
 * poll() also honours on its own. Intake's own forward path stamps the same two headers.
 */
export const INTAKE_FORWARD_HEADER = 'X-Intake-Forwarded';
const FORWARD_MARKER_LINES = ['Auto-Submitted: auto-forwarded', `${INTAKE_FORWARD_HEADER}: 1`];

/**
 * Characters that can end (or, in a lenient parser, be treated as ending) an RFC 5322 header line:
 * CR, LF, NUL, VT, FF, NEL (U+0085), LINE SEPARATOR (U+2028), PARAGRAPH SEPARATOR (U+2029).
 */
const HEADER_BREAK_RE = /[\r\n\0\v\f\u0085\u2028\u2029]+/g;
const HEADER_BREAK_TEST = /[\r\n\0\v\f\u0085\u2028\u2029]/;

/**
 * #2546/#2584: make a value safe to paste into a single header line by collapsing every run of
 * line-breaking characters to one space. Use for free-text headers (Subject, In-Reply-To,
 * References, a forwarded From). One shared helper instead of per-call-site `oneLine` lambdas.
 *
 * @param {unknown} v
 * @returns {string}
 */
export function sanitizeHeaderValue(v) {
  return String(v ?? '').replace(HEADER_BREAK_RE, ' ');
}

/**
 * #2584: recipient headers (To/Cc/Bcc) are REJECTED, not stripped, when they contain a line-breaking
 * char: "a@b\r\nBcc: evil@x" stripped is "a@b Bcc: evil@x", which still names the attacker's address
 * on the recipient line. The error names the field only — never the raw value (no attacker text in logs).
 *
 * @param {string|string[]|undefined|null} v
 * @param {string} field — header name for the error message
 * @returns {string|undefined} comma-joined recipients, or undefined when v is empty
 */
function recipientHeaderValue(v, field) {
  if (v === undefined || v === null || v === '') return undefined;
  const list = Array.isArray(v) ? v : [v];
  for (const item of list) {
    if (HEADER_BREAK_TEST.test(String(item ?? ''))) {
      throw new Error(`${field} header contains a line-break/control character; refusing to build message`);
    }
  }
  return list.join(', ');
}

/**
 * Read a credentials file, converting ANY failure (EACCES, EPERM, EISDIR, ENOENT after a passing
 * existsSync, a non-Error throw...) into the typed error `fail` builds. The raw Node error is
 * never rethrown, never attached as `cause`, and its message / `path` / `errno` / `syscall` are
 * dropped: they carry the credential path (which embeds the unmasked address).
 *
 * @param {string} file
 * @param {(reason:string)=>Error} fail — e.g. r => new TokenFileInvalidError(account, `token file ${r}`)
 * @returns {string}
 */
function readCredentialsFile(file, fail) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    throw fail('is not readable');
  }
}

/**
 * Parse a credentials file WITHOUT ever surfacing the parser's message: a JSON.parse
 * SyntaxError quotes a slice of the malformed input, which can include a bare token or
 * client-secret value (Opus review, real leak). On any failure throw the typed error `fail`
 * builds from a fixed reason — no cause, no parser text, no path.
 *
 * @param {string} text
 * @param {(reason:string)=>Error} fail — e.g. r => new TokenFileInvalidError(account, `token file ${r}`)
 * @returns {object}
 * @throws {TokenFileInvalidError|OAuthClientFileError}
 */
function parseCredentialsJson(text, fail) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw fail('is not valid JSON');
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw fail('is not a JSON object');
  }
  return data;
}

/**
 * Pull an OAuth client pair out of a parsed credentials blob.
 * Handles both the installed-app wrapper ({ installed: { client_id, ... } })
 * and a flat { client_id, client_secret } — the shape google_oauth_multi.py
 * and google-auth's `to_json()` write into an account's own token file.
 *
 * Returns null unless BOTH halves are present: half a client pair can never
 * mint a working refresh, so a partially-populated token must not shadow the
 * shared client file.
 *
 * @param {object|null} creds
 * @returns {{clientId: string, clientSecret: string}|null}
 */
function extractClientPair(creds) {
  if (!creds || typeof creds !== 'object') return null;
  const src = creds.installed || creds.web || creds;
  const clientId = src.client_id;
  const clientSecret = src.client_secret;
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

/**
 * Resolve which OAuth client to refresh an account's token against.
 *
 * A Google refresh token is bound to the OAuth client that MINTED it, so the
 * client is a property of the token — not a global constant. When the token
 * file is self-describing (carries its own client_id + client_secret) those
 * always win; only a token that says nothing about its client falls back to
 * the shared conductor_paul_client.json.
 *
 * Why (real incident, 2026-09-13): this function used to be a hardcoded read of
 * conductor_paul_client.json for EVERY account. Any account re-authorized by a
 * tool that embeds a different OAuth client (shared/scripts/google_oauth_multi.py
 * mints under its own) became permanently un-refreshable — deterministic
 * `unauthorized_client`, unrecoverable by waiting, and it took out live email
 * ingestion for three accounts before anyone noticed.
 *
 * Every failure of the SHARED file is an OAuthClientFileError (OAUTH_CLIENT_FILE_INVALID) —
 * not a per-account TOKEN_FILE_INVALID — and names no path.
 *
 * @param {object} tokenData — parsed contents of the account's token file
 * @param {string} [accountLabel] — optional non-PII label of the account being loaded (errors only)
 * @returns {{clientId: string, clientSecret: string}}
 * @throws {OAuthClientFileError}
 */
function resolveClientCredentials(tokenData, accountLabel) {
  const own = extractClientPair(tokenData);
  if (own) return own;

  const fail = (r) => new OAuthClientFileError(r, accountLabel);
  if (!fs.existsSync(CLIENT_FILE)) throw fail('not found');
  const parsed = parseCredentialsJson(readCredentialsFile(CLIENT_FILE, fail), fail);
  const shared = extractClientPair(parsed);
  if (!shared) throw fail('has no client_id/client_secret pair');
  return shared;
}

/**
 * Layer 3 of the read-only model (see readonly-guard.js): a readOnly client is only
 * built from a token whose granted scopes are EXACTLY [gmail.readonly], so Google
 * itself refuses writes even for code that bypasses the proxy. Fails closed: a missing,
 * malformed or wider `scopes` array throws a typed, per-account ReadOnlyScopeError.
 * Only the `scopes` field is inspected; nothing from the token is ever logged.
 *
 * @param {string} account
 * @param {object} tokenData — parsed token file
 * @param {string} [accountLabel] — optional non-PII label, included in the error
 * @throws {ReadOnlyScopeError}
 */
function assertReadOnlyScopes(account, tokenData, accountLabel) {
  const scopes = tokenData?.scopes;
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every(s => typeof s === 'string')) {
    emitDenial('readonly_scope_rejected', account, 'token scopes missing or malformed');
    throw new ReadOnlyScopeError(account, [], 'token file has no valid `scopes` array (cannot prove gmail.readonly-only)', accountLabel);
  }
  assertExactlyReadonly(account, scopes, 'token file', accountLabel);
}

/**
 * "Exactly gmail.readonly" means ONE entry, and it is gmail.readonly. A Set() would let
 * [ro, ro] through; a wider entry, a different read scope or an empty list all fail.
 * @param {string} account
 * @param {string[]} scopes
 * @param {string} source — 'token file' | 'token refresh response' (fixed text)
 * @throws {ReadOnlyScopeError}
 */
function assertExactlyReadonly(account, scopes, source, accountLabel) {
  const extra = [...new Set(scopes)].filter(s => s !== READONLY_SCOPE);
  if (extra.length > 0) {
    emitDenial('readonly_scope_rejected', account, `${source} scopes wider than gmail.readonly`);
    // The scope strings come from the file / Google, so only a capped, cleaned list is echoed.
    throw new ReadOnlyScopeError(
      account, extra, `${source} grants scopes beyond gmail.readonly: ${safeScopeList(extra).join(', ')}`, accountLabel,
    );
  }
  if (scopes.length !== 1) {
    emitDenial('readonly_scope_rejected', account, `${source} scopes not exactly one entry`);
    throw new ReadOnlyScopeError(
      account, [], `${source} lists scopes ${scopes.length === 0 ? 'as empty' : 'more than once'} (exactly ONE gmail.readonly entry is required)`,
      accountLabel,
    );
  }
}

/**
 * Layer 3b: verify the scope GOOGLE returns on a token refresh (the token response), not just
 * the token file's own claim. A response that is wider than exactly [gmail.readonly] — or that
 * does not state its scope, so it cannot be proven — is refused before the access token is
 * kept, so no Gmail request is ever made with it. Only `scope` is inspected; nothing from the
 * response is ever put in the error.
 *
 * @param {string} account
 * @param {{scope?: unknown}|undefined} tokens — the refresh response body
 * @throws {ReadOnlyScopeError}
 */
function assertRefreshScope(account, tokens, accountLabel) {
  const raw = tokens?.scope;
  if (typeof raw !== 'string') {
    emitDenial('readonly_scope_rejected', account, 'token refresh response did not state its scope');
    throw new ReadOnlyScopeError(account, [], 'token refresh response did not state its scope (cannot prove gmail.readonly-only)', accountLabel);
  }
  assertExactlyReadonly(account, raw.split(/\s+/).filter(Boolean), 'token refresh response', accountLabel);
}

/**
 * OAuth2 client for a readOnly account: identical to the stock one, except every token
 * refresh response has its `scope` verified (assertRefreshScope) before the credentials are
 * kept. `refreshToken`/`refreshAccessToken`/`getAccessToken`/every API request funnel through
 * refreshTokenNoCache, so one override covers them all.
 */
function readOnlyOAuth2Class(Base, account, accountLabel) {
  return class ReadOnlyOAuth2 extends Base {
    async refreshTokenNoCache(refreshToken) {
      const r = await super.refreshTokenNoCache(refreshToken);
      assertRefreshScope(account, r?.tokens, accountLabel);
      return r;
    }
  };
}

/**
 * Retry a Gmail API call with exponential backoff on 429 / 5xx / network errors.
 * Non-retryable errors (401, 403, 404) bubble up immediately.
 */
async function withRetry(fn, label = 'gmail') {
  const MAX_ATTEMPTS = 4;
  let attempt = 0;
  let lastErr;
  while (attempt < MAX_ATTEMPTS) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const code = err.code || err.response?.status;
      const retryable = code === 429 || code === 500 || code === 502 || code === 503 || code === 504
        || /ECONN|ETIMEDOUT|ENOTFOUND|socket hang up/i.test(err.message || '');
      if (!retryable) throw err;
      attempt++;
      if (attempt >= MAX_ATTEMPTS) break;
      const backoffMs = Math.min(30000, 500 * Math.pow(2, attempt)) + Math.floor(Math.random() * 250);
      console.warn(`  [${label}] retryable error ${code || err.message} — attempt ${attempt}/${MAX_ATTEMPTS}, backing off ${backoffMs}ms`);
      await new Promise(r => setTimeout(r, backoffMs));
    }
  }
  throw lastErr;
}

/** Hard cap on ids enumerated per getHistory() call — runaway-cost guard on an
 *  inbox surge. Hitting it is not lossy so long as the caller honours
 *  `truncated`; it just means the window drains over several runs. */
const MAX_HISTORY_IDS_PER_CALL = 500;
// #3858 P2: history types getHistory asks for. labelRemoved carries a message
// leaving Spam/Trash; only removals of these labels re-list a message.
const HISTORY_TYPES = Object.freeze(['messageAdded', 'labelRemoved']);
const REENTRY_LABELS = new Set(['SPAM', 'TRASH']);

export class GmailClient {
  /** OAuth2 client — private on purpose: a readOnly client must not hand out the credential
   *  another googleapis client (or a raw .request(POST)) could use to bypass the proxy. */
  #oauth2;

  /** Optional non-PII label of this account (config label), shown in read-only errors. Private:
   *  the error classes sanitise it. */
  #accountLabel;

  /**
   * @param {object} config
   * @param {string} config.account       — email address
   * @param {string} config.refreshToken  — Gmail OAuth2 refresh token
   * @param {string} config.clientId      — OAuth2 client ID
   * @param {string} config.clientSecret  — OAuth2 client secret
   * @param {string} [config.entity]      — entity name for logging
   * @param {string} [config.accountLabel] — optional NON-PII label (pass the config label, e.g.
   *   acct.label): masked addresses can collide, so read-only errors include it to say WHICH mailbox
   * @param {boolean} [config.readOnly]   — when true, every Gmail state change
   *   (modify/batchModify/trash/send/drafts/labels/settings/…) is refused with a
   *   ReadOnlyAccountError; only get/list/getProfile calls go through. Enforced on
   *   the raw googleapis client (this._gmail), so it also stops callers that
   *   bypass the GmailClient methods. See readonly-guard.js.
   */
  constructor(config) {
    if (!config?.account) throw new Error('GmailClient: account required');
    if (!config?.refreshToken) throw new Error('GmailClient: refreshToken required');
    if (!config?.clientId) throw new Error('GmailClient: clientId required');
    if (!config?.clientSecret) throw new Error('GmailClient: clientSecret required');

    this.account = config.account;
    this.entity = config.entity || 'Unknown';
    this.#accountLabel = config.accountLabel;

    // #3407: Amy's mailboxes are read-only whatever the caller passes (readonly-guard.js FORCED_READ_ONLY_ACCOUNTS).
    const readOnly = config.readOnly === true || isForcedReadOnlyAccount(config.account);
    // A readOnly client gets its OWN GoogleApis instance (own _options, own AuthPlus): the
    // shared `google` singleton is process-global, so `google.options({adapter, params:{...}})`
    // from any other module would otherwise change every request this client makes.
    // NOT isolated: OAuth2Client.prototype (shared class) — patching it is out of scope; only
    // the gmail.readonly-only token stops that. See README.
    const apis = readOnly ? new GoogleApis() : google;
    const OAuth2 = readOnly ? readOnlyOAuth2Class(apis.auth.OAuth2, this.account, this.#accountLabel) : apis.auth.OAuth2;
    this.#oauth2 = new OAuth2(config.clientId, config.clientSecret);
    this.#oauth2.setCredentials({ refresh_token: config.refreshToken });
    // Non-writable + non-configurable: `client.readOnly = false` must not switch the
    // poll()/forward guards off (throws in strict mode, is ignored in sloppy mode).
    Object.defineProperty(this, 'readOnly', { value: readOnly, writable: false, configurable: false, enumerable: true });
    const gmail = apis.gmail({ version: 'v1', auth: this.#oauth2 });
    if (readOnly) {
      // The guarded client cannot be swapped for an unguarded one after construction.
      Object.defineProperty(this, '_gmail', {
        value: guardGmailApi(gmail, this.account, this.#accountLabel), writable: false, configurable: false, enumerable: true,
      });
    } else {
      // #3407: a writable client checks the mailbox its token really opens before its first write (readonly-guard.js).
      this._gmail = guardForcedIdentity(gmail, this.account, this.#accountLabel);
    }
  }

  /**
   * Create a GmailClient from on-disk token + client credential files.
   * Reads ~/claude/shared/config/credentials/{account}.json for refresh_token.
   * The OAuth client is resolved per-token by resolveClientCredentials(): the
   * token file's own client_id/client_secret when it has them, otherwise the
   * shared conductor_paul_client.json.
   *
   * @param {string} account — email address (e.g. paulallensteinberg@gmail.com)
   * @param {string} [entity] — entity name for logging
   * @param {object} [opts]
   * @param {string} [opts.accountLabel] — optional NON-PII label (acct.label) included in every
   *   error and set as err.accountLabel, so a fatal log says WHICH mailbox when addresses mask alike
   * @param {boolean} [opts.readOnly=false] — refuse every Gmail write for this account.
   *   NOTE: called WITHOUT `{ readOnly: true }` this builds a WRITABLE client (other callers
   *   depend on it); a protected mailbox must always pass the option. Exception (#3407): the
   *   FORCED_READ_ONLY_ACCOUNTS (Amy's mailboxes) are read-only whatever is passed.
   * @returns {GmailClient}
   */
  static fromTokenFile(account, entity, opts = {}) {
    // Load account token file FIRST — it may be self-describing about which
    // OAuth client minted it, which decides where the client creds come from.
    // Errors never name this path: it embeds the unmasked address. Each failure has its own code
    // (TOKEN_FILE_MISSING / TOKEN_FILE_INVALID / REFRESH_TOKEN_MISSING; see readonly-guard.js).
    // #3407 (Tier 2 r1/r2): the account becomes part of a credentials path. A non-string, a non-ASCII spelling (e.g.
    // U+017F, which opens the same file on case-insensitive APFS) or one with a path separator or '..' could open
    // another account's token without the read-only forcing below: refused before any file is touched.
    if (!isSafeAccountName(account)) throw new InvalidAccountNameError();
    const tokenFile = path.join(CRED_DIR, `${account}.json`);
    const accountLabel = opts?.accountLabel;
    if (!fs.existsSync(tokenFile)) throw new TokenFileMissingError(account, accountLabel);
    // Any read failure (EACCES, EPERM, EISDIR, ENOENT after existsSync) is contained: the raw Node
    // error would carry the credential path.
    const fail = (r) => new TokenFileInvalidError(account, `token file ${r}`, accountLabel);
    const tokenData = parseCredentialsJson(readCredentialsFile(tokenFile, fail), fail);
    const refreshToken = tokenData.refresh_token;

    if (!refreshToken) throw new RefreshTokenMissingError(account, accountLabel);

    // #3407: forced for Amy's mailboxes, so their token must be exactly gmail.readonly whatever the caller passes.
    // Forced from the argument AND from the file the token really comes from: the realpath (native: the on-disk name
    // and case) of the token file, so a symlink or a differently-cased name pointing at her token is forced too.
    // isForcedReadOnlyAccount compares case-insensitively (NFKC + case fold).
    let realTokenFile = tokenFile;
    try { realTokenFile = (fs.realpathSync.native || fs.realpathSync)(tokenFile); } catch { /* unresolvable: the path as given */ }
    const readOnly = opts?.readOnly === true || isForcedReadOnlyAccount(account)
      || isForcedReadOnlyAccount(path.basename(realTokenFile).replace(/\.json$/i, ''));
    if (readOnly) assertReadOnlyScopes(account, tokenData, accountLabel);

    const { clientId, clientSecret } = resolveClientCredentials(tokenData, accountLabel);

    return new GmailClient({
      account, refreshToken, clientId, clientSecret, entity, readOnly, accountLabel,
    });
  }

  /** Extract a header value from a Gmail message */
  static getHeader(message, name) {
    const h = message.payload?.headers?.find(
      h => h.name.toLowerCase() === name.toLowerCase()
    );
    return h?.value || '';
  }

  /** Get current historyId without fetching messages */
  async getCurrentHistoryId() {
    const res = await withRetry(() => this._gmail.users.getProfile({ userId: 'me' }), `${this.account}:getProfile`);
    return res.data.historyId;
  }

  /**
   * Get message IDs added since startHistoryId.
   * Returns null if history expired (caller should reset).
   *
   * @returns {Promise<null|{ids:string[], truncated:boolean,
   *   historyIdById:Record<string,string>, lastEnumeratedHistoryId:string|null,
   *   labelRemovedOnly:string[], removedIds:string[]}>}  (#3858: ids listed only via / with a SPAM/TRASH labelRemoved)
   *
   * `truncated` is the contract that matters. Before 2026-08-23 this returned a
   * bare array, so a caller could not tell 500-of-500 from 500-of-5000 — poll()
   * read a fully-drained window as "caught up" and advanced its cursor past
   * messages that had never been listed. 44 real losses on personal. A caller
   * cannot be written correctly against a value that cannot express the failure.
   */
  async getHistory(startHistoryId) {
    const ids = [];
    const historyIdById = {};
    let lastEnumeratedHistoryId = null;
    let truncated = false;
    let unattributableRecord = false;
    let pageToken = null;
    // #3858 r1: ids listed ONLY because SPAM/TRASH was removed (no messageAdded in this window). poll() re-enters one
    // only when it had screened that id as junk; anything else (mail handled normally, then trashed + restored) is not
    // handled a second time.
    const addedIds = new Set();
    const removedIds = new Set();

    try {
      do {
        // No labelId filter (2026-08-04): history.list's labelId reflects
        // CURRENT labels, so triage-archived mail silently vanished from the
        // window before ever being enveloped. poll.js screens SENT/DRAFT/
        // SPAM/TRASH per message instead.
        // labelRemoved (#3858 P2): a message LEAVING Spam or Trash ("Not junk",
        // a restore) is a labelRemoved record, never a messageAdded one, so it
        // was invisible here. Only SPAM/TRASH removals contribute an id.
        const res = await withRetry(() => this._gmail.users.history.list({
          userId: 'me',
          startHistoryId,
          historyTypes: HISTORY_TYPES,
          maxResults: 500,
          pageToken: pageToken || undefined,
        }), `${this.account}:history.list`);
        for (const record of res.data.history || []) {
          // record.id is the record's historyId. It was previously discarded,
          // which is precisely why the caller could not build a safe cursor.
          //
          // A record with NO id cannot be attributed, and emitting its messages
          // anyway would hand the caller ids it can never place: poll() would
          // refuse to advance, on this run and every run after, and quarantine
          // could not rescue it because those messages are not failing — just
          // unplaceable. So end the window here instead. Everything before this
          // record is still enumerated and drainable, and the caller sees
          // ordinary truncation, which it already knows how to make progress
          // through, rather than a silent permanent wedge.
          if (!record.id) {
            truncated = true;
            unattributableRecord = true;
            break;
          }
          lastEnumeratedHistoryId = String(record.id);
          // One id can appear in several records of a window (added to Spam,
          // then "Not junk"): listed once, attributed to its LATEST record so
          // the watermark cannot step past a record that still holds it.
          const take = (id) => {
            if (!id) return;
            if (!(id in historyIdById)) ids.push(id);
            historyIdById[id] = String(record.id);
          };
          for (const item of record.messagesAdded || []) { take(item.message?.id); if (item.message?.id) addedIds.add(item.message.id); }
          for (const item of record.labelsRemoved || []) {
            if ((item.labelIds || []).some((l) => REENTRY_LABELS.has(l))) { take(item.message?.id); if (item.message?.id) removedIds.add(item.message.id); }
          }
        }
        if (unattributableRecord) {
          console.warn(
            `[gmail] history.list returned a record with no id for ${this.account} —` +
            ` window ended early at ${lastEnumeratedHistoryId ?? 'the start'} to keep every` +
            ` returned id attributable to a record.`,
          );
          break;
        }
        pageToken = res.data.nextPageToken || null;
        // Hard cap: runaway-cost guard on an inbox surge. "Truncated" means we
        // stopped early AND more was waiting — 500-of-500 with no next page is a
        // COMPLETE window. Conflating the two is what hid the 2026-08-23 loss;
        // the full account of it lives in poll.js's nextCursor().
        if (ids.length >= MAX_HISTORY_IDS_PER_CALL && pageToken) {
          truncated = true;
          console.warn(
            `[gmail] history.list hit ${MAX_HISTORY_IDS_PER_CALL}-message cap for ${this.account}` +
            ` — window TRUNCATED; caller must not advance its cursor past the last handled message`,
          );
          break;
        }
      } while (pageToken);
    } catch (err) {
      if (err.code === 404 || err.message?.includes('404')) {
        return null;
      }
      throw err;
    }

    const labelRemovedOnly = [...removedIds].filter((id) => !addedIds.has(id));
    // #3858 r2: removedIds = EVERY id with a SPAM/TRASH labelRemoved in this window, even when the window also holds
    // its messageAdded (a parked cursor re-lists the original add, so labelRemovedOnly alone would hide "Not junk").
    return { ids, truncated, historyIdById, lastEnumeratedHistoryId, labelRemovedOnly, removedIds: [...removedIds] };
  }

  /** Fetch a single full message by ID */
  async fetchMessage(id) {
    const res = await withRetry(() => this._gmail.users.messages.get({
      userId: 'me',
      id,
      format: 'full',
    }), `${this.account}:messages.get(full)`);
    return res.data;
  }

  /**
   * Fetch message metadata only (lighter).
   * @param {string} id
   * @param {{extraHeaders?: string[]}} [opts] — headers wanted beyond the default five (poll() asks
   *   for Cc / Auto-Submitted / List-* / Precedence only on accounts with `ingestSent`, #2421).
   *   Omitted = the exact request this method always made.
   */
  async fetchMetadata(id, opts = {}) {
    const metadataHeaders = ['Subject', 'From', 'Date', 'To', 'Message-ID'];
    for (const h of opts?.extraHeaders || []) if (!metadataHeaders.includes(h)) metadataHeaders.push(h);
    const res = await withRetry(() => this._gmail.users.messages.get({
      userId: 'me',
      id,
      format: 'metadata',
      metadataHeaders,
    }), `${this.account}:messages.get(metadata)`);
    return res.data;
  }

  /** Fetch attachment bytes as Buffer */
  async fetchAttachment(messageId, attachmentId) {
    const res = await this._gmail.users.messages.attachments.get({
      userId: 'me',
      messageId,
      id: attachmentId,
    });
    const b64 = res.data.data.replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(b64, 'base64');
  }

  /** Mark a message as read */
  async markRead(id) {
    await this._gmail.users.messages.modify({
      userId: 'me',
      id,
      requestBody: { removeLabelIds: ['UNREAD'] },
    });
    return { ok: true, id };
  }

  /** Add labels to a message */
  async addLabels(id, labelIds) {
    await this._gmail.users.messages.modify({
      userId: 'me',
      id,
      requestBody: { addLabelIds: labelIds },
    });
    return { ok: true, id };
  }

  /** Remove labels from a message */
  async removeLabels(id, labelIds) {
    await this._gmail.users.messages.modify({
      userId: 'me',
      id,
      requestBody: { removeLabelIds: labelIds },
    });
    return { ok: true, id };
  }

  /** Archive a message (remove INBOX label) */
  async archive(id) {
    return this.removeLabels(id, ['INBOX']);
  }

  /** Label and archive a message */
  async labelAndArchive(id, labelIds) {
    await this._gmail.users.messages.modify({
      userId: 'me',
      id,
      requestBody: { addLabelIds: labelIds, removeLabelIds: ['INBOX', 'UNREAD'] },
    });
    return { ok: true, id };
  }

  /** List all labels */
  async listLabels() {
    const res = await this._gmail.users.labels.list({ userId: 'me' });
    return res.data.labels || [];
  }

  /** Find a label by name, return its ID */
  async findLabelId(name) {
    const labels = await this.listLabels();
    const label = labels.find(l => l.name === name);
    return label?.id || null;
  }

  /** Forward a message to another address */
  async forwardEmail(messageId, toAddress) {
    // Fail before the reads below — a read-only account can never send.
    if (this.readOnly) denyWrite(this.account, 'users.messages.send (forwardEmail)', this.#accountLabel);
    const original = await this.fetchMessage(messageId);
    // CR/LF in an attacker-controlled Subject/From (or a bad target) could end the header block early,
    // pushing the forward markers into the body, or inject headers (Bcc). Strip them (#2546, #2584).
    // toAddress is configured routing (not message content), so it keeps the #2546 strip behaviour.
    const subject = sanitizeHeaderValue(GmailClient.getHeader(original, 'Subject'));
    const from = sanitizeHeaderValue(GmailClient.getHeader(original, 'From'));
    const to = sanitizeHeaderValue(toAddress).trim();

    const boundary = `boundary_${randomBytes(16).toString('hex')}`;
    const rawOriginal = await this._gmail.users.messages.get({
      userId: 'me',
      id: messageId,
      format: 'raw',
    });

    const emailLines = [
      // Markers FIRST: no later header value can displace them (#2546).
      ...FORWARD_MARKER_LINES,
      `From: ${this.account}`,
      `To: ${to}`,
      `Subject: Fwd: ${subject}`,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      `---------- Forwarded message ----------`,
      `From: ${from}`,
      `Subject: ${subject}`,
      '',
      original.snippet || '',
      '',
      `--${boundary}`,
      'Content-Type: message/rfc822',
      'Content-Disposition: attachment; filename="forwarded.eml"',
      '',
      Buffer.from(rawOriginal.data.raw, 'base64').toString('utf-8'),
      `--${boundary}--`,
    ];

    const raw = Buffer.from(emailLines.join('\r\n'))
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    const res = await this._gmail.users.messages.send({
      userId: 'me',
      requestBody: { raw },
    });

    // Report the address actually used, not the raw (possibly CR/LF-carrying) input (#2584).
    return { ok: true, id: res.data.id, forwarded_to: to };
  }

  /**
   * Create a Gmail draft, optionally as a reply to an existing message.
   *
   * @param {object} opts
   * @param {string|string[]} opts.to          — recipient(s)
   * @param {string}          opts.subject     — subject line
   * @param {string}          opts.body        — plain-text body
   * @param {string}          [opts.cc]        — cc address(es)
   * @param {string}          [opts.threadId]  — Gmail thread ID (to thread the draft)
   * @param {string}          [opts.inReplyTo] — Message-ID header of the email being replied to
   * @param {string}          [opts.references] — References header chain
   * @returns {{ ok: boolean, draftId: string, threadId: string }}
   * @throws {Error} when to/cc contain a line-break/control character (header injection, #2584)
   */
  async createDraft({ to, subject, body, cc, threadId, inReplyTo, references }) {
    // Validate every header value BEFORE any API call (#2584).
    const toStr = recipientHeaderValue(to, 'To') ?? '';
    const ccStr = recipientHeaderValue(cc, 'Cc');
    const lines = [
      `From: ${this.account}`,
      `To: ${toStr}`,
      ccStr ? `Cc: ${ccStr}` : null,
      `Subject: ${sanitizeHeaderValue(subject)}`,
      inReplyTo ? `In-Reply-To: ${sanitizeHeaderValue(inReplyTo)}` : null,
      references ? `References: ${sanitizeHeaderValue(references)}` : null,
      'Content-Type: text/plain; charset="UTF-8"',
      'MIME-Version: 1.0',
      '',
      body,
    ].filter((l) => l !== null); // keep the '' header/body separator (#2584)

    const raw = Buffer.from(lines.join('\r\n'))
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    const requestBody = { message: { raw } };
    if (threadId) requestBody.message.threadId = threadId;

    const res = await withRetry(() => this._gmail.users.drafts.create({
      userId: 'me',
      requestBody,
    }), `${this.account}:drafts.create`);

    return {
      ok: true,
      draftId: res.data.id,
      threadId: res.data.message?.threadId || threadId,
    };
  }

  /** Move a message to trash */
  async trash(id) {
    await this._gmail.users.messages.trash({ userId: 'me', id });
    return { ok: true, id };
  }

  /**
   * List recent messages from a specific label (not history-based).
   * Written for sent mail scanning back when the history API filtered to INBOX. It has had NO
   * caller since 1681b77 (2026-08-04); Sent ingestion now goes through poll()'s per-account
   * `ingestSent` option on the shared history cursor (#2421). Kept: exported API surface.
   *
   * @param {string} labelId — Gmail label ID (e.g. 'SENT')
   * @param {number} maxResults
   * @returns {Promise<string[]>} — array of message IDs
   */
  async listMessagesByLabel(labelId, maxResults = 25) {
    const res = await withRetry(
      () => this._gmail.users.messages.list({
        userId: 'me',
        labelIds: [labelId],
        maxResults,
      }),
      `${this.account}:messages.list:${labelId}`
    );
    return (res.data.messages || []).map(m => m.id);
  }

  /** List recent inbox messages (up to limit) */
  async listInbox(limit = 30) {
    const res = await this._gmail.users.messages.list({
      userId: 'me',
      labelIds: ['INBOX'],
      maxResults: Math.min(limit, 100),
    });
    const messages = [];
    for (const msg of (res.data.messages || []).slice(0, limit)) {
      const detail = await this.fetchMetadata(msg.id);
      const headers = detail.payload?.headers || [];
      messages.push({
        id: msg.id,
        threadId: detail.threadId,
        subject: headers.find(h => h.name === 'Subject')?.value || '(no subject)',
        from: headers.find(h => h.name === 'From')?.value || '(unknown)',
        date: headers.find(h => h.name === 'Date')?.value || '',
        snippet: detail.snippet || '',
        labels: detail.labelIds || [],
        isUnread: (detail.labelIds || []).includes('UNREAD'),
      });
    }
    return messages;
  }

  /** Get unread messages (up to limit) */
  async getUnread(limit = 20) {
    const res = await this._gmail.users.messages.list({
      userId: 'me',
      q: 'is:unread',
      maxResults: Math.min(limit, 100),
    });

    const messages = [];
    for (const msg of (res.data.messages || []).slice(0, limit)) {
      const detail = await this.fetchMetadata(msg.id);
      const headers = detail.payload?.headers || [];
      messages.push({
        id: msg.id,
        subject: headers.find(h => h.name === 'Subject')?.value || '(no subject)',
        from: headers.find(h => h.name === 'From')?.value || '(unknown)',
        date: headers.find(h => h.name === 'Date')?.value || '',
        snippet: detail.snippet || '',
        labels: detail.labelIds || [],
      });
    }
    return messages;
  }

  /** Get email summary: unread count + recent messages */
  async getEmailSummary() {
    try {
      const unreadRes = await this._gmail.users.messages.list({
        userId: 'me',
        q: 'is:unread',
        maxResults: 1,
      });
      const unreadCount = unreadRes.data.resultSizeEstimate || 0;

      const recentRes = await this._gmail.users.messages.list({
        userId: 'me',
        maxResults: 10,
      });

      const recent = [];
      for (const msg of recentRes.data.messages || []) {
        const detail = await this.fetchMetadata(msg.id);
        const headers = detail.payload?.headers || [];
        recent.push({
          id: msg.id,
          subject: headers.find(h => h.name === 'Subject')?.value || '(no subject)',
          from: headers.find(h => h.name === 'From')?.value || '(unknown)',
          date: headers.find(h => h.name === 'Date')?.value || '',
          snippet: detail.snippet || '',
          labels: detail.labelIds || [],
        });
      }

      return { account: this.account, entity: this.entity, status: 'ok', unread: unreadCount, recent };
    } catch (e) {
      return { account: this.account, entity: this.entity, status: 'error', message: e.message };
    }
  }

  /**
   * Send an email. NOT marked as automated (no Auto-Submitted / X-Intake-Forwarded): the copy lands in
   * SENT looking like Paul's own mail. Callers on accounts with `ingestSent` on must therefore send only
   * to the account itself (self-only is screened) or add the forward marker themselves (#2546).
   * @throws {Error} when to/cc/bcc contain a line-break/control character (header injection, #2584)
   */
  async sendEmail({ to, subject, body, cc, bcc }) {
    // Same header-injection hardening as createDraft (#2584): reject line breaks in recipients,
    // collapse them in Subject — before any API call.
    const toStr = recipientHeaderValue(to, 'To') ?? '';
    const ccStr = recipientHeaderValue(cc, 'Cc');
    const bccStr = recipientHeaderValue(bcc, 'Bcc');
    const lines = [
      `From: ${this.account}`,
      `To: ${toStr}`,
      ccStr ? `Cc: ${ccStr}` : null,
      bccStr ? `Bcc: ${bccStr}` : null,
      `Subject: ${sanitizeHeaderValue(subject)}`,
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      body,
    ].filter((l) => l !== null); // keep the '' header/body separator (#2584)

    const raw = Buffer.from(lines.join('\r\n'))
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    const res = await this._gmail.users.messages.send({
      userId: 'me',
      requestBody: { raw },
    });
    return { ok: true, id: res.data.id };
  }
}
