/**
 * The persisted prune round (ISSUE-022 chunk 6; ADR-0009).
 *
 * The mount's round ordinal is the stamp on every assigned index, so two passes
 * must never share one — including across a restart. The engine keeps no pass
 * state (its `settlePrune` consumes `round` and stores nothing), so the mount
 * writes the counter to its own per-session storage: `prune-round.json` beside
 * the session's `ledger.sqlite`, under the same ADR-0013 root and the same
 * `<sessionId>` directory the ledger already uses.
 *
 * It is NOT a ledger record: a round is not a receipt, and the ledger's kinds
 * are a closed, append-only record of applied-ness (ADR-0015). One small file
 * keeps the two facts apart. The depth latch's post-pass state rides the same
 * file (ISSUE-336): a remount reads it back so the first above-bar observation
 * after a restart is the pass's baseline, not a wasted re-ask. The durable
 * pending-append intent rides it too (ISSUE-374): the records a committed
 * append owes the host, so a death before the flush replays them on remount.
 * The two first-ask flags ride it as well (ISSUE-406, ISSUE-508): the entry
 * ask's, and the depth table's, so a restart states the later 40 percent share
 * line instead of repeating the 70 percent one.
 *
 * Concurrency ruling (2026-10-24, ISSUE-035 item 9; amended by ISSUE-905):
 * every read-modify-write of this file runs under the session ledger's
 * cross-process write lock — the same lock `mount-state.json` takes — so two
 * mounts of the SAME session, in one process or in two, serialize their reads
 * and publishes instead of both reading round n and both writing n+1. Each
 * write stages a temp and renames it onto the round file (ISSUE-347), so the
 * file always holds one complete ordinal and never a torn one, and a kill
 * mid-write tears only the temp, leaving the previous complete round intact
 * (the partial temp is never the round file the reader opens). A replayed
 * ordinal is harmless — the round is a stamp on the pass, not a ledger kind
 * (ADR-0015), and event ids are content-derived (76d224e,
 * `dsh:<session>:prune:<round>:<digest>`), so the engine reads a repeated id as
 * a replay and a different document as a new event. Distinct sessions never
 * meet here: ADR-0013 gives each its own directory.
 *
 * Fail-open, like every other mount seam: an unreadable or corrupt file reads
 * as round 0, and a failed write journals `prune-round-error` and does not stop
 * the pass. A failed or killed write leaves the prior complete round on disk, so
 * the ordinal does not silently restart. Worst case is a repeated round ordinal,
 * never a refused prune.
 *
 * A TRANSIENT read failure is not corruption (ISSUE-499): the file may still
 * hold an intact round, latch and owed queues, so a writer refuses to republish
 * a document merged from an empty read (which would erase them) and names the
 * refusal. Reads name the failure too and keep their fail-open answer. A
 * genuinely corrupt document keeps its documented start-over write.
 *
 * `:memory:` storage (tests) persists nothing: the in-memory entry counter is
 * the whole truth there, exactly as before this module existed.
 */
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import type { PruneWindowTriggerState } from '@cremator/core';
import type { ResolvedRacoonsStorage } from './storage.js';
import { withSessionLedgerLock } from './storage.js';
import type { MountJournal } from './journal-kinds.js';
import type { RecordOnlyPruneOutcome } from './prune-record.js';

/** The counter's file name, beside `ledger.sqlite` and `blobs/`. */
export const PRUNE_ROUND_FILE = 'prune-round.json';

/**
 * A per-process token so two writes in one process never stage the same temp
 * name (ISSUE-035's concurrent mounts both write here). It is a uniqueness
 * token, not a bound: it never limits how many rounds may be written.
 */
let tempSeq = 0;

/** The session directory a resolved durable target names, or null when in memory. */
function sessionDirOf(target: ResolvedRacoonsStorage): string | null {
  return target.databasePath === ':memory:' ? null : dirname(target.databasePath);
}

/**
 * The round this session last completed; 0 when nothing was ever written.
 * A durable target with no file, a corrupt file, or a negative/non-integer
 * value all read as 0: the safe failure is "start over", never "trust garbage".
 * A present file or record this build cannot read is named (ISSUE-499) instead
 * of reading as a silent 0.
 */
export function readPruneRound(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): number {
  const dir = sessionDirOf(target);
  if (dir === null) return 0;
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'round', read.reason);
    return 0;
  }
  return roundOf(read.doc, journal, sessionId);
}

/**
 * The header facts a fork clear needs, and whether the read was refused
 * (ISSUE-572). A refused read is not "the file is absent": the two-fact
 * readers answer their fail-open default, and the fork clear would read that as
 * "the parent owes nothing". `refused` lets it treat the fact as still owed
 * instead, so only a successful write retires it (ADR-0067).
 */
export interface PruneHeaderFacts {
  readonly round: number;
  readonly trigger: StoredTriggerState | null;
  /**
   * Unit ids an earlier pass already judged and withheld (ADR-0079). They are a
   * two-state fact, not a cap: an id is the content's identity, so a changed
   * body mints a new id and is asked again. Empty when nothing was withheld or
   * the record was unreadable. A row this build cannot read is skipped, not
   * fatal to its siblings (ISSUE-1391).
   */
  readonly withheldUnitIds: readonly string[];
  readonly refused: boolean;
}

/** One read of the file for the round and the latch, naming a refusal per fact. */
export function readPruneHeaderFacts(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): PruneHeaderFacts {
  const dir = sessionDirOf(target);
  if (dir === null) return { round: 0, trigger: null, withheldUnitIds: [], refused: false };
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'round', read.reason);
    nameReadRefusal(journal, sessionId, 'trigger', read.reason);
    nameReadRefusal(journal, sessionId, 'withheldUnitIds', read.reason);
    return { round: 0, trigger: null, withheldUnitIds: [], refused: true };
  }
  return { round: roundOf(read.doc, journal, sessionId),
    trigger: triggerOf(read.doc, journal, sessionId),
    withheldUnitIds: withheldOf(read.doc, journal, sessionId), refused: false };
}

/**
 * The withheld unit ids this session's file carries (ADR-0079), or `[]` when
 * none is readable. An id is the content's identity, not a bound: the list never
 * caps how many units may be judged. An entry this build cannot read is named by
 * position and skipped (ISSUE-1391); the ids beside it still answer.
 */
export function readWithheldUnitIds(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): readonly string[] {
  const dir = sessionDirOf(target);
  if (dir === null) return [];
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'withheldUnitIds', read.reason);
    return [];
  }
  return withheldOf(read.doc, journal, sessionId);
}

/**
 * One unit a T1 pass kept whole (ADR-0101; ISSUE-969). `unitId` is the content's
 * identity, so a changed body mints a new id and the old keep no longer names
 * it. `nodeId` is the live row the T2 fold resolves the content through
 * (`dsh:<session>:result:<callId>` for a result, `dsh:<session>:arguments:<callId>`
 * for a call's arguments), and `kind` says which of the two it is. This is not a
 * cap: the list may hold any number of rows, and a removal deletes the row its
 * unit id names.
 */
