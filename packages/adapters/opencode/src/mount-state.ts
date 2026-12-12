/**
 * The opencode mount's durable state beside its ledger (ISSUE-448, ISSUE-409).
 *
 * Each session already owns one durable ledger at
 * `<root>/sessions/<segment>/ledger.sqlite` (`storage.ts`). This module keeps the
 * two facts that must survive a process boundary but are not ledger events, in
 * a sibling `mount-state.json` under the same session directory:
 *
 *   - `install` — the mount identity this session's durable state belongs to:
 *     a generation, the install wall time, the tool-result node ids present at
 *     the first mount (identity evidence, never an eligibility gate — ADR-0069)
 *     and the session id it was installed for. A remount reads it to know the
 *     state is its own (a restart) rather than a fork's copy of a parent's
 *     state, and a fork does not restore the parent's ask identity
 *     (ISSUE-521 items 1 and 7; the dsh `install` fact).
 *   - `receipts` — the host receipts this port minted for applied removals. The
 *     in-process map dies with the process; the file lets a remount resolve a
 *     prepared ledger row the previous process landed instead of reading
 *     `unknown` and blocking recovery forever (ISSUE-448; ADR-0064).
 *   - `ask` — the ask identity that was claimed or answered: the revision
 *     claims, the unit claims, the removal verdicts an apply owes, and the
 *     window units whose record landed or whose catch returned them to
 *     pending. A restart rebuilds them instead of
 *     re-asking a claimed unit or losing an unapplied verdict (ISSUE-409;
 *     ADR-0063), and reads the landed list so a skipped record window is
 *     re-applied or re-asked (ISSUE-1080). A whole-unit `forgetall` stops
 *     being owed once its ledger `applied` row lands, because the banked row
 *     re-applies it; a partial `keeplines` is RETAINED, because only the
 *     verdict can reconstruct the kept lines on a rebuilt request or a remount
 *     (ISSUE-509).
 *   - `tiers` — the opencode tiered ladder's durable state (ADR-0095; design
 *     §6): the raw-message anchors of the T2 fold and the T3 summaries, the
 *     trigger snapshot, and the meter scale. It is optional, so a file written
 *     before the ladder existed reads cleanly, and every writer here spreads
 *     the document it read, so a writer that owns another fact never drops it.
 *
 * Every writer reads the current document, replaces only the fact it owns and
 * republishes the whole file atomically (temp + rename), so a kill mid-write
 * tears only the temp and every other fact is preserved. Reads are fail-open:
 * an absent or corrupt document reads as "nothing durable yet", never as a
 * licence to trust garbage. A write failure is returned to the caller so the
 * mount can name it; it never throws.
 *
 * ISSUE-563: two mounts of one durable root (two terminals) now share this file.
 * The read-modify-write therefore runs under the session ledger's own
 * cross-process write lock, so neither mount can publish a document built from a
 * read that missed the other's fact.
 */
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ApplyReceipt, BaselineReason, NodeId, PruneWindowTriggerState, RecallId, Sha256,
  ToolCallId, UnitId, WireAnswer,
} from '@cremator/core';
import type { StorageTarget } from './storage.js';
import type { PendingWindowUnit, WindowUnitAddress } from './window-state.js';

/** The state file's name, beside `ledger.sqlite` and `blobs/`. */
export const MOUNT_STATE_FILE = 'mount-state.json';

/**
 * The schema version this build writes and the only one it reads (ISSUE-472).
 * A document tagged with another version is a different writer's format: the
 * readers refuse it by name instead of reading it as an empty record, so an
 * upgrade skew is observable and never silently re-opens a settled unit.
 */
export const MOUNT_STATE_VERSION = 1;

/** A per-process token so two writes never stage the same temp name. */
let tempSeq = 0;

/**
 * One ask verdict an apply still owes, with the node it addressed. A
 * `forgetall` is a whole-unit removal; a partial `keeplines` is a line-level
 * removal whose kept lines only the verdict itself can reconstruct, so it stays
 * durable across a process boundary (ISSUE-509).
 */
export interface DurableAskVerdict {
  readonly unitId: string;
  readonly nodeId: string;
  readonly answer: WireAnswer;
}

/**
 * The durable install identity of one session (ISSUE-521 item 1, the dsh
 * `install` fact ported). It is identity evidence, never an eligibility gate
 * (ADR-0069): it says whether a mount is a fresh install, a restart of its own
 * state, or a fork holding a copy of another session's state, and the
 * `sessionId` it names is what stops a child restoring the parent's ask
 * identity (ISSUE-521 item 7).
 */
export interface DurableInstall {
  /** One per mount of this durable state; the first mount writes 1. */
  readonly generation: number;
  /** The wall time the first mount recorded, in ms. */
  readonly installedAtMs: number;
  /**
   * The tool-result node ids on the host surface at the first mount. Identity
   * evidence for a fork/clone (ADR-0069 decision 2); it gates no eligibility.
   */
  readonly preInstallNodeIds: readonly string[];
  /**
   * The session id this durable state was first installed for. A mount reading
   * a different id holds a fork's copy of a parent's state.
   */
  readonly sessionId: string;
}

/** The ask identity a remount restores (ISSUE-409; ADR-0063). */
export interface DurableAskState {
  readonly revisions: readonly string[];
  readonly askedUnitIds: readonly string[];
  readonly retriedUnitIds: readonly string[];
  readonly refusedRetriedUnitIds: readonly string[];
  readonly verdicts: readonly DurableAskVerdict[];
  readonly deferredApply: boolean;
  readonly deferredFailures: number;
  /**
   * The table asks this session sent and had answered or refused with rows
   * (ISSUE-509). It picks the keep-share line: `0` states 70 percent, every
   * later value states 40 percent. A process boundary keeps it, so a resumed
   * segment does not restate the first ask's share. Absent in an older file
   * reads as `0` (fail-open: the share line is advisory and blocks nothing).
   */
  readonly askFires: number;
  /**
   * The units a T1 pass kept whole (ADR-0101; ISSUE-990), so the T2 fold
   * carries their live content and a restart keeps carrying it. It is the same
   * fact dsh keeps in `prune-round.json`; an absent value in an older file
   * reads as empty, the same fail-open rule `askFires` follows.
   */
  readonly keptUnits: readonly DurableKeptUnit[];
  /**
   * The window units whose record landed (ISSUE-1080), in the same shape the
   * mount stores in memory. A landing appends them, a case-3 catch removes
   * them; a restart reads them so a host that skipped the record window has
   * its returning bytes taken out and the unit re-asked, exactly as the
   * process that landed the record would. Absent in an older file reads as
   * empty; a malformed row is named and read as absent, never as a refusal of
   * the sibling claims and verdicts.
   */
  readonly windowLanded: readonly PendingWindowUnit[];
  /**
   * The pending window units whose stored verdict cannot reconstruct them
   * (ISSUE-1101), in the same shape the mount stores in memory. The case-3
   * catch moves a landed unit back to `windowPending`, and its verdict was
   * already deleted at the landing; without this fact a restart reads a unit
   * that is claimed but in neither window list. The unit's claim is still
   * durable, so open restores it beside `askedUnitIds` and the record lane
   * asks for it again. A unit that still has a verdict is left out: the
   * ISSUE-1071 replay re-banks it from that verdict. The catch empties the
   * landed list and writes this one in the same persist, and a landing empties
   * it. Absent in an older file reads as empty; a malformed row is named and
   * read as absent, never as a refusal of the sibling claims and verdicts.
   */
  readonly windowPending: readonly PendingWindowUnit[];
}

