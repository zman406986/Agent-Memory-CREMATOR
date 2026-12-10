import { randomUUID } from 'node:crypto';
import { byteLengthOf } from '@cremator/core';

/**
 * The structural slice of a host session `spliceTieredSpan` reads and appends
 * through. Directly compatible with `DshMountSession` in `src/plugin.ts`.
 */
export interface TieredSpliceSession {
  readonly id: string;
  readonly surface?: { readonly nodes?: readonly number[] };
  eventAt?(seq: number): unknown;
  deriveEventMessage?(event: unknown): unknown;
  append?(
    type: string,
    data: unknown,
    options?: Record<string, unknown>,
  ): { readonly seq: number } | undefined;
}

export interface TieredSpliceInput {
  readonly session: TieredSpliceSession;
  readonly turn: number;
  readonly step: number;
  readonly tier: 't2' | 't3';
  readonly part?: number;
  readonly startSeq: number;
  readonly endSeq: number;
  readonly shadowedSeqs: readonly number[];
  readonly capturedSurface: readonly number[];
  readonly replacementText: string;
  readonly estimateMessage?: (msg: unknown) => number;
  readonly flush?: (session: TieredSpliceSession) => Promise<void>;
  readonly signal?: AbortSignal;
}

/**
 * Exact UTF-8 facts for one tiered splice. `shadowedByteCount` is the content
 * text the span carried; `replacementByteCount` is the text written in its
 * place. `supersededReplacementBytes` names the part of the shadowed bytes that
 * was itself an earlier replacement, so a reader can tell gross removed bytes
 * from bytes a prior fold already invented. No combined total is written here.
 */
export interface TieredSpliceByteFacts {
  readonly shadowedByteCount: number;
  readonly replacementByteCount: number;
  readonly supersededReplacementBytes: number;
  readonly byteUnit: 'utf8-content-text';
  readonly action: 'fold' | 'summary';
  readonly removalCount: number;
  /** Shadowed messages that carried no text content; their bytes counted 0. */
  readonly nonTextCount?: number;
  /** Older replacement rows with no byte object; their text bytes were used. */
  readonly legacySupersededCount?: number;
}

export type TieredSpliceOutcome =
  | {
      readonly ok: true;
      readonly priceSeq: number;
      readonly replacementSeq: number;
      readonly lastSeqBeforeBlock: number;
      readonly shadowedTokenCount: number;
      readonly replacementTokenCount: number;
      readonly racoonsBytes: TieredSpliceByteFacts;
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'empty-replacement'
        | 'aborted'
        | 'surface-changed'
        | 'no-shrink'
        | 'append-failed';
      readonly shadowedTokenCount?: number;
      readonly replacementTokenCount?: number;
      /**
       * ISSUE-997: the log-only price row's seq when it landed and the
       * replacement append then refused. A reader uses it to tell the lone
       * row from a host prune; absent means the price row never landed.
       */
      readonly priceSeq?: number;
      readonly detail?: string;
    };

/**
 * The dry half of a splice (ADR-0099): every check and every price the write
 * path runs before it appends anything. `spliceTieredSpan` calls this and then
 * appends; the hijack point calls it alone to learn the fold's post-splice
 * depth before deciding whether to write it. One estimator path prices both, so
 * the dry number and the written row cannot disagree.
 */
export type TieredSpliceQuote =
  | {
      readonly ok: true;
      readonly replacementMessage: {
        readonly id: string;
        readonly role: 'user';
        readonly content: readonly { readonly type: 'text'; readonly text: string }[];
        readonly source:
          | { readonly kind: 'cremator-folded' }
          | { readonly kind: 'cremator-summary'; readonly part: number };
        readonly racoonsBytes: TieredSpliceByteFacts;
      };
      readonly shadowedTokenCount: number;
      readonly replacementTokenCount: number;
      readonly racoonsBytes: TieredSpliceByteFacts;
    }
  | {
      readonly ok: false;
      readonly reason: 'empty-replacement' | 'aborted' | 'surface-changed' | 'no-shrink';
      readonly shadowedTokenCount?: number;
      readonly replacementTokenCount?: number;
    };

/**
 * Whether the live surface still carries the planned span: every node up to
 * and including `endSeq` stands where it stood. Nodes appended after `endSeq`
 * while a T3 summary streamed do not invalidate the span the plan named.
 */