export interface T1KeptUnit {
  readonly unitId: string;
  readonly nodeId: string;
  readonly kind: 'tool-result' | 'tool-call-arguments';
}

/** One kept row's kind, in the two shapes the fold reads. */
const T1_KEPT_KINDS: ReadonlySet<string> = new Set(['tool-result', 'tool-call-arguments']);

/** Deduplicate rows by unit id; a later verdict for the same content wins. */
function dedupeKept(rows: readonly T1KeptUnit[]): T1KeptUnit[] {
  return [...new Map(rows.map(row => [row.unitId, row] as const)).values()];
}

/**
 * The units a pass kept whole (ADR-0101), in transcript order, or `[]` when
 * nothing is readable. A row this build cannot read is named by position and
 * skipped (ISSUE-1391); the keeps beside it still answer.
 */
export function readKeptUnits(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): readonly T1KeptUnit[] {
  const dir = sessionDirOf(target);
  if (dir === null) return [];
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'keptUnits', read.reason);
    return [];
  }
  return keptOf(read.doc, journal, sessionId);
}

/** One stored kept row, or null when this build cannot read it. */
function keptRowOf(entry: unknown): T1KeptUnit | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const row = entry as {
    readonly unitId?: unknown; readonly nodeId?: unknown; readonly kind?: unknown;
  };
  if (typeof row.unitId !== 'string' || row.unitId.length === 0
    || typeof row.nodeId !== 'string' || row.nodeId.length === 0
    || typeof row.kind !== 'string' || !T1_KEPT_KINDS.has(row.kind)) return null;
  return { unitId: row.unitId, nodeId: row.nodeId, kind: row.kind as T1KeptUnit['kind'] };
}

/**
 * The kept rows a document names. A row this build cannot read is skipped and
 * named with its count (ISSUE-1391): the keeps beside it still answer, so one
 * bad neighbour neither empties the fold's keep record nor makes the next
 * write publish that emptiness.
 */
function keptOf(doc: Record<string, unknown>, journal: MountJournal | undefined,
  sessionId: string | undefined): readonly T1KeptUnit[] {
  const value = doc['keptUnits'];
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    nameReadRefusal(journal, sessionId, 'keptUnits',
      'the keptUnits record is not a list; reading it as absent');
    return [];
  }
  const rows: T1KeptUnit[] = [];
  const skipped: number[] = [];
  for (const [position, entry] of value.entries()) {
    const row = keptRowOf(entry);
    if (row === null) skipped.push(position);
    else rows.push(row);
  }
  nameSkippedListRows(skipped, 'keptUnits', journal, sessionId);
  return dedupeKept(rows);
}

/**
 * The units one finished pass kept whole (ADR-0101), from the pass document the
 * mount already holds. A result unit counts as kept only when its SETTLED
 * answer was `keepall` (`outcome.keepAllUnitIds`) and no removal, refusal or
 * survivor-gate cancellation names it; `application.kept` is not enough,
 * because it also names every row a halt left undecided. A scope unit counts
 * only when its withheld verdict is a whole keep; a partial `keeplines` on an
 * argument is a partial answer, not a keep (ISSUE-810's read). Reasoning is
 * excluded: the fold already carries non-blank reasoning verbatim, so a row for
 * it would add nothing.
 */
export function keptUnitsOfPass(outcome: RecordOnlyPruneOutcome | null): readonly T1KeptUnit[] {
  if (outcome === null || outcome.application === null) return [];
  const application = outcome.application;
  const plan = outcome.plan;
  const byUnitId = new Map(plan.units.map(unit => [unit.id, unit] as const));
  const keepAll = new Set(outcome.keepAllUnitIds);
  const removed = new Set(application.removals.map(removal => removal.unitId));
  const refused = new Set(application.refused.map(entry => entry.unitId));
  const cancelled = new Set((application.cancellations ?? []).map(entry => entry.unitId));
  const rows: T1KeptUnit[] = [];
  for (const unit of plan.units) {
    if (unit.kind !== 'tool-result') continue;
    if (!keepAll.has(unit.id) || removed.has(unit.id)
      || refused.has(unit.id) || cancelled.has(unit.id)) continue;
    rows.push({ unitId: unit.id, nodeId: unit.nodeId, kind: unit.kind });
  }
  for (const verdict of application.withheld ?? []) {
    if (verdict.kind !== 'tool-call-arguments' || verdict.action === 'forgetall') continue;
    if (verdict.action !== 'keepall' && verdict.keepWhole !== true) continue;
    const unit = byUnitId.get(verdict.unitId);
    if (unit === undefined) continue;
    rows.push({ unitId: unit.id, nodeId: unit.nodeId, kind: verdict.kind });
  }
  return dedupeKept(rows);
}

/**
 * The ids a document names, minus any entry this build cannot read: a bad entry
 * is skipped and named with its count (ISSUE-1391), so one unreadable neighbour
 * no longer re-asks every unit a pass already judged.
 */
function withheldOf(doc: Record<string, unknown>, journal: MountJournal | undefined,
  sessionId: string | undefined): readonly string[] {
  const value = doc['withheldUnitIds'];
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    nameReadRefusal(journal, sessionId, 'withheldUnitIds',
      'the withheldUnitIds record is not a list; reading it as absent');
    return [];
  }
  const rows: string[] = [];
  const skipped: number[] = [];
  for (const [position, entry] of value.entries()) {
    if (typeof entry === 'string' && entry.length > 0) rows.push(entry);
    else skipped.push(position);
  }
  nameSkippedListRows(skipped, 'withheldUnitIds', journal, sessionId);
  return rows;
}

/** The round a document names; a present bad value is refused, never trusted. */
function roundOf(doc: Record<string, unknown>, journal: MountJournal | undefined,
  sessionId: string | undefined): number {
  const round = doc['round'];
  if (round === undefined) return 0;
  if (typeof round === 'number' && Number.isSafeInteger(round) && round >= 0) return round;
  nameReadRefusal(journal, sessionId, 'round',
    'the round record is structurally invalid; reading it as absent');
  return 0;
}

/**
 * A read's result: the current document and why a present one was refused.
 * `transient` is true only for a read that failed while the file may still hold
 * intact facts (ISSUE-499); a corrupt document is `false` because its facts are
 * unreadable anyway and the documented "start over" write still applies.
 */
interface RoundDocRead {
  readonly doc: Record<string, unknown>;
  readonly transient: boolean;
  readonly reason?: string;
}

/**
 * The file's current document, or `{}` when it is absent, unreadable or not a
 * JSON object. Every writer reads it first so the facts it does not own ride
 * along unchanged (ISSUE-336's trigger, ISSUE-374's appends); the safe failure
 * is "start over", never "trust garbage". An absent file is fresh; anything
 * else names its reason so a refusal can say what it could not read (ISSUE-499).
 */
