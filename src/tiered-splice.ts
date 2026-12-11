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
      /** The host compaction id the T2 boundary was written under. */
      readonly compactionId?: string;
      readonly startSeq?: number;
      readonly summarySeq?: number;
      readonly endSeq?: number;
      /** Set when the replacement landed but the closing end could not. */
      readonly closeError?: string;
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
      /** The start/summary seqs when the block opened and then refused. */
      readonly startSeq?: number;
      readonly summarySeq?: number;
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
          | { readonly kind: 'compact-checkpoint'; readonly compactionId: string;
              readonly plugin: 'cremator'; readonly form: 'fold' }
          | { readonly kind: 'cremator-summary'; readonly part: number };
        readonly racoonsBytes: TieredSpliceByteFacts;
      };
      readonly shadowedTokenCount: number;
      readonly replacementTokenCount: number;
      readonly racoonsBytes: TieredSpliceByteFacts;
      /** Set for a T2 fold: the compaction transaction it will write. */
      readonly compactionId?: string;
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
  // A T2 fold takes the host's place: its replacement is a compaction
  // checkpoint, so the summary the host reads and this message carry one
  // transaction id. The id is minted here, before anything is priced, and the
  // write below reuses it, so the dry quote and the written row agree.
  const compactionId = input.tier === 't2' ? randomUUID() : undefined;
  const pricedReplacementMessage = {
    id: randomUUID(),
    role: 'user' as const,
    content: [{ type: 'text' as const, text: input.replacementText }],
    source:
      input.tier === 't2' && compactionId !== undefined
        ? { kind: 'compact-checkpoint' as const, compactionId,
            plugin: 'cremator' as const, form: 'fold' as const }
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
      return kind === 'cremator-folded' || kind === 'cremator-summary'
        || (kind === 'compact-checkpoint' && source?.['plugin'] === 'cremator'
          && source?.['form'] === 'fold');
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
    ...(compactionId === undefined ? {} : { compactionId }),
  };
}

/**
 * Compaction ids CREMATOR's own T2 fold is writing right now. The mount's
 * `session/event` listener must not read the fold's start/end as the host's
 * native compaction: the fold rebuilds on the host's behalf, and re-arming on
 * it would take a baseline twice.
 */
const ownCompactionIds = new Set<string>();

/** True while `event` belongs to the bracket `spliceFold` is appending. */
export function isOwnCompactionEvent(event: unknown): boolean {
  if (!isRecord(event)) return false;
  const data = isRecord(event['data']) ? event['data'] : null;
  const id = data?.['compactionId'];
  return typeof id === 'string' && ownCompactionIds.has(id);
}

/**
 * Atomically splices a T2 folded history or T3 early-history summary replacement
 * over a contiguous surface span `[startSeq, endSeq]`.
 *
 * T2 takes the host's compaction boundary (ISSUE-1435): `compaction/start` →
 * `compaction/summary` → the replacement `user/message` → `compaction/end`, all
 * synchronous and all under one compaction id. The summary's content blocks are
 * the replacement's own blocks: the history the fold keeps, not an abstract. A
 * write that lands a start and then refuses closes with an `error` end when it
 * can, so the log names the partial block instead of leaving it silent.
 *
 * T3 keeps the price-row shape: a log-only `compaction/prune` and the
 * `cremator-summary` replacement. Its model-written summary is its own record.
 *
 * ISSUE-997 accepted cost, T3 only: if the prune row lands and the replacement
 * refuses, the lone price row stays in the log. The refusal names its seq, and
 * the bench readers exclude a row its `t3-summary-skipped` line names.
 */
export async function spliceTieredSpan(input: TieredSpliceInput): Promise<TieredSpliceOutcome> {
  const quote = quoteTieredSpan(input);
  if (!quote.ok) return quote;
  return input.tier === 't2' ? spliceFold(input, quote) : spliceSummary(input, quote);
}

/** The visible, log-only notice that names what the T2 summary is. */
const FOLD_CARD_NAME = 'CREMATOR fold';

function foldNoticeText(items: number): string {
  return `Folded ${String(items)} earlier history items. Its compaction summary is `
    + 'the reconstructed history, not a model-written abstract.';
}

/**
 * Open and settle the fold's card. Both rows are log-only, so the notice never
 * enters the model surface. A card that cannot be written does not fail the
 * fold: the fold is the durable fact, the notice only says what it is.
 */
function appendFoldNotice(
  session: TieredSpliceSession,
  items: number,
  compactionId: string,
): void {
  const commandId = `cremator-fold-${compactionId}`;
  try {
    // `source.kind === 'user'` is the host's only command-run source shape.
    session.append!('command/run', { commandId, name: FOLD_CARD_NAME,
      source: { kind: 'user' } });
  } catch {
    return;
  }
  try {
    session.append!('command/done', { commandId, kind: 'success',
      text: foldNoticeText(items) });
  } catch {
    // The open card stays; the fold itself landed.
  }
}

