/**
 * The stored rebuild's pre-check: the block's rows plus the open turn and step
 * in, a named refusal out when a row breaks a rule of the host's log — before
 * anything is written. Pure — it appends nothing and imports no host package at
 * the top of the module (ISSUE-685). The commit that writes the rows loads the
 * readers here and refuses `precheck-unavailable` when they cannot be loaded.
 *
 * The rules live in the host only. This module holds no copy of them and has no
 * fallback: it hands the rows to the host's own reader functions —
 * `assertReleasedV4Relationships` and `assertV4RowAdmission` — and refuses with
 * the reader's own
 * message as the code. One check is the product's own, and it is not a copied
 * rule: a block row whose type is outside the host's own event-type vocabulary
 * refuses before any reader runs, because the loaded readers pass an unknown
 * type through and the next start would refuse the log whole. The rows are
 * rehearsed against a synthetic artifact that opens the plan's turn and step
 * the way the log has them, carries the surface the span sits behind (node 0
 * first, so the host's protected-head rule reads), closes that turn and step
 * after the rows — the host's `step/end` rule is what refuses a copied call
 * nothing answers — and leaves every unrehearsed seq an inert gap event the
 * host's vocabulary does not know. A row the host takes is passed on; a row it
 * refuses refuses the whole block (`rebuild-refused`). Two refusals are final:
 * `precheck-unavailable`, because the host's readers load from a tree the next
 * request resolves the same way, and a row type outside the host's vocabulary,
 * because that vocabulary is a fact of the installed tree (ISSUE-1066); either
 * spends the batch (ISSUE-858). Every other verdict of the firing stays
 * withheld in the kept batch, and the next request plans the batch again.
 *
 * Given the stored log (`stored`), the rehearsal runs on that log itself: its
 * events as the host's reader reads them, the rows at the seqs they land at,
 * the open turn and step closed after them. The reader then folds the surface
 * the way the reload does — a native compaction's replacement at its surface
 * place, not its seq's — and reads the price row's span against it, a rule
 * the synthetic fillers cannot show (ISSUE-747).
 */

import { createRequire } from 'node:module';
import type { RebuildRow } from './rebuild-events.js';

/**
 * The host's two exported reader functions, plus the host's own event-type
 * vocabulary they are called with. `rowAdmission` is `assertV4RowAdmission`,
 * `relationships` is `assertReleasedV4Relationships`, and the vocabulary is the
 * installed session package's `KNOWN_SESSION_EVENT_TYPES` — the set the host's
 * own restore passes these readers.
 */
export interface HostRebuildReaders {
  readonly knownEventTypes: ReadonlySet<string>;
  readonly rowAdmission: (row: unknown, knownEventTypes?: ReadonlySet<string>) => void;
  readonly relationships: (artifact: unknown, knownEventTypes: ReadonlySet<string>) => void;
}

/**
 * The three reads off the two loaded packages: null unless every member is
 * there and of the right shape. A dsh upgrade that renames one export does not
 * make `require` throw — the package loads with the member missing — and a
 * missing member must read as `precheck-unavailable`, never as a
 * `readers.x is not a function` throw at the first call.
 */
export function readersOf(format: unknown, session: unknown): HostRebuildReaders | null {
  const rowAdmission = (format as { assertV4RowAdmission?: unknown } | undefined)?.assertV4RowAdmission;
  const relationships = (format as { assertReleasedV4Relationships?: unknown } | undefined)
    ?.assertReleasedV4Relationships;
  const knownEventTypes = (session as { KNOWN_SESSION_EVENT_TYPES?: unknown } | undefined)
    ?.KNOWN_SESSION_EVENT_TYPES;
  if (typeof rowAdmission !== 'function' || typeof relationships !== 'function' ||
    !(knownEventTypes instanceof Set)) {
    return null;
  }
  return {
    knownEventTypes: knownEventTypes as ReadonlySet<string>,
    rowAdmission: rowAdmission as HostRebuildReaders['rowAdmission'],
    relationships: relationships as HostRebuildReaders['relationships'],
  };
}