function readDoc(dir: string): RoundDocRead {
  let raw: string;
  try {
    raw = fs.readFileSync(join(dir, PRUNE_ROUND_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { doc: {}, transient: false };
    return { doc: {}, transient: true, reason: 'the prune-round file could not be read: '
      + (error instanceof Error ? error.message : String(error)) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { doc: {}, transient: false, reason: 'the prune-round file is not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { doc: {}, transient: false, reason: 'the prune-round file is not a JSON object' };
  }
  return { doc: parsed as Record<string, unknown>, transient: false };
}

/**
 * Name a refused document or record read (ISSUE-499). The read still answers its
 * fail-open default; the line is what makes the loss visible with a cause.
 */
function nameReadRefusal(journal: MountJournal | undefined, sessionId: string | undefined,
  fact: string, reason: string): void {
  journal?.('prune-round-error', { sessionId, fact, refused: true, reason });
}

/**
 * Name the rows one list read skipped, in one line: the count and the positions
 * (ISSUE-1391). One line per read, not one per row, so a file that keeps a row
 * this build cannot read does not flood the journal at every boundary.
 */
function nameSkippedListRows(skipped: readonly number[], fact: string,
  journal: MountJournal | undefined, sessionId: string | undefined): void {
  const count = skipped.length;
  if (count === 0) return;
  const positions = skipped.map(position => String(position + 1)).join(', ');
  nameReadRefusal(journal, sessionId, fact,
    `the ${fact} record holds ${String(count)} structurally invalid`
    + ` row${count === 1 ? '' : 's'} at position${count === 1 ? '' : 's'} ${positions};`
    + ` skipping ${count === 1 ? 'it' : 'them'}`);
}

/**
 * Refuse to republish a merged document over a transient read failure
 * (ISSUE-499). The facts this writer does not own are still on disk for the next
 * attempt; merging them into an empty read and renaming that over the file would
 * erase the round, the latch and the owed queues. A genuinely corrupt document
 * keeps its documented "start over" write.
 */
function refusePublish(dir: string, reason: string, journal: MountJournal, sessionId: string,
  errorKind: 'prune-round-error' | 'append-persist-error',
  fields: Record<string, unknown>): false {
  journal(errorKind, { sessionId, ...fields, refused: true,
    reason: `refusing to overwrite ${join(dir, PRUNE_ROUND_FILE)}: ${reason}` });
  return false;
}

/**
 * Publish one complete document atomically (ISSUE-347): stage a temp beside
 * the round file, then rename it onto the final path. Rename is atomic, so the
 * final path only ever holds a complete file — a kill mid-write tears the temp
 * (never the round file) and leaves the previous complete document intact.
 * Returns false when it could not be written; the caller journals that and
 * keeps its in-memory state, so the pass itself is never lost — only its
 * durability across a restart.
 */
function publishDoc(dir: string, doc: Record<string, unknown>, journal: MountJournal,
  sessionId: string,
  errorKind: 'prune-round-error' | 'append-persist-error',
  fields: Record<string, unknown>): boolean {
  const final = join(dir, PRUNE_ROUND_FILE);
  const temp = `${final}.${String(process.pid)}.${String(tempSeq++)}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(temp, `${JSON.stringify(doc)}\n`, 'utf8');
    fs.renameSync(temp, final);
    return true;
  } catch (error) {
    // Best-effort: a kill or a failed rename may leave the partial temp behind.
    // It is never the round file, so an orphan is harmless; remove it when we can.
    try { fs.rmSync(temp, { force: true }); } catch { /* the temp may never have been created */ }
    journal(errorKind, { sessionId, ...fields,
      message: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/**
 * Run one round-file read-modify-write under the session ledger's
 * cross-process write lock (ISSUE-905). The round, the latch, the two first-ask
 * flags and the pending appends ride one file, and two processes that share a
 * session directory each read the old document and republish; without the lock
 * the later publish silently drops the other's fact. The lock is the same one
 * `mount-state.json` takes (`storage.ts` holds the discipline and the ledger's
 * own busy-timeout bound). A lock that cannot be taken refuses the write by
 * name: the caller keeps its in-memory fact and the next boundary retries, so a
 * held lock costs a retry, never a fact.
 */
function withRoundLock(target: ResolvedRacoonsStorage, dir: string, journal: MountJournal,
  sessionId: string,
  errorKind: 'prune-round-error' | 'append-persist-error',
  fields: Record<string, unknown>, write: () => boolean): boolean {
  const lock = withSessionLedgerLock(target, write);
  if (lock.ran) return lock.value;
  const reason = lock.error instanceof Error ? lock.error.message : String(lock.error);
  journal(errorKind, { sessionId, ...fields, refused: true,
    reason: `refusing to write ${join(dir, PRUNE_ROUND_FILE)} without the backup's `
      + `cross-process lock: ${reason}` });
  return false;
}

/**
 * Write the last completed round and, when the caller supplies it, the depth
 * latch's state (ISSUE-336): the two facts ride one file, so a remount reads
 * the post-pass baseline back beside the ordinal. The withheld unit ids
 * (ADR-0079) ride the same file the same way: an id already judged is not
 * re-asked while its bytes stand. `undefined` keeps the file's present list, so
 * the writers that do not own this fact never drop it. An explicit list merges
 * with the file's rows under the lock (ISSUE-1128): a row another mount added
 * survives, and `releasedUnitIds` names the ids this pass dropped so only their
 * rows go. The pending-append intent
 * (ISSUE-374) is preserved here: a round write must never drop the records a
 * committed append still owes the host. The ordinal merges with the file's
 * value by retaining the higher (ISSUE-475): a latch-only write from a mount
 * whose in-memory counter is behind a completed round the child or a peer
 * wrote leaves that ordinal in place; `resetRound` is the fork clear's
 * explicit reset of the parent's copied ordinal. The latch follows the same
 * rule (ISSUE-1150): `undefined` keeps the file's trigger, because a writer
 * that changed no latch field must not republish a stale copy; `null` is the
 * fork clear's by-name drop; a supplied state replaces the fact whole, since
 * every writer that names it owns the latch it read. Published atomically
 * (ISSUE-347) under
 * the ledger lock (ISSUE-905); a failed write journals `prune-round-error` and
 * the caller keeps the in-memory counter.
 *
 * ISSUE-1170: the cremated-byte carrier rides the same file. It is one fact —
 * the raw T2/T3 splice sums this session landed — so a writer that does not own
 * it republishes it unchanged, and the fork clear (`resetRound`) drops the
 * parent's copied block by name. Only a matching session id may carry it
 * forward; a foreign block is dropped, never restamped as the writer's own.
 */
export function writePruneRound(target: ResolvedRacoonsStorage, round: number,
  journal: MountJournal, sessionId: string, trigger?: PruneWindowTriggerState | null,
  withheldUnitIds?: readonly string[], keptUnits?: readonly T1KeptUnit[],
  releasedUnitIds?: readonly string[], resetRound = false): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { round };
  return withRoundLock(target, dir, journal, sessionId, 'prune-round-error', fields, () => {
    const read = readDoc(dir);
    if (read.transient) {
      return refusePublish(dir, read.reason ?? 'unreadable', journal, sessionId,
        'prune-round-error', fields);
    }
    const prior = read.doc;
    const appends = prior['appends'];
    const released = new Set(releasedUnitIds);
    // ISSUE-1391: the prior list is read through the same per-entry reader the
    // public read uses, so one unreadable entry costs that entry and not the
    // ids beside it — the merge below would otherwise publish their loss.
    const priorWithheld: readonly string[] | undefined = prior['withheldUnitIds'] === undefined
      ? undefined : withheldOf(prior, undefined, undefined);
    const withheld = withheldUnitIds === undefined
      ? priorWithheld
      : (() => {
        const merged = new Set((priorWithheld ?? []).filter(id => !released.has(id)));
        for (const id of withheldUnitIds) {
          if (id.length > 0 && !released.has(id)) merged.add(id);
        }
        return [...merged];
      })();
    // ADR-0101/ISSUE-1128: an undefined argument preserves the rows this writer
    // does not own; an explicit list merges by unit id, so a row another mount
    // added survives, and `releasedUnitIds` drops only the rows this pass
    // released. A malformed prior row is skipped by the reader (ISSUE-1391), so
    // the rows beside it still merge and only it leaves the file.
    const kept = keptUnits === undefined
      ? keptOf({ keptUnits: prior['keptUnits'] }, undefined, undefined)
      : dedupeKept([
        ...keptOf({ keptUnits: prior['keptUnits'] }, undefined, undefined)
          .filter(row => !released.has(row.unitId)),
        ...keptUnits.filter(row => !released.has(row.unitId)),
      ]);
    // ISSUE-475: the ordinal is a session fact, so a latch-only write must not
    // regress one a child or peer writer already completed. The file's value
    // and the caller's are merged by taking the higher; the fork clear is the
    // one writer that resets (it drops the parent's copied ordinal by name).
    const priorRoundValue = prior['round'];
    const priorRound = typeof priorRoundValue === 'number'
      && Number.isSafeInteger(priorRoundValue) && priorRoundValue >= 0
      ? priorRoundValue : 0;
    const nextRound = resetRound ? round : Math.max(priorRound, round);
    // ISSUE-1150: the trigger is a fact only a writer that changed it publishes.
    // `undefined` leaves the file's value in place (the same rule the two lists
    // follow); `null` is the fork clear's by-name drop; a supplied state
    // replaces the fact whole.
    const nextTrigger = trigger === undefined
      ? (prior['trigger'] === undefined ? {} : { trigger: prior['trigger'] })
      : trigger === null ? {} : { trigger };
    // ISSUE-1170: the carrier is not this writer's fact. `resetRound` is the
    // fork clear, which drops the parent's copied sums; every other round write
    // carries this session's block forward (unknown keys are dropped).
    const carriedCremated = resetRound
      ? {} : carriedCrematedFactOf(prior, sessionId, journal);
    return publishDoc(dir, { round: nextRound,
      ...nextTrigger,
      ...carriedCremated,
      ...(withheld === undefined || withheld.length === 0 ? {} : { withheldUnitIds: withheld }),
      ...(kept.length === 0 ? {} : { keptUnits: kept }),
      ...(typeof prior['tableAskFired'] === 'boolean'
        ? { tableAskFired: prior['tableAskFired'] } : {}),
      ...(Array.isArray(appends) ? { appends } : {}) },
    journal, sessionId, 'prune-round-error', fields);
  });
}

/**
 * Whether this session's depth table has already left its first ask
 * (ISSUE-508), read from the same per-session file as the round, the latch and
 * the entry flag. An absent, corrupt or non-boolean value reads `false`: the
 * safe failure is to state the first-ask share once more, never to claim a
 * history the file cannot prove. A fork starts false — the parent's table
 * history is not the child's.
 */
export function readTableAskFired(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return false;
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'tableAskFired', read.reason);
    return false;
  }
  const fired = read.doc['tableAskFired'];
  if (fired === undefined) return false;
  if (typeof fired === 'boolean') return fired;
  nameReadRefusal(journal, sessionId, 'tableAskFired',
    'the tableAskFired record is structurally invalid; reading it as absent');
  return false;
}