/**
 * One unit a T1 pass kept whole (ADR-0101; ISSUE-990). `unitId` is the
 * content's identity, so a changed body mints a new id and the old keep no
 * longer names it. `nodeId` is the live row the T2 fold resolves the content
 * through (`oc:<sessionId>:tool:<callId>` for a result,
 * `oc:<sessionId>:args:<callId>` for a call's arguments), and `kind` says which
 * of the two it is. Reasoning is not a kind: the fold already carries non-blank
 * reasoning verbatim, so a row for it would add nothing. This is not a cap: the
 * list may hold any number of rows, and an applied removal deletes the row its
 * unit id names.
 */
export interface DurableKeptUnit {
  readonly unitId: string;
  readonly nodeId: string;
  readonly kind: 'tool-result' | 'tool-call-arguments';
}

/** One kept row's kind, in the two shapes the fold reads. */
const KEPT_UNIT_KINDS: ReadonlySet<string> = new Set(['tool-result', 'tool-call-arguments']);

interface MountDoc {
  readonly version?: number;
  readonly install?: DurableInstall;
  readonly receipts?: readonly ApplyReceipt[];
  readonly ask?: DurableAskState;
  /**
   * Optional because the ladder is off by default and predates this fact:
   * a document without it reads as "no tier state yet", never as garbage.
   */
  readonly tiers?: DurableTierState;
  /**
   * The running raw byte carrier for the dock counter (ISSUE-1170). Optional
   * for the same reason as `tiers`; absent reads as "nothing carried yet".
   */
  readonly cremated?: DurableCremated;
}

/**
 * One raw host message named by its id and content hash (design §6). Anchors
 * name host-array raw messages only, never a spliced record, and never a
 * position key: a rebuilt request may move a message, but its id and bytes are
 * the durable identity.
 */
export interface DurableTierAnchor {
  readonly id: string;
  readonly sha256: string;
}

/**
 * One folded or summarized raw span. `startAnchor` is the first shadowed raw
 * message and `endAnchor` is the first KEPT raw message after the span (the
 * message right after the shadowed prefix), so replay validates both ends
 * against the rebuilt raw history and never depends on a stored index.
 * `shadowedCount` is the number of raw messages the record replaces.
 * The byte facts are the C1 `utf8-content-text` unit: `shadowedByteCount` is
 * every exact content byte leaving the surface in this action — the raw
 * messages newly removed plus, when this action absorbs or drops a prior
 * record, that record's replacement text. `replacementByteCount` is the exact
 * bytes of the synthetic text written in their place, so net is
 * `shadowedByteCount - replacementByteCount`. `supersededReplacementBytes`
 * names the prior record's replacement text as a subset of
 * `shadowedByteCount` (a T2 fold absorbed by another T2, a fold dropped by a
 * T3); it is diagnostic and never added again. `removalCount` is the raw
 * messages newly removed by this action; the existing `shadowedCount` stays the
 * cumulative span count.
 * Optional because a record written before the fields existed carries none; an
 * absent field reads as "bytes unknown", never as zero.
 * `recallIds` names the recall ids the receipt lines inside the span carry
 * (ADR-0012 decision 2): the durable proof a covered unit's recall reports.
 * Optional because a record written before the field existed carries none; an
 * absent field reads as "no ids known", never as an error.
 */
export interface DurableTierSpanRecord {
  readonly text: string;
  readonly startAnchor: DurableTierAnchor;
  readonly endAnchor: DurableTierAnchor;
  readonly shadowedCount: number;
  readonly shadowedByteCount?: number;
  readonly replacementByteCount?: number;
  readonly supersededReplacementBytes?: number;
  readonly byteUnit?: 'utf8-content-text';
  readonly action?: 'fold' | 'summary';
  readonly removalCount?: number;
  readonly recallIds?: readonly string[];
}

/** One T3 summary at the head of the chain, ordered `part: 1..k`. */
export interface DurableTierSummaryRecord extends DurableTierSpanRecord {
  readonly part: number;
}

/** The schema version this build writes and the only one it reads for `tiers`. */
export const TIER_STATE_VERSION = 1;

/**
 * The tiered ladder's durable state (ADR-0095; design §6). `headAnchor` is the
 * first raw message of the whole chain — it must sit at the array head, or
 * right after a leading `system` message — and is null before the first
 * record. Summaries sit at the head in part order; a `fold`, when present,
 * follows the last summary.
 */
export interface DurableTierState {
  readonly version: 1;
  readonly headAnchor: DurableTierAnchor | null;
  readonly summaries: readonly DurableTierSummaryRecord[];
  readonly fold: DurableTierSpanRecord | null;
  readonly trigger: PruneWindowTriggerState;
  /**
   * The last observed wire/local token ratio (`wire.inputTokens / local`),
   * or null when no wire reading has been seen. The ladder scales a local
   * estimate by it; null means "unknown", never a guessed 1 that gets stored.
   */
  readonly wirePerLocal: number | null;
  /** The shipped request revision the last wire reading belongs to. */
  readonly liveRevision: string | null;
  /**
   * The scale the trigger's baseline was measured on: `'host'` for a host-billed
   * prompt, `'local'` for this build's local estimate, or null when no baseline
   * has carried a scale yet (a fresh mount, or a record written before the tag).
   * Optional because the tag is newer than the record; no version bump changes
   * that. The reader normalizes an absent or unusable value to null and never
   * invents `'host'`; the ladder's use site owns that fallback
   * (`baselineScale ?? 'host'`; ADR-0104 decision 2).
   */
  readonly baselineScale?: 'host' | 'local' | null;
  /**
   * ISSUE-1441: the context window the trigger's baseline was measured under,
   * and the model that declared it. A restart compares them with the window and
   * model in force at its first boundary and re-arms the latch cold when either
   * moved, because a baseline measured against another scale cannot judge the
   * new one. Optional because the pair is newer than the record: an absent field
   * (an older file) and a value this build cannot use both read as absent, never
   * as an invented scale. The baseline itself still restores unchanged; only the
   * pair is missing, so the record is read and kept.
   */
  readonly windowTokens?: number;
  /** The model the window above was resolved for, as the mount's model key. */
  readonly windowModel?: string;
  /**
   * ADR-0105 decision 3 / ISSUE-1173: the durable queue was armed by an
   * observation in a way that has not yet been served to a host-compaction
   * hook. A restart keeps it, so the next hook can serve the queue even when
   * no step ask fires in the new mount. Cleared by the one successful consume,
   * never by a tier-1 fire or an at-rest observation. A file written before
   * the marker existed reads from the queue's own shape: an absent
   * `t2Queued` derived from `t1Failed45` was, by construction, an unserved
   * arm. An explicit `t2Queued` carries the marker only when the arm wrote it,
   * so a hand-seeded idle queue stays at rest.
   */
  readonly t2ArmUnserved?: boolean;
  /**
   * ADR-0122: a person pressed the popover's `T2 cremate now` item. The order
   * rides with the tier-2 queue the item arms, and its one effect is that a
   * fold that misses the line stops instead of buying the tier-3 summary the
   * host point would run. Spent by the compaction hook that serves it.
   */
  readonly manualT2?: boolean;
}

/**
 * The dock counter's running raw carrier (ISSUE-1170). Each tier's bytes and
 * the removal count are raw sums this adapter has applied, never a total
 * derived from the live fold chain: absorbing or dropping a record must not
 * move the carrier down, and the display verdict (gross vs net) is not stored
 * here. `sessionId` scopes the sums: a block written by another session (or
 * one without an id) merges as zeros, so a fork never inherits a parent's
 * count. `atMs` is the latest write timestamp carried, max-merged like the sums.
 */
