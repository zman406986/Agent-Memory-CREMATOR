/**
 * Pending window units — the storage step of the stored-removal route
 * (ADR-0088; design §2 item 2; ISSUE-719).
 *
 * A judged `forgetall` on one of the two scope kinds (one tool call's
 * arguments, one assistant message's reasoning) is a verdict core withholds
 * (ADR-0079): the bytes live in a node the host stores and replays, so the
 * pass cannot receipt them. On opencode that verdict starts this lane: the
 * unit's exact bytes are banked in the session ledger under a recall id and
 * the unit is *pending* — the record ask (design §2 item 3, ticket T6) then
 * carries its receipt onto the wire in a later turn. This module owns the
 * banking, the record ask and the gate over the banking; it never touches the
 * request array and never writes a receipt onto a request.
 *
 * The bytes come from the fire's own snapshot scope nodes, which read them at
 * their address in the hook's array (message id, then the call id or the part
 * ordinals — design §2 item 4). The ledger verifies every body against its
 * hash at `prepare`, so a banked blob is exactly the bytes the array carried.
 * One unit is one `prepare`, with an event id and application hash derived
 * from the unit's content, and the archive title from the answer the verdict
 * was read with — on a replay, the stored verdict's own answer (ISSUE-1071).
 * A rebuilt request that re-applies the same stored verdict therefore rebuilds
 * the same intent, title included, and `prepare` answers from the existing row
 * instead of banking a second copy (the unit id already hashes its source
 * bytes, so changed bytes are a new unit). The identity names the revision the
 * unit was banked at (ISSUE-1079): the ledger's `base_revision` column is
 * immutable, so a replay at a later array revision mints a new intent — and
 * its own finish event — while a replay at the same revision reads the stored
 * row. That idempotence covers the same verdict at the same revision only: a
 * replay whose title differs is refused by name as
 * `Conflicting applications.metadata_json` (`packages/core/src/ledger/rows.ts`),
 * never silently merged.
 *
 * Two rulings sit here. A receipt line for the two kinds carries the agent's
 * label (ADR-0026 decision 1, ruling 2026-11-29): the answer's summary is
 * stored as the archive title, so the ledger row names what the agent said the
 * removed content was. The 512-byte scope floor is the product's existing
 * floor (ADR-0088 decision 10): it is applied where the nodes are minted, not
 * here.
 *
 * A `reasoning_content` refusal closes the reasoning kind's record route
 * (design §3). The host's `session.step.failed` event sets the flag when the
 * error text names `reasoning_content` (ISSUE-848, ADR-0088); a reasoning
 * verdict then banks no unit, reason `reasoning-route-required`.
 */

import type {
  Ledger, NodeId, PruneWithheldVerdict, RecallId, RecallRecord, SessionId, Sha256,
  ToolCallId, TranscriptNode, UnitId, WireAnswer,
} from '@cremator/core';
import { canonicalManifestBytes, sha256Sync, toBytes } from '@cremator/core';
import type { OpencodeCompactInput, OpencodeCompactOutput } from './host.js';

/** Where a pending unit's bytes stood in the hook's array (design §2 item 4). */
export type WindowUnitAddress =
  | {
      readonly kind: 'tool-call-arguments';
      readonly callId: ToolCallId;
      readonly parentMessageNodeId: NodeId;
    }
  | {
      readonly kind: 'assistant-reasoning';
      readonly blockOrdinals: readonly number[];
      readonly parentMessageNodeId: NodeId;
    };

/** One judged `forgetall` banked whole in the ledger, awaiting its record. */
export interface PendingWindowUnit {
  readonly unitId: UnitId;
  readonly nodeId: NodeId;
  readonly kind: 'tool-call-arguments' | 'assistant-reasoning';
  readonly address: WindowUnitAddress;
  readonly recallId: RecallId;
  readonly sha256: Sha256;
  readonly byteLength: number;
  /**
   * The agent's label the answer's summary gave (ADR-0026 decision 1, ruling
   * 2026-11-29), carried so the record's receipt lines render it without a
   * ledger read at hook time; `null` ships the floor line.
   */
  readonly label?: string | null;
}