/**
 * Record that this session's depth table has asked at least once (ISSUE-508),
 * preserving the round, the latch and the pending appends the same file
 * carries. One boolean on the existing per-session store — no new store and no
 * cap. Fail-open: a failed or lock-refused write journals
 * `prune-round-error` and the in-memory flag still serves this process; only
 * the restart durability waits.
 */
export function writeTableAskFired(target: ResolvedRacoonsStorage, fired: boolean,
  journal: MountJournal, sessionId: string): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { tableAskFired: fired };
  return withRoundLock(target, dir, journal, sessionId, 'prune-round-error', fields, () => {
    const read = readDoc(dir);
    if (read.transient) {
      return refusePublish(dir, read.reason ?? 'unreadable', journal, sessionId,
        'prune-round-error', fields);
    }
    const prior = read.doc;
    return publishDoc(dir, {
      ...(typeof prior['round'] === 'number' ? { round: prior['round'] } : {}),
      ...(typeof prior['trigger'] === 'object' && prior['trigger'] !== null
        ? { trigger: prior['trigger'] } : {}),
      ...(Array.isArray(prior['appends']) ? { appends: prior['appends'] } : {}),
      ...(Array.isArray(prior['withheldUnitIds'])
        ? { withheldUnitIds: prior['withheldUnitIds'] } : {}),
      ...(Array.isArray(prior['keptUnits']) ? { keptUnits: prior['keptUnits'] } : {}),
      ...carriedCrematedFactOf(prior, sessionId, journal),
      tableAskFired: fired,
    }, journal, sessionId, 'prune-round-error', fields);
  });
}

/**
 * The raw byte sums one tier's landed splices added this session (ISSUE-1170).
 * They are sums of the splice row's own `racoonsBytes` — `shadowed` is the
 * content text the span carried, `replacement` the text written in its place,
 * `superseded` the part of `shadowed` that was itself an earlier replacement,
 * and `removals` the number of shadowed rows. They are raw sums only: no net,
 * no gross verdict, and no subtraction is stored here. A reader that wants a
 * verdict derives it and owns that rule.
 */
export interface CrematedTierSums {
  readonly shadowed: number;
  readonly replacement: number;
  readonly superseded: number;
  readonly removals: number;
}

/**
 * One session's cremated-byte carrier: its identity, the raw sums each tier
 * landed, and the stamp of the last addition. `atMs` is the last write, not a
 * first-seen time, so an unrelated round write leaves it where it stood.
 */
export interface CrematedSums {
  readonly sessionId: string;
  readonly t2: CrematedTierSums;
  readonly t3: CrematedTierSums;
  readonly atMs: number;
}

const ZERO_TIER_SUMS: CrematedTierSums = Object.freeze({
  shadowed: 0, replacement: 0, superseded: 0, removals: 0,
});

