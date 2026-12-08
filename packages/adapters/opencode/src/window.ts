/**
 * The window builder — the stored-removal route's window (ADR-0088 decision 3;
 * design §2 item 5, "Window rules"; ISSUE-721).
 *
 * From the hook's messages and the pending units it builds the window the
 * record carries: a copy of the array with each judged unit removed where its
 * bytes stood, or it names each unit it could not place. The removals are the
 * fold's (`scope-apply.ts`, ISSUE-720); this module adds the three steps the
 * fold does not own:
 *
 *   - `metadata` is removed from every message. The host's `Message` schema has
 *     no metadata field, so a key the array carried would only be dropped by
 *     the host later; the window never ships one.
 *   - A reasoning unit that applied gains one receipt message after the last
 *     result of that assistant message's calls — never between a call and its
 *     result, and never a recap: the message is the product's own receipt line
 *     and nothing else. The line ends on `· necromancy <recall id>`, so the
 *     line's own shape is the receipt's identity; no marker field is written
 *     (the request-only lane's markers name a ledger record, and none exists at
 *     window-build time — the record is asked for after the window is built).
 *   - The whole window is JSON round-tripped, as the host does with its own
 *     windows (`oc:packages/core/src/session/compaction.ts:566-572`), so what
 *     the caller emits is exactly the bytes a replay reads back.
 *
 * The caller (T7a's hook) composes the probe's result shape (probe decision
 * delta 2): the window under `native.messages`, the receipt lines — returned
 * here as `summary`, newline-joined in asked order, only for units that
 * applied — as `summary`, and `metadata.racoonsWindow` naming the cause.
 *
 * Pure and synchronous: no ledger, no host handle, no journal — the caller owns
 * those and journals the named outcomes.
 */

import type { UnitId } from '@cremator/core';
import { receiptLine, toBytes } from '@cremator/core';
import type { OpencodeMessage, OpencodeTextPart } from './host.js';
import { opencodeMessageKey, opencodeReasoningNodeId } from './snapshot.js';
import {
  applyWindowUnitRemovals, OPENCODE_ARGUMENTS_RECEIPT_FIELD,
} from './scope-apply.js';
import type {
  WindowUnitRemoval, WindowUnitRemovalOptions, WindowUnitRemovalOutcome,
} from './scope-apply.js';

/** The word a reasoning receipt's path slot carries: the kind, never a path. */
const REASONING_RECEIPT_TARGET = 'reasoning';

export interface StoredWindowBuild {
  /** The window: removals applied, receipts in place, `metadata` gone, round-tripped. */
  readonly window: readonly OpencodeMessage[];
  /** The receipt lines standing in the window, newline-joined in asked order. */
  readonly summary: string;
  /** One outcome per asked removal, keyed by unit id — the fold's, unchanged. */
  readonly outcomes: ReadonlyMap<UnitId, WindowUnitRemovalOutcome>;
  /**
   * The byte length of the receipt line each applied unit left in the window,
   * keyed by unit id (ISSUE-755) — what the landed record's line reports as
   * that unit's `receiptBytes`. A unit the fold refused stands in no entry.
   */
  readonly receiptBytes: ReadonlyMap<UnitId, number>;
}

/** A message without its `metadata` key; copy-on-write, kept bytes untouched. */
function withoutMetadata(message: OpencodeMessage): OpencodeMessage {
  if (!('metadata' in message)) return message;
  const copy: Record<string, unknown> = { ...message };
  delete copy['metadata'];
  return copy as OpencodeMessage;
}

/**
 * The index of the assistant message a reasoning unit addresses, resolved by
 * node id — the same resolution the fold's reasoning removal uses, so the site
 * never reads content.
 */
function reasoningMessageIndex(
  messages: readonly OpencodeMessage[], nodeId: string, sessionId: string,
): number {
  for (let index = 0; index < messages.length; index += 1) {
    const candidate = messages[index];
    if (candidate === undefined || candidate.role !== 'assistant') continue;
    if (opencodeReasoningNodeId(sessionId, opencodeMessageKey(candidate, index)) === nodeId) {
      return index;
    }
  }
  return -1;
}

/**
 * Where the receipt message of an applied reasoning unit stands: right after
 * the last result of that assistant message's calls; when the array names no
 * result for any of them, right after the assistant message itself.
 */
