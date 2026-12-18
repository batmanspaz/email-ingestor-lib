/**
 * poll.js — Incremental Gmail poll loop using history API
 *
 * Reads history since lastHistoryId, dedupes by message-id, calls handler for each.
 * Designed to be called by entity ingestors on a cron/interval basis.
 */

import fs from 'fs';
import path from 'path';
import { GmailClient, INTAKE_FORWARD_HEADER } from './gmail.js';

// ── Sent mail (#2421) ────────────────────────────────────────────────────────────────────────────
// Headers poll() needs to recognise automated / self-only sent mail. Requested ONLY for accounts
// with `ingestSent: true` or `'shadow'`; every other account's metadata call is byte-identical to before.
const SENT_SCREEN_HEADERS = ['Cc', 'Bcc', 'Auto-Submitted', 'List-Id', 'List-Unsubscribe', 'Precedence', INTAKE_FORWARD_HEADER];
// An account with ingestSent on that has ingested no sent mail for this long is reported (warn):
// "enabled yet silent" is exactly how 2026-08-05 -> 2026-10 went unnoticed.
const SENT_SILENT_MS = 30 * 24 * 3600 * 1000;
const ADDR_RE = /[^\s<>,;:"'()]+@[^\s<>,;:"'()]+/g;

function addressesIn(value) {
  return (String(value || '').match(ADDR_RE) || []).map(a => a.toLowerCase());
}

/**
 * Mail a machine sent: RFC 3834 Auto-Submitted (anything but "no"), a mailing-list header, a
 * bulk/list/junk/auto_reply Precedence, or Intake's own forward marker (#2502 — forwardEmail stamps
 * it, honoured even if Auto-Submitted was lost in transit). Never a commitment Paul made.
 */
function isAutomatedMessage(meta) {
  if (GmailClient.getHeader(meta, INTAKE_FORWARD_HEADER).trim()) return true;
  const auto = GmailClient.getHeader(meta, 'Auto-Submitted').trim().toLowerCase();
  if (auto && auto !== 'no') return true;
  if (GmailClient.getHeader(meta, 'List-Id').trim() || GmailClient.getHeader(meta, 'List-Unsubscribe').trim()) return true;
  return /^(bulk|list|junk|auto_reply)$/i.test(GmailClient.getHeader(meta, 'Precedence').trim());
}

/** From self, and every To/Cc recipient is self (Bcc included). An empty recipient list is NOT self-only. */
function isSelfOnly(meta, selfSet) {
  const from = addressesIn(GmailClient.getHeader(meta, 'From'));
  // Bcc IS present on the sender's own SENT copy; "To: me, Bcc: everyone" is real outgoing mail, not a note to self.
  const rcpt = [...addressesIn(GmailClient.getHeader(meta, 'To')), ...addressesIn(GmailClient.getHeader(meta, 'Cc')), ...addressesIn(GmailClient.getHeader(meta, 'Bcc'))];
  return from.length > 0 && from.every(a => selfSet.has(a)) && rcpt.length > 0 && rcpt.every(a => selfSet.has(a));
}

/**
 * Run one poll cycle for a set of accounts.
 *
 * @param {object} config
 * @param {Array<{client: GmailClient, label: string}>} config.clients — Gmail clients to poll
 * @param {string} config.statePath — path to state.json (per-entity)
 * @param {number} [config.maxPerRun=50] — cap messages per cycle
 * @param {boolean} [config.dryRun=false] — if true, don't update state or call handler;
 *   each new message is logged as "[DRY] would process" instead
 * @param {boolean} [config.invokeHandlerInDryRun=false] — opt-in: call the handler even in
 *   dry-run, passing { dryRun: true } as its third argument. Only set this if the handler
 *   gates ALL of its side effects (forwards, file/DB/queue writes) on that flag.
 * @param {boolean} [config.archiveAfterProcess=false] — remove INBOX label for every
 *   processed message after the per-account loop. Keeps entity inboxes thin.
 *   Forwarded messages are also archived (already handled at destination).
 *   Has no effect in dryRun mode.
 *
 * Per client entry (alongside `client`, `label`, `noArchive`), all OFF unless set to boolean true:
 *   ingestSent      — hand SENT mail to the handler instead of screening it (#2421). Same history
 *                     cursor, same processed ring, same 3-strike quarantine; DRAFT/SPAM/TRASH stay
 *                     screened. Automated sent mail (incl. Intake's own marked forwards, #2502) is skipped
 *                     (counted `sentSkippedAuto`), and so is
 *                     self-only mail (From and every To/Cc are this account; counted `sentSkippedSelf`)
 *                     so Intake's own digests to Paul can never feed back into Intake. Absent/false =
 *                     the pre-#2421 behaviour, unchanged.
 *                     The exact string 'shadow' instead of true = SHADOW: every SENT message is still
 *                     screened exactly as with the option off (ringed, never handled, never archived)
 *                     but is first classified with the same screens and counted (`sentShadowWouldIngest`
 *                     / `sentShadowWouldSkip`). Shadow writes no sent state and is never "silent".
 *   ingestSelfSent  — with ingestSent: let non-automated self-only mail (a note to self) through.
 *   sentSelfAddresses — extra addresses that count as "self" (send-as aliases). The account always does.
 * @param {function} handler — async (message, client, { dryRun }) => void, called for each new message
 * @returns {Promise<{fetched:number, processed:number, errors:number, messageErrors:number,
 *   accountErrors:number, forwarded:number, archived:number, truncated:number,
 *   quarantined:number, historyExpired:number, maxStalledRuns:number, sentIngested:number,
 *   sentSkippedAuto:number, sentSkippedSelf:number, sentSilentAccounts:number}>}
 *   `errors` is messageErrors + accountErrors. The two are reported separately because they are
 *   DIFFERENT UNITS and a health status cannot be derived correctly from their sum (tasks.db
 *   #1056): a message that failed to process is one item of many, a whole account that threw is
 *   an entity whose mail has stopped arriving. Summed, the second hides inside the first on any
 *   busy run.
 *
 *   `accountErrors` counts ONLY a failure that happens before this account's `getHistory()` call
 *   resolved successfully — i.e. it genuinely died before listing anything (auth, quota, a
 *   network error on getHistory itself). A failure that happens AFTER a successful listing — e.g.
 *   the post-processing cursor read/writeState() below, or a batch-archive call — is counted as a
 *   messageError instead: that account's mail is still arriving (or there genuinely was none this
 *   run), so it must not trip a full 'down' (tasks.db #1056 defect 2, reproduced via execution: 2
 *   accounts, 7 messages all fetched and processed, one transient error on the post-processing
 *   cursor write reported the whole producer as fully dead with zero mail actually lost).
 *
 *   This is tracked with an explicit `listed` flag set the moment `getHistory()` resolves, NOT
 *   inferred from whether `stats.fetched` moved (tasks.db #1056 round 2, H-2, reproduced twice
 *   independently by Fable and Opus): a `fetched`-delta comparison misclassifies the two
 *   zero-new-mail exit paths below (nothing in the window at all; everything already ringed) as
 *   accountErrors, because a quiet, successful listing contributes 0 to `fetched` by design. Both
 *   paths still call `nextCursor()` / `writeState()` after `getHistory()` succeeded, and a
 *   transient failure there was being counted as the whole account dying, on the exact incident
 *   class this fix exists for.
 */
export async function poll(config, handler) {
  const { clients, statePath, maxPerRun = 50, dryRun = false, invokeHandlerInDryRun = false, archiveAfterProcess = false } = config;
  const stats = {
    fetched: 0, processed: 0, errors: 0, forwarded: 0, archived: 0,
    // Two units, counted apart (tasks.db #1056). `errors` stays their sum so every existing
    // caller keeps its meaning; computeProducerStatus() reads the split when it is present.
    messageErrors: 0,    // a fetched message the handler could not process, OR a post-listing
                          // account failure (this account had already contributed to `fetched`)
    accountErrors: 0,    // a whole account that threw before listing anything this run (auth,
                          // quota, API) — contributed 0 to `fetched`
    truncated: 0,        // history windows getHistory had to cut short
    quarantined: 0,      // messages retired after repeated deterministic failure
    historyExpired: 0,   // KNOWN-LOSS events: Gmail's ~7d history aged out
    maxStalledRuns: 0,   // worst consecutive runs an account's cursor sat still
    // #2421 — always present, 0 when no account has ingestSent (an absent count is not a zero).
    sentIngested: 0,       // SENT messages handed to the handler and processed
    sentSkippedAuto: 0,    // SENT messages skipped as automated (Auto-Submitted / List-* / Precedence / X-Intake-Forwarded)
    sentSkippedSelf: 0,    // SENT messages skipped as self-only (From and all To/Cc = this account)
    sentSilentAccounts: 0, // ingestSent accounts with no sent mail ingested for 30 days
    sentShadowWouldIngest: 0, // ingestSent:'shadow' — SENT messages that WOULD have been handed to the handler
    sentShadowWouldSkip: 0,   // ingestSent:'shadow' — SENT messages that would have been skipped (automated / self-only)
    // #3858 r2 — junk re-entry visibility.
    junkReentryHandled: 0,             // a junk-screened id that left Spam/Trash ("Not junk") and was handled
    labelRemovedSkippedNotScreened: 0, // an id listed only via a SPAM/TRASH removal, never screened here: skipped
                                       // (a restore of normally handled mail, OR a junkScreened eviction loss)
  };

  const state = readState(statePath);
  const seenMessageIds = new Set();

  for (const clientEntry of clients) {
    const { client, label } = clientEntry;
    const accountKey = client.account;
    // Strict `=== true`: a string "false" from an env var must not switch Sent ingestion on.
    const ingestSent = clientEntry.ingestSent === true;
    // Exact string only: 'Shadow', 'on', 'true' and every other value are OFF.
    const sentShadow = clientEntry.ingestSent === 'shadow';
    const ingestSelfSent = clientEntry.ingestSelfSent === true;
    const selfSet = new Set([client.account, ...(Array.isArray(clientEntry.sentSelfAddresses) ? clientEntry.sentSelfAddresses : [])]
      .filter(Boolean).map(a => String(a).toLowerCase()));
    // Set the moment getHistory() resolves — declared here so the catch below can tell "died
    // before listing anything" (accountError) apart from "failed after a successful listing"
    // (messageError), see the accountErrors doc above (tasks.db #1056 defect 2, H-2). Deliberately
    // NOT inferred from stats.fetched: a quiet, successful listing (0 new mail) contributes 0 to
    // `fetched`, which is exactly the case H-2 fixes.
    let listed = false;
    try {
    const historyId = state.accounts?.[accountKey]?.lastHistoryId;

    // First run: seed historyId and skip
    if (!historyId) {
      console.log(`  [${label}] No historyId — seeding from current mailbox state...`);
      const currentId = await client.getCurrentHistoryId();
      if (!state.accounts) state.accounts = {};
      state.accounts[accountKey] = {
        lastHistoryId: currentId,
        lastRunAt: new Date().toISOString(),
      };
      if (!dryRun) writeState(statePath, state);
      console.log(`  [${label}] Seeded historyId = ${currentId}`);
      continue; // first run: no prior cursor, so nothing to call a stall
    }

    // #2421: when Sent ingestion was first switched on for this account — the baseline for the
    // 30-day "enabled yet silent" check. Only ever written for an ingestSent account.
    if (ingestSent && !dryRun && !state.accounts[accountKey].sentEnabledAt) {
      state.accounts[accountKey].sentEnabledAt = new Date().toISOString();
    }
    // Switched off again: forget the baseline, so a re-enable months later starts a fresh 30-day window.
    if (!ingestSent && !dryRun) {
      delete state.accounts[accountKey].sentEnabledAt;
      delete state.accounts[accountKey].lastSentIngestedAt;
    }

    // Stall bookkeeping. PROGRESS means the cursor moved OR we handled at least
    // one message — not the cursor alone. An UNtruncated overflow drain parks
    // the cursor by design while the ring drains forward, which is healthy and
    // routine (personal really saw 480/477/470-message bursts), so counting a
    // parked cursor as stalled would have failed a producer doing exactly what
    // it should. A check that reddens on healthy behaviour trains people to
    // ignore it, which is the failure this whole health effort exists to avoid.
    //
    // Declared here and called from every exit path below — the early
    // `continue` branches previously neither incremented nor reset it, so a
    // count accrued during a drain survived into a later quiet period, and the
    // wedges that manifest ONLY in those branches (an unattributable id, the
    // backward clamp) were invisible to the very check built to catch them.
    const failures = state.accounts[accountKey].messageFailures || {};
    let handledCount = 0;
    /**
     * @param {boolean} caughtUp — the window was empty and complete, i.e. there
     *   was no work to do. "Quiet" and "stuck" ARE distinguishable, by whether
     *   work remained. An idle account's cursor does not move because
     *   getCurrentHistoryId() returns the same profile historyId it was already
     *   set from — so without this every quiet run counted as a stall and a
     *   mailbox idle for three days reported DOWN. CollageSoup's normal
     *   behaviour is exactly that. A genuine wedge always presents a NON-empty
     *   enumeration, so it still counts.
     */
    const noteRun = (caughtUp = false) => {
      if (dryRun) return;
      const acct = state.accounts[accountKey];
      const advanced = acct.lastHistoryId !== historyId;
      const progress = advanced || handledCount > 0 || caughtUp;
      acct.stalledRuns = progress ? 0 : (acct.stalledRuns || 0) + 1;
      if (acct.stalledRuns > stats.maxStalledRuns) stats.maxStalledRuns = acct.stalledRuns;
    };

    // Durable processed-ring (2026-08-04 dup-storm fix): with producers no
    // longer archiving (single-writer contract), a parked cursor re-fetches
    // the SAME window every run — the ring records what was already handled
    // so overflow drains forward instead of looping on the first batch.
    const RING_MAX = 1000;
    // Attempts before a message is retired. 3 tolerates transient network and
    // API flakes across separate runs while bounding how long one bad message
    // can hold the cursor: at 2 runs/day it resolves inside two days.
    const MAX_MESSAGE_ATTEMPTS = 3;
    // Bound on the persisted failure map — see the write site below.
    const MAX_TRACKED_FAILURES = 50;
    const ringList = state.accounts?.[accountKey]?.processedIds || [];
    const ring = new Set(ringList);
    const ringAdd = (id) => {
      if (!ring.has(id)) { ring.add(id); ringList.push(id); handledCount++; }
      if (junk.has(id) && removedNow.has(id)) stats.junkReentryHandled++; // r2: a screened id came back and was handled
      unJunk(id); // handled real mail is never junk any more
      delete failures[id]; // every ring path clears the count; no orphans in state
    };
    // #3858 ("Not junk"): a SPAM/TRASH id is screened (never handled) and recorded in a SEPARATE bounded, persisted
    // junk-screened set, not the handled ring. A junk-screened id is filtered out of later windows exactly like a
    // ringed one (r1: otherwise un-ringed junk refilled maxPerRun every run and wedged a capped cursor), EXCEPT when
    // getHistory reports it came back only through a SPAM/TRASH labelRemoved: then it is fetched once more and, if it
    // is real mail now, handled once and ringed. An id that comes back that way WITHOUT having been junk-screened
    // (handled normally, later trashed + restored) is not handled again (r1). Only a FIRST screen counts as progress;
    // a re-screen of the same junk does not, so the stall alarm still sees a wedge.
    // r2: 5000 (was 2000). Every SPAM and filter-trashed id is kept on purpose: restoring filter-trashed mail from
    // Trash is the same "not junk" signal. ~100 KB of state per account; eviction losses are counted below.
    const JUNK_MAX = 5000;
    let removedNow = new Set();
    const junkList = state.accounts?.[accountKey]?.junkScreened || [];
    const junk = new Set(junkList);
    const screenedThisRun = new Set();
    const screenNoRing = (id) => {
      if (!junk.has(id)) { junk.add(id); junkList.push(id); handledCount++; }
      screenedThisRun.add(id);
      delete failures[id];
    };
    const unJunk = (id) => {
      if (!junk.has(id)) return;
      junk.delete(id);
      const i = junkList.indexOf(id);
      if (i >= 0) junkList.splice(i, 1);
    };

    // Durable per-message failure counts (declared above ringAdd, which clears
    // them). A message that fails deterministically — malformed MIME, a handler
    // crash — is never ringed, so it breaks watermark contiguity at its own
    // position FOREVER: the cursor freezes, everything past the enumeration cap
    // is never listed, and after ~7 days the history window expires and the
    // backlog is lost silently. Retiring the message after MAX_MESSAGE_ATTEMPTS
    // trades one message for the rest of the queue.
    //
    // NOTE the asymmetry: this 3-strike protection exists only inside TRUNCATED
    // windows. On the untruncated path the cursor advances to now, so an errored
    // message is never re-listed and gets zero strikes — it is simply lost, as
    // it always has been. Unifying that is a separate change (advance untruncated
    // to lastEnumeratedHistoryId too); do not read the quarantine block as a
    // universal guarantee.

    // Fetch new message IDs
    const history = await client.getHistory(historyId);
    // getHistory() resolved — this account genuinely listed, no matter what the result contains
    // (empty window, historyExpired null, or a real batch). Everything below this line that fails
    // is a messageError, never an accountError (tasks.db #1056 H-2).
    listed = true;

    if (history === null) {
      // KNOWN LOSS. Gmail's history window (~7 days) aged out before we drained
      // it, so whatever sat between the old cursor and now was never listed and
      // never will be — a historyId cursor cannot look backwards. Counted and
      // health-checked as a failure, not warned into a log nobody reads.
      stats.historyExpired++;
      console.error(
        `  [${label}] HISTORY EXPIRED — resetting historyId. Messages between the old` +
        ` cursor and now were never enumerated and are NOT recoverable by polling.`,
      );
      const fresh = await client.getCurrentHistoryId();
      state.accounts[accountKey].lastHistoryId = fresh;
      state.accounts[accountKey].lastRunAt = new Date().toISOString();
      noteRun();
      if (!dryRun) writeState(statePath, state);
      continue;
    }

    const { ids: enumerated, truncated, historyIdById } = history;
    const reentryOnly = new Set(history.labelRemovedOnly || []);
    removedNow = new Set(history.removedIds || history.labelRemovedOnly || []);
    // Nothing to do for this id this run: handled (ringed); junk-screened with no SPAM/TRASH removal in this window
    // (r2: ANY removal re-enters a screened id, even when the window also re-lists its original messageAdded); or
    // listed ONLY because it left Spam/Trash without ever having been junk-screened here (r1: never handle normally
    // handled mail twice; also where a junkScreened eviction would land, hence the counter).
    const skipId = (id) => ring.has(id) || (junk.has(id) && !removedNow.has(id)) || (!junk.has(id) && reentryOnly.has(id));
    const doneThisRun = (id) => skipId(id) || screenedThisRun.has(id);
    let messageIds = enumerated;

    // Counted, not just warned. A truncated window is no longer lossy (see the
    // watermark below) but it means this account is behind, and that must reach
    // the health report rather than a log file nobody reads.
    if (truncated) stats.truncated++;

    /**
     * Where the cursor may safely move to.
     *
     * UNtruncated: the whole window was enumerated, so "now" is correct — this
     * is the long-proven path and is deliberately unchanged.
     *
     * TRUNCATED (getHistory hit its cap with more pages pending): "now" would
     * orphan every message past the cap — they were never listed, never ringed,
     * and a historyId cursor cannot look backwards. That is the 2026-08-23 mail
     * loss, 44 occurrences on personal.
     *
     * But simply PARKING on a truncated window deadlocks the producer:
     * getHistory(startId) is deterministic, so the identical window returns
     * every run, and once all of it is ringed the filter yields empty forever
     * and the cursor never moves again. Neither "advance to now" nor "never
     * advance" is correct.
     *
     * So: advance to the last fully-handled RECORD. A ring hole stops it dead —
     * we would rather re-list a handled message (the ring absorbs it) than step
     * over an unhandled one (unrecoverable).
     *
     * RECORD granularity, not message granularity, and this distinction is the
     * whole correctness argument. A history record's `messagesAdded` is an
     * ARRAY: one record can carry several messages, and the cursor addresses
     * RECORDS. A first cut of this walked per-message, so a record holding one
     * ringed and one unringed message committed the cursor TO that record —
     * and `startHistoryId` is exclusive, so the unringed sibling was never
     * listed again. That reproduced the very bug this code exists to fix, one
     * granularity finer; two independent audits caught it on 2026-08-23.
     *
     * The result is also clamped to never move backward. Gmail documents
     * ascending record order, but the cursor is durable state and a regression
     * would enlarge the next window, re-truncate, re-derive a smaller
     * watermark, and stall on itself — so we do not take the ordering on trust.
     */
    const nextCursor = async () => {
      if (!truncated) return await client.getCurrentHistoryId();

      // Group the enumerated ids by their record, preserving first-seen order.
      const order = [];
      const byRecord = new Map();
      for (const id of enumerated) {
        const rec = historyIdById[id];
        if (rec === undefined) return null; // unattributable id — refuse to advance
        if (!byRecord.has(rec)) { byRecord.set(rec, []); order.push(rec); }
        byRecord.get(rec).push(id);
      }

      // Every comparison is BigInt — Gmail historyIds are large integers and a
      // string compare would order '9' after '100'. The WHOLE computation is
      // guarded, not just the final clamp: a non-numeric id must park, never
      // throw out of poll() and take the entire run down with it. "Refuse
      // rather than guess" is the module's stance everywhere else.
      try {
        let watermark = null;
        let lowestUnhandled = null;
        for (const rec of order) {
          if (byRecord.get(rec).every(doneThisRun)) {
            if (lowestUnhandled === null) watermark = rec;
          } else if (lowestUnhandled === null || BigInt(rec) < BigInt(lowestUnhandled)) {
            lowestUnhandled = rec;
          }
        }
        if (watermark === null) return null; // nothing fully handled yet => park

        // Clamp below the LOWEST unhandled record, not merely below the first
        // one encountered. This is what makes the ascending-order assumption
        // unnecessary rather than merely documented: if records ever arrive out
        // of order, a handled record sorting above an unhandled one must not
        // carry the cursor past it.
        if (lowestUnhandled !== null && BigInt(watermark) >= BigInt(lowestUnhandled)) return null;
        if (BigInt(watermark) <= BigInt(historyId)) return null; // never regress
        return watermark;
      } catch {
        return null;
      }
    };

    if (messageIds.length === 0) {
      const fresh = await nextCursor();
      if (fresh) state.accounts[accountKey].lastHistoryId = fresh;
      state.accounts[accountKey].lastRunAt = new Date().toISOString();
      // Nothing in the window at all. `truncated` cannot be true here (it needs
      // a full page of ids), so this is genuinely caught up, not wedged.
      noteRun(true);
      if (!dryRun) writeState(statePath, state);
      continue;
    }

    // Skip everything the ring already handled, THEN cap. When there's
    // overflow we must NOT advance the cursor past the messages we didn't
    // process this run, or they're lost forever; the parked cursor plus the
    // ring re-surfaces exactly the unhandled remainder next run.
    for (const id of messageIds) if (!ring.has(id) && !junk.has(id) && reentryOnly.has(id)) stats.labelRemovedSkippedNotScreened++;
    messageIds = messageIds.filter(id => !skipId(id));
    const capped = messageIds.length > maxPerRun;
    if (capped) {
      console.warn(`  [${label}] ${messageIds.length} new — capping to ${maxPerRun}; ${messageIds.length - maxPerRun} deferred to next run`);
      messageIds = messageIds.slice(0, maxPerRun);
    }
    if (messageIds.length === 0) {
      // Everything listed is already ringed. Untruncated that genuinely means
      // caught up; truncated it means "caught up with the part we could see",
      // which is exactly where the old code jumped to now and lost the rest.
      const fresh = await nextCursor();
      if (fresh) state.accounts[accountKey].lastHistoryId = fresh;
      state.accounts[accountKey].lastRunAt = new Date().toISOString();
      noteRun(!truncated); // untruncated + all ringed = caught up; truncated = wedge
      if (!dryRun) writeState(statePath, state);
      continue;
    }

    stats.fetched += messageIds.length;
    console.log(`  [${label}] ${messageIds.length} new message(s)`);

    const toArchive = []; // collect processed IDs for inbox cleanup

    for (const id of messageIds) {
      try {
        // Off: the exact one-argument call this always was. On: also the headers the sent screen reads.
        const meta = (ingestSent || sentShadow)
          ? await client.fetchMetadata(id, { extraHeaders: SENT_SCREEN_HEADERS })
          : await client.fetchMetadata(id);

        // getHistory no longer filters by INBOX label (a current-state filter
        // hid triage-archived mail from producers entirely) — screen the
        // non-mail classes here instead. DRAFT (and unopted SENT) ids join the
        // ring so they are never refetched. SPAM/TRASH ids are screened but NOT
        // ringed (#3858 P2): if one later leaves Spam/Trash, history lists it
        // again (labelRemoved) and it is handled exactly once.
        // Archived-but-real mail IS processed.
        // SENT is screened too unless this account opted in with ingestSent (#2421).
        const labels = meta.labelIds || [];
        const isSent = labels.includes('SENT');
        const isJunk = labels.some(l => l === 'SPAM' || l === 'TRASH');
        if (isJunk || labels.includes('DRAFT') || (isSent && !ingestSent)) {
          // Shadow: classify with the same screens the live path uses below, count, then screen as before.
          // (No cross-account Message-ID dedupe here: a message polled in two shadow accounts counts twice.)
          if (isSent && sentShadow && !labels.some(l => l === 'DRAFT' || l === 'SPAM' || l === 'TRASH')) {
            const wouldSkip = isAutomatedMessage(meta) || (!ingestSelfSent && isSelfOnly(meta, selfSet));
            if (wouldSkip) stats.sentShadowWouldSkip++; else stats.sentShadowWouldIngest++;
          }
          if (!dryRun) {
            if (isJunk && !labels.includes('DRAFT')) screenNoRing(id);
            else ringAdd(id);
          }
          continue;
        }

        // #2421: sent mail a machine wrote, or that only went to Paul himself, is not a commitment
        // or a contact. Skipped, COUNTED, and ringed like any screened id (never refetched).
        if (isSent) {
          const skip = isAutomatedMessage(meta) ? 'auto' : (!ingestSelfSent && isSelfOnly(meta, selfSet) ? 'self' : null);
          if (skip) {
            if (skip === 'auto') stats.sentSkippedAuto++; else stats.sentSkippedSelf++;
            if (!dryRun) ringAdd(id);
            continue;
          }
        }

        const msgId = GmailClient.getHeader(meta, 'Message-ID');
        // A SENT copy and the RECEIVED copy of one message (Paul writing from one polled account to
        // another) are two different facts for two mailboxes, so they dedupe in separate spaces.
        const dedupeKey = msgId ? (isSent ? `sent:${msgId}` : msgId) : '';

        // Dedupe across accounts (same message delivered to multiple addresses)
        if (dedupeKey && seenMessageIds.has(dedupeKey)) {
          if (!dryRun) ringAdd(id);
          continue;
        }
        if (dedupeKey) seenMessageIds.add(dedupeKey);

        if (dryRun && !invokeHandlerInDryRun) {
          const from = GmailClient.getHeader(meta, 'From') || '(unknown sender)';
          const subject = GmailClient.getHeader(meta, 'Subject') || '(no subject)';
          console.log(`    [DRY] would process: ${from.slice(0, 40)} — ${subject.slice(0, 60)}`);
          stats.processed++;
          if (isSent) stats.sentIngested++;
          continue;
        }

        const result = await handler(meta, client, { dryRun });
        if (result === 'forwarded') stats.forwarded++;
        stats.processed++;
        if (isSent) {
          stats.sentIngested++;
          if (!dryRun) state.accounts[accountKey].lastSentIngestedAt = new Date().toISOString();
        }
        if (!dryRun) { ringAdd(id); delete failures[id]; }
        // Per-client archiveAfterProcess overrides the global setting.
        // Set noArchive: true on a client entry to keep that account's inbox intact.
        // A readOnly client (readonly-guard.js) is never archived, whatever the flags say.
        const shouldArchive = !dryRun && !client.readOnly && !isSent && (clientEntry.noArchive ? false : archiveAfterProcess);
        if (shouldArchive) toArchive.push(id);
      } catch (err) {
        // Gmail 404: message deleted before fetch — skip silently, not an error
        if (err.message?.includes('Requested entity was not found')) {
          stats.processed++;
          if (!dryRun) ringAdd(id);
        } else {
          console.error(`    Error processing ${id}: ${err.message}`);
          stats.errors++;
          stats.messageErrors++;
          if (!dryRun) {
            failures[id] = (failures[id] || 0) + 1;
            if (failures[id] >= MAX_MESSAGE_ATTEMPTS) {
              console.error(
                `    QUARANTINED ${id} after ${failures[id]} failed attempts — ` +
                `retiring it so the cursor can advance past its record. This message ` +
                `is DROPPED and will not be retried.`,
              );
              ringAdd(id); // also clears failures[id]
              const q = state.accounts[accountKey].quarantinedIds || [];
              q.push(id);
              // Capped: the drop must be auditable, not unbounded. The message
              // is still in the mailbox — recoverable, but only if its id survived.
              state.accounts[accountKey].quarantinedIds = q.slice(-200);
              stats.quarantined++;
            }
          }
        }
      }
    }

    // Archive all processed messages in one batch (keeps inbox thin)
    if (toArchive.length > 0) {
      const gmail = client._gmail;
      const CHUNK = 1000;
      for (let i = 0; i < toArchive.length; i += CHUNK) {
        const ids = toArchive.slice(i, i + CHUNK);
        try {
          await gmail.users.messages.batchModify({ userId: 'me', requestBody: { ids, removeLabelIds: ['INBOX'] } });
          stats.archived += ids.length;
        } catch (err) {
          console.warn(`  [${label}] archive batch failed: ${err.message}`);
        }
      }
      console.log(`  [${label}] archived ${toArchive.length} from inbox`);
    }

    // Update historyId for this account.
    //
    // Untruncated: only when the whole batch was processed. On overflow the
    // cursor stays parked and the ring re-surfaces the deferred remainder.
    //
    // Truncated: always move to the contiguous-handled watermark, capped or
    // not. Parking would deadlock (same window forever); "now" would orphan
    // everything past the cap. Note this fires even when !capped — a late run
    // draining the last 20 of a truncated 500 is precisely when the old code
    // jumped to now and lost messages 501+.
    if (truncated) {
      const watermark = await nextCursor();
      if (watermark) state.accounts[accountKey].lastHistoryId = watermark;
    } else if (!capped) {
      const newHistoryId = await client.getCurrentHistoryId();
      state.accounts[accountKey].lastHistoryId = newHistoryId;
    }
    if (!dryRun) {
      state.accounts[accountKey].processedIds = ringList.slice(-RING_MAX);
      state.accounts[accountKey].junkScreened = junkList.slice(-JUNK_MAX);
      // Bounded like processedIds: a message that errors once and is never
      // re-listed (the untruncated path advances regardless of errors) would
      // otherwise leave its entry in state forever, and state.json is rewritten
      // in full on every run.
      state.accounts[accountKey].messageFailures = Object.fromEntries(
        Object.entries(failures).slice(-MAX_TRACKED_FAILURES),
      );
    }
    noteRun();
    state.accounts[accountKey].lastRunAt = new Date().toISOString();
    if (!dryRun) writeState(statePath, state);
    } catch (err) {
      // One account's failure (e.g. a Gmail API auth error from an OAuth
      // token minted under the wrong client — tasks.db #1042/#1006) must
      // never take the whole run down: every OTHER account in this cycle
      // still needs its messages processed, and the caller's end-of-run
      // health/telemetry reporting still needs to fire for them. Additive
      // safety net only — the success-path logic above is untouched.
      stats.errors++;
      // tasks.db #1056 defect 2 / H-2: this catch wraps the WHOLE account body, not just the
      // pre-listing setup — a failure in the post-processing cursor read/writeState() lands
      // here too, including on the two zero-new-mail exit paths where the account already
      // listed successfully but contributed nothing to stats.fetched. Classify on whether
      // getHistory() itself ever resolved (`listed`), NOT on whether stats.fetched moved — a
      // fetched-delta comparison misclassifies a quiet, successful listing as an accountError
      // (H-2, reproduced independently by Fable and Opus). Only count it as a genuine
      // accountError (which computeProducerStatus treats as an unconditional 'down') when this
      // account never listed anything at all. Anything after a successful listing is a
      // messageError: real, but not evidence the account's mail has stopped arriving.
      if (!listed) {
        stats.accountErrors++;
        console.error(`  [${label}] Unhandled error polling account before listing anything — skipping to next account this run: ${err.message}`);
      } else {
        stats.messageErrors++;
        console.error(`  [${label}] Unhandled error polling account AFTER it listed successfully this run — not counting it as an account outage: ${err.message}`);
      }
    }
  }

  // #2421: ingestSent accounts that have ingested no sent mail for 30 days (measured from the last
  // ingested sent message, else from when the option was first seen on). Skipped self/automated
  // mail does not count as ingested. Accounts with ingestSent off are never counted.
  for (const entry of clients) {
    if (entry.ingestSent !== true) continue;
    const acct = state.accounts?.[entry.client?.account];
    const since = Date.parse(acct?.lastSentIngestedAt || acct?.sentEnabledAt || '');
    if (Number.isFinite(since) && Date.now() - since > SENT_SILENT_MS) stats.sentSilentAccounts++;
  }

  // Update global stats
  if (!dryRun) {
    state.totalProcessed = (state.totalProcessed || 0) + stats.processed;
    state.lastRunAt = new Date().toISOString();
    writeState(statePath, state);
  }

  return stats;
}

function readState(statePath) {
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return { accounts: {}, totalProcessed: 0 };
  }
}

function writeState(statePath, state) {
  const dir = path.dirname(statePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = statePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, statePath);
}
