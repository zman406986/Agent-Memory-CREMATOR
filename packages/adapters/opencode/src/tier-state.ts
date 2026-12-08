/**
 * The opencode tiered ladder's runtime state (ADR-0095; design §1, §4, §6):
 * content hashes, raw anchors, deterministic replay/splice and the two
 * state-transition helpers the ladder uses after a successful T2/T3.
 *
 * The host rebuilds the request from its raw history on every hook, so a
 * durable tier record names raw messages, never spliced records. An anchor is
 * the message id plus the canonical content hash of that message; replay
 * verifies both, and the chain must start at the array head (or right after a
 * leading `system` message). A compaction subset that dropped the head cannot
 * match `headAnchor`, so replay fails `tier-anchor-moved` and ships raw rather
 * than grafting a summary onto the wrong prefix.
 *
 * `endAnchor` names the first KEPT raw message after the shadowed span. That
 * makes a span verifiable from both ends on a rebuilt array: `startAnchor` is
 * the first shadowed message, `endAnchor` the message right after the span,
 * and `shadowedCount` the number of raw messages between them. A second T2
 * over a prior fold keeps the chain's `startAnchor` and moves `endAnchor`
 * forward; a T2 after summaries starts at the first raw message after the last
 * summary.
 *
 * Everything here is pure and copy-on-write: no caller array is mutated and no
 * storage is touched. `mount-state.ts` owns the durable file.
 */
import { byteLengthOf, sha256Sync, toBytes } from '@cremator/core';
import type {
  OpencodeContentPart, OpencodeMessage, OpencodeToolResultPart,
} from './host.js';
import { TIER_STATE_VERSION } from './mount-state.js';
import type {
  DurableTierAnchor, DurableTierSpanRecord, DurableTierState, DurableTierSummaryRecord,
} from './mount-state.js';
import { OPENCODE_ARGUMENTS_RECEIPT_FIELD } from './scope-apply.js';
import {
  isTierSyntheticMessage, tierFoldMessageId, tierSummaryMessageId,
} from './tier-config.js';

/** The first tokens core renders a receipt line under (`rules/assets*.ts`). */
const RECEIPT_PREFIXES: readonly string[] = ['[not retained] ', '[racoons] kept '];
/** The marker a receipt line ends on: the recall id the model restores with. */
const RECEIPT_RECALL_MARKER = ' · necromancy ';

/** The state every mount starts from: no records, no trigger history. */
export function emptyTierState(): DurableTierState {
  return {
    version: TIER_STATE_VERSION,
    headAnchor: null,
    summaries: [],
    fold: null,
    trigger: {
      lastFireUsage: null,
      belowSinceFire: false,
      baselinePending: false,
      baselineReason: null,
      t1Count: 0,
      t2Count: 0,
      t1Failed45: false,
    },
    wirePerLocal: null,
    liveRevision: null,
    baselineScale: null,
  };
}

/**
 * Sorted-key JSON, so two spellings of the same part digest the same. A field
 * the JSON type system cannot express (`undefined`, a function) is dropped as
 * `JSON.stringify` would, instead of throwing on a host part.
 */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key: string, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = record[key];
    return sorted;
  }) ?? '';
}

/**
 * The durable identity of a message's content: role plus the whole content
 * array, canonically ordered. Transient message metadata (ids, markers, any
 * host field beside `role` and `content`) is deliberately outside the hash:
 * the host may rebuild the same message with different bookkeeping, and that
 * must not read as a moved anchor.
 */
export function messageContentHash(message: OpencodeMessage): string {
  return sha256Sync(toBytes(canonicalJson([message.role, message.content])));
}

/** True only when every raw message carries a durable id (see `stableMessageId`). */
export function allMessagesHaveIds(messages: readonly OpencodeMessage[]): boolean {
  return messages.every(message => stableMessageId(message) !== null);
}