export interface DurableCremated {
  readonly sessionId: string;
  readonly t1: number;
  readonly t2: number;
  readonly t3: number;
  readonly removals: number;
  readonly atMs: number;
}

/** A read's result: the usable document, or the reason a present one was refused. */
interface DocRead {
  readonly doc: MountDoc;
  readonly rejected?: string;
}

/** The sink a reader calls when a present document is refused (ISSUE-472). */
export type MountStateRejection = (message: string) => void;

/** A write's outcome. `message` names a failure; the mount journals it. */
export interface DurableWriteResult {
  readonly ok: boolean;
  readonly message?: string;
}

/** The session directory a durable target names, or null for a memory target. */
function sessionDirOf(target: StorageTarget): string | null {
  return target.kind === 'memory' ? null : dirname(target.databasePath);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * A pre-version document (ISSUE-472 wrote before the tag existed). It is read
 * as version 1 when its shape is this build's — an `ask` object or a
 * `receipts` array — so an upgrade does not discard claims a legacy build
 * wrote (ISSUE-484).
 */
function isLegacyMountDoc(value: Record<string, unknown>): boolean {
  return Array.isArray(value.receipts) || isRecord(value.ask) || isRecord(value.install);
}

/**
 * Read one document. An absent file is legitimately empty; a present file this
 * build cannot read — a transient `readFileSync` failure (Windows AV/EBUSY/
 * EPERM/EMFILE on a just-renamed file), bad JSON, not an object, or another
 * format version — is refused with its reason so the caller can journal it by
 * name and a writer refuses to merge over it (ISSUE-521 item 2; ISSUE-472).
 */
function readDoc(dir: string): DocRead {
  let raw: string;
  try {
    raw = fs.readFileSync(join(dir, MOUNT_STATE_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { doc: {} };
    return { doc: {}, rejected: 'the mount-state file could not be read: '
      + (error instanceof Error ? error.message : String(error)) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { doc: {}, rejected: 'the mount-state file is not valid JSON' };
  }
  if (!isRecord(parsed)) {
    return { doc: {}, rejected: 'the mount-state file is not a JSON object' };
  }
  if (parsed.version === undefined && isLegacyMountDoc(parsed)) {
    return { doc: { ...parsed, version: MOUNT_STATE_VERSION } as unknown as MountDoc };
  }
  if (parsed.version !== MOUNT_STATE_VERSION) {
    const seen = typeof parsed.version === 'number' ? String(parsed.version) : 'absent';
    return { doc: {}, rejected: `unknown mount-state format version ${seen}; `
      + `this build reads version ${String(MOUNT_STATE_VERSION)}` };
  }
  return { doc: parsed as unknown as MountDoc };
}

/**
 * Refuse a write over a document this build cannot read. Merging into the
 * discarded empty read would replace the other writer's file with this build's
 * version; the refusal is named instead, so "observable refusal" never becomes
 * "silent takeover" (ISSUE-484; ADR-0064 decision 1).
 */
function refuseWrite(dir: string, reason: string): DurableWriteResult {
  return { ok: false, message: `refusing to overwrite ${join(dir, MOUNT_STATE_FILE)}: ${reason}` };
}

/** Publish one complete document atomically; a failure is named, never thrown. */
function publishDoc(dir: string, doc: MountDoc): DurableWriteResult {
  const final = join(dir, MOUNT_STATE_FILE);
  const temp = `${final}.${String(process.pid)}.${String(tempSeq++)}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(temp,
      `${JSON.stringify({ ...doc, version: MOUNT_STATE_VERSION })}\n`, 'utf8');
    fs.renameSync(temp, final);
    return { ok: true };
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* the temp may never exist */ }
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * How long one state write waits for the session ledger's write lock. The value
 * is the ledger's own (`sqlite-ledger.ts` opens every ledger with
 * `busy_timeout = 5000`), so a held lock is waited out for exactly as long as a
 * ledger append is, and no state write is lost to contention it could have
 * waited out.
 */
const STATE_LOCK_TIMEOUT_MS = 5000;

/**
 * Run one read-modify-write under the ledger's cross-process write lock
 * (ISSUE-563). Two mounts of one root in different processes write this file;
 * without a lock each could publish a document whose read missed the other's
 * fact. `BEGIN IMMEDIATE` on this session's own `ledger.sqlite` is the mutex
 * every mount of the session already shares, and SQLite serializes it across
 * processes. The lock covers a synchronous section only, so no mount ever waits
 * on another mount's ledger work while holding it, and this process's own
 * ledger handle is never inside a transaction when a state write runs
 * (JavaScript is single-threaded). A lock that cannot be taken fails the write
 * by name, which the caller journals.
 */
function withLedgerLock(
  target: StorageTarget, write: () => DurableWriteResult,
): DurableWriteResult {
  if (target.kind !== 'durable') return write();
  const databasePath = target.databasePath;
  // No ledger file means no mount has opened this session here, so there is no
  // other writer of this session's state to interleave with.
  if (!fs.existsSync(databasePath)) return write();
  let db: DatabaseSync;
  try { db = new DatabaseSync(databasePath); }
  catch (error) { return lockFailure(target, error); }
  try {
    db.exec(`PRAGMA busy_timeout = ${String(STATE_LOCK_TIMEOUT_MS)}`);
    db.exec('BEGIN IMMEDIATE');
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* the write never started */ }
    return lockFailure(target, error);
  } finally {
    try { db.close(); } catch { /* the write's own result stands */ }
  }
}

/** The named failure of a state write that could not take the ledger lock. */
function lockFailure(target: StorageTarget, error: unknown): DurableWriteResult {
  const reason = error instanceof Error ? error.message : String(error);
  const dir = sessionDirOf(target);
  const path = dir === null ? MOUNT_STATE_FILE : join(dir, MOUNT_STATE_FILE);
  return { ok: false, message: `refusing to write ${path} without the ledger's `
    + `cross-process lock: ${reason}` };
}

/** One stored row this build cannot read: where it sits and why. */
interface MalformedRow {
  /** The row's zero-based position in the stored array. */
  readonly position: number;
  readonly detail: string;
}

/** The receipts fact as read; a malformed row is skipped, never fatal (ISSUE-906). */
interface ReceiptsRead {
  readonly rows: ApplyReceipt[];
  /** Rows skipped one at a time; every write keeps their raw entries (ISSUE-906). */
  readonly malformed: readonly MalformedRow[];
  /** Why the receipts record as a whole is unusable; only a non-array value is. */
  readonly rejected?: string;
}

/** One stored receipts row, or null when this build cannot read it. */
function parseReceiptRow(value: unknown): ApplyReceipt | null {
  if (!isRecord(value)) return null;
  if (typeof value.intentId !== 'string' || typeof value.sessionId !== 'string'
    || typeof value.baseRevision !== 'string' || typeof value.resultRevision !== 'string'
    || typeof value.applicationSha256 !== 'string' || !isCount(value.appliedAtMs)) {
    return null;
  }
  return value as unknown as ApplyReceipt;
}

/** The raw receipts array a write republishes, so unreadable entries survive it. */
function rawReceiptsOf(doc: MountDoc): readonly ApplyReceipt[] {
  return Array.isArray(doc.receipts) ? doc.receipts : [];
}

/** Name every receipts row the read skipped, through its own sink (ISSUE-906). */
function nameMalformedReceipts(
  malformed: readonly MalformedRow[], onSkippedRow?: MountStateRejection,
): void {
  for (const row of malformed) {
    onSkippedRow?.(`the receipts record holds ${row.detail} at position `
      + `${String(row.position + 1)}; skipping it`);
  }
}

/**
 * The receipts rows one document carries. A malformed row is skipped, named by
 * its position and kept raw for the next write (ISSUE-906): the valid siblings
 * still answer a prepared intent, so one unreadable neighbour does not hide
 * every row.
 */
function readReceiptsOf(doc: MountDoc): ReceiptsRead {
  const receipts = doc.receipts;
  if (receipts === undefined) return { rows: [], malformed: [] };
  if (!Array.isArray(receipts)) {
    return { rows: [], malformed: [], rejected: 'the receipts record is not an array' };
  }
  const rows: ApplyReceipt[] = [];
  const malformed: MalformedRow[] = [];
  for (const [position, value] of receipts.entries()) {
    const row = parseReceiptRow(value);
    if (row === null) malformed.push({ position, detail: 'a structurally invalid row' });
    else rows.push(row);
  }
  return { rows, malformed };
}

/**
 * The host receipts a previous process minted for this session (ISSUE-448).
 * A malformed row is named through `onSkippedRow` and skipped, and the valid
 * rows are returned (ISSUE-906); only a receipts record this build cannot read
 * as a whole is a refusal and names itself through `onReject`.
 */
export function readDurableReceipts(
  target: StorageTarget, onReject?: MountStateRejection,
  onSkippedRow?: MountStateRejection,
): ApplyReceipt[] {
  const dir = sessionDirOf(target);
  if (dir === null) return [];
  const read = readDoc(dir);
  if (read.rejected !== undefined) {
    onReject?.(read.rejected);
    return [];
  }
  const receipts = readReceiptsOf(read.doc);
  if (receipts.rejected !== undefined) {
    onReject?.(`${receipts.rejected}; reading it as absent`);
    return [];
  }
  nameMalformedReceipts(receipts.malformed, onSkippedRow);
  return receipts.rows;
}

/**
 * Record one applied receipt, replacing any earlier row for the same intent.
 * The port calls this at the host write, before the engine's own `applied`
 * ledger row, so a death in between leaves a durable receipt the remount can
 * answer from (ISSUE-448; ADR-0064).
 */
export function writeDurableReceipt(
  target: StorageTarget, receipt: ApplyReceipt,
): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    const prior = readReceiptsOf(read.doc);
    // ISSUE-521 item 2 still holds for a record this build cannot read as a
    // whole; ISSUE-906 makes a single unreadable row no longer such a record.
    // The raw row is republished verbatim, never dropped: only the valid row
    // that names this receipt is replaced, so one bad neighbour neither erases
    // its siblings nor refuses this write.
    if (prior.rejected !== undefined) return refuseWrite(dir, prior.rejected);
    const kept = rawReceiptsOf(read.doc).filter(value => {
      const row = parseReceiptRow(value);
      return row === null || row.intentId !== receipt.intentId;
    });
    return publishDoc(dir, { ...read.doc, receipts: [...kept, receipt] });
  });
}