function spanIntact(live: readonly number[], captured: readonly number[], endSeq: number): boolean {
  const endIdx = captured.indexOf(endSeq);
  if (endIdx < 0 || live.length <= endIdx) return false;
  for (let index = 0; index <= endIdx; index += 1) {
    if (live[index] !== captured[index]) return false;
  }
  return true;
}

function charHeuristic(value: unknown): number {
  const serialized = JSON.stringify(value) ?? '';
  return Math.ceil(serialized.length / 4);
}

/**
 * The counter that prices a splice, applied to one session row (ISSUE-1310):
 * the host's meter over the message the host derives from the row when both
 * exist, the character heuristic over the row otherwise. `quoteTieredSpan`
 * sums it over the shadowed span, and a fold's quote sums the same function
 * over the rows kept after the span, so the fold's price and its kept tail
 * are counted by one counter. A row the host cannot turn into a message
 * counts 0 there, exactly as it does in the span.
 */
export function rowTokensOf(
  session: Pick<TieredSpliceSession, 'deriveEventMessage'>,
  estimateMessage: ((msg: unknown) => number) | undefined,
  event: unknown,
): number {
  if (typeof estimateMessage === 'function' && typeof session.deriveEventMessage === 'function') {
    const pricedMessage = session.deriveEventMessage(event);
    if (pricedMessage === null || pricedMessage === undefined) return 0;
    return estimateMessage(withoutByteFacts(pricedMessage));
  }
  return charHeuristic(event);
}

/** Which counter gave a fold's chat its number. */
export type FoldedChatCountSource = 'host-meter' | 'chars-over-four';

/** The depth of the whole chat behind one fold, and the counter that gave it. */
export interface FoldedChatCount {
  readonly tokens: number;
  readonly source: FoldedChatCountSource;
}

/**
 * Count the whole chat behind a fold (ISSUE-1310): the fold's own text,
 * already priced by its quote, plus every row the cut keeps after it, each
 * by the same counter that priced the fold's span (`rowTokensOf`). It is
 * called while the fold is priced, so the card has its number at once and
 * waits for no host reading. The density is uncalibrated: the host's meter
 * over each row's message when the host gives one, else one token per four
 * characters of the row. Kept small and named apart so the card can switch
 * to a calibrated per-type count without rewriting the card.
 */
export function countFoldedChat(input: {
  readonly session: TieredSpliceSession;
  readonly estimateMessage: ((msg: unknown) => number) | undefined;
  readonly foldTokens: number;
  readonly keptSeqs: readonly number[];
}): FoldedChatCount {
  const { session, estimateMessage, foldTokens, keptSeqs } = input;
  const source: FoldedChatCountSource =
    typeof estimateMessage === 'function' && typeof session.deriveEventMessage === 'function'
      ? 'host-meter'
      : 'chars-over-four';
  let tokens = foldTokens;
  for (const seq of keptSeqs) {
    const event = session.eventAt?.(seq);
    if (event === undefined) continue;
    tokens += rowTokensOf(session, estimateMessage, event);
  }
  return { tokens, source };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * The message a shadowed event carries. The host's derivation is the same one
 * the token price uses; the data fallback covers a session without it. A
 * missing message is null, never JSON: byte facts must not count serialized
 * metadata as content text.
 */
function shadowedMessageOf(
  session: TieredSpliceSession,
  event: unknown,
): unknown {
  if (typeof session.deriveEventMessage === 'function') {
    const derived = session.deriveEventMessage(event);
    if (isRecord(derived)) {
      const looksLikeMessage = Array.isArray(derived['content'])
        || typeof derived['content'] === 'string'
        || typeof derived['text'] === 'string'
        || typeof derived['role'] === 'string';
      if (looksLikeMessage) return derived;
    } else if (derived !== null && derived !== undefined) {
      return derived;
    }
  }
  if (!isRecord(event)) return null;
  const data = isRecord(event['data']) ? event['data'] : null;
  if (data !== null) {
    if (
      Array.isArray(data['content'])
      || typeof data['content'] === 'string'
      || isRecord(data['source'])
    ) return data;
    if (isRecord(data['message'])) return data['message'];
    if (event['type'] === 'user/message') return data;
  }
  return isRecord(event['message']) ? event['message'] : null;
}

/**
 * The records a shadowed row may keep its provenance and byte facts on: the
 * derived message first, then the event's own data shape. A host derivation
 * may project a message and drop the row's extra fields, so reading only the
 * derived object would lose a prior cremator row's identity.
 */
function rowRecordsOf(event: unknown, message: unknown): readonly unknown[] {
  const records: unknown[] = [];
  if (isRecord(message)) records.push(message);
  if (isRecord(event)) {
    const data = isRecord(event['data']) ? event['data'] : null;
    if (data !== null) {
      records.push(data);
      if (isRecord(data['message'])) records.push(data['message']);
    }
    if (isRecord(event['message'])) records.push(event['message']);
  }
  return records;
}

/**
 * Exact text carried by one message's content blocks. Only explicit string
 * `text` fields count; JSON bodies and tool arguments are not text. A message
 * with none returns `hasText: false` so the price can flag the gap.
 */
function contentTextOf(message: unknown): {
  readonly text: string;
  readonly hasText: boolean;
} {
  if (!isRecord(message)) return { text: '', hasText: false };
  const content = message['content'];
  if (typeof content === 'string') return { text: content, hasText: true };
  let text = '';
  let hasText = false;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (isRecord(block) && typeof block['text'] === 'string') {
        text += block['text'];
        hasText = true;
      }
    }
  }
  if (hasText) return { text, hasText };
  // A bare text field is the same text, not serialized JSON (legacy fixtures
  // and simple message shapes use it).
  return typeof message['text'] === 'string'
    ? { text: message['text'], hasText: true }
    : { text: '', hasText: false };
}