export interface PendingWindowInput {
  readonly sessionId: SessionId;
  readonly ledger: Ledger;
  /** The revision the fire's snapshot was observed at; part of the intent's
   * identity and stamped on its row (ISSUE-1079). */
  readonly baseRevision: string;
  /** The mount's clock; stamps the finish append the banking writes. */
  readonly nowMs: () => number;
  /** The pass document's judged scope verdicts (`PrunePassApplication.withheld`). */
  readonly withheld: readonly PruneWithheldVerdict[];
  /**
   * The pass's answers, keyed by unit, with the stored verdicts included: on a
   * replay that is the stored verdict's own answer (ISSUE-1071), so a
   * `forgetall`'s summary is the label either way.
   */
  readonly answers: ReadonlyMap<UnitId, WireAnswer>;
  /** The pass plan's units; only `id` and `nodeId` are read. */
  readonly units: readonly { readonly id: UnitId; readonly nodeId: NodeId }[];
  /** The fire's snapshot scope nodes; the bytes' one source. The core type
   * carries the whole node union, so the kinds are narrowed by `kind` below. */
  readonly scopeNodes?: readonly TranscriptNode[] | undefined;
  readonly journal: (kind: 'window-withheld', fields: Record<string, unknown>) => void;
  /** Set once a provider refusal closes the reasoning kind's record route. */
  readonly reasoningRouteRefused?: boolean;
}

/**
 * Banks one pending unit per withheld `forgetall` on the two scope kinds and
 * returns what it banked. A keep answer, a unit the snapshot no longer
 * carries, or a refused reasoning verdict banks nothing; only the refusal
 * writes a line, because it is the one settlement this lane makes on its own.
 */