/**
 * Drop one durable receipt once the ledger's own `applied` row supersedes it
 * (ISSUE-495, the dsh adapter's ISSUE-436 collection). The receipt exists only
 * for the crash window between the host write and that row (ISSUE-448); the
 * ledger is the record of record (ADR-0015), so the copy has no further reader.
 * Garbage collection of superseded state, not a cap: no count, age or budget is
 * introduced, and an empty set removes the `receipts` field whole. A failed
 * write is returned for the mount to journal, like every other mount-state
 * write; a write that would not change the file does not touch it.
 */
export function removeDurableReceipt(
  target: StorageTarget, intentId: string,
): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    const read1 = readReceiptsOf(read.doc);
    // A record this build cannot read as a whole is not read as "no receipt to
    // collect": the collection would republish the document without it
    // (ISSUE-521 item 2). ISSUE-906: a single unreadable row cannot name the
    // intent, so it is kept verbatim, and the collection proceeds over the
    // rows it can read.
    if (read1.rejected !== undefined) return refuseWrite(dir, read1.rejected);
    const prior = rawReceiptsOf(read.doc);
    const remaining = prior.filter(value => {
      const row = parseReceiptRow(value);
      return row === null || row.intentId !== intentId;
    });
    if (remaining.length === prior.length) return { ok: true };
    const { receipts: _prior, ...rest } = read.doc;
    return publishDoc(dir, { ...rest, ...(remaining.length === 0 ? {} : { receipts: remaining }) });
  });
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/**
 * One stored wire answer this build can apply, or the reason it cannot
 * (ISSUE-1072). A present field the apply would dereference is checked here,
 * so the reader never restores a verdict that throws at its call site. Absent
 * fields that were always legal — a `forgetall` summary, the two trailers —
 * stay accepted.
 */
function wireAnswerIssueOf(value: unknown): string | null {
  if (!isRecord(value) || !isRecord(value.verdict)) {
    return 'the answer has no verdict object';
  }
  const verdict = value.verdict;
  if (typeof verdict.unitId !== 'string' || !isCount(verdict.answeredInRound)) {
    return 'the verdict has no unit id or answered round';
  }
  const action = verdict.action;
  if (action !== 'keepall' && action !== 'keeplines' && action !== 'forgetall'
    && action !== 'forgetlines') {
    return `the verdict names an action this build does not read: ${String(action)}`;
  }
  if (action === 'keeplines' || action === 'forgetlines') {
    const ranges = verdict.ranges;
    if (!Array.isArray(ranges) || ranges.length === 0) {
      return `the ${action} verdict carries no ranges`;
    }
    for (const span of ranges) {
      if (!isRecord(span) || !isCount(span['from']) || !isCount(span['to'])
        || span['from'] < 1 || span['to'] < span['from']) {
        return `the ${action} verdict carries a malformed range`;
      }
    }
  }
  if (action === 'forgetall' && verdict.summary !== undefined
    && verdict.summary !== null && typeof verdict.summary !== 'string') {
    return 'the forgetall verdict carries a non-string summary';
  }
  if (value.keeplinesSummary !== undefined && typeof value.keeplinesSummary !== 'string') {
    return 'the answer carries a non-string keeplinesSummary';
  }
  if (value.forgetlinesSummary !== undefined && typeof value.forgetlinesSummary !== 'string') {
    return 'the answer carries a non-string forgetlinesSummary';
  }
  return null;
}

/**
 * The kept rows an ask record names (ADR-0101; ISSUE-990), or `[]` when the
 * fact is absent or malformed. A malformed value is named through `onReject`
 * and read as absent: a partial keep list must never make the fold carry a
 * unit the record did not settle. An older file without the field carries no
 * keeps and is not a defect.
 */
function readKeptUnitsOf(
  value: unknown, onReject?: MountStateRejection,
): DurableKeptUnit[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    onReject?.('the keptUnits record is not a list; reading it as absent');
    return [];
  }
  const rows: DurableKeptUnit[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      onReject?.('the keptUnits record holds a structurally invalid row; reading it as absent');
      return [];
    }
    const unitId = entry['unitId'];
    const nodeId = entry['nodeId'];
    const kind = entry['kind'];
    if (typeof unitId !== 'string' || unitId.length === 0
      || typeof nodeId !== 'string' || nodeId.length === 0
      || typeof kind !== 'string' || !KEPT_UNIT_KINDS.has(kind)) {
      onReject?.('the keptUnits record holds a structurally invalid row; reading it as absent');
      return [];
    }
    rows.push({ unitId, nodeId, kind: kind as DurableKeptUnit['kind'] });
  }
  // Deduplicate by unit id; a later keep for the same content wins.
  return [...new Map(rows.map(row => [row.unitId, row] as const)).values()];
}