/**
 * Load the host's readers the way production does: `createRequire` from the
 * running entry (`process.argv[1]`), then the two packages resolved by name —
 * that works from inside the dsh tree, where they sit in the harness's own
   * `node_modules`. `base` names a file or package.json to resolve from; tests
   * and ISSUE-697 pass the installed tree's own path. Returns null when either
   * name does not resolve — dsh documents no such import for outside plugins —
   * or when a resolved package lacks one of the three exports, and the caller
   * refuses `precheck-unavailable`.
 */
export function loadHostRebuildReaders(base: string = process.argv[1] ?? ''): HostRebuildReaders | null {
  try {
    const require = createRequire(base);
    return readersOf(
      require('@deepseek-ai/dsh-session-format-v3-to-v4'),
      require('@deepseek-ai/dsh-session'),
    );
  } catch {
    return null;
  }
}

/** One `request/header` event a developer copy cites, by its log seq. */
export interface RebuildHeaderEvent {
  readonly data: unknown;
}

/** One stored log event, as the host's reader reads it: the envelope fields it touches. */
export interface RebuildStoredEvent {
  readonly type: string;
  readonly seq: number;
  readonly data?: unknown;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: readonly number[];
}

/** The stored log the block lands on: the host's session, narrowed to the rehearsal's read. */
export interface RebuildStoredLog {
  /** One stored event by seq; a hole reads as an inert gap. */
  readonly eventAt: (seq: number) => RebuildStoredEvent | undefined;
  /** The log's length at entry: the seq the block's first row lands at. */
  readonly length: number;
  /** The session's id: the rehearsal artifact's own header id. */
  readonly sessionId: string;
  /** The fork-inherited prefix length; 0 for an unseeded session. */
  readonly inheritedEventCount: number;
}

/** The pre-check's whole input: the block's rows, the open step and the surface it lands behind. */
export interface RebuildPrecheckInput {
  /** The rows the block will append, in order. */
  readonly rows: readonly RebuildRow[];
  /** The turn and step open at the commit — the listener's own payload. */
  readonly turn: number;
  readonly step: number;
  /**
   * The surface seqs before the span, in order, node 0 first. Node 0 sits at
   * seq 2 or later in any log the loop writes (the turn and step open first);
   * the rehearsal needs those two slots for its own skeleton.
   */
  readonly leadingSurfaceSeqs: readonly number[];
  /** The `request/header` events the rows' `headerSeq` fields cite, by log seq. */
  readonly headerEvents?: ReadonlyMap<number, RebuildHeaderEvent>;
  /** The host's readers. When they are not given, every plan is refused. */
  readonly readers?: HostRebuildReaders;
  /** The stored log itself. Given, the rehearsal runs on it; absent, on the synthetic log. */
  readonly stored?: RebuildStoredLog;
  /**
   * The rows of `rows` that already sit in `stored`, by row index: their
   * stored seqs. Those rows are not landed again, and a row of ours that cites
   * one takes the seq it already has (the repair's half-landed block).
   */
  readonly landedSeqs?: readonly number[];
  /**
   * The rows the repair will not append (a call the host already closed): they
   * land nothing, so neither reader sees them.
   */
  readonly skippedRows?: readonly number[];
}

/** The pre-check's outcome: the host took every row, or the code that refuses the block. */
export type RebuildPrecheckOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string };

/** The code a block carries when the host's readers cannot be loaded at all. */
export const PRECHECK_UNAVAILABLE = 'precheck-unavailable';

/**
 * The code a block row carries when its type is outside the host's own
 * event-type vocabulary. The code names the row type so the refusal line stays
 * readable (ISSUE-1066); the class reads it through `isFinalPrecheckRefusal`,
 * never a hand match in the listener.
 */
export function unknownEventTypeCode(type: string): string {
  return `event type ${type} is not in the host's known event types`;
}

/** The shape `unknownEventTypeCode` writes: readable, and classified by `isFinalPrecheckRefusal`. */
const UNKNOWN_EVENT_TYPE_REFUSAL = /^event type .+ is not in the host's known event types$/;