/**
 * A message without this splice's byte facts, for token pricing only. The
 * facts are bookkeeping, not context text; pricing them would move a count the
 * splice already made before the field existed.
 */
function withoutByteFacts(message: unknown): unknown {
  if (!isRecord(message) || !('racoonsBytes' in message)) return message;
  const copy = { ...message };
  delete copy['racoonsBytes'];
  return copy;
}

/**
 * Price one splice without writing (ADR-0099). This is the whole dry decision:
 * the empty-replacement guard, the abort and surface-stability checks, and the
 * shadowed/replacement prices under one estimator. `spliceTieredSpan` calls it
 * first and appends only when it says `ok`; the hijack point calls it alone.
 */
export function quoteTieredSpan(input: TieredSpliceInput): TieredSpliceQuote {
  // 1. Empty text guard (fail-closed).
  if (input.replacementText.trim() === '') {
    return { ok: false, reason: 'empty-replacement' };
  }

  const { session, estimateMessage } = input;

  // 2. Abort and surface-stability checks.
  if (input.signal?.aborted) {
    return { ok: false, reason: 'aborted' };
  }
  if (!spanIntact(session.surface?.nodes ?? [], input.capturedSurface, input.endSeq)) {
    return { ok: false, reason: 'surface-changed' };
  }

  // 3. Price shadowed span and replacement message with the same estimator.
  const pricedReplacementMessage = {
    id: randomUUID(),
    role: 'user' as const,
    content: [{ type: 'text' as const, text: input.replacementText }],
    source:
      input.tier === 't2'
        ? { kind: 'cremator-folded' as const }
        : { kind: 'cremator-summary' as const, part: input.part ?? 1 },
  };

  const useHostEstimator =
    typeof estimateMessage === 'function' && typeof session.deriveEventMessage === 'function';

  let shadowedTokenCount = 0;
  let shadowedByteCount = 0;
  let supersededReplacementBytes = 0;
  let nonTextCount = 0;
  let legacySupersededCount = 0;
  for (const seq of input.shadowedSeqs) {
    const event = session.eventAt?.(seq);
    if (event === undefined) continue;
    shadowedTokenCount += rowTokensOf(session, estimateMessage, event);

    const byteMessage = shadowedMessageOf(session, event);
    const text = contentTextOf(byteMessage);
    shadowedByteCount += text.hasText ? byteLengthOf(text.text) : 0;
    if (!text.hasText) nonTextCount += 1;

    const records = rowRecordsOf(event, byteMessage);
    const priorReplacement = records.some((record) => {
      const source = isRecord(record) && isRecord(record['source']) ? record['source'] : null;
      const kind = source?.['kind'];
      return kind === 'cremator-folded' || kind === 'cremator-summary';
    });
    if (priorReplacement) {
      const stored = records
        .map(record => (isRecord(record) && isRecord(record['racoonsBytes'])
          ? record['racoonsBytes'] : null))
        .find(facts => facts !== null) ?? null;
      const storedReplacement = stored?.['replacementByteCount'];
      if (
        typeof storedReplacement === 'number'
        && Number.isFinite(storedReplacement)
        && storedReplacement >= 0
      ) {
        supersededReplacementBytes += storedReplacement;
      } else {
        supersededReplacementBytes += text.hasText ? byteLengthOf(text.text) : 0;
        legacySupersededCount += 1;
      }
    }
  }

  const replacementTokenCount = useHostEstimator
    ? estimateMessage!(pricedReplacementMessage)
    : charHeuristic(pricedReplacementMessage);

  const racoonsBytes: TieredSpliceByteFacts = {
    shadowedByteCount,
    replacementByteCount: byteLengthOf(input.replacementText),
    supersededReplacementBytes,
    byteUnit: 'utf8-content-text',
    action: input.tier === 't2' ? 'fold' : 'summary',
    removalCount: input.shadowedSeqs.length,
    ...(nonTextCount > 0 ? { nonTextCount } : {}),
    ...(legacySupersededCount > 0 ? { legacySupersededCount } : {}),
  };

  const replacementMessage = {
    ...pricedReplacementMessage,
    racoonsBytes,
  };

  if (!(replacementTokenCount < shadowedTokenCount)) {
    return {
      ok: false,
      reason: 'no-shrink',
      shadowedTokenCount,
      replacementTokenCount,
    };
  }

  return {
    ok: true,
    replacementMessage,
    shadowedTokenCount,
    replacementTokenCount,
    racoonsBytes,
  };
}