/**
 * The durable id a message answers to across host rebuilds. 2.4.0 gives an
 * ordinary message a string `id`, but a `role: 'tool'` message can carry
 * `id: null`: its tool-result parts keep their call ids, so the joined call ids
 * are the message's stable identity (`tool:<id>,<id>`). Null means the message
 * has no durable id and cannot anchor a tier record. A synthetic tier message
 * already has a string id, so it is returned unchanged.
 */
export function stableMessageId(message: OpencodeMessage): string | null {
  if (typeof message.id === 'string' && message.id.length > 0) return message.id;
  if (message.role === 'tool') {
    const content = Array.isArray(message.content) ? message.content : [];
    const callIds: string[] = [];
    for (const part of content) {
      const id = part['id'];
      if (part.type === 'tool-result' && typeof id === 'string' && id.length > 0) {
        callIds.push(id);
      }
    }
    if (callIds.length > 0) return `tool:${callIds.join(',')}`;
  }
  return null;
}

/** The anchor a message stands for, or null when it has no durable id. */
export function makeTierAnchor(message: OpencodeMessage): DurableTierAnchor | null {
  const id = stableMessageId(message);
  if (id === null) return null;
  return { id, sha256: messageContentHash(message) };
}

function textHash(text: string): string {
  return sha256Sync(toBytes(text));
}

function textOfContent(message: OpencodeMessage): string {
  const content = Array.isArray(message.content) ? message.content : [];
  return content
    .filter(part => part.type === 'text' && typeof part['text'] === 'string')
    .map(part => part['text'] as string)
    .join('');
}

/**
 * The recall id one receipt line ends on, or null when the text is not one
 * receipt line. The whole text must be one line with exactly one marker and a
 * single non-blank token after it, so a user message that merely mentions the
 * marker never counts (the same shape `tier-cut-fold.ts` reads).
 */
function receiptLineRecallId(text: string): string | null {
  const line = text.trim();
  if (!RECEIPT_PREFIXES.some(prefix => line.startsWith(prefix))) return null;
  if (/[\r\n\u2028\u2029]/u.test(line)) return null;
  const at = line.indexOf(RECEIPT_RECALL_MARKER);
  if (at < 0 || at !== line.lastIndexOf(RECEIPT_RECALL_MARKER)) return null;
  const id = line.slice(at + RECEIPT_RECALL_MARKER.length);
  return /^\S+$/u.test(id) ? id : null;
}

/**
 * The recall ids one raw message names: a receipt message carries its line as
 * its only text part, and an arguments removal carries the line in the call's
 * one-key receipt marker. Either way the line ends on the id.
 */
function messageRecallIdsOf(message: OpencodeMessage): readonly string[] {
  const content = Array.isArray(message.content) ? message.content : [];
  const ids: string[] = [];
  if (message.role === 'user' && content.length === 1) {
    const part = content[0];
    if (part !== undefined && part.type === 'text') {
      const text = part['text'];
      if (typeof text === 'string') {
        const id = receiptLineRecallId(text);
        if (id !== null) ids.push(id);
      }
    }
  }
  for (const part of content) {
    if (part.type !== 'tool-call') continue;
    const input = part['input'];
    if (input === null || typeof input !== 'object' || Array.isArray(input)) continue;
    const line = (input as Record<string, unknown>)[OPENCODE_ARGUMENTS_RECEIPT_FIELD];
    if (typeof line !== 'string') continue;
    const id = receiptLineRecallId(line);
    if (id !== null) ids.push(id);
  }
  return ids;
}

function foldMessageIdOf(record: DurableTierSpanRecord): string {
  return tierFoldMessageId(record.endAnchor.sha256);
}

function summaryMessageIdOf(record: DurableTierSummaryRecord): string {
  return tierSummaryMessageId(record.part, record.endAnchor.sha256);
}

/** The one synthetic message a tier record renders on the request. */
function tierRecordMessage(
  id: string, text: string, kind: 'folded' | 'summary', part?: number,
): OpencodeMessage {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    racoonsTier: {
      kind,
      sha256: textHash(text),
      ...(part === undefined ? {} : { part }),
    },
  };
}