/** Four non-negative safe integers, or null when the record is malformed. */
function tierSumsOf(value: unknown): CrematedTierSums | null {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as {
    readonly shadowed?: unknown; readonly replacement?: unknown;
    readonly superseded?: unknown; readonly removals?: unknown;
  };
  const sums = [row.shadowed, row.replacement, row.superseded, row.removals];
  if (!sums.every(field => typeof field === 'number'
    && Number.isSafeInteger(field) && field >= 0)) return null;
  return { shadowed: row.shadowed as number, replacement: row.replacement as number,
    superseded: row.superseded as number, removals: row.removals as number };
}

/** The all-zero carrier a missing, foreign or malformed block reads as. */
function zeroCrematedSums(sessionId: string): CrematedSums {
  return { sessionId, t2: ZERO_TIER_SUMS, t3: ZERO_TIER_SUMS, atMs: 0 };
}

/**
 * What one read of the cremated carrier proved: its sums, or why they are not
 * usable. `absent` and `partial` both leave the legacy raw reader at zero, but
 * only `partial` says a total must not be derived (ADR-0107 decision 4).
 */
type CrematedCarrierRead =
  | { readonly state: 'absent' | 'partial' }
  | { readonly state: 'valid'; readonly sums: CrematedSums };

/**
 * The carrier one document names for this session. Only the four sums per tier,
 * the identity and the stamp are rebuilt, so an unknown key a newer build wrote
 * is dropped rather than republished. A block stamped with another session id
 * is a fork's copied parent fact: it reads as absent, never as this session's
 * sums, because only a matching identity proves the additions were ours. A
 * present block this build cannot parse is partial: unknown, never zero.
 */
function crematedCarrierOf(doc: Record<string, unknown>, sessionId: string,
  journal: MountJournal | undefined): CrematedCarrierRead {
  const value = doc['cremated'];
  if (value === undefined) return { state: 'absent' };
  if (typeof value !== 'object' || value === null) {
    nameReadRefusal(journal, sessionId, 'cremated',
      'the cremated record is not an object; reading it as absent');
    return { state: 'partial' };
  }
  const record = value as {
    readonly sessionId?: unknown; readonly t2?: unknown;
    readonly t3?: unknown; readonly atMs?: unknown;
  };
  if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) {
    nameReadRefusal(journal, sessionId, 'cremated',
      'the cremated record has no session id; reading it as absent');
    return { state: 'partial' };
  }
  if (record.sessionId !== sessionId) return { state: 'absent' };
  const t2 = tierSumsOf(record.t2);
  const t3 = tierSumsOf(record.t3);
  const atMs = record.atMs;
  if (t2 === null || t3 === null
    || typeof atMs !== 'number' || !Number.isSafeInteger(atMs) || atMs < 0) {
    nameReadRefusal(journal, sessionId, 'cremated',
      'the cremated record is structurally invalid; reading it as absent');
    return { state: 'partial' };
  }
  return { state: 'valid', sums: { sessionId, t2, t3, atMs } };
}

/** The carrier's sums, or null when absent or unreadable; the legacy reader. */
function crematedOf(doc: Record<string, unknown>, sessionId: string,
  journal: MountJournal | undefined): CrematedSums | null {
  const carrier = crematedCarrierOf(doc, sessionId, journal);
  return carrier.state === 'valid' ? carrier.sums : null;
}

/**
 * The carrier fact a writer that does not own it republishes. A valid block is
 * rebuilt from the known fields (an unknown key a newer build wrote is dropped);
 * a partial one is republished exactly as it stands — never normalized or
 * zeroed — so the next reader still sees "unknown", not a known zero.
 */
function carriedCrematedFactOf(prior: Record<string, unknown>, sessionId: string,
  journal: MountJournal | undefined): Record<string, unknown> {
  const carried = crematedCarrierOf(prior, sessionId, journal);
  if (carried.state === 'valid') return { cremated: carried.sums };
  return carried.state === 'partial' ? { cremated: prior['cremated'] } : {};
}

/**
 * The raw T2/T3 splice sums this session's carrier holds (ISSUE-1170). A
 * missing file, a foreign session id (a fork's copied parent block before its
 * clear), a corrupt document or a malformed block all read as zeros stamped
 * with the caller's session id: the safe failure is "nothing proven cremated",
 * never "trust another session's bytes". A malformed block is named; a foreign
 * one is not, because a fork's copied file is an expected state, not a defect.
 */
export function readCrematedSums(target: ResolvedRacoonsStorage, sessionId: string,
  journal?: MountJournal): CrematedSums {
  const dir = sessionDirOf(target);
  if (dir === null) return zeroCrematedSums(sessionId);
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'cremated', read.reason);
    return zeroCrematedSums(sessionId);
  }
  return crematedOf(read.doc, sessionId, journal) ?? zeroCrematedSums(sessionId);
}

/**
 * One session's raw T2/T3 sums plus whether a present carrier was unreadable
 * (ADR-0107 decision 4). A missing file, an absent block or a foreign session
 * identity is a known zero: no additions were proven for this session, and a
 * fork's copied parent block is an expected state. A corrupt document or a
 * malformed block is partial: the raw sums stay the safe zero for legacy
 * readers, but a net total must not be derived from them.
 */
export interface CrematedTierRead {
  readonly t2: CrematedTierSums;
  readonly t3: CrematedTierSums;
  readonly partial: boolean;
}

/** Read one session's T2/T3 sums with the partial marker the counter needs. */
export function readCrematedTierRead(target: ResolvedRacoonsStorage, sessionId: string,
  journal?: MountJournal): CrematedTierRead {
  const zero: CrematedTierRead = {
    t2: ZERO_TIER_SUMS, t3: ZERO_TIER_SUMS, partial: false,
  };
  const dir = sessionDirOf(target);
  if (dir === null) return zero;
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'cremated', read.reason);
    return { ...zero, partial: true };
  }
  const carrier = crematedCarrierOf(read.doc, sessionId, journal);
  if (carrier.state === 'valid') {
    return { t2: carrier.sums.t2, t3: carrier.sums.t3, partial: false };
  }
  return carrier.state === 'partial' ? { ...zero, partial: true } : zero;
}

/**
 * Add one landed splice's raw byte sums to this session's carrier (ISSUE-1170).
 * Called only after the replacement row landed: a refused splice has no row and
 * adds nothing. The tier's four raw sums are added in place; the other tier,
 * the identity and every fact another writer owns (`round`, `trigger`, the two
 * ask flags, the two kept/withheld lists, the pending appends) ride along
 * unchanged, published atomically under the ledger lock. `atMs` is the last
 * addition's stamp; a caller may pin it (tests), and an absent value takes now.
 * Fail-soft: a lock refusal, transient read or failed publish journals
 * `prune-round-error` and returns false; the splice has already landed, so only
 * the counter's restart durability waits.
 */