function reasoningReceiptSite(
  messages: readonly OpencodeMessage[], unitNodeId: string, sessionId: string,
): number {
  const assistantIndex = reasoningMessageIndex(messages, unitNodeId, sessionId);
  if (assistantIndex < 0) return -1;
  const callIds = new Set(messages[assistantIndex]?.content
    .filter(part => part.type === 'tool-call' && typeof part['id'] === 'string')
    .map(part => part['id'] as string) ?? []);
  let site = assistantIndex;
  for (let index = assistantIndex + 1; index < messages.length; index += 1) {
    const carriesResult = messages[index]?.content.some(part =>
      part.type === 'tool-result' && callIds.has(part['id'] as string)) === true;
    if (carriesResult) site = index;
  }
  return site;
}

/** The receipt line a reasoning unit's window receipt carries. */
function reasoningReceiptLine(
  unit: WindowUnitRemoval['unit'], label: string | null,
): string {
  return receiptLine({ path: REASONING_RECEIPT_TARGET, ranges: [], label, recallId: unit.recallId });
}

/**
 * The id a record's receipt message carries: this prefix, then the unit's
 * recall id. An id is one per message (two messages under one id do not
 * project), and the recall id is one per removed unit.
 */
const WINDOW_RECEIPT_ID_PREFIX = 'racoons-window:';

/**
 * One receipt message: the product's own line under an id of our own, and
 * nothing else. The host keeps an `id` on a user message (`@opencode/ai`
 * 2.4.0, `dist/schema/messages.d.ts:450`, `UserMessage`: an optional string),
 * so a later request names this message by that id and never by its
 * position, where a removal ahead of it would move the name (ISSUE-801). The
 * id starts with its own prefix: `racoons-record:` is a request-only
 * receipt's name, which the projection reads as a ledger record.
 */
function windowReceiptMessage(line: string, recallId: string): OpencodeMessage {
  return { id: `${WINDOW_RECEIPT_ID_PREFIX}${recallId}`, role: 'user',
    content: [{ type: 'text', text: line }] };
}

/**
 * The receipt line each applied arguments unit left in the folded array, read
 * from the marker the fold wrote — never re-rendered here.
 */
function argumentsReceiptLine(
  messages: readonly OpencodeMessage[], callId: string,
): string | null {
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === 'tool-call' && part['id'] === callId) {
        const input = part['input'];
        const line = input !== null && typeof input === 'object'
          ? (input as Record<string, unknown>)[OPENCODE_ARGUMENTS_RECEIPT_FIELD]
          : undefined;
        return typeof line === 'string' ? line : null;
      }
    }
  }
  return null;
}

/**
 * Inserts the reasoning receipt messages the record lane writes, for every
 * unit `outcomes` marks applied (ISSUE-925). The request-only fallback lane
 * removes the parts with no record to carry a receipt; without this the recall
 * id would live only in the journal and the model could not restore it. Sites
 * and lines are the builder's own, and the array is copied only when at least
 * one receipt lands.
 */
export function insertReasoningReceipts(
  messages: readonly OpencodeMessage[],
  removals: readonly WindowUnitRemoval[],
  outcomes: ReadonlyMap<UnitId, WindowUnitRemovalOutcome>,
  sessionId: string,
): readonly OpencodeMessage[] {
  const insertions: { readonly site: number; readonly line: string; readonly recallId: string }[] = [];
  for (const removal of removals) {
    if (outcomes.get(removal.unit.unitId)?.kind !== 'applied') continue;
    if (removal.unit.kind !== 'assistant-reasoning') continue;
    const site = reasoningReceiptSite(messages, removal.unit.nodeId, sessionId);
    if (site < 0) continue;
    insertions.push({ site, line: reasoningReceiptLine(removal.unit, removal.label),
      recallId: removal.unit.recallId });
  }
  if (insertions.length === 0) return messages;
  const withReceipts = [...messages];
  for (let at = insertions.length - 1; at >= 0; at -= 1) {
    const insertion = insertions[at];
    if (insertion === undefined) continue;
    withReceipts.splice(insertion.site + 1, 0,
      windowReceiptMessage(insertion.line, insertion.recallId));
  }
  return withReceipts;
}

/**
 * Builds the window from the hook's messages and the pending units, or names
 * each unit it could not place. The removals fold in the asked order on the
 * metadata-stripped copy; then every applied reasoning unit's receipt message
 * is inserted after its site, and the whole window is JSON round-tripped.
 */