export async function preparePendingWindowUnits(
  input: PendingWindowInput,
): Promise<readonly PendingWindowUnit[]> {
  const nodeBy = new Map((input.scopeNodes ?? []).map(node => [node.id, node] as const));
  const unitBy = new Map(input.units.map(unit => [unit.id, unit] as const));
  const pending: PendingWindowUnit[] = [];
  /**
   * The finish events this session's ledger already holds, read on the first
   * replayed unit (ISSUE-1071). The same unit, bytes and revision prepare the
   * same intent, and the finish event is keyed by the unit with that revision,
   * so a replay that skipped this check would append it a second time at a new
   * clock reading and the ledger would refuse the event by name.
   */
  let finished: Set<string> | null = null;
  const alreadyFinished = async (eventKey: string): Promise<boolean> => {
    if (finished === null) {
      finished = new Set<string>();
      for await (const entry of input.ledger.events(input.sessionId)) {
        if (entry.event.kind === 'abandoned') finished.add(entry.event.eventKey);
      }
    }
    return finished.has(eventKey);
  };
  for (const verdict of input.withheld) {
    if (verdict.action !== 'forgetall') continue;
    const unit = unitBy.get(verdict.unitId);
    const node = unit === undefined ? undefined : nodeBy.get(unit.nodeId);
    if (node === undefined
      || (node.kind !== 'tool-call-arguments' && node.kind !== 'assistant-reasoning')) {
      continue;
    }
    if (input.reasoningRouteRefused === true && node.kind === 'assistant-reasoning') {
      input.journal('window-withheld', {
        sessionId: input.sessionId, unitId: verdict.unitId, nodeId: node.id,
        kind: node.kind, reason: 'reasoning-route-required',
      });
      continue;
    }
    const bytes = node.bytes;
    const removedRange = {
      range: { startByte: 0, endByteExclusive: bytes.byteLength }, sha256: node.sha256,
    };
    const source = { nodeId: node.id, sha256: node.sha256, byteLength: bytes.byteLength };
    const manifest = {
      version: 1 as const, sessionId: input.sessionId,
      parts: [{ source, blobSha256: source.sha256, removedRanges: [removedRange] }],
    };
    const manifestSha256 = sha256Sync(canonicalManifestBytes(manifest));
    const recall = {
      id: `recall:sha256:${manifestSha256}` as RecallId, manifestSha256, manifest,
      parts: [{ source, bytes, removedRanges: [removedRange] }],
    };
    // The agent's label rides the archive title, so the ledger row (and the
    // receipt line a later record renders from it) carries what the agent said
    // the removed content was (ADR-0026 decision 1, ruling 2026-11-29).
    const answer = input.answers.get(verdict.unitId);
    const title = answer !== undefined && answer.verdict.action === 'forgetall'
      ? answer.verdict.summary ?? '' : '';
    const intent = await input.ledger.prepare({
      sessionId: input.sessionId,
      eventId: `window-pending:${verdict.unitId}`,
      baseRevision: input.baseRevision,
      phase: 'entry',
      // A bare subset application: the ledger verifies every body against its
      // hash and takes this digest as identity, so the same unit and bytes
      // replay one intent and changed bytes mint a new one. The base revision
      // is part of that identity (ISSUE-1079): the ledger's `base_revision`
      // column is immutable, so a re-bank at a new array revision must be a
      // new intent rather than a conflicting write to the stored one.
      applicationSha256: sha256Sync(
        toBytes(`window-pending:${verdict.unitId}:${node.sha256}:${input.baseRevision}`)),
      archives: [{
        ruleId: 'window-pending', removalId: verdict.unitId, operationKind: 'verdict',
        episodeId: null, title, recall,
      }],
      appendRecords: [], sealedEpisodeIds: [],
    });
    // The intent is storage, not a pending removal: it never goes through the
    // port, so it is finished the moment it is prepared. Left prepared, every
    // later pass would reconcile it as unproven (the recovery reads a
    // prepared intent with no receipt as an unknown outcome and blocks), and
    // the ask standdown would stand every later record ask down. The abandoned
    // record says exactly what this lane means: not applied on any request,
    // never replayed by one; the record ask owns the removal. The banked
    // archive and its recall id stay whole either way. The key names the
    // revision with the unit (ISSUE-1079): a re-bank at a new revision mints
    // its own intent, and an intent left without a finish event would stay
    // prepared and read as unproven.
    const finishKey = `window-pending-finished:${verdict.unitId}:${input.baseRevision}`;
    if (!await alreadyFinished(finishKey)) {
      await input.ledger.append({
        kind: 'abandoned', sessionId: input.sessionId, intentId: intent.intentId,
        eventKey: finishKey, atMs: input.nowMs(),
        reason: 'the unit is banked for the record ask, not applied on a request; '
          + 'the storage intent is finished, not owed a port receipt',
      });
    }
    pending.push({
      unitId: verdict.unitId, nodeId: node.id, kind: node.kind,
      address: node.kind === 'tool-call-arguments'
        ? {
            kind: 'tool-call-arguments', callId: node.callId,
            parentMessageNodeId: node.parentMessageNodeId,
          }
        : {
            kind: 'assistant-reasoning', blockOrdinals: node.blockOrdinals,
            parentMessageNodeId: node.parentMessageNodeId,
          },
      recallId: recall.id, sha256: node.sha256, byteLength: bytes.byteLength,
      label: title.length > 0 ? title : null,
    });
  }
  return pending;
}

/**
 * The gate `recall-exact` (design §9): every pending unit recalls, from the
 * same ledger a `necromancy` call reads, the exact bytes the array carried.
 * The expected hashes come from outside the banking path — the caller hashes
 * the bytes the fake array held — so the gate cannot pass by trusting the
 * banking's own bookkeeping. `null` is OK; a string names the gate and why.
 */