export function addCrematedSums(target: ResolvedRacoonsStorage, sessionId: string,
  tier: 't2' | 't3', delta: CrematedTierSums, journal: MountJournal,
  atMs?: number): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { cremated: tier };
  const deltaFields = [delta.shadowed, delta.replacement, delta.superseded, delta.removals];
  if (!deltaFields.every(field => typeof field === 'number'
    && Number.isSafeInteger(field) && field >= 0)) {
    journal('prune-round-error', { sessionId, ...fields, refused: true,
      reason: 'the cremated adder is structurally invalid; no sums were written' });
    return false;
  }
  return withRoundLock(target, dir, journal, sessionId, 'prune-round-error', fields, () => {
    const read = readDoc(dir);
    if (read.transient) {
      return refusePublish(dir, read.reason ?? 'unreadable', journal, sessionId,
        'prune-round-error', fields);
    }
    const prior = read.doc;
    const carrier = crematedCarrierOf(prior, sessionId, journal);
    if (carrier.state === 'partial') {
      // Refusing is safe: the caller ignores this return and the splice has
      // already landed. Publishing a normalized block would rebase the unknown
      // old sums to the newest delta and make them look known.
      journal('prune-round-error', { sessionId, ...fields, fact: 'cremated', refused: true,
        reason: 'the cremated record is malformed; refusing to add sums over a partial carrier' });
      return false;
    }
    const carried = carrier.state === 'valid' ? carrier.sums : zeroCrematedSums(sessionId);
    const added = (base: CrematedTierSums): CrematedTierSums => ({
      shadowed: base.shadowed + delta.shadowed,
      replacement: base.replacement + delta.replacement,
      superseded: base.superseded + delta.superseded,
      removals: base.removals + delta.removals,
    });
    return publishDoc(dir, {
      ...preservedFactsOf(prior),
      cremated: {
        sessionId,
        t2: tier === 't2' ? added(carried.t2) : carried.t2,
        t3: tier === 't3' ? added(carried.t3) : carried.t3,
        atMs: atMs ?? Date.now(),
      },
    }, journal, sessionId, 'prune-round-error', fields);
  });
}

/** Every fact a carrier write does not own, republished as the file holds it. */
function preservedFactsOf(prior: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(typeof prior['round'] === 'number' ? { round: prior['round'] } : {}),
    ...(typeof prior['trigger'] === 'object' && prior['trigger'] !== null
      ? { trigger: prior['trigger'] } : {}),
    ...(typeof prior['tableAskFired'] === 'boolean'
      ? { tableAskFired: prior['tableAskFired'] } : {}),
    ...(Array.isArray(prior['withheldUnitIds'])
      ? { withheldUnitIds: prior['withheldUnitIds'] } : {}),
    ...(Array.isArray(prior['keptUnits']) ? { keptUnits: prior['keptUnits'] } : {}),
    ...(Array.isArray(prior['appends']) ? { appends: prior['appends'] } : {}),
  };
}

/**
 * The scale of the reading a latch baseline was set from (ISSUE-894). The
 * local estimate and the host's billed prompt are different scales, so a
 * baseline remembers which one it is: a restart must not judge a host-scale
 * baseline with a local reading, nor the other way round. 'local' is a fresh
 * session that crossed before any usage row; 'host' is the steady state.
 */
export type TriggerReadingScale = 'host' | 'local';

/**
 * A stored latch state, plus the scale its baseline was set from. The scale is
 * an extra key in the same JSON object, so every writer that republishes the
 * `trigger` fact carries it unchanged. A file written before the scale existed
 * has none; a reader with a baseline in it treats the baseline as host tokens
 * (the steady-state shape live runs wrote).
 */
export interface StoredTriggerState extends PruneWindowTriggerState {
  readonly scale?: TriggerReadingScale;
  /**
   * ISSUE-1377 (survey fault 5): the context window and the model the restored
   * baseline was measured under. A resume on a smaller window or another model
   * judges an out-of-scale baseline against the new lines without one, so the
   * pair rides the same record and the first boundary revalidates it.
   */
  readonly windowTokens?: number;
  readonly windowModel?: string;
}

/**
 * ISSUE-1402: every key a stored latch carries, so the one comparison of two
 * stored states cannot forget a field a later record adds (ISSUE-980 lost
 * `t2Queued`, ISSUE-1061 `scale`). The `satisfies` clause below fails when this
 * list names a key the type does not have; the alias after it fails when the
 * type gains a key this list does not name.
 */
export const STORED_TRIGGER_FIELDS = [
  'lastFireUsage', 'belowSinceFire', 'baselinePending', 'baselineReason',
  't1Count', 't2Count', 't1Failed45', 't2Queued', 't3Pending', 'rebuildBaseline',
  'pointBaselineConsumed', 'pointFireConsumed', 'lineArmBaseline',
  'baselineFromEstimate', 'baselineOverPassLine', 'baselineFromCompaction',
  'scale', 'windowTokens', 'windowModel',
] as const satisfies readonly (keyof StoredTriggerState)[];

/** A field added to `StoredTriggerState` and not to `STORED_TRIGGER_FIELDS`. */
type AssertNever<T extends never> = T;
export type StoredTriggerFieldsAreTotal =
  AssertNever<Exclude<keyof StoredTriggerState, (typeof STORED_TRIGGER_FIELDS)[number]>>;

/**
 * The latch snapshot a writer publishes, tagged with its baseline's scale. A
 * null scale writes no key: there is no baseline to judge, so no scale to
 * state.
 */
export function withTriggerScale(state: PruneWindowTriggerState,
  scale: TriggerReadingScale | null,
  stamp?: { readonly windowTokens: number | null; readonly model: string | null }):
StoredTriggerState {
  const base = scale === null ? { ...state } : { ...state, scale };
  // ISSUE-1377 (survey fault 5): the window and model the baseline was measured
  // under ride every trigger write, so no writer can publish a baseline without
  // them and a resume can revalidate the pair.
  if (stamp === undefined) return base;
  return {
    ...base,
    ...(stamp.windowTokens === null ? {} : { windowTokens: stamp.windowTokens }),
    ...(stamp.model === null ? {} : { windowModel: stamp.model }),
  };
}

/**
 * The latch state this session's file carries (ISSUE-336), or null when none
 * is readable: no file, a pre-336 round-only file, a corrupt file, or a
 * malformed `trigger` value all read as null. The safe failure is "start with
 * a fresh latch", never "trust garbage" — the same rule the round read follows.
 */
export function readPruneTriggerState(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): StoredTriggerState | null {
  const dir = sessionDirOf(target);
  if (dir === null) return null;
  const read = readDoc(dir);
  if (read.reason !== undefined) {
    nameReadRefusal(journal, sessionId, 'trigger', read.reason);
    return null;
  }
  return triggerOf(read.doc, journal, sessionId);
}