/**
 * The window units an ask record names in `field` (ISSUE-1080,
 * ISSUE-1101), or `[]` when the fact is absent or malformed. A malformed
 * value is named through `onReject` and read as absent, the same tolerance
 * `keptUnits` gets: a bad window row must never refuse the sibling claims and
 * verdicts. Records are deduplicated by unit id; a later row for the same unit
 * wins.
 */
function readWindowUnitsOf(
  value: unknown, field: 'windowLanded' | 'windowPending',
  onReject?: MountStateRejection,
): PendingWindowUnit[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    onReject?.(`the ${field} record is not a list; reading it as absent`);
    return [];
  }
  const rows: PendingWindowUnit[] = [];
  for (const entry of value) {
    const row = windowLandedUnitOf(entry);
    if (row === null) {
      onReject?.(`the ${field} record holds a structurally invalid row; reading it as absent`);
      return [];
    }
    rows.push(row);
  }
  return [...new Map(rows.map(row => [row.unitId, row] as const)).values()];
}

/** One window unit row, field by field; null when the row cannot be applied. */
function windowLandedUnitOf(value: unknown): PendingWindowUnit | null {
  if (!isRecord(value)) return null;
  const unitId = value['unitId'];
  const nodeId = value['nodeId'];
  const kind = value['kind'];
  const recallId = value['recallId'];
  const sha256 = value['sha256'];
  const byteLength = value['byteLength'];
  const label = value['label'];
  if (typeof unitId !== 'string' || unitId.length === 0
    || typeof nodeId !== 'string' || nodeId.length === 0
    || (kind !== 'tool-call-arguments' && kind !== 'assistant-reasoning')
    || typeof recallId !== 'string' || recallId.length === 0
    || typeof sha256 !== 'string' || sha256.length === 0
    || !isCount(byteLength)
    || (label !== undefined && label !== null && typeof label !== 'string')) {
    return null;
  }
  const address = value['address'];
  if (!isRecord(address) || address['kind'] !== kind) return null;
  const parentMessageNodeId = address['parentMessageNodeId'];
  if (typeof parentMessageNodeId !== 'string' || parentMessageNodeId.length === 0) {
    return null;
  }
  let parsed: WindowUnitAddress;
  if (kind === 'tool-call-arguments') {
    const callId = address['callId'];
    if (typeof callId !== 'string' || callId.length === 0) return null;
    parsed = { kind, callId: callId as ToolCallId,
      parentMessageNodeId: parentMessageNodeId as NodeId };
  } else {
    const blockOrdinals = address['blockOrdinals'];
    if (!Array.isArray(blockOrdinals) || !blockOrdinals.every(ordinal => isCount(ordinal))) {
      return null;
    }
    parsed = { kind, blockOrdinals, parentMessageNodeId: parentMessageNodeId as NodeId };
  }
  return {
    unitId: unitId as UnitId, nodeId: nodeId as NodeId, kind, address: parsed,
    recallId: recallId as RecallId, sha256: sha256 as Sha256, byteLength,
    ...(label === undefined ? {} : { label: label as string | null }),
  };
}

function readAskOf(doc: MountDoc, onReject?: MountStateRejection): DurableAskState | null {
  const ask = doc.ask;
  if (!isRecord(ask)) return null;
  if (!isStringArray(ask.revisions) || !isStringArray(ask.askedUnitIds)
    || !isStringArray(ask.retriedUnitIds) || !isStringArray(ask.refusedRetriedUnitIds)
    || !Array.isArray(ask.verdicts)
    || typeof ask.deferredApply !== 'boolean' || !isCount(ask.deferredFailures)) return null;
  const verdicts: DurableAskVerdict[] = [];
  for (const value of ask.verdicts) {
    if (!isRecord(value) || typeof value.unitId !== 'string'
      || typeof value.nodeId !== 'string') return null;
    const issue = wireAnswerIssueOf(value.answer);
    if (issue !== null) {
      onReject?.(`the ask record holds a verdict this build cannot apply `
        + `(unit ${value.unitId}): ${issue}; reading the ask record as absent`);
      return null;
    }
    verdicts.push({
      unitId: value.unitId, nodeId: value.nodeId, answer: value.answer as WireAnswer,
    });
  }
  return {
    revisions: ask.revisions, askedUnitIds: ask.askedUnitIds,
    retriedUnitIds: ask.retriedUnitIds, refusedRetriedUnitIds: ask.refusedRetriedUnitIds,
    verdicts, deferredApply: ask.deferredApply, deferredFailures: ask.deferredFailures,
    // ISSUE-509: an older file (or a write that never carried the count) reads
    // as "no fire yet". The record is still usable, so one missing optional
    // fact does not refuse the whole ask identity.
    askFires: isCount(ask.askFires) ? ask.askFires : 0,
    // ISSUE-990: the same tolerance. A malformed keep list reads as empty and
    // is named; it never refuses the sibling claims and verdicts.
    keptUnits: readKeptUnitsOf(ask.keptUnits, onReject),
    // ISSUE-1080: the landed window units get the same tolerance; an older
    // file without the fact carries none.
    windowLanded: readWindowUnitsOf(ask.windowLanded, 'windowLanded', onReject),
    // ISSUE-1101: the caught units whose verdict is gone get the same
    // tolerance; an older file without the fact carries none either.
    windowPending: readWindowUnitsOf(ask.windowPending, 'windowPending', onReject),
  };
}

/**
 * One anchor, field by field. A present anchor with an empty id or hash could
 * never match a message, so it refuses the whole record instead of anchoring
 * replay to nothing.
 */
function tierAnchorOf(value: unknown): DurableTierAnchor | null {
  if (!isRecord(value)) return null;
  const id = value['id'];
  const sha256 = value['sha256'];
  if (typeof id !== 'string' || id.length === 0) return null;
  if (typeof sha256 !== 'string' || sha256.length === 0) return null;
  return { id, sha256 };
}

/**
 * ISSUE-1407 finding 1: every baseline reason core's `restore` accepts, named
 * once. The record is keyed by `BaselineReason`, so a reason core adds breaks
 * this build instead of a user's file — the validator and the restore cannot
 * disagree about which cycle a stored baseline belongs to. A fold's own
 * post-splice baseline (`post-t2`) is one of them: refusing it made the fold
 * that closed a cycle read as absent on the next restart.
 */
const BASELINE_REASON_ACCEPTED: Readonly<Record<NonNullable<BaselineReason>, true>> = {
  pass: true,
  'post-t1': true,
  'post-t2': true,
  cold: true,
};

function isBaselineReason(value: unknown): value is NonNullable<BaselineReason> {
  return typeof value === 'string' && Object.hasOwn(BASELINE_REASON_ACCEPTED, value);
}