/**
 * The pre-check refusals no later append can clear (ISSUE-858, ISSUE-1066): the
 * host's readers load from the same tree on every request, so a tree that
 * cannot resolve them now cannot on the next; and the host's vocabulary is a
 * fact of the installed tree, so a row type outside it now is outside it on the
 * next request too. The listener reads this class, not the code by hand, and
 * spends the batch with one `rebuild-withheld` line per verdict under the
 * refusal's code (the shape of `FINAL_REFUSALS` in `src/rebuild-plan.ts`;
 * ADR-0085 decision 8). Every other pre-check refusal comes from the plan and
 * the stored log, which a later append can change; it keeps the batch for the
 * next request.
 */
export const FINAL_PRECHECK_REFUSALS: ReadonlySet<string> = new Set<string>([
  PRECHECK_UNAVAILABLE,
]);

/**
 * Whether a pre-check code is in the final class. The unknown-event-type code
 * embeds the offending row type, so it cannot sit in the exact-code set; the
 * predicate carries its family, and it is the one entry point a caller reads
 * (ISSUE-1066).
 */
export function isFinalPrecheckRefusal(code: string): boolean {
  return FINAL_PRECHECK_REFUSALS.has(code) || UNKNOWN_EVENT_TYPE_REFUSAL.test(code);
}

/** A log event as the host's readers read it: the envelope fields they touch. A stored event is one as it stands. */
interface RehearsalEvent {
  readonly type: string;
  readonly seq: number;
  readonly data?: unknown;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: unknown;
  readonly ignorable?: boolean;
}

/**
 * Check the block against the host's own rules. A row whose type is outside
 * the host's own event-type vocabulary refuses first: neither loaded reader
 * refuses an unknown type, and the next start would refuse the log whole.
 * Then row admission — the host's per-row stage — then the
 * whole rehearsal artifact through the lifecycle reader. Any refusal or throw,
 * including a rehearsal caller bug, comes back as the named code; every
 * refusal keeps the batch, the verdicts withheld in it one `rebuild-refused`
 * line later, except the final class `isFinalPrecheckRefusal` reads (ISSUE-858,
 * ISSUE-1066), whose batch the listener spends.
 */
export function precheckRebuild(input: RebuildPrecheckInput): RebuildPrecheckOutcome {
  const readers = input.readers;
  if (readers === undefined) {
    return { ok: false, code: PRECHECK_UNAVAILABLE };
  }
  for (const row of input.rows) {
    if (!readers.knownEventTypes.has(row.type)) {
      return { ok: false, code: unknownEventTypeCode(row.type) };
    }
  }
  try {
    const { events, rowSeqs } = input.stored === undefined
      ? rehearse(input) : rehearseStored(input.stored, input);
    for (const [index, seq] of rowSeqs.entries()) {
      const row = events[seq];
      if (row === undefined) throw new Error(`cremator: rehearsal lost row ${String(index)}`);
      readers.rowAdmission(row, readers.knownEventTypes);
    }
    readers.relationships({
      header: { id: input.stored?.sessionId ?? 'cremator-rebuild-rehearsal' },
      inheritedEventCount: input.stored?.inheritedEventCount ?? 0,
      events,
    }, readers.knownEventTypes);
  } catch (error) {
    return { ok: false, code: error instanceof Error ? error.message : String(error) };
  }
  return { ok: true };
}

/**
 * The rehearsal on the stored log itself: every stored event as the host's
 * reader reads it, a hole an inert gap. The rows land right after the log, at
 * the seqs they would land at.
 */
function rehearseStored(stored: RebuildStoredLog, input: RebuildPrecheckInput): {
  events: RehearsalEvent[];
  rowSeqs: readonly number[];
} {
  const events: RehearsalEvent[] = [];
  for (let seq = 0; seq < stored.length; seq += 1) {
    events.push(stored.eventAt(seq) ?? gapEvent(seq));
  }
  return landRows(events, input);
}