/**
 * Atomically splices a T2 folded-actions or T3 early-history summary replacement
 * over a contiguous surface span `[startSeq, endSeq]`.
 *
 * Appends two rows synchronously with no `await` between them:
 * 1. Log-only `compaction/prune` (omits `surfaceOp` and `sourceEventSeqs`).
 * 2. Surface-replacing `user/message` citing `[...shadowedSeqs, priceSeq]`.
 *
 * ISSUE-997 accepted cost: if row 1 lands and row 2 refuses, the lone price row
 * stays in the log. The refusal names its seq, and the bench readers exclude a
 * row its `t2-fold-skipped`/`t3-summary-skipped` line names; a reader with no
 * journal to read still counts it as one host prune. The surface is untouched,
 * so the tier-3 fallback remains correct.
 */
export async function spliceTieredSpan(input: TieredSpliceInput): Promise<TieredSpliceOutcome> {
  const quote = quoteTieredSpan(input);
  if (!quote.ok) return quote;

  const { session } = input;
  const {
    replacementMessage, shadowedTokenCount, replacementTokenCount, racoonsBytes,
  } = quote;
  let priceSeq = 0;
  let priceLanded = false;
  let replacementSeq: number;
  try {
    // Row 0 (`compaction/prune`, log-only): omit `options` so neither
    // `surfaceOp` nor `sourceEventSeqs` is passed (`dsh-session` throws on
    // `surfaceOp: null` or `sourceEventSeqs: []`).
    const priceResult = session.append!('compaction/prune', {
      shadowedRange: { start: input.startSeq, end: input.endSeq },
      shadowedSeqs: [...input.shadowedSeqs],
      shadowedTokenCount,
      racoonsBytes,
    });
    priceSeq = priceResult!.seq;
    priceLanded = true;

    // Row 1 (`user/message`, surface replacement).
    const replacementResult = session.append!('user/message', replacementMessage, {
      surfaceOp: { op: 'replace', startSeq: input.startSeq, endSeq: input.endSeq },
      sourceEventSeqs: [...input.shadowedSeqs, priceSeq],
    });
    replacementSeq = replacementResult!.seq;
  } catch (err) {
    return {
      ok: false,
      reason: 'append-failed',
      shadowedTokenCount,
      replacementTokenCount,
      // ISSUE-997: when the price row landed before the refusal, name it so
      // the journal (and a bench reader) can tell it from a host prune.
      ...(priceLanded ? { priceSeq } : {}),
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  const lastSeqBeforeBlock = priceSeq - 1;

  // 5. Flush after both rows have landed; flush errors do not fail the splice.
  if (input.flush !== undefined) {
    try {
      await input.flush(session);
    } catch {
      // Rows are already appended to the live session.
    }
  }

  return {
    ok: true,
    priceSeq,
    replacementSeq,
    lastSeqBeforeBlock,
    shadowedTokenCount,
    replacementTokenCount,
    racoonsBytes,
  };
}