export type TierReplayReason = 'message-ids-absent' | 'tier-anchor-moved' | 'invalid-span';

export interface TierReplayApplied {
  readonly ok: true;
  /** False only for an empty tier state: the array came back unchanged. */
  readonly applied: boolean;
  /** A new array; the caller's input is never mutated. */
  readonly messages: OpencodeMessage[];
}

export interface TierReplayRefused {
  readonly ok: false;
  readonly reason: TierReplayReason;
  readonly detail?: string;
}

export type TierReplayResult = TierReplayApplied | TierReplayRefused;

function refuse(reason: TierReplayReason, detail: string): TierReplayRefused {
  return { ok: false, reason, detail };
}

/** The index of the anchor's message, or -1 when absent or changed. */
function findAnchorIndex(
  messages: readonly OpencodeMessage[], anchor: DurableTierAnchor, from: number,
): number {
  for (let index = from; index < messages.length; index += 1) {
    const message = messages[index];
    if (message === undefined || stableMessageId(message) !== anchor.id) continue;
    return messageContentHash(message) === anchor.sha256 ? index : -1;
  }
  return -1;
}

/**
 * Splice the durable summaries (parts 1..k) then the fold onto the raw array,
 * replacing each verified span with one deterministic synthetic message. The
 * raw array is always the host's rebuild, so this is the identity function on
 * an empty state and idempotent on an array that already carries the records
 * (recognised by id and text, left untouched).
 *
 * A span that no longer matches fails closed with a named reason; the caller
 * ships the raw request and journals the refusal. Nothing is ever inserted on
 * a partial match.
 */
export function replayTierState(
  messages: readonly OpencodeMessage[], tiers: DurableTierState,
): TierReplayResult {
  if (!allMessagesHaveIds(messages)) {
    return refuse('message-ids-absent',
      'every raw message must carry a non-empty string id to anchor a tier record');
  }
  const records: readonly (DurableTierSpanRecord | DurableTierSummaryRecord)[] = [
    ...tiers.summaries,
    ...(tiers.fold === null ? [] : [tiers.fold]),
  ];
  if (records.length === 0) {
    return { ok: true, applied: false, messages: [...messages] };
  }
  const lead = messages[0]?.role === 'system' ? 1 : 0;
  const atHead = messages[lead];
  // On a raw array the head anchor must stand at the chain start. An array
  // that already carries a tier record at the head is the idempotent path:
  // the raw head it anchored is gone, so the record id and text are the only
  // identity left, and the loop below checks both.
  const headIsRecord = atHead !== undefined && isTierSyntheticMessage(atHead);
  if (!headIsRecord && tiers.headAnchor !== null) {
    const headIndex = findAnchorIndex(messages, tiers.headAnchor, 0);
    if (headIndex !== lead) {
      return refuse('tier-anchor-moved',
        `the chain head ${tiers.headAnchor.id} is not at index ${String(lead)}`);
    }
  }
  const out: OpencodeMessage[] = messages.slice(0, lead);
  let cursor = lead;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!;
    const expectedId = index < tiers.summaries.length
      ? summaryMessageIdOf(record as DurableTierSummaryRecord)
      : foldMessageIdOf(record);
    const atCursor = messages[cursor];
    if (atCursor === undefined) {
      return refuse('tier-anchor-moved', 'the raw array ended before the tier chain');
    }
    if (isTierSyntheticMessage(atCursor)) {
      if (atCursor.id === expectedId && textOfContent(atCursor) === record.text) {
        out.push(atCursor);
        cursor += 1;
        continue;
      }
      return refuse('tier-anchor-moved',
        `the chain head carries a different tier record (${String(atCursor.id)})`);
    }
    if (stableMessageId(atCursor) !== record.startAnchor.id
      || messageContentHash(atCursor) !== record.startAnchor.sha256) {
      return refuse('tier-anchor-moved',
        `the span start ${record.startAnchor.id} is not at index ${String(cursor)}`);
    }
    const endIndex = findAnchorIndex(messages, record.endAnchor, cursor + 1);
    if (endIndex < 0) {
      return refuse('tier-anchor-moved',
        `the span end ${record.endAnchor.id} was not found after the start`);
    }
    if (endIndex - cursor !== record.shadowedCount) {
      return refuse('invalid-span',
        `the span has ${String(endIndex - cursor)} raw messages, `
        + `the record states ${String(record.shadowedCount)}`);
    }
    out.push(index < tiers.summaries.length
      ? tierRecordMessage(expectedId, record.text, 'summary',
        (record as DurableTierSummaryRecord).part)
      : tierRecordMessage(expectedId, record.text, 'folded'));
    cursor = endIndex;
  }
  out.push(...messages.slice(cursor));
  return { ok: true, applied: true, messages: out };
}