/** One trigger snapshot, normalized to the shape `restore()` reads. */
function triggerStateOf(value: unknown): PruneWindowTriggerState | null {
  if (!isRecord(value)) return null;
  const lastFireUsage = value['lastFireUsage'];
  if (lastFireUsage !== null && !isCount(lastFireUsage)) return null;
  const belowSinceFire = value['belowSinceFire'];
  const baselinePending = value['baselinePending'];
  if (typeof belowSinceFire !== 'boolean' || typeof baselinePending !== 'boolean') return null;
  const baselineReason = value['baselineReason'];
  if (baselineReason !== undefined && baselineReason !== null
    && !isBaselineReason(baselineReason)) {
    return null;
  }
  const t1Count = value['t1Count'];
  if (t1Count !== undefined && !isCount(t1Count)) return null;
  const t2Count = value['t2Count'];
  if (t2Count !== undefined && !isCount(t2Count)) return null;
  const t1Failed45 = value['t1Failed45'];
  if (t1Failed45 !== undefined && typeof t1Failed45 !== 'boolean') return null;
  const t2Queued = value['t2Queued'];
  if (t2Queued !== undefined && typeof t2Queued !== 'boolean') return null;
  /**
   * ISSUE-1180 C1 / ADR-0104: the persisted baseline marks. Absent means
   * false, so a file written before the mark existed restores the same way.
   */
  const rebuildBaseline = value['rebuildBaseline'];
  if (rebuildBaseline !== undefined && typeof rebuildBaseline !== 'boolean') return null;
  const pointBaselineConsumed = value['pointBaselineConsumed'];
  if (pointBaselineConsumed !== undefined
    && typeof pointBaselineConsumed !== 'boolean') return null;
  // ISSUE-1200: the cap-fire latch. Absent means false, so an old mount state
  // restores and the first host probe adopts the consumed point.
  const pointFireConsumed = value['pointFireConsumed'];
  if (pointFireConsumed !== undefined && typeof pointFireConsumed !== 'boolean') return null;
  // ISSUE-1286: whether the baseline is an at-line arm's reading or one a pass
  // left. Absent means false, so a mount state written before the field
  // restores with the stop it always had.
  const lineArmBaseline = value['lineArmBaseline'];
  if (lineArmBaseline !== undefined && typeof lineArmBaseline !== 'boolean') return null;
  // ISSUE-1351: whether the standing baseline came from a local estimate.
  // Absent means false, so a mount state written before the field restores with
  // the drop rule its baseline was measured under.
  const baselineFromEstimate = value['baselineFromEstimate'];
  if (baselineFromEstimate !== undefined
    && typeof baselineFromEstimate !== 'boolean') return null;
  /**
   * ISSUE-1390 / ISSUE-1419: the two marks the running latch answered with.
   * Core writes them beside the baseline (`window-trigger.ts:1488-1491`) and
   * `restore` reads them (`:1573-1591`); dropping either made a restart judge
   * the same baseline differently. Absent means false, so a file written
   * before the fields restores with the fallback it always had.
   */
  const baselineOverPassLine = value['baselineOverPassLine'];
  if (baselineOverPassLine !== undefined
    && typeof baselineOverPassLine !== 'boolean') return null;
  const baselineFromCompaction = value['baselineFromCompaction'];
  if (baselineFromCompaction !== undefined
    && typeof baselineFromCompaction !== 'boolean') return null;
  /**
   * ISSUE-1407 finding 2: the tier-3 summary the ladder is waiting on. It was
   * written by every snapshot and read by nothing, so a restart forgot the
   * summary the fold had just asked for and asked it again. Absent means none
   * pending, so a file written before the field restores as before.
   */
  const t3Pending = value['t3Pending'];
  if (t3Pending !== undefined && typeof t3Pending !== 'boolean') return null;
  return {
    lastFireUsage,
    belowSinceFire,
    baselinePending,
    baselineReason: baselineReason ?? null,
    t1Count: t1Count ?? 0,
    t2Count: t2Count ?? 0,
    t1Failed45: t1Failed45 ?? false,
    // ADR-0099 R-A: the explicit field is read, never re-derived when present;
  // a file written before the field existed carries the queue in the T2-line
    // miss, so only an absent field derives from it.
    t2Queued: t2Queued ?? (t1Failed45 ?? false),
    ...(rebuildBaseline === true ? { rebuildBaseline: true } : {}),
    ...(pointBaselineConsumed === true ? { pointBaselineConsumed: true } : {}),
    ...(pointFireConsumed === true ? { pointFireConsumed: true } : {}),
    ...(lineArmBaseline === true ? { lineArmBaseline: true } : {}),
    ...(baselineFromEstimate === true ? { baselineFromEstimate: true } : {}),
    ...(baselineOverPassLine === true ? { baselineOverPassLine: true } : {}),
    ...(baselineFromCompaction === true ? { baselineFromCompaction: true } : {}),
    ...(t3Pending === true ? { t3Pending: true } : {}),
  };
}

/**
 * The optional recall ids one span carries. `undefined` for a record written
 * before the field existed (read as "no ids known", never re-derived); `null`
 * for a present field this build cannot use (the record is refused by name,
 * like every other malformed part).
 */
function tierRecallIdsOf(value: unknown): readonly string[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const ids: string[] = [];
  for (const id of value) {
    if (typeof id !== 'string' || id.length === 0) return null;
    ids.push(id);
  }
  return ids;
}

/** One span record: non-empty text, both anchors, a positive raw count, optional ids. */
function tierSpanOf(value: unknown): DurableTierSpanRecord | null {
  if (!isRecord(value)) return null;
  const text = value['text'];
  const shadowedCount = value['shadowedCount'];
  if (typeof text !== 'string' || text.length === 0) return null;
  if (!isCount(shadowedCount) || shadowedCount < 1) return null;
  const shadowedByteCount = value['shadowedByteCount'];
  if (shadowedByteCount !== undefined && !isCount(shadowedByteCount)) return null;
  const replacementByteCount = value['replacementByteCount'];
  if (replacementByteCount !== undefined && !isCount(replacementByteCount)) return null;
  const supersededReplacementBytes = value['supersededReplacementBytes'];
  if (supersededReplacementBytes !== undefined
    && !isCount(supersededReplacementBytes)) return null;
  const byteUnit = value['byteUnit'];
  if (byteUnit !== undefined && byteUnit !== 'utf8-content-text') return null;
  const action = value['action'];
  if (action !== undefined && action !== 'fold' && action !== 'summary') return null;
  const removalCount = value['removalCount'];
  if (removalCount !== undefined && !isCount(removalCount)) return null;
  const startAnchor = tierAnchorOf(value['startAnchor']);
  const endAnchor = tierAnchorOf(value['endAnchor']);
  if (startAnchor === null || endAnchor === null) return null;
  const recallIds = tierRecallIdsOf(value['recallIds']);
  if (recallIds === null) return null;
  return {
    text, startAnchor, endAnchor, shadowedCount,
    ...(shadowedByteCount === undefined ? {} : { shadowedByteCount }),
    ...(replacementByteCount === undefined ? {} : { replacementByteCount }),
    ...(supersededReplacementBytes === undefined ? {} : { supersededReplacementBytes }),
    ...(byteUnit === undefined ? {} : { byteUnit }),
    ...(action === undefined ? {} : { action }),
    ...(removalCount === undefined ? {} : { removalCount }),
    ...(recallIds === undefined ? {} : { recallIds }),
  };
}

/**
 * One complete `tiers` value, field by field. A malformed record reads as
 * absent (the caller journals the refusal), because replay over a partly
 * understood anchor set could graft a record onto the wrong raw span.
 */