export function buildStoredRemovalWindow(
  messages: readonly OpencodeMessage[],
  removals: readonly WindowUnitRemoval[],
  options: WindowUnitRemovalOptions,
): StoredWindowBuild {
  const stripped = messages.map(withoutMetadata);
  const { messages: folded, outcomes } =
    applyWindowUnitRemovals(stripped, removals, options);

  const summaryLines: string[] = [];
  // The receipt line byte length of each applied unit (ISSUE-755), for the
  // landed record's line.
  const receiptBytes = new Map<UnitId, number>();
  // Receipt insertions, in asked order, as [site index, line, recall id] over `folded`.
  const insertions: { readonly site: number; readonly line: string; readonly recallId: string }[] = [];
  for (const removal of removals) {
    if (outcomes.get(removal.unit.unitId)?.kind !== 'applied') continue;
    if (removal.unit.kind === 'assistant-reasoning') {
      const site = reasoningReceiptSite(folded, removal.unit.nodeId, options.sessionId);
      // An applied unit's message is always found (the fold resolved it to drop
      // the parts); a site of -1 would leave the receipt nowhere, so the summary
      // carries only lines that stand in the window.
      if (site >= 0) {
        const line = reasoningReceiptLine(removal.unit, removal.label);
        insertions.push({ site, line, recallId: removal.unit.recallId });
        summaryLines.push(line);
        receiptBytes.set(removal.unit.unitId, toBytes(line).byteLength);
      }
    } else {
      const address = removal.unit.address;
      if (address.kind === 'tool-call-arguments') {
        const line = argumentsReceiptLine(folded, address.callId);
        if (line !== null) {
          summaryLines.push(line);
          receiptBytes.set(removal.unit.unitId, toBytes(line).byteLength);
        }
      }
    }
  }

  // Insert from the highest site down, and within one site in reverse asked
  // order, so every receipt lands after the site message in asked order.
  const window = [...folded];
  for (let at = insertions.length - 1; at >= 0; at -= 1) {
    const insertion = insertions[at];
    if (insertion === undefined) continue;
    window.splice(insertion.site + 1, 0, windowReceiptMessage(insertion.line, insertion.recallId));
  }
  return {
    window: JSON.parse(JSON.stringify(window)) as OpencodeMessage[],
    summary: summaryLines.join('\n'),
    outcomes,
    receiptBytes,
  };
}

/**
 * The gate `window-keeps-the-rest` (design §9): every byte outside the removed
 * units in the window equals the array the hook received. The expectation is
 * built here by its own walk — the fold for the kept bytes (the committed,
 * separately tested surface), the receipt sites and lines re-derived from the
 * units — never by calling the builder. `null` is OK; a string names the gate
 * and the first position that differs.
 */
export function windowKeepsTheRestGate(
  before: readonly OpencodeMessage[],
  window: readonly OpencodeMessage[],
  removals: readonly WindowUnitRemoval[],
  options: WindowUnitRemovalOptions,
): string | null {
  const name = 'window-keeps-the-rest';
  const { messages: folded, outcomes } =
    applyWindowUnitRemovals(before.map(withoutMetadata), removals, options);

  // The expected window: the folded array plus one receipt per applied
  // reasoning unit at its own site, re-derived here from the units.
  const expected = [...folded];
  for (let at = removals.length - 1; at >= 0; at -= 1) {
    const removal = removals[at];
    if (removal === undefined) continue;
    if (removal.unit.kind !== 'assistant-reasoning') continue;
    if (outcomes.get(removal.unit.unitId)?.kind !== 'applied') continue;
    const site = reasoningReceiptSite(folded, removal.unit.nodeId, options.sessionId);
    if (site < 0) return `${name}: the receipt site of ${removal.unit.unitId} is gone`;
    expected.splice(site + 1, 0,
      windowReceiptMessage(reasoningReceiptLine(removal.unit, removal.label), removal.unit.recallId));
  }
  const expectedBytes = JSON.parse(JSON.stringify(expected.map(withoutMetadata)));

  if (window.length !== expected.length) {
    return `${name}: the window holds ${window.length} messages, the array asked for ${expected.length}`;
  }
  for (let index = 0; index < expected.length; index += 1) {
    const got = window[index];
    const want = expectedBytes[index];
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      return `${name}: message ${String(index)} differs from the array the hook received`;
    }
  }
  return null;
}