/**
 * Where the record chain sits in a replayed array: the leading `system`
 * message(s) survive untouched, then one synthetic message per record, then
 * the raw tail. Null when the array does not actually carry the records, so a
 * recorder never computes anchors against an array replay did not produce.
 */
interface TierLayout {
  readonly lead: number;
  /** The replayed index of the first raw message after the last record. */
  readonly tailStart: number;
}

function tierLayoutOf(
  messages: readonly OpencodeMessage[], tiers: DurableTierState,
): TierLayout | null {
  const lead = messages[0]?.role === 'system' ? 1 : 0;
  for (let index = 0; index < tiers.summaries.length; index += 1) {
    const record = tiers.summaries[index];
    if (record === undefined) return null;
    const at = messages[lead + index];
    if (at === undefined || stableMessageId(at) !== summaryMessageIdOf(record)
      || textOfContent(at) !== record.text) {
      return null;
    }
  }
  const fold = tiers.fold;
  if (fold !== null) {
    const at = messages[lead + tiers.summaries.length];
    if (at === undefined || stableMessageId(at) !== foldMessageIdOf(fold)
      || textOfContent(at) !== fold.text) {
      return null;
    }
  }
  const recordCount = tiers.summaries.length + (fold === null ? 0 : 1);
  return { lead, tailStart: lead + recordCount };
}

/** The raw span a T2 or T3 record covers, translated from a replayed cut. */
interface RecordedSpan {
  readonly startAnchor: DurableTierAnchor;
  readonly endAnchor: DurableTierAnchor;
  readonly shadowedCount: number;
  /** Raw messages this action newly removes (not the cumulative span count). */
  readonly removalCount: number;
  /** Exact C1 UTF-8 content bytes leaving the surface with this action. */
  readonly shadowedByteCount: number;
  /**
   * The recall ids the span's receipt lines name, carrying a prior fold's ids
   * forward when the record absorbs it (ADR-0012 decision 2).
   */
  readonly recallIds: readonly string[];
}

function isToolResultPart(part: OpencodeContentPart): part is OpencodeToolResultPart {
  return part.type === 'tool-result';
}