/** The latch a document names; a present bad value is refused, never trusted. */
function triggerOf(doc: Record<string, unknown>, journal: MountJournal | undefined,
  sessionId: string | undefined): StoredTriggerState | null {
  const trigger = doc['trigger'];
  if (trigger === undefined) return null;
  if (typeof trigger !== 'object' || trigger === null) {
    nameReadRefusal(journal, sessionId, 'trigger',
      'the trigger record is structurally invalid; reading it as absent');
    return null;
  }
  const state = trigger as {
    readonly lastFireUsage?: unknown;
    readonly belowSinceFire?: unknown;
    readonly baselinePending?: unknown;
    readonly baselineReason?: unknown;
    readonly t1Count?: unknown;
    readonly t2Count?: unknown;
    readonly t1Failed45?: unknown;
    readonly t2Queued?: unknown;
    readonly t3Pending?: unknown;
    readonly rebuildBaseline?: unknown;
    readonly pointBaselineConsumed?: unknown;
    readonly pointFireConsumed?: unknown;
    readonly lineArmBaseline?: unknown;
    readonly baselineFromEstimate?: unknown;
    readonly baselineOverPassLine?: unknown;
    readonly baselineFromCompaction?: unknown;
    readonly scale?: unknown;
    readonly windowTokens?: unknown;
    readonly windowModel?: unknown;
  };
  const usage = state.lastFireUsage;
  const validUsage = usage === null
    || (typeof usage === 'number' && Number.isSafeInteger(usage) && usage >= 0);
  const baselineReason = state.baselineReason;
  // ISSUE-1390: the writer marks the baseline a completed fold leaves as
  // 'post-t2', and this reader refused that value as invalid, which refused the
  // WHOLE record: a restart after any fold lost the latch, its counters, its
  // queue and its window stamp. `restore` has always accepted the value.
  const validBaselineReason = baselineReason === undefined || baselineReason === null
    || baselineReason === 'pass' || baselineReason === 'post-t1'
    || baselineReason === 'post-t2' || baselineReason === 'cold';
  const t1Count = state.t1Count;
  const validT1Count = t1Count === undefined
    || (typeof t1Count === 'number' && Number.isSafeInteger(t1Count) && t1Count >= 0);
  const t2Count = state.t2Count;
  const validT2Count = t2Count === undefined
    || (typeof t2Count === 'number' && Number.isSafeInteger(t2Count) && t2Count >= 0);
  const t1Failed45 = state.t1Failed45;
  const validT1Failed45 = t1Failed45 === undefined || typeof t1Failed45 === 'boolean';
  // ADR-0099 R-A: the explicit queue is read and validated here. A file
  // written before the field existed omits it, and only then does the latch
  // derive the queue from `t1Failed45` (the same T2-line miss that armed it).
  const t2Queued = state.t2Queued;
  const validT2Queued = t2Queued === undefined || typeof t2Queued === 'boolean';
  // ISSUE-1390: the fold's owed summary is written on every completed fold and
  // is one of the two terms that hold tier 1 while the fold is queued, so a
  // restart that dropped it released a hold the latch had set. Absent means
  // false, so a file written before the field restores as before.
  const t3Pending = state.t3Pending;
  const validT3Pending = t3Pending === undefined || typeof t3Pending === 'boolean';
  // ADR-0104: the rebuild mark is optional; absent means false.
  const rebuildBaseline = state.rebuildBaseline;
  const validRebuildBaseline = rebuildBaseline === undefined
    || typeof rebuildBaseline === 'boolean';
  // ISSUE-1180 C1: the mark is optional; absent means false. A restart that
  // drops it would treat a baseline at the host point as a lowered-point
  // crossing again.
  const pointBaselineConsumed = state.pointBaselineConsumed;
  const validPointBaselineConsumed = pointBaselineConsumed === undefined
    || typeof pointBaselineConsumed === 'boolean';
  // ISSUE-1200: the cap-fire latch is optional; absent means false. It is the
  // fact that lets a resumed cap stay consumed without persisting the point.
  const pointFireConsumed = state.pointFireConsumed;
  const validPointFireConsumed = pointFireConsumed === undefined
    || typeof pointFireConsumed === 'boolean';
  // ISSUE-1286: the arm-baseline mark. Absent means false.
  const lineArmBaseline = state.lineArmBaseline;
  const validLineArmBaseline = lineArmBaseline === undefined
    || typeof lineArmBaseline === 'boolean';
  // ISSUE-1351: whether the baseline came from a local estimate. Absent means
  // false, so a latch file written before the field keeps the ISSUE-1334 drop
  // rule, which is what that file's baseline was measured under.
  const baselineFromEstimate = state.baselineFromEstimate;
  const validBaselineFromEstimate = baselineFromEstimate === undefined
    || typeof baselineFromEstimate === 'boolean';
  // ISSUE-1390: the tier-1 stand-down verdict and the compaction exemption ride
  // the baseline, so a restart keeps what the running latch answered. Absent
  // means false (a file written before the fields).
  const baselineOverPassLine = state.baselineOverPassLine;
  const validBaselineOverPassLine = baselineOverPassLine === undefined
    || typeof baselineOverPassLine === 'boolean';
  const baselineFromCompaction = state.baselineFromCompaction;
  const validBaselineFromCompaction = baselineFromCompaction === undefined
    || typeof baselineFromCompaction === 'boolean';
  // ISSUE-894: a present scale must be one of the two known values. An
  // unrecognized one is named and read as absent, which a reader with a
  // baseline treats as host tokens (the safe direction: it waits for a host
  // row instead of letting a local reading judge the baseline).
  const scale = state.scale;
  const validScale = scale === undefined || scale === 'host' || scale === 'local';
  if (scale !== undefined && !validScale) {
    nameReadRefusal(journal, sessionId, 'trigger',
      'the baseline scale is not "host" or "local"; reading it as host tokens');
  }
  if (!validUsage || typeof state.belowSinceFire !== 'boolean'
    || typeof state.baselinePending !== 'boolean'
    || !validBaselineReason || !validT1Count || !validT2Count || !validT1Failed45
    || !validT2Queued || !validT3Pending || !validRebuildBaseline || !validPointBaselineConsumed
    || !validPointFireConsumed || !validLineArmBaseline || !validBaselineFromEstimate
    || !validBaselineOverPassLine || !validBaselineFromCompaction) {
    nameReadRefusal(journal, sessionId, 'trigger',
      'the trigger record is structurally invalid; reading it as absent');
    return null;
  }
  return {
    lastFireUsage: usage,
    belowSinceFire: state.belowSinceFire,
    baselinePending: state.baselinePending,
    ...(baselineReason === undefined ? {} : { baselineReason }),
    ...(t1Count === undefined ? {} : { t1Count }),
    ...(t2Count === undefined ? {} : { t2Count }),
    ...(t1Failed45 === undefined ? {} : { t1Failed45 }),
    ...(t2Queued === undefined ? {} : { t2Queued }),
    ...(t3Pending === true ? { t3Pending: true } : {}),
    ...(rebuildBaseline === true ? { rebuildBaseline: true } : {}),
    ...(pointBaselineConsumed === true ? { pointBaselineConsumed: true } : {}),
    ...(pointFireConsumed === true ? { pointFireConsumed: true } : {}),
    ...(lineArmBaseline === true ? { lineArmBaseline: true } : {}),
    ...(baselineFromEstimate === true ? { baselineFromEstimate: true } : {}),
    ...(baselineOverPassLine === true ? { baselineOverPassLine: true } : {}),
    ...(baselineFromCompaction === true ? { baselineFromCompaction: true } : {}),
    ...(validScale && scale !== undefined ? { scale: scale as TriggerReadingScale } : {}),
    // ISSUE-1377: a malformed stamp is read as absent, never repaired: a stamp
    // nobody wrote cannot revalidate anything, and the baseline then keeps the
    // rule it was written under.
    ...(typeof state.windowTokens === 'number' && Number.isSafeInteger(state.windowTokens)
      && state.windowTokens > 0 ? { windowTokens: state.windowTokens } : {}),
    ...(typeof state.windowModel === 'string' && state.windowModel.length > 0
      ? { windowModel: state.windowModel } : {}),
  };
}