export async function recallExactGate(
  pending: readonly PendingWindowUnit[],
  ledger: Ledger,
  expected: ReadonlyMap<UnitId, Sha256>,
): Promise<string | null> {
  for (const unit of pending) {
    const expectedSha256 = expected.get(unit.unitId);
    if (expectedSha256 === undefined) {
      return `recall-exact: no expected bytes name ${unit.unitId}`;
    }
    let record: RecallRecord;
    try {
      record = await ledger.recall(unit.recallId);
    } catch (error) {
      return `recall-exact: ${unit.recallId} did not recall (`
        + `${error instanceof Error ? error.message : String(error)})`;
    }
    const part = record.parts.length === 1 ? record.parts[0] : undefined;
    if (part === undefined || sha256Sync(part.bytes) !== expectedSha256) {
      return `recall-exact: ${unit.recallId} does not hold the bytes the array carried`;
    }
  }
  return null;
}

/**
 * The fork gate `fork-recall-exact` (design §9; ISSUE-735): every unit the
 * fork took over from its parent recalls, through the fork's own two-ledger
 * lookup (`opencodeRecallThroughFork`, the exact path a `necromancy` call
 * reads), the exact bytes the parent's array carried. The expected hashes come
 * from outside the takeover — the caller recalls each unit from the parent's
 * ledger directly and hashes the bytes — so the gate cannot pass by trusting
 * the adoption's own bookkeeping. `null` is OK; a string names the gate and
 * why.
 */
export async function forkRecallExactGate(
  adopted: readonly PendingWindowUnit[],
  recall: (id: RecallId) => Promise<RecallRecord>,
  expected: ReadonlyMap<UnitId, Sha256>,
): Promise<string | null> {
  for (const unit of adopted) {
    const expectedSha256 = expected.get(unit.unitId);
    if (expectedSha256 === undefined) {
      return `fork-recall-exact: no expected bytes name ${unit.unitId}`;
    }
    let record: RecallRecord;
    try {
      record = await recall(unit.recallId);
    } catch (error) {
      return `fork-recall-exact: ${unit.recallId} did not recall (`
        + `${error instanceof Error ? error.message : String(error)})`;
    }
    const part = record.parts.length === 1 ? record.parts[0] : undefined;
    if (part === undefined || sha256Sync(part.bytes) !== expectedSha256) {
      return `fork-recall-exact: ${unit.recallId} does not hold the bytes the parent carried`;
    }
  }
  return null;
}

/**
 * The record ask's state (ADR-0089 decisions 1 and 3; ISSUE-722): whether the
 * host holds our admitted record, the id it was asked under, the asked flag
 * the next `compaction` hook firing claims (probe decision delta 1 — set
 * immediately before the `compact` call, cleared by a refused answer, taken
 * once by the hook), and the model the last ask went out under. One record at
 * a time: while `requested` holds, no firing asks again. A standdown ends the
 * lane for the session: no trigger lifts it.
 */