function tierStateOf(value: unknown): DurableTierState | null {
  if (!isRecord(value) || value['version'] !== TIER_STATE_VERSION) return null;
  const rawHead = value['headAnchor'];
  let headAnchor: DurableTierAnchor | null = null;
  if (rawHead !== null) {
    const head = tierAnchorOf(rawHead);
    if (head === null) return null;
    headAnchor = head;
  }
  const rawSummaries = value['summaries'];
  if (!Array.isArray(rawSummaries)) return null;
  const summaries: DurableTierSummaryRecord[] = [];
  for (let index = 0; index < rawSummaries.length; index += 1) {
    const row: unknown = rawSummaries[index];
    if (!isRecord(row)) return null;
    const span = tierSpanOf(row);
    const part = row['part'];
    if (span === null || !isCount(part) || part !== index + 1) return null;
    summaries.push({ ...span, part });
  }
  const rawFold = value['fold'];
  let fold: DurableTierSpanRecord | null = null;
  if (rawFold !== null) {
    const parsed = tierSpanOf(rawFold);
    if (parsed === null) return null;
    fold = parsed;
  }
  const trigger = triggerStateOf(value['trigger']);
  if (trigger === null) return null;
  /**
   * ADR-0105 decision 3 / ISSUE-1173: the durable queue's fresh-arm marker.
   * A pre-marker file has no field. Its queue was derived from `t1Failed45`,
   * which recorded an arm no hook served, so the legacy shape reads as a
   * fresh arm. An explicit trigger `t2Queued` identifies the modern shape;
   * only an explicit marker makes that queue fresh, so a hand-seeded idle
   * queue is not re-served after a restart.
   */
  const rawT2ArmUnserved = value['t2ArmUnserved'];
  if (rawT2ArmUnserved !== undefined && typeof rawT2ArmUnserved !== 'boolean') {
    return null;
  }
  const rawTrigger = value['trigger'];
  const triggerHasQueuedField = isRecord(rawTrigger)
    && rawTrigger['t2Queued'] !== undefined;
  const freshLegacyArm = rawT2ArmUnserved === undefined
    && !triggerHasQueuedField && trigger.t2Queued;
  const t2ArmUnserved = rawT2ArmUnserved ?? (freshLegacyArm ? true : undefined);
  /**
   * ISSUE-1419: a person's `T2 cremate now` order. Core's trigger never writes
   * it: the press stores it here (`plugin.ts:8552-8554`) and the hook spends it
   * (`:7128-7137`). An absent field is a file written before the order existed
   * and reads as no order; a non-boolean refuses the record like its sibling
   * marker above; only `true` is carried.
   */
  const rawManualT2 = value['manualT2'];
  if (rawManualT2 !== undefined && typeof rawManualT2 !== 'boolean') return null;
  const wirePerLocal = value['wirePerLocal'];
  if (wirePerLocal !== null
    && (typeof wirePerLocal !== 'number' || !Number.isFinite(wirePerLocal)
      || wirePerLocal <= 0)) {
    return null;
  }
  const liveRevision = value['liveRevision'];
  if (liveRevision !== null
    && (typeof liveRevision !== 'string' || liveRevision.length === 0)) return null;
  // ADR-0104: the baseline scale is a tag beside the trigger, not a claim
  // replay depends on. An absent field (an older file) and a value this
  // build cannot use both read as null; neither refuses the record. Coercing
  // absence to 'host' here would hide the difference between "never tagged" and
  // "tagged host", which the ladder's use site owns with `?? 'host'`.
  const rawBaselineScale = value['baselineScale'];
  const baselineScale = rawBaselineScale === 'host' || rawBaselineScale === 'local'
    ? rawBaselineScale : null;
  /**
   * ISSUE-1441: the scale a baseline was measured under is a tag beside the
   * trigger, not a claim replay depends on. An absent field (an older file) and
   * a value this build cannot use both read as absent; neither refuses the
   * record, so an old baseline still restores. A zero window is not a window the
   * mount could have measured, so it is dropped like a string of spaces.
   */
  const rawWindowTokens = value['windowTokens'];
  const windowTokens = isCount(rawWindowTokens) && rawWindowTokens > 0
    ? rawWindowTokens : undefined;
  const rawWindowModel = value['windowModel'];
  const windowModel = typeof rawWindowModel === 'string' && rawWindowModel.trim().length > 0
    ? rawWindowModel : undefined;
  return {
    version: TIER_STATE_VERSION,
    headAnchor,
    summaries,
    fold,
    trigger,
    wirePerLocal,
    liveRevision,
    baselineScale,
    ...(windowTokens === undefined ? {} : { windowTokens }),
    ...(windowModel === undefined ? {} : { windowModel }),
    ...(t2ArmUnserved === undefined ? {} : { t2ArmUnserved }),
    ...(rawManualT2 === true ? { manualT2: true } : {}),
  };
}

/** The `tiers` fact as read; null when absent or structurally unusable. */
function tiersOf(doc: MountDoc): DurableTierState | null {
  if (doc.tiers === undefined) return null;
  return tierStateOf(doc.tiers);
}

/**
 * One cremated carrier, field by field. A malformed record returns null so a
 * reader names it instead of reading corrupt counters as a fresh zero block.
 * The writer does not use this on the record it merges over: a missing or
 * foreign `sessionId` is a zero base, not a refusal (fork isolation).
 */
function crematedOf(value: unknown): DurableCremated | null {
  if (!isRecord(value)) return null;
  const sessionId = value['sessionId'];
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  const t1 = value['t1'];
  const t2 = value['t2'];
  const t3 = value['t3'];
  const removals = value['removals'];
  const atMs = value['atMs'];
  if (!isCount(t1) || !isCount(t2) || !isCount(t3)
    || !isCount(removals) || !isCount(atMs)) return null;
  return { sessionId, t1, t2, t3, removals, atMs };
}

/** The ask identity this session's durable state carries, or null (none). */
export function readDurableAskState(
  target: StorageTarget, onReject?: MountStateRejection,
): DurableAskState | null {
  const dir = sessionDirOf(target);
  if (dir === null) return null;
  const read = readDoc(dir);
  if (read.rejected !== undefined) {
    onReject?.(read.rejected);
    return null;
  }
  if (read.doc.ask === undefined) return null;
  const ask = readAskOf(read.doc, onReject);
  if (ask === null) {
    onReject?.('the ask record is structurally invalid; reading it as absent');
    return null;
  }
  return ask;
}

/**
 * Replace the ask identity. An empty state with no claims and no verdicts is
 * still published: the claims are what stop a later mount re-asking a settled
 * revision, so the record is only absent before the first ask (ISSUE-409).
 */
export function writeDurableAskState(
  target: StorageTarget, ask: DurableAskState,
): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    // ISSUE-521 item 2: an ask record this build cannot parse is not merged
    // over. Replacing it with this process's empty (or partial) state would
    // erase a settled unit's claim and leave it ask-eligible again.
    if (read.doc.ask !== undefined && readAskOf(read.doc) === null) {
      return refuseWrite(dir, 'the ask record is structurally invalid');
    }
    return publishDoc(dir, { ...read.doc, ask });
  });
}

/**
 * The tiered state this session's durable document carries, or null. An absent
 * record is legitimately "no ladder state yet"; the runtime reads that as its
 * empty state. A present record this build cannot parse is named before it
 * reads as absent, so "unreadable" never silently becomes "fresh" (the same
 * rule as the ask identity, ISSUE-521 item 2).
 */
export function readDurableTierState(
  target: StorageTarget, onReject?: MountStateRejection,
): DurableTierState | null {
  const dir = sessionDirOf(target);
  if (dir === null) return null;
  const read = readDoc(dir);
  if (read.rejected !== undefined) {
    onReject?.(read.rejected);
    return null;
  }
  if (read.doc.tiers === undefined) return null;
  const tiers = tiersOf(read.doc);
  if (tiers === null) {
    onReject?.('the tiers record is structurally invalid; reading it as absent');
    return null;
  }
  return tiers;
}

/**
 * Replace the `tiers` fact, preserving every other fact under one lock + one
 * atomic rename. A record this build cannot parse is never merged over: the
 * write is refused by name so a valid sibling fact cannot be replaced by a
 * partial state read as empty (ISSUE-521 item 2).
 */
export function writeDurableTierState(
  target: StorageTarget, tiers: DurableTierState,
): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    if (read.doc.tiers !== undefined && tiersOf(read.doc) === null) {
      return refuseWrite(dir, 'the tiers record is structurally invalid');
    }
    if (tierStateOf(tiers) === null) {
      return refuseWrite(dir, 'the tiers record is structurally invalid');
    }
    return publishDoc(dir, { ...read.doc, tiers });
  });
}