/**
 * The synthetic rehearsal artifact: every seq from 0 to the landing, dense,
 * with the rows at the seqs they would land at and the open turn and step
 * closed after them. Also returns the row events' seqs, so the admission
 * stage walks the rows in order. A row cites only past seqs, so the rows land
 * after everything cited, behind the skeleton events that close the earlier
 * turns of the rehearsal's own log shape.
 */
function rehearse(input: RebuildPrecheckInput): {
  events: RehearsalEvent[];
  rowSeqs: readonly number[];
} {
  const leading = input.leadingSurfaceSeqs;
  const node0 = leading[0];
  // A real surface never starts before seq 2 (the log opens with the turn and
  // step); earlier is a caller bug, not transcript data.
  if (node0 === undefined || node0 < 2) {
    throw new Error('cremator: the surface must start at seq 2 or later');
  }
  const shadowed = shadowedSeqsOf(input.rows);
  const citedMax = Math.max(
    ...shadowed,
    ...leading,
    ...(input.headerEvents?.keys() ?? []),
  );

  const bySeq = new Map<number, RehearsalEvent>();
  const place = (seq: number, event: RehearsalEvent): void => {
    if (bySeq.has(seq)) throw new Error(`cremator: rehearsal collision at seq ${String(seq)}`);
    bySeq.set(seq, event);
  };

  // The skeleton opens turn 1 step 1 for node 0 and the surface fillers, then
  // closes forward to the open turn and step the rows carry.
  place(0, { type: 'turn/start', seq: 0, data: { turn: 1 } });
  place(1, { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } });
  const fillers = leading.length + shadowed.length;
  const closers = closersFor(input.turn, input.step);
  closers.forEach((event, index) => {
    place(citedMax + 1 + index, { ...event, seq: citedMax + 1 + index });
  });

  // Node 0 is a system message: the host's reader makes the first surface
  // system node the protected head, so a range that names it refuses by name.
  place(node0, { type: 'system/message', seq: node0, data: {
    turn: 1, step: 1,
    message: { id: 'rehearsal-head', role: 'system',
      content: [{ type: 'text', text: 'rehearsal system prompt' }],
      source: { kind: 'system-prompt' } },
  }, surfaceOp: 'append' });
  // Every other surface seq before and inside the span is a filler user
  // message: the reader folds only seqs, and the span's own pairing is the
  // copies' business, not the originals'. A span the plan
  // wrongly reaches back over the leading surface finds those seqs placed
  // already — the node 0 system and its followers stand as they are.
  let filler = 0;
  for (const seq of [...leading.slice(1), ...shadowed]) {
    if (bySeq.has(seq)) continue;
    filler += 1;
    place(seq, { type: 'user/message', seq, data: {
      id: `rehearsal-fill-${String(filler)}`, role: 'user',
      content: [{ type: 'text', text: 'rehearsal surface filler' }],
      source: { kind: 'user' },
    }, surfaceOp: 'append' });
  }
  for (const [seq, header] of input.headerEvents ?? []) {
    place(seq, { type: 'request/header', seq, data: header.data });
  }

  // The rows land after everything cited and after the skeleton's closers.
  const landing = citedMax + 1 + closers.length;

  // Dense to the landing; every unrehearsed seq is a gap the host's
  // vocabulary does not know, so both readers pass it untouched.
  const events: RehearsalEvent[] = [];
  for (let seq = 0; seq < landing; seq += 1) {
    events.push(bySeq.get(seq) ?? gapEvent(seq));
  }
  return landRows(events, input);
}

/** An unrehearsed seq: a type the host's vocabulary does not know, which both readers pass untouched. */
function gapEvent(seq: number): RehearsalEvent {
  return { type: 'cremator/rehearsal-gap', seq, data: {} };
}

/**
 * The rows on the end of the rehearsal's log, at the seqs they land at. A
 * row's `ownSources` name block rows by index, and the writer resolves them
 * to the landed seqs it appends to the row's named sources, so the rehearsal
 * maps each cited row to its rehearsal seq. A row `landedSeqs` names already
 * sits in the stored log at its stored seq and lands nothing, and a row
 * `skippedRows` names never lands at all. The open turn and step close after
 * the rows: the host's `step/end` rule is what refuses a copied call nothing
 * answers, and a turn left open never runs it.
 */