export interface WindowRecordAskState {
  requested: boolean;
  recordId: string | null;
  askedRecordId: string | null;
  askedModel: string | null;
  /**
   * Set by the `compaction` hook's `compaction-model-differs` refusal (design
   * §6 case 2; ISSUE-724): the record's row would name a model the session
   * never uses, so its window would never replay — the session stays on the
   * request-only path and asks no more, whatever banks or switches later.
   */
  stoodDown: boolean;
  /**
   * The record the hook refused with the unchanged array (ADR-0088 decision
   * 5.2; ISSUE-753), kept until its `session.compaction.ended` lands it. The
   * refusal clears the asked flag but keeps the record id behind this mark, so
   * the `ended` reads the row back — `metadata.racoonsWindow: 'unchanged'` —
   * journals `window-unchanged` and skips the re-arm, instead of writing a
   * `compacted` line for our own record. One record at a time, in this
   * direction too: no firing asks again while the mark stands.
   */
  refusedRecordId: string | null;
  /**
   * ISSUE-814: the record whose `ended` was already spent — the first `ended`
   * after its own `started`, taken as ours or not. A record ends once, so
   * while this id stands here no `ended` is ours again, whatever the row read
   * says: our own `ended` read behind a lagging row lands as `running`, and
   * the host's `ended`, before the host's row is readable, reads the same.
   * That one counts as the host's compaction in full. A record id is never
   * used twice, so the value expires when a new record is asked. In memory
   * only, like the rest.
   */
  endedRecordId: string | null;
  /**
   * ISSUE-837: the record whose `ended` was spent while nothing named it — an
   * `unconfirmed` read and no `started` delivered, the safe-side guess that
   * the ended was the host's. A `started` carrying the record id that arrives
   * later proves the record had not ended then, so that guess is cleared and
   * the record's real `ended` is ours again. Keyed by record id like
   * `endedRecordId`, so the value expires when a new record is asked. In
   * memory only, like the rest.
   */
  unconfirmedEndedRecordId: string | null;
  /**
   * ISSUE-814: the record whose `started` carried our id, so the host began
   * running it. An `ended` whose row read names nothing (`unconfirmed` — a
   * read that threw among them) is ours while this id stands here and the
   * record's `ended` was not spent yet. Keyed by record id like
   * `endedRecordId`, so the value expires when a new record is asked.
   */
  startedRecordId: string | null;
}

export function newWindowRecordAskState(): WindowRecordAskState {
  return { requested: false, recordId: null, askedRecordId: null, askedModel: null,
    stoodDown: false, refusedRecordId: null, endedRecordId: null,
    unconfirmedEndedRecordId: null, startedRecordId: null };
}

/**
 * The scope node standing at one unit's address in this fire's snapshot, or
 * `null` when no node stands there. The lookup is by address only — the
 * message id, then the call id or the part ordinals — never a search of the
 * array (ADR-0089 decision 2); the caller compares the sha256 itself.
 */
function scopeNodeAt(
  scopeNodes: readonly TranscriptNode[] | undefined,
  address: WindowUnitAddress,
): { readonly sha256: Sha256 } | null {
  for (const node of scopeNodes ?? []) {
    if (node.kind !== 'tool-call-arguments' && node.kind !== 'assistant-reasoning') continue;
    if (node.parentMessageNodeId !== address.parentMessageNodeId) continue;
    if (address.kind === 'tool-call-arguments') {
      if (node.kind === 'tool-call-arguments' && node.callId === address.callId) return node;
    } else if (node.kind === 'assistant-reasoning'
      && node.blockOrdinals.length === address.blockOrdinals.length
      && node.blockOrdinals.every((ordinal, index) => ordinal === address.blockOrdinals[index])) {
      return node;
    }
  }
  return null;
}

export interface WindowAskInput {
  readonly sessionId: string;
  /**
   * The session's current model, as the last context hook named it, or `null`
   * when it named none. A change from the last ask's model is an ask trigger
   * (design §2 item 3): the host skips a record's window on another model, so
   * a switch needs a new record.
   */
  readonly model: string | null;
  /** Every unit still awaiting a record, oldest first. */
  readonly pending: readonly PendingWindowUnit[];
  /**
   * The units banked at this firing. The one ask trigger beside a model
   * change: a unit that merely came back to pending — in `pending` without
   * being newly banked — is by itself no reason to ask (design §2 item 9).
   */
  readonly newlyBanked: readonly PendingWindowUnit[];
  /** This fire's snapshot scope nodes — the addresses the pre-ask check reads. */
  readonly scopeNodes?: readonly TranscriptNode[] | undefined;
  /** The ask state, mutated in place. */
  readonly state: WindowRecordAskState;
  /**
   * The host seam (`session.compact`). Absent means no record can be asked;
   * the units stay pending and the request-only fallback carries them (design
   * §6 case 1 names that lane).
   */
  readonly sessionCompact?:
    ((input: OpencodeCompactInput) => Promise<OpencodeCompactOutput>) | undefined;
  /** Mints one fresh record id per ask; the host refuses an id already used. */
  readonly newRecordId: () => string;
  readonly journal: (
    kind: 'window-planned' | 'window-refused' | 'window-withheld',
    fields: Record<string, unknown>,
  ) => void;
}