/**
 * The raw byte carrier this session's durable state carries, or null (none).
 * With `sessionId`, a stored block that names another session reads as none,
 * so a fork never displays a parent's counts; without it the raw block is
 * returned for diagnostics and reset paths.
 * A present record this build cannot parse is named before it reads as absent,
 * so "nothing carried" is never silently the same as "unreadable"
 * (ISSUE-521 item 1).
 */
export function readDurableCremated(
  target: StorageTarget, sessionId?: string, onReject?: MountStateRejection,
): DurableCremated | null {
  const dir = sessionDirOf(target);
  if (dir === null) return null;
  const read = readDoc(dir);
  if (read.rejected !== undefined) {
    onReject?.(read.rejected);
    return null;
  }
  if (read.doc.cremated === undefined) return null;
  const cremated = crematedOf(read.doc.cremated);
  if (cremated === null) {
    onReject?.('the cremated record is structurally invalid; reading it as absent');
    return null;
  }
  if (sessionId !== undefined && cremated.sessionId !== sessionId) return null;
  return cremated;
}

/** One carried component, zero when the stored value is not a usable count. */
function carriedCount(raw: Record<string, unknown>, field: string): number {
  const value = raw[field];
  return isCount(value) ? value : 0;
}

/**
 * Publish the carrier's next running raw sums. The caller supplies its full
 * accumulated block, not a delta; each component merges with `Math.max` so a
 * stale or concurrent writer cannot move a sum down. A block whose
 * `sessionId` is missing or different merges from zeros: a fork must not
 * inherit a parent's counts. Unknown fields on the stored block survive the
 * merge (forward compatibility); no total is derived from the tier chain.
 */
export function writeDurableCremated(
  target: StorageTarget, next: DurableCremated,
): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  if (crematedOf(next) === null) {
    return refuseWrite(dir, 'the cremated record is structurally invalid');
  }
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    const raw = read.doc.cremated;
    if (raw !== undefined && !isRecord(raw)) {
      return refuseWrite(dir, 'the cremated record is structurally invalid');
    }
    const prior: Record<string, unknown> = raw === undefined ? {} : raw;
    const sameSession = prior['sessionId'] === next.sessionId;
    const base = (field: string): number => (sameSession ? carriedCount(prior, field) : 0);
    const merged: Record<string, unknown> = {
      ...prior,
      sessionId: next.sessionId,
      t1: Math.max(base('t1'), next.t1),
      t2: Math.max(base('t2'), next.t2),
      t3: Math.max(base('t3'), next.t3),
      removals: Math.max(base('removals'), next.removals),
      atMs: Math.max(base('atMs'), next.atMs),
    };
    return publishDoc(dir, { ...read.doc, cremated: merged as unknown as DurableCremated });
  });
}

/**
 * Drop the `tiers` fact and the cremated carrier it feeds. The fork and
 * foreign-install branches call this: a child starts at zero and never
 * inherits a parent's carried bytes (ADR-0107 decision 4). A native compaction
 * uses {@link clearDurableLadderState} instead and keeps the carrier. A T3
 * that drops a fold alone does not call this path, so the T2 total survives
 * it. The other facts stay; a write that would not change the file does not
 * touch it.
 *
 * The reset must not depend on the parseability of the facts it removes: a
 * malformed `tiers` or `cremated` value is dropped by key from the raw
 * document, never parsed and never destructured, so one damaged counter
 * cannot block the fork reset and leave stale facts on disk for a later open
 * to restore.
 */
export function clearDurableTierState(target: StorageTarget): DurableWriteResult {
  return clearDurableFacts(target, true);
}

/**
 * Drop the `tiers` fact alone, keeping the cremated carrier. A host compaction
 * that landed while this process was down moved the ladder's anchors, so the
 * fold, summaries and trigger go (ISSUE-887); the bytes this session already
 * freed remain real and are the Freed carrier's source (ADR-0107 decision 4,
 * ISSUE-1178). The fork and foreign-install clears are the only paths that
 * zero the carrier.
 */
export function clearDurableLadderState(target: StorageTarget): DurableWriteResult {
  return clearDurableFacts(target, false);
}

function clearDurableFacts(target: StorageTarget, dropCremated: boolean): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    const hasTiers = read.doc.tiers !== undefined;
    const hasCremated = dropCremated && read.doc.cremated !== undefined;
    if (!hasTiers && !hasCremated) return { ok: true };
    const rest = { ...read.doc } as Record<string, unknown>;
    delete rest['tiers'];
    if (dropCremated) delete rest['cremated'];
    return publishDoc(dir, rest as unknown as MountDoc);
  });
}

/**
 * Write the ask identity and the tiered state together: one ledger lock and
 * one atomic rename for a pass that dirtied both facts. Two separate writes
 * would publish two documents and leave a kill window that pairs a new ask
 * state with a stale ladder (design §6, atomic combined persistence). The
 * refusal rules are the two single-fact writers' rules, applied before either
 * fact is published.
 */
export function writeDurableAskAndTierState(
  target: StorageTarget, ask: DurableAskState, tiers: DurableTierState,
): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    if (read.doc.ask !== undefined && readAskOf(read.doc) === null) {
      return refuseWrite(dir, 'the ask record is structurally invalid');
    }
    if (read.doc.tiers !== undefined && tiersOf(read.doc) === null) {
      return refuseWrite(dir, 'the tiers record is structurally invalid');
    }
    if (tierStateOf(tiers) === null) {
      return refuseWrite(dir, 'the tiers record is structurally invalid');
    }
    return publishDoc(dir, { ...read.doc, ask, tiers });
  });
}

function isInstallOf(value: unknown): DurableInstall | null {
  if (!isRecord(value)) return null;
  if (!isCount(value.generation) || value.generation < 1) return null;
  if (!isCount(value.installedAtMs) || typeof value.sessionId !== 'string'
    || value.sessionId.length === 0 || !isStringArray(value.preInstallNodeIds)) return null;
  return {
    generation: value.generation, installedAtMs: value.installedAtMs,
    preInstallNodeIds: value.preInstallNodeIds, sessionId: value.sessionId,
  };
}

/**
 * The install identity this session's durable state carries, or null (fresh).
 * A present record this build cannot parse is named before it reads as fresh,
 * so "no identity" is never silently the same as "unreadable" (ISSUE-521
 * item 1). Absent in a document written before this fact existed, which reads
 * as the pre-521 behaviour (a mount that reads a ledger is a restart).
 */
export function readDurableInstall(
  target: StorageTarget, onReject?: MountStateRejection,
): DurableInstall | null {
  const dir = sessionDirOf(target);
  if (dir === null) return null;
  const read = readDoc(dir);
  if (read.rejected !== undefined) {
    onReject?.(read.rejected);
    return null;
  }
  if (read.doc.install === undefined) return null;
  const install = isInstallOf(read.doc.install);
  if (install === null) {
    onReject?.('the install record is structurally invalid; reading it as absent');
    return null;
  }
  return install;
}

/** Record the mount identity/generation, preserving every other fact. */
export function writeDurableInstall(
  target: StorageTarget, install: DurableInstall,
): DurableWriteResult {
  const dir = sessionDirOf(target);
  if (dir === null) return { ok: true };
  return withLedgerLock(target, () => {
    const read = readDoc(dir);
    if (read.rejected !== undefined) return refuseWrite(dir, read.rejected);
    if (read.doc.install !== undefined && isInstallOf(read.doc.install) === null) {
      return refuseWrite(dir, 'the install record is structurally invalid');
    }
    return publishDoc(dir, { ...read.doc, install });
  });
}