/**
 * One generated record a committed append owes the host (ISSUE-374). The
 * bytes ride as base64 so the JSON file stays lossless for any record body;
 * `recordId` is the stable identity `publishAppend` deduplicates by, so a
 * replay never duplicates a record the host already holds.
 */
export interface DurableAppendRecord {
  readonly recordId: string;
  readonly bytesBase64: string;
}

/**
 * The pending-append intent this session's file carries (ISSUE-374), in
 * commit order, or `[]` when none is readable: no file, a file without the
 * fact, or any malformed record all read as empty. The safe failure is "the
 * in-memory queue is the whole truth", never "trust garbage" — the same rule
 * the round and latch reads follow. A record whose base64 does not round-trip
 * is malformed: dropping the whole fact is the fail-open answer, never a
 * half-decoded body on the host's wire.
 *
 * A malformed record is named (ISSUE-430): when the caller supplies a journal,
 * one `pending-append-corrupt` line reports the record's position and defect
 * before the empty list is returned, so a fresh process's corrupt intent is
 * visible instead of silently reading as "nothing owed".
 */
export function readPendingAppends(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): DurableAppendRecord[] {
  return readPendingAppendsOrNull(target, journal, sessionId) ?? [];
}

/**
 * ISSUE-1401: the same read, keeping the difference between "nothing is owed"
 * and "the document could not be read". A refusal or a malformed record is the
 * second answer. A caller that latches its one replay on the first empty list
 * would make a fail-open read final, and the records it never published would
 * wait for a restart; that caller reads this one and retries on null instead.
 */
export function readPendingAppendsOrNull(target: ResolvedRacoonsStorage,
  journal?: MountJournal, sessionId?: string): DurableAppendRecord[] | null {
  const dir = sessionDirOf(target);
  if (dir === null) return [];
  try {
    const read = readDoc(dir);
    if (read.reason !== undefined) {
      nameReadRefusal(journal, sessionId, 'appends', read.reason);
      return null;
    }
    return appendsOf(read.doc, journal, sessionId);
  } catch {
    return null;
  }
}

/** The append records one document carries; a malformed record reads as null. */
function appendsOf(doc: Record<string, unknown>, journal: MountJournal | undefined,
  sessionId: string | undefined): DurableAppendRecord[] | null {
  const appends = doc['appends'];
  if (!Array.isArray(appends)) return [];
  const records: DurableAppendRecord[] = [];
  for (const [index, value] of appends.entries()) {
    const malformed = (detail: string): null => {
      journal?.('pending-append-corrupt', { sessionId, position: index, detail });
      return null;
    };
    if (typeof value !== 'object' || value === null) return malformed('record is not an object');
    const record = value as { readonly recordId?: unknown; readonly bytesBase64?: unknown };
    if (typeof record.recordId !== 'string' || typeof record.bytesBase64 !== 'string') {
      return malformed('record is missing a string recordId or bytesBase64');
    }
    const bytes = Buffer.from(record.bytesBase64, 'base64');
    if (bytes.toString('base64') !== record.bytesBase64) {
      return malformed('bytesBase64 does not round-trip');
    }
    records.push({ recordId: record.recordId, bytesBase64: record.bytesBase64 });
  }
  return records;
}

/**
 * Publish the pending-append intent (ISSUE-374), preserving the round and latch
 * facts the file already carries. The record list merges with the file's rows
 * under the lock (ISSUE-1125): a record another mount committed is kept, a
 * record this call names replaces its stored copy, and `settledRecordIds` names
 * the records this call flushed so only its own leave. An empty merge removes
 * the fact. Published atomically through the same temp+rename as every other
 * fact, under the ledger lock (ISSUE-905); a failed write journals
 * `append-persist-error` and returns false — the in-memory queue still flushes
 * this process (ISSUE-342), only the durability across a restart is lost.
 */
export function writePendingAppends(target: ResolvedRacoonsStorage,
  records: readonly DurableAppendRecord[], journal: MountJournal, sessionId: string,
  settledRecordIds: readonly string[] = []): boolean {
  const dir = sessionDirOf(target);
  if (dir === null) return true;
  const fields = { pending: records.length };
  return withRoundLock(target, dir, journal, sessionId, 'append-persist-error', fields, () => {
    const read = readDoc(dir);
    if (read.transient) {
      return refusePublish(dir, read.reason ?? 'unreadable', journal, sessionId,
        'append-persist-error', fields);
    }
    const prior = read.doc;
    const settled = new Set(settledRecordIds);
    const mine = new Map(records.map(row => [row.recordId, row] as const));
    // ISSUE-1401: a document whose records do not decode contributes nothing to
    // the merge, exactly as the fail-open list did before (drop the copy).
    const merged = (appendsOf(prior, journal, sessionId) ?? [])
      .filter(row => !settled.has(row.recordId))
      .map(row => mine.get(row.recordId) ?? row);
    const written = new Set(merged.map(row => row.recordId));
    for (const row of records) {
      if (settled.has(row.recordId) || written.has(row.recordId)) continue;
      written.add(row.recordId);
      merged.push(row);
    }
    return publishDoc(dir, {
      ...(typeof prior['round'] === 'number' ? { round: prior['round'] } : {}),
      ...(typeof prior['trigger'] === 'object' && prior['trigger'] !== null
        ? { trigger: prior['trigger'] } : {}),
      ...(typeof prior['tableAskFired'] === 'boolean'
        ? { tableAskFired: prior['tableAskFired'] } : {}),
      ...(Array.isArray(prior['withheldUnitIds'])
        ? { withheldUnitIds: prior['withheldUnitIds'] } : {}),
      ...(Array.isArray(prior['keptUnits']) ? { keptUnits: prior['keptUnits'] } : {}),
      // ISSUE-1170: an append write is not the carrier's owner either.
      ...carriedCrematedFactOf(prior, sessionId, journal),
      ...(merged.length > 0 ? { appends: merged } : {}),
    }, journal, sessionId, 'append-persist-error', fields);
  });
}