async function flushQuietly(input: TieredSpliceInput): Promise<void> {
  if (input.flush === undefined) return;
  try {
    await input.flush(input.session);
  } catch {
    // Rows are already appended to the live session.
  }
}

async function spliceFold(
  input: TieredSpliceInput,
  quote: Extract<TieredSpliceQuote, { readonly ok: true }>,
): Promise<TieredSpliceOutcome> {
  const { session } = input;
  const {
    replacementMessage, shadowedTokenCount, replacementTokenCount, racoonsBytes, compactionId,
  } = quote;
  if (compactionId === undefined) {
    return { ok: false, reason: 'append-failed', detail: 'the fold has no compaction id' };
  }

  let startSeq = 0;
  let summarySeq = 0;
  let endSeq = 0;
  let closing = false;
  let replacementSeq = 0;
  ownCompactionIds.add(compactionId);
  try {
    // Row 0: the host's compaction opens. No `options`: markers are log-only.
    const start = session.append!('compaction/start', {
      compactionId, turn: input.turn,
    });
    startSeq = start!.seq;

    // Row 1: the summary. Its content is the replacement's own content, block
    // for block; the host format sets no length limit on it. `provider` and
    // `model` name CREMATOR and say no model wrote it.
    const summary = session.append!('compaction/summary', {
      compactionId,
      summary: replacementMessage.content.map(block => ({ type: block.type, text: block.text })),
      shadowedRange: { start: input.startSeq, end: input.endSeq },
      shadowedSeqs: [...input.shadowedSeqs],
      shadowedTokenCount,
      provider: 'cremator',
      model: 'none',
    });
    summarySeq = summary!.seq;

    // Row 2: the replacement, a host-readable compaction checkpoint. The
    // marker fields are CREMATOR's own and survive format validation.
    const replacement = session.append!('user/message', replacementMessage, {
      surfaceOp: { op: 'replace', startSeq: input.startSeq, endSeq: input.endSeq },
      sourceEventSeqs: [startSeq, summarySeq, ...input.shadowedSeqs],
    });
    replacementSeq = replacement!.seq;

    // Row 3: the boundary closes. One attempt, as the host's own region makes:
    // a close that throws is reported, never retried into a second end.
    closing = true;
    const end = session.append!('compaction/end', { compactionId, turn: input.turn });
    endSeq = end!.seq;
    closing = false;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (closing) {
      // The end attempt itself failed. The start, summary and replacement all
      // landed, so the surface is folded; report the open boundary and never
      // fall back to a tier-3 summary over a surface this fold already changed.
      ownCompactionIds.delete(compactionId);
      return {
        ok: true,
        priceSeq: summarySeq,
        replacementSeq,
        lastSeqBeforeBlock: startSeq - 1,
        shadowedTokenCount,
        replacementTokenCount,
        racoonsBytes,
        compactionId,
        startSeq,
        summarySeq,
        closeError: detail,
      };
    }

    // The summary's span must still be current when the error end lands; when
    // the replacement never landed the surface is untouched and it is.
    if (!closing && startSeq !== 0) {
      try {
        session.append!('compaction/end', {
          compactionId, turn: input.turn, error: detail,
        });
      } catch {
        // The unmatched start is the host's own failed-close state.
      }
    }
    ownCompactionIds.delete(compactionId);
    return {
      ok: false,
      reason: 'append-failed',
      shadowedTokenCount,
      replacementTokenCount,
      ...(startSeq === 0 ? {} : { startSeq }),
      ...(summarySeq === 0 ? {} : { summarySeq, priceSeq: summarySeq }),
      detail,
    };
  }

  ownCompactionIds.delete(compactionId);
  appendFoldNotice(session, input.shadowedSeqs.length, compactionId);
  await flushQuietly(input);

  return {
    ok: true,
    // The summary row is the fold's metering row; `priceSeq` keeps the old
    // readers' name for the row a splice writes before the replacement.
    priceSeq: summarySeq,
    replacementSeq,
    lastSeqBeforeBlock: startSeq - 1,
    shadowedTokenCount,
    replacementTokenCount,
    racoonsBytes,
    compactionId,
    startSeq,
    summarySeq,
    ...(endSeq === 0
      ? { closeError: 'the compaction/end append refused; the start stays open' }
      : { endSeq }),
  };
}

async function spliceSummary(
  input: TieredSpliceInput,
  quote: Extract<TieredSpliceQuote, { readonly ok: true }>,
): Promise<TieredSpliceOutcome> {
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

  await flushQuietly(input);

  return {
    ok: true,
    priceSeq,
    replacementSeq,
    lastSeqBeforeBlock: priceSeq - 1,
    shadowedTokenCount,
    replacementTokenCount,
    racoonsBytes,
  };
}