export interface WindowAskOutcome {
  /** The units the pre-ask address check closed; the caller drops them. */
  readonly closed: readonly PendingWindowUnit[];
  /** True when the host admitted the record id this ask sent. */
  readonly requested: boolean;
  /** The id the admitted record was asked under, when `requested`. */
  readonly recordId: string | null;
}

/**
 * The record ask (design §2 item 3; ADR-0089 decision 1). One firing asks at
 * most once: the address check first, then the trigger — a unit became pending
 * this firing, or the model changed — then the `requested` state, which holds
 * while the host carries our admitted record. The ask sends one `compact`
 * call with `delivery: "steer"` and a new id; `requested` is set only when the
 * host returns that id (an already-pending compaction makes it return another
 * one, which is the `window-refused` answer and clears the asked flag).
 */
export async function askWindowRecord(input: WindowAskInput): Promise<WindowAskOutcome> {
  // ADR-0089 decision 2: before the ask, each unit is looked up at its one
  // address in this fire's snapshot. A unit not found, or whose bytes changed,
  // is closed `window-withheld` and is never asked again.
  const closed: PendingWindowUnit[] = [];
  const askable: PendingWindowUnit[] = [];
  for (const unit of input.pending) {
    const node = scopeNodeAt(input.scopeNodes, unit.address);
    const reason = node === null ? 'no-longer-visible'
      : node.sha256 !== unit.sha256 ? 'unit-changed' : null;
    if (reason !== null) {
      input.journal('window-withheld', {
        sessionId: input.sessionId, unitId: unit.unitId, nodeId: unit.nodeId,
        kind: unit.kind, reason,
      });
      closed.push(unit);
      continue;
    }
    askable.push(unit);
  }
  const modelChanged = input.model !== null && input.state.askedModel !== input.model;
  /**
   * ISSUE-1407 finding 5: the stand-down names the model the record was asked
   * under (design §6 case 2, ISSUE-724), so a switch is what lifts it — the
   * new model needs a new record, and the old record's model is no longer the
   * session's. The re-arm therefore comes before the test: read first, the one
   * event that makes the record's model right again could never lift it.
   */
  if (modelChanged) input.state.stoodDown = false;
  // A stood-down session asks no more (design §6 case 2, ISSUE-724): the
  // stale-unit closing above still runs, but no trigger lifts the standdown.
  if (input.state.stoodDown || (input.newlyBanked.length === 0 && !modelChanged)) {
    return { closed, requested: input.state.requested, recordId: input.state.recordId };
  }
  // One record at a time, and nothing to ask without an askable unit or a seam.
  // A refused record counts: its `ended` has not landed it yet (ISSUE-753).
  if (input.state.requested || input.state.refusedRecordId !== null
    || askable.length === 0 || input.sessionCompact === undefined) {
    return { closed, requested: input.state.requested, recordId: input.state.recordId };
  }
  const recordId = input.newRecordId();
  // The asked flag goes up immediately before the call (route decision delta
  // 1); the next `compaction` hook firing takes it once, and a refused answer
  // clears it below. The way the claim was made is named on the line.
  input.state.askedRecordId = recordId;
  input.state.askedModel = input.model;
  input.journal('window-planned', {
    sessionId: input.sessionId, recordId, unitIds: askable.map(unit => unit.unitId),
    units: askable.length, delivery: 'steer', way: 'asked-flag',
  });
  let answer: OpencodeCompactOutput;
  try {
    answer = await input.sessionCompact(
      { sessionID: input.sessionId, id: recordId, delivery: 'steer' });
  } catch (error) {
    input.journal('window-refused', {
      sessionId: input.sessionId, recordId, reason: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
    input.state.askedRecordId = null;
    return { closed, requested: false, recordId: null };
  }
  if (answer !== null && typeof answer === 'object' && answer.id === recordId) {
    input.state.requested = true;
    input.state.recordId = recordId;
    return { closed, requested: true, recordId };
  }
  // The host returned another id: a compaction is already pending in this
  // session's inbox. The units stay pending for a later ask.
  input.journal('window-refused', {
    sessionId: input.sessionId, recordId, reason: 'another-pending',
    returnedId: typeof (answer as Partial<OpencodeCompactOutput> | null)?.id === 'string'
      ? (answer as Partial<OpencodeCompactOutput>).id : null,
  });
  input.state.askedRecordId = null;
  return { closed, requested: false, recordId: null };
}

/** How the `compaction` hook knew the running compaction is the record it
 * asked for (ADR-0089 decision 3; probe decision delta 1 — never the started
 * event, whose order flips at a fresh-run boundary). */
export type WindowRecordClaimWay = 'asked-flag' | 'row-read';

export type WindowRecordClaim =
  | { readonly ours: true; readonly recordId: string; readonly way: WindowRecordClaimWay }
  | { readonly ours: false };

export interface WindowRecordClaimInput {
  readonly sessionId: string;
  /** The ask state, mutated in place: the flag is taken once, here. */
  readonly state: WindowRecordAskState;
  /**
   * The host's session read (`session.context`, the rows newest last): the
   * safety net for a firing with no flag (a fresh mount; probe decision delta
   * 1 — the row read was not exercised on the probe). Absent, or a read that
   * throws, leaves the claim to the flag alone. Never throws.
   */
  readonly sessionContext?:
    ((input: { readonly sessionID: string }) => Promise<unknown>) | undefined;
}

/**
 * How one `session.compaction.ended` or one `context` firing's retry settled
 * the record the mount asked for (ADR-0089 decision 6; design §2 item 8).
 * `landed` carries the row's own cause (`metadata.racoonsWindow`): the window
 * with removals, or the array unchanged, and `newest` says whether that row
 * is also the newest compaction row. `running` names the record's row read
 * back as the newest compaction row and not `completed` yet. `host` names the
 * case where the newest compaction row belongs to another compaction, so the
 * event was the host's, not ours. `unconfirmed` is the case design §2 item 8
 * leaves `requested`: nothing readable names the record's row — no seam, a
 * read that fails or answers nothing, or no compaction row at all — and the
 * next `context` firing reads it again before anything else.
 */
export type WindowRecordLanding =
  | {
      readonly verdict: 'landed';
      readonly recordId: string;
      readonly cause: 'stored-removal' | 'unchanged';
      /**
       * ISSUE-814: false when a compaction row stands above the record's. The
       * host appends one row per compaction at its `started`, so a newer row
       * means a compaction started after the record: an `ended` read at that
       * moment is that compaction's, though the record's own row did land.
       */
      readonly newest: boolean;
    }
  | { readonly verdict: 'running' }
  | { readonly verdict: 'host' }
  | { readonly verdict: 'unconfirmed' };

export interface WindowRecordLandingInput {
  readonly sessionId: string;
  /** The ask state, read for the id the host admitted. Never written here. */
  readonly state: WindowRecordAskState;
  /** The host's session read, the same seam the claim uses. Never throws. */
  readonly sessionContext?:
    ((input: { readonly sessionID: string }) => Promise<unknown>) | undefined;
}

/**
 * The landing read-back (ADR-0089 decision 6; design §2 item 8). The row with
 * the record id read back as `completed` with `native` is the landing; the
 * row's `metadata.racoonsWindow` names the cause. ISSUE-814: what the read can
 * say about the record is read off its own row, by id — found and `completed`,
 * found and not completed yet, or not there at all — and off its place among
 * the compaction rows. The `ended` event carries no compaction id, so the
 * caller tells whose `ended` it has from that: the record's row found as the
 * newest compaction row names the event the record's own (`landed` with
 * `newest`, or `running` — the `completed` write lags the event on the host's
 * bus); anything else does not. A read that fails or answers nothing is
 * `unconfirmed`, and the state stays `requested` for the next `context`
 * firing's retry. A newest compaction row that names another compaction is
 * `host`. Never throws.
 */
export async function readBackWindowRecord(
  input: WindowRecordLandingInput,
): Promise<WindowRecordLanding> {
  const recordId = input.state.recordId;
  if (recordId === null) return { verdict: 'unconfirmed' };
  if (input.sessionContext === undefined) return { verdict: 'unconfirmed' };
  let rows: unknown;
  try {
    rows = await input.sessionContext({ sessionID: input.sessionId });
  } catch {
    return { verdict: 'unconfirmed' };
  }
  if (!Array.isArray(rows)) return { verdict: 'unconfirmed' };
  let newest: Record<string, unknown> | null = null;
  for (let at = rows.length - 1; at >= 0; at -= 1) {
    const row = rows[at];
    if (row === null || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    if (record['type'] !== 'compaction') continue;
    if (newest === null) newest = record;
    if (record['id'] !== recordId) continue;
    const native = record['native'];
    if (record['status'] !== 'completed' || native === null
      || typeof native !== 'object'
      || !Array.isArray((native as Record<string, unknown>)['messages'])) {
      return newest === record ? { verdict: 'running' } : { verdict: 'host' };
    }
    const metadata = record['metadata'];
    const cause = metadata !== null && typeof metadata === 'object'
      && (metadata as Record<string, unknown>)['racoonsWindow'] === 'unchanged'
      ? 'unchanged' as const : 'stored-removal' as const;
    return { verdict: 'landed', recordId, cause, newest: newest === record };
  }
  return newest !== null && newest['id'] !== recordId
    ? { verdict: 'host' }
    : { verdict: 'unconfirmed' };
}

/**
 * The own-compaction claim (ADR-0089 decision 3). The flag the ask set right
 * before its `compact` call is the claim, taken by this firing once; without
 * it, the newest `compaction` row read back must be `running` with the id the
 * host admitted (design §2 item 5). The `session.compaction.started` event is
 * never read for this: mid-turn it reaches the plugin after the hook and at a
 * fresh-run boundary before it, so no order holds (probe decision delta 1).
 */
export async function claimOwnWindowRecord(
  input: WindowRecordClaimInput,
): Promise<WindowRecordClaim> {
  if (input.state.askedRecordId !== null) {
    const recordId = input.state.askedRecordId;
    input.state.askedRecordId = null;
    return { ours: true, recordId, way: 'asked-flag' };
  }
  // A refused record keeps its id only for the `ended` landing (ISSUE-753):
  // its `result` is already set, so a flagless firing cannot re-claim it off
  // the row read either.
  if (input.sessionContext === undefined || input.state.recordId === null
    || input.state.refusedRecordId !== null) {
    return { ours: false };
  }
  try {
    const rows = await input.sessionContext({ sessionID: input.sessionId });
    if (!Array.isArray(rows)) return { ours: false };
    for (let at = rows.length - 1; at >= 0; at -= 1) {
      const row = rows[at];
      if (row === null || typeof row !== 'object') continue;
      const record = row as Record<string, unknown>;
      if (record['type'] !== 'compaction') continue;
      // The newest compaction row decides: `running` with our id is ours.
      return record['status'] === 'running' && record['id'] === input.state.recordId
        ? { ours: true, recordId: input.state.recordId, way: 'row-read' }
        : { ours: false };
    }
    return { ours: false };
  } catch {
    return { ours: false };
  }
}
