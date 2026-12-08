/**
 * The composer dock's counter: the net bytes CREMATOR freed in one session.
 *
 * Ground truth is the ledger. A term is counted only when an `applied` event
 * names an intent whose `prepared` event recorded the engine's byte facts; a
 * prepared-but-abandoned intent freed nothing. The gross removed and generated
 * sums stay readable for audit, while the net subtracts what CREMATOR wrote
 * back. A missing component makes the net unknown, never gross (ADR-0107).
 * A stored rebuild row that records generated 0 is the unhealable legacy shape
 * (the receipt's bytes were written as 0 before the writer recorded them), so
 * its 0 is read as unknown, not as a known zero. Reading is display-only: no
 * event is written and no state is kept.
 */
import type { LedgerEvent, SessionId } from '@cremator/core';

/** The slice of a ledger the counter reads; narrow so a test can fake it. */
export interface CrematedLedgerSource {
  events(sessionId: SessionId): AsyncIterable<{ readonly event: LedgerEvent }>;
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

function roundOne(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * A short human byte size. Binary units (1024), because `removedBytes` counts
 * bytes and the rest of the product already speaks in those. Negative or
 * non-finite input is a display failure, never a throw.
 */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  let unit = 0;
  let scaled = bytes;
  while (scaled >= 1024 && unit < UNITS.length - 1) {
    scaled /= 1024;
    unit += 1;
  }
  let text = roundOne(scaled);
  // 1048570 bytes is 1024.0 KB, not a readable size; promote the unit instead.
  if (Number(text) >= 1024 && unit < UNITS.length - 1) {
    unit += 1;
    text = roundOne(bytes / 1024 ** unit);
  }
  return `${text} ${UNITS[unit] ?? 'B'}`;
}

/**
 * The dock's net figure, which may be a known deficit (ADR-0107 decision 4).
 * A finite negative value is a valid signed result and renders as a signed
 * byte count (`-193 B`); it is not clamped to 0 and not relabelled unknown.
 * Non-finite input stays a display failure, and the unsigned `formatByteSize`
 * keeps its own semantics for the gross surfaces that never take a negative.
 */
export function formatNetByteSize(bytes: number): string {
  if (!Number.isFinite(bytes)) return '-';
  if (bytes < 0) return `-${formatByteSize(-bytes)}`;
  return formatByteSize(bytes);
}

/**
 * `engine.removedBytes` is written onto the prepared row by the journal writer
 * but is not in the public `LedgerEvent` union. Read it defensively: an absent
 * or malformed value means "unknown", never "zero bytes were removed".
 */
export function preparedRemovedBytes(event: LedgerEvent): number | null {
  const value: unknown = preparedEngine(event)?.removedBytes;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

/**
 * `engine.generatedBytes` is written onto the prepared row by the journal writer
 * alongside `removedBytes` but is not in the public `LedgerEvent` union. Read it
 * defensively: an absent or malformed value means "unknown", never "zero bytes
 * were generated". This is the field alone; the applied sum applies the stored
 * rebuild's legacy-0 rule on top of it (`generatedTermOf`).
 */
export function preparedGeneratedBytes(event: LedgerEvent): number | null {
  const value: unknown = preparedEngine(event)?.generatedBytes;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

/** A prepared row's `engine` block, or null for any other row or a malformed block. */
function preparedEngine(event: LedgerEvent): Record<string, unknown> | null {
  if (event.kind !== 'prepared') return null;
  const engine: unknown = (event as unknown as { engine?: unknown }).engine;
  return typeof engine === 'object' && engine !== null
    ? engine as Record<string, unknown>
    : null;
}

/**
 * The event id a stored rebuild's intent is spelled under
 * (`blockIntentIdentityOf`, src/rebuild-state.ts): `dsh:<session>:rebuild:<seq>`.
 * The rebuild lane mints no other event id, so the pattern names its rows alone.
 */
const STORED_REBUILD_EVENT_ID = /^dsh:.+:rebuild:\d+$/u;

/**
 * Whether one prepared row is a stored rebuild's own engine row: the block's
 * `dsh:<session>:rebuild:<seq>` event id and no sealed episode
 * (`enginePreparedOf`, src/rebuild-state.ts). Before the writer recorded
 * the receipt's exact bytes, that row carried `generatedBytes: 0` even when it
 * wrote a receipt; the on-disk row cannot be healed, so a 0 there is the legacy
 * shape and not a known zero (ADR-0107 decision 2).
 */
function isStoredRebuildPrepared(event: LedgerEvent): boolean {
  const engine = preparedEngine(event);
  if (engine === null) return false;
  const intent: unknown = engine.intent;
  if (typeof intent !== 'object' || intent === null) return false;
  const eventId: unknown = (intent as { eventId?: unknown }).eventId;
  if (typeof eventId !== 'string' || !STORED_REBUILD_EVENT_ID.test(eventId)) return false;
  const sealed: unknown = engine.sealedEpisodeIds;
  return Array.isArray(sealed) && sealed.length === 0;
}

/**
 * The generated term one prepared row contributes to the applied sum. A stored
 * rebuild row that records 0 is read as unknown: its legacy 0 and a rebuild
 * that wrote no receipt line are the same row shape, so the zero is ambiguous
 * and a partial total is exact where a guessed zero would be a lie. Every other
 * readable figure stays exact, zeros included.
 */
function generatedTermOf(event: LedgerEvent): number | null {
  const generated = preparedGeneratedBytes(event);
  if (generated === 0 && isStoredRebuildPrepared(event)) return null;
  return generated;
}

/**
 * The three T1 terms one ledger read proves: the gross bytes the applied
 * intents removed, the bytes they generated, and the net difference. The gross
 * removed sum is a number for audit (a missing removed figure contributes
 * nothing, as it always did); `generatedBytes` and `netBytes` are null when any
 * applied intent lacks a readable figure, because absent is not zero
 * (ADR-0107 decision 2). A stored rebuild's legacy 0 is one such missing figure.
 */
export interface AppliedByteCounts {
  readonly removedBytes: number;
  readonly generatedBytes: number | null;
  readonly netBytes: number | null;
}

/** Sum the three T1 terms over the applied intents, in ledger order. */
export function sumAppliedByteCounts(
  entries: Iterable<{ readonly event: LedgerEvent }>,
): AppliedByteCounts {
  const events = [...entries].map(entry => entry.event);
  const removed = new Map<string, number>();
  const generated = new Map<string, number>();
  for (const event of events) {
    if (event.kind !== 'prepared') continue;
    const removedBytes = preparedRemovedBytes(event);
    if (removedBytes !== null && !removed.has(event.intentId)) {
      removed.set(event.intentId, removedBytes);
    }
    const generatedBytes = generatedTermOf(event);
    if (generatedBytes !== null && !generated.has(event.intentId)) {
      generated.set(event.intentId, generatedBytes);
    }
  }
  let removedBytes = 0;
  let generatedBytes: number | null = 0;
  let netBytes: number | null = 0;
  for (const event of events) {
    if (event.kind !== 'applied') continue;
    const removedTerm = removed.get(event.receipt.intentId);
    const generatedTerm = generated.get(event.receipt.intentId);
    removedBytes += removedTerm ?? 0;
    if (generatedTerm === undefined) generatedBytes = null;
    else if (generatedBytes !== null) generatedBytes += generatedTerm;
    if (removedTerm === undefined || generatedTerm === undefined) netBytes = null;
    else if (netBytes !== null) netBytes += removedTerm - generatedTerm;
  }
  return { removedBytes, generatedBytes, netBytes };
}

/** Sum the bytes of applied removals, in ledger order. */
export function sumAppliedRemovedBytes(entries: Iterable<{ readonly event: LedgerEvent }>): number {
  return sumAppliedByteCounts(entries).removedBytes;
}

/**
 * Sum the bytes generated by applied intents, in ledger order. A landed intent
 * without a readable generated figure answers null, never zero (ADR-0107).
 */
export function sumAppliedGeneratedBytes(
  entries: Iterable<{ readonly event: LedgerEvent }>,
): number | null {
  return sumAppliedByteCounts(entries).generatedBytes;
}

/** Read one session's ledger and sum its three T1 terms. */
export async function readAppliedByteCounts(
  source: CrematedLedgerSource,
  sessionId: SessionId,
): Promise<AppliedByteCounts> {
  const entries: { readonly event: LedgerEvent }[] = [];
  for await (const entry of source.events(sessionId)) entries.push({ event: entry.event });
  return sumAppliedByteCounts(entries);
}

/** Read one session's ledger and sum its applied removals. */
export async function readAppliedRemovedBytes(
  source: CrematedLedgerSource,
  sessionId: SessionId,
): Promise<number> {
  return (await readAppliedByteCounts(source, sessionId)).removedBytes;
}

/** Read one session's ledger and sum its applied generated bytes. */
export async function readAppliedGeneratedBytes(
  source: CrematedLedgerSource,
  sessionId: SessionId,
): Promise<number | null> {
  return (await readAppliedByteCounts(source, sessionId)).generatedBytes;
}