function landRows(events: RehearsalEvent[], input: RebuildPrecheckInput): {
  events: RehearsalEvent[];
  rowSeqs: readonly number[];
} {
  const landing = events.length;
  const landed = input.landedSeqs ?? [];
  const skipped = new Set(input.skippedRows ?? []);
  const tail = new Map<number, number>();
  let next = landing;
  for (const index of input.rows.keys()) {
    if (index < landed.length || skipped.has(index)) continue;
    tail.set(index, next);
    next += 1;
  }
  const seqOf = (rowId: number): number => {
    const seq = landed[rowId] ?? tail.get(rowId);
    if (seq === undefined) {
      throw new Error(`cremator: the rehearsal cites row ${String(rowId)} that lands nothing`);
    }
    return seq;
  };
  const rowSeqs: number[] = [];
  for (const [index, row] of input.rows.entries()) {
    if (skipped.has(index)) continue;
    const seq = seqOf(index);
    rowSeqs.push(seq);
    if (index < landed.length) continue;
    events.push(rowEvent(row, seq, seqOf));
  }
  const afterRows = next;
  events.push({ type: 'step/end', seq: afterRows,
    data: { turn: input.turn, step: input.step } });
  events.push({ type: 'turn/end', seq: afterRows + 1,
    data: { turn: input.turn } });
  return { events, rowSeqs };
}

/** The skeleton events that close turn 1 and open the plan's turn and step. */
function closersFor(turn: number, step: number): readonly RehearsalEvent[] {
  const closers: RehearsalEvent[] = [];
  if (turn === 1) {
    for (let s = 1; s < step; s += 1) {
      closers.push({ type: 'step/end', seq: -1, data: { turn: 1, step: s } });
      closers.push({ type: 'step/start', seq: -1, data: { turn: 1, step: s + 1 } });
    }
    return closers;
  }
  closers.push({ type: 'step/end', seq: -1, data: { turn: 1, step: 1 } });
  closers.push({ type: 'turn/end', seq: -1, data: { turn: 1 } });
  for (let t = 2; t <= turn; t += 1) {
    closers.push({ type: 'turn/start', seq: -1, data: { turn: t } });
    const last = t === turn ? step : 1;
    for (let s = 1; s <= last; s += 1) {
      closers.push({ type: 'step/start', seq: -1, data: { turn: t, step: s } });
      if (s < last || t < turn) {
        closers.push({ type: 'step/end', seq: -1, data: { turn: t, step: s } });
      }
    }
    if (t < turn) closers.push({ type: 'turn/end', seq: -1, data: { turn: t } });
  }
  return closers;
}

/** The shadowed seqs the block's price row names; every row cites inside them. */
function shadowedSeqsOf(rows: readonly RebuildRow[]): readonly number[] {
  // Wherever the price row sits — a row out of order is transcript data the
  // host's own reader refuses, not a caller bug to preempt here.
  const price = rows.find(row => row.kind === 'price');
  if (price === undefined) {
    throw new Error('cremator: the block holds no price row');
  }
  return price.data.shadowedSeqs;
}

/**
 * One row as the host's readers read it: the envelope fields they touch. The
 * row's `ownSources` block-row indexes become rehearsal seqs — the stored seq
 * a landed row already has, or the landing plus the row's place among the
 * rows that land — appended after the row's named sources, the way the
 * writer's append intent carries them.
 */
function rowEvent(row: RebuildRow, seq: number, seqOf: (rowId: number) => number): RehearsalEvent {
  const surfaceOp = row.surfaceOp === null ? undefined
    : row.surfaceOp === 'append' ? 'append' : row.surfaceOp;
  const ownSeqs = row.ownSources.map(seqOf);
  const sourceEventSeqs = row.sourceEventSeqs.length + ownSeqs.length === 0
    ? undefined
    : [...row.sourceEventSeqs, ...ownSeqs];
  return { type: row.type, seq, data: row.data, surfaceOp, sourceEventSeqs };
}