function isStructuredValue(value: unknown): boolean {
  if (Array.isArray(value)) return true;
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/** The host's own text lowering for a bare result value; an empty string is 0 bytes. */
function resultTextBytes(value: unknown): number {
  return byteLengthOf(typeof value === 'string' ? value : String(value));
}

/**
 * A tool result's exact content text bytes, without the host's empty-output
 * rewrite and without the host's `'\n'` join between content entries: those are
 * envelope/separator bytes, not content. A file-only or empty result is 0.
 */
function toolResultBytes(part: OpencodeToolResultPart): number {
  const value = part.result.value;
  if (part.result.type === 'text') return resultTextBytes(value);
  if (part.result.type === 'json') return byteLengthOf(JSON.stringify(value) ?? '');
  if (part.result.type === 'error') {
    if (typeof value === 'string') return byteLengthOf(value);
    return isStructuredValue(value)
      ? byteLengthOf(JSON.stringify(value) ?? '')
      : resultTextBytes(value);
  }
  if (part.result.type === 'content' && Array.isArray(value)) {
    let bytes = 0;
    for (const entry of value) {
      if (entry.type === 'text') bytes += byteLengthOf(entry.text);
    }
    return bytes;
  }
  return byteLengthOf(JSON.stringify(value) ?? '');
}

/**
 * The exact C1 `utf8-content-text` bytes one raw message carries: every
 * text-bearing part's text, a tool result's output text, and a tool call's
 * arguments as their JSON only. No role, id, wrapper, envelope or separator
 * bytes are invented here; a part with none contributes 0. Opaque payloads
 * (media/file bytes, encrypted state) are not text and are not measured.
 */
function messageContentBytes(message: OpencodeMessage): number {
  const content = Array.isArray(message.content) ? message.content : [];
  let bytes = 0;
  for (const part of content) {
    if (isToolResultPart(part)) {
      bytes += toolResultBytes(part);
      continue;
    }
    if (part.type === 'tool-call') {
      bytes += byteLengthOf(JSON.stringify(part['input']) ?? '');
      continue;
    }
    const text = part['text'];
    if (typeof text === 'string') bytes += byteLengthOf(text);
  }
  return bytes;
}

function recordedSpanOf(
  messages: readonly OpencodeMessage[], tiers: DurableTierState,
  layout: TierLayout, cutIndex: number,
): RecordedSpan | null {
  if (!Number.isSafeInteger(cutIndex)) return null;
  // The cut must start in the raw tail; a cut inside the summary prefix would
  // shadow a summary, a shape neither T2 nor T3 renders.
  if (cutIndex < layout.tailStart || cutIndex >= messages.length) return null;
  const priorFold = tiers.fold;
  const shadowedCount = (priorFold === null ? 0 : priorFold.shadowedCount)
    + (cutIndex - layout.tailStart);
  if (shadowedCount < 1) return null;
  const firstShadowed = messages[layout.tailStart];
  const firstKept = messages[cutIndex];
  if (firstKept === undefined) return null;
  // A shadowed fold is absorbed, so the span starts where it started; with no
  // fold the span starts at the first raw message after the last summary.
  const startAnchor = priorFold !== null
    ? priorFold.startAnchor
    : (firstShadowed === undefined ? null : makeTierAnchor(firstShadowed));
  if (startAnchor === null) return null;
  const endAnchor = makeTierAnchor(firstKept);
  if (endAnchor === null) return null;
  // A shadowed prior fold is absorbed: its ids stand for the raw messages it
  // already replaced, which the replayed array no longer carries. The raw
  // messages shadowed for the first time are read here, in array order. The
  // byte carrier prices every byte that leaves the surface: those raw messages
  // plus the absorbed prior record's replacement text. The record text is also
  // named as the `supersededReplacementBytes` subset, never added again.
  const recallIds = new Set<string>(priorFold?.recallIds ?? []);
  let shadowedByteCount = priorFold === null ? 0 : byteLengthOf(priorFold.text);
  for (let index = layout.tailStart; index < cutIndex; index += 1) {
    const message = messages[index];
    if (message === undefined) continue;
    shadowedByteCount += messageContentBytes(message);
    for (const id of messageRecallIdsOf(message)) recallIds.add(id);
  }
  return {
    startAnchor, endAnchor, shadowedCount,
    removalCount: cutIndex - layout.tailStart,
    shadowedByteCount,
    recallIds: [...recallIds],
  };
}

/**
 * The state after a successful T2 fold over `messages` (the REPLAYED array the
 * cut was planned over), whose shadowed prefix is `[0, cutIndex)` — i.e.
 * `cutIndex` is the first message the fold keeps. The helper translates that
 * replayed boundary into raw anchors:
 *
 *   - a prior fold before the cut is absorbed: the new span starts where that
 *     fold started and grows by the raw messages after it;
 *   - with no prior fold, the span starts at the first raw message after the
 *     last summary (or at the chain head). Shadowing a summary is not a T2
 *     shape, so a cut inside the summary prefix refuses.
 *
 * Null means "no recordable span": nothing shadowed, a cut at the very end
 * (no first kept message to anchor), an unanchored message, or a replayed
 * array that does not carry the state's records.
 *
 * `expectedStartIndex` is the replayed cut start the ladder planned over
 * (`cut.startMsgIdx`). When stated, the cut must begin exactly where the
 * record chain ends (`layout.lead + summaries.length`): that is the fold
 * record when one exists, else the first raw message after the summaries. A
 * cut that starts inside the raw tail would leave a shadowed fold message in
 * the array while the record claims its span, so it refuses here instead.
 */
function byteFactsOf(
  text: string,
  priorFold: DurableTierSpanRecord | null,
  action: 'fold' | 'summary',
): Pick<DurableTierSpanRecord,
  'replacementByteCount' | 'supersededReplacementBytes' | 'byteUnit' | 'action'> {
  return {
    replacementByteCount: byteLengthOf(text),
    // A prior fold is a replacement record: this action drops it in place of
    // the new text, so its bytes are already part of `shadowedByteCount`; this
    // field names that subset as a diagnostic and is never added on top of it.
    supersededReplacementBytes: priorFold === null ? 0 : byteLengthOf(priorFold.text),
    byteUnit: 'utf8-content-text',
    action,
  };
}

export function recordT2Fold(
  messages: readonly OpencodeMessage[],
  tiers: DurableTierState,
  cutIndex: number,
  text: string,
  expectedStartIndex?: number,
): DurableTierState | null {
  if (text.length === 0) return null;
  const layout = tierLayoutOf(messages, tiers);
  if (layout === null) return null;
  if (expectedStartIndex !== undefined
    && expectedStartIndex !== layout.lead + tiers.summaries.length) return null;
  const span = recordedSpanOf(messages, tiers, layout, cutIndex);
  if (span === null) return null;
  return {
    ...tiers,
    // The chain head is the first summary's start, else this span's start: a
    // record always starts a chain when none exists, so a head anchor left
    // behind by a native compaction's reset is replaced, never inherited.
    headAnchor: tiers.summaries[0]?.startAnchor ?? span.startAnchor,
    fold: { text, ...span, ...byteFactsOf(text, tiers.fold, 'fold') },
  };
}

/**
 * The state after a successful T3 summary over `messages` (the replayed array),
 * whose shadowed prefix ends at `cutIndex` (the first message the summary
 * keeps). The summary absorbs a prior fold when one is shadowed; otherwise it
 * covers the raw messages after the last summary. `part` must be the next part
 * (`summaries.length + 1`) and a cut inside the summary prefix refuses.
 * `expectedStartIndex` carries the same guard as `recordT2Fold`.
 */
export function recordT3Summary(
  messages: readonly OpencodeMessage[],
  tiers: DurableTierState,
  cutIndex: number,
  part: number,
  text: string,
  expectedStartIndex?: number,
): DurableTierState | null {
  if (text.length === 0 || !Number.isSafeInteger(part)
    || part !== tiers.summaries.length + 1) {
    return null;
  }
  const layout = tierLayoutOf(messages, tiers);
  if (layout === null) return null;
  if (expectedStartIndex !== undefined
    && expectedStartIndex !== layout.lead + tiers.summaries.length) return null;
  const span = recordedSpanOf(messages, tiers, layout, cutIndex);
  if (span === null) return null;
  const record: DurableTierSummaryRecord = {
    part, text, ...span, ...byteFactsOf(text, tiers.fold, 'summary'),
  };
  return {
    ...tiers,
    // Derived, for the same reason as `recordT2Fold`: the first summary is the
    // chain head, and a summary that starts a chain when none exists replaces
    // a head anchor a reset left behind.
    headAnchor: tiers.summaries[0]?.startAnchor ?? span.startAnchor,
    summaries: [...tiers.summaries, record],
    fold: null,
  };
}
