/**
 * The bulk prune's table loop: the ONE table send engine left (ADR-0028).
 *
 * ADR-0028 removed the judge pass, so this file has a single caller — the
 * record-only prune pass in `./prune.ts` — and its journal lines are the
 * literal `prune-*` spellings. Everything the loop does is unchanged from
 * ADR-0009's contract; only the second caller and its `stage`/`gate` arms are
 * gone.
 *
 * This file owns the SENDING, not the scheduling. Core's `planCarryOver` settles
 * one table: which rows are final and which a halt defers. Here a pass grows its
 * fork through ONE table: append the ask, send the fork's whole wire state
 * (`askWire`), append the reply as the next `assistant` turn, and read that reply
 * in the table grammar's own shape: `3option` is one index-keyed object
 * (`parsePruneAnswer`), `nokeepall` is one JSON object per row per line
 * (`readJsonl20NoKeepallAnswer`).
 * There is no second table and no catch-up flag: a refused row is final at the
 * table that asked it, and the pass's ONE retry is the informed correction turn
 * in `./prune-retry.ts` (ADR-0022 §6; ISSUE-1224, owner ruling 2026-12-07:
 * "allows one retry only"). A table has no row cap (the twelve-unit cap of
 * ADR-0009 §Amendment 2026-10-24 was removed by the 2026-11-16 owner ruling
 * recorded in ADR-0060 §Amendment): the table asks every pending row.
 * `summarizeTableAttempt` is journaled once per turn, so `attempt` is the
 * per-index attempt ordinal — 1 at the table — and never the table's ordinal.
 *
 * The pass stops the moment it cannot continue honestly:
 *
 * - the fork refuses its own append (a drifted byte; two user turns are legal), or
 * - `askWire` refuses the send because the fork's system/tool hashes drifted, or
 * - the ask produced no text (a tool-call reply, an empty or capped stream, a
 *   dead socket).
 *
 * A reply that carries text but is not one JSON object is NOT a stop: the parser
 * reads it as refusals, and those rows are final at the table like any other
 * refused row — the correction turn is their one retry. Every stop is fail-open,
 * and it DEFERS rather than decides: every row still unasked keeps its unit and
 * is reported in `deferred`, never in `refused` (ISSUE-177). A halt produces no
 * answer, so there is no refusal to name — reporting one would make a deferral
 * read as a decision in every count that sums refusal codes. The pass still
 * settles its round.
 */
import {
  appendAsk, appendVerdict, bulkTableAskMessage, bulkTableRowsOf, ForkError,
  isTwoVerdictGrammar, parsePruneAnswer, planCarryOver, rowLineCountOf,
  pruneAskFinalLineOf, pruneAskSystemPromptOf, readJsonl20NoKeepallAnswer,
  renderPruneAskTable, summarizePassAttempts, summarizeTableAttempt, tableAskTurns,
} from '@cremator/core';
import type {
  EntryAnswer, Jsonl20RowRefusalCode, PruneAnswerParse, PruneAnswerRefusalCode,
  PruneAnswerRejection, PruneAnswerRow, PruneAskRow, PruneAskTurn, PruneAskTurnKind,
  PruneAskTurns, PruneCarryDeferred, PruneCarryOverPlan, PrunePassAttemptTotals,
  PrunePlanGrammar, PruneTableAttempt, WireAnswer, WireFork, WireStamp, WireVerdictErrorCode,
} from '@cremator/core';
import type { MountJournal } from './journal-kinds.js';
import { askWire } from './llm-ask.js';
import { replyShapeOf } from './reply-shape.js';
import type { StreamOutcome } from './llm-ask.js';
import type { JudgeRoute } from './route.js';
import type { DshLlmService } from './plugin.js';

/**
 * The bulk ask grammars this loop can render (core's closed `PrunePlanGrammar`).
 * The list is closed so a typo'd config name is refused as `invalid-grammar`
 * before core's grammar-gated renderer can throw into the pass (ISSUE-346).
 */
const PRUNE_ASK_GRAMMARS = ['3option', 'nokeepall', 'jsonl-20-nokeepall'] as const;

/**
 * The stream refusals that never touched the host: no route to ask, and a
 * deadline value the seam refused before composing a request. Any other refusal
 * means a request left, so it spends the session's first-table-ask line
 * (ISSUE-508).
 */
const PRE_SEND_REFUSALS: ReadonlySet<string> = new Set(['not-configured', 'invalid-timeout']);

/**
 * Whether one refused send actually left the seam (ISSUE-508 F6). `not-configured`
 * and `invalid-timeout` never composed a request. `aborted` is the one reason
 * the seam cannot classify by itself: the same code covers a signal that was
 * already aborted when the send began (nothing left) and an abort that landed
 * while the stream was running (the request left). The caller captures the
 * signal's state BEFORE the send, which is the boundary the host sees.
 */
function requestLeft(reply: { readonly status: 'refused'; readonly reason: string },
  abortedBeforeSend: boolean): boolean {
  if (reply.reason === 'aborted') return !abortedBeforeSend;
  return !PRE_SEND_REFUSALS.has(reply.reason);
}

/**
 * The line that frames the contract for a fork ask. The shipped contract says
 * "the user message is the production conversation"; in a fork the conversation
 * is the message prefix, so this line states the frame without rewording the
 * asset. It does NOT claim byte-identity with the provider wire: the prefix is
 * main's captured request, text-projected (a tool turn rides as `user`, a
 * tool-call block as one bracketed line), and the adapter serializes at send.
 */
const ASK_FRAME = "The messages above are main's production conversation, copied over in main's "
  + "order, followed by this pass's earlier exchanges. This message is this pass's instruction: "
  + "the contract, a table with one row per unit, and one closing line. Treat all of it as "
  + "instruction, not as content to review.";

/** One table's rows, as `renderPruneAskTable` takes them. */
type TableRow = PruneAskRow;

/** One parsed answer row that carried a verdict. */
export type AnsweredRow = Extract<
  ReturnType<typeof parsePruneAnswer>['rows'][number], { status: 'answered' }>;

/** One row's refusal, by the parser's own code. */
export interface RowRefusal {
  readonly code: PruneAnswerRefusalCode;
  readonly message: string;
  /** The wire parser's own code when the row itself was malformed; else null. */
  readonly wireCode: WireVerdictErrorCode | null;
  /**
   * The line reader's finer code (`mixed-keys`, `summary-missing`,
   * `summary-too-long`, `bad-range`, `ranges-unordered`) when `code` collapsed
   * it into `malformed-row` (ISSUE-508, F4). The correction turn's reason clause
   * reads it so a re-ask names the actual defect.
   */
  readonly detail?: string;
  /** The 1-based table whose reply produced this refusal; null when none did. */
  readonly table: number | null;
}

export interface TableLoopOptions {
  readonly sessionId: string;
  readonly round: number;
  readonly fork: WireFork;
  readonly rows: readonly TableRow[];
  /** The stamp per index: its unit id and the pass's round. */
  readonly stamps: ReadonlyMap<number, { readonly unitId: string;
    readonly answeredInRound: number }>;
  readonly llm: DshLlmService;
  readonly route: JudgeRoute | null;
  readonly journal: MountJournal;
  /**
   * The pass's bulk ask grammar (ISSUE-221). The mount always passes its
   * resolved value (the shipped default is `nokeepall`, ADR-0056); a direct
   * caller that omits it gets `3option`, the original contract byte for byte.
   * `nokeepall` sends the `jsonl-20-nokeepall` three-piece message and reads its
   * reply with the matching line reader (ISSUE-508); `3option` keeps the
   * shipped prompt, row shape and batch reader.
   */
  readonly grammar?: PrunePlanGrammar;
  /**
   * The pass's turn layout (ADR-0081). `single` — the default for a direct
   * caller — keeps the one-table-one-turn ask, byte for byte. `per-kind` grows
   * this pass's ONE fork in up to three turns: tool results, reasoning,
   * arguments, each the shipped `jsonl-20-nokeepall` message over that turn's
   * rows. Indices are global; only the last turn carries the end anchor; the
   * first failed send halts the pass and defers the remaining turns. The mount
   * resolves the product default `single` (owner ruling, 2026-11-30); `per-kind`
   * stays an option a config row names, and a results-only pass under it
   * composes exactly one turn.
   */
  readonly turns?: PruneAskTurns;
  /**
   * Whether this pass's FIRST table ask is the session's first table ask
   * (ISSUE-508; ISSUE-194's rule on the bulk lane). `true` — the default — ships
   * the 70 percent share line; `false` ships 40 percent. It moves to `false`
   * after a request actually leaves, so a later table of the same pass states 40.
   */
  readonly firstTrigger?: boolean;
  /**
   * Called when a table's request has actually left the seam and come back
   * answered or refused after the send (ISSUE-508): once per send, so a
   * multi-table pass calls it once per table. The mount uses it to persist
   * `tableAskFired`; its handler is idempotent (it returns early once the flag is
   * set), so repeated calls in one pass write nothing new. It never fires for a
   * refused append, a thrown send, `not-configured`, `invalid-timeout`, or a
   * signal already aborted before the send; a mid-stream abort did leave, so it
   * does fire.
   */
  readonly onTableAskLeft?: () => void;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** One send's counts in a multi-turn (or single-turn) table loop. */
export interface PruneAskTurnCount {
  /** The pass's 1-based send ordinal: turn 1 on a fresh pass, then 2, 3… */
  readonly turn: number;
  /** The unit kind the turn asked, or `all` for the single layout. */
  readonly kind: PruneAskTurnKind;
  readonly rows: number;
  readonly answered: number;
  readonly refused: number;
  readonly rejected: number;
}

export interface TableLoopOutcome {
  /** The fork after its last append; a refused append leaves it unchanged. */
  readonly fork: WireFork;
  /** True when the loop stopped on a refused append or a no-text reply. */
  readonly halted: boolean;
  /** Answered rows by assigned index. */
  readonly kept: ReadonlyMap<number, AnsweredRow>;
  /** Rows the pass decided not to answer, by index. */
  readonly refused: ReadonlyMap<number, RowRefusal>;
  /**
   * Rows a HALT left undecided, in table order (ISSUE-177). Every one keeps its
   * unit, and none is a refusal: no answer arrived, so there is nothing to
   * report as read and refused. Empty when the loop never halted.
   */
  readonly deferred: readonly PruneCarryDeferred[];
  /** Keys that addressed no row of their table, with that table's ordinal. */
  readonly rejected: readonly (PruneAnswerRejection & { readonly table: number })[];
  /** Tables sent, whether or not their reply came back. */
  readonly tables: number;
  /** Tables whose reply arrived as text: the pass's answered-ask count. */
  readonly answeredTables: number;
  /**
   * One entry per attempt GROUP of every table the pass settled, in table order
   * (`summarizeTableAttempt`): the 12-unit tuning data, populated from the loop's
   * own reading of each reply (ISSUE-022 chunk 6).
   */
  readonly attempts: readonly PruneTableAttempt[];
  /** The pass's four attempt counts, folded from the same plans. */
  readonly attemptTotals: PrunePassAttemptTotals;
  /**
   * One entry per send of this pass, in send order (ADR-0081): the per-turn
   * counts the branch's audit reads. A single-turn pass reports one entry with
   * `kind: 'all'`.
   */
  readonly turnCounts: readonly PruneAskTurnCount[];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The ask text of one table, as ONE user turn.
 *
 * `nokeepall` (the shipped default, ADR-0056) sends the `jsonl-20-nokeepall`
 * three-piece message byte for byte: the pre-table contract with its table slot
 * replaced by the rendered rows, then the post-table repeat that restates the
 * answer format and closes on `[[entry-ask-end:`. `firstTrigger` picks the 70
 * percent share line for the session's first table ask and the 40 percent one
 * for every later ask; both halves of the message state the same variant.
 *
 * `3option` keeps today's bytes exactly: the fork frame, that grammar's
 * contract, the table without per-row counts, and its closing line.
 */
export function tableAsk(rows: readonly TableRow[], grammar: PrunePlanGrammar = '3option',
  firstTrigger = true): string {
  if (isTwoVerdictGrammar(grammar)) {
    return bulkTableAskMessage(bulkTableRowsOf(rows), firstTrigger);
  }
  return `${ASK_FRAME}\n\n${pruneAskSystemPromptOf(grammar)}\n\n`
    + `${renderPruneAskTable(rows, undefined, { grammar })}`
    + `\n\n${pruneAskFinalLineOf(grammar)}`;
}

// The prune row → table message row conversion lives in core's
// `prune/ask-turns.ts` (`bulkTableRowsOf`), so the single turn here and every
// Branch B turn are built from one mapping: the call and target, a refused
// anchor's note, the pass's call ordinal, a scope row's `(turn T step S)`, and
// the row's own `L`. Nothing in this file restates it.

/**
 * The bulk grammar's own name for each `jsonl-20` row refusal (ISSUE-508). The
 * bulk counters and the correction turn read the closed `PruneAnswerRefusalCode`
 * list, so the line reader's finer codes land on their nearest bulk spelling: a
 * line the reader could not read is a malformed row here, and the two-bounds
 * refusals keep their own names. Nothing is collapsed for a REMOVAL: every one
 * of these keeps the unit.
 *
 * Exported (and re-exported from the package entry) so a replay or rig that
 * reads a bulk reply maps the codes with this table instead of copying it; the
 * finer code still rides beside the bulk one as the refusal's `detail`.
 */
export const BULK_CODE_OF: Readonly<Record<Jsonl20RowRefusalCode, PruneAnswerRefusalCode>> = {
  'answer-unreadable': 'answer-unreadable',
  'missing-index': 'missing-index',
  'duplicate-index': 'duplicate-index',
  'action-not-in-grammar': 'action-not-in-grammar',
  'malformed-row': 'malformed-row',
  'mixed-keys': 'malformed-row',
  'both-forgotten-and-summary': 'malformed-row',
  'summary-missing': 'malformed-row',
  'summary-too-long': 'malformed-row',
  'bad-range': 'malformed-row',
  'ranges-unordered': 'malformed-row',
  'spans-outside-result': 'spans-outside-result',
};

/**
 * Reads one table's reply under the table's own grammar (ISSUE-508).
 *
 * `3option` is `parsePruneAnswer`, unchanged. `nokeepall` is the matching
 * `jsonl-20-nokeepall` reader over the same indices and each row's own `L`, so
 * the answer shape the message teaches is the answer shape that is read:
 * `keepall` is refused `action-not-in-grammar`, a whole-range `keeplines` comes
 * back as a clean `keepall` (it removes nothing), and a partial `keeplines`
 * reaches the apply path as itself. The reader already applied that gate, so no
 * second normalization runs here.
 *
 * A zero-line unit (`L` is `0`, the row showed `[0 lines]`) is read with a
 * sentinel count so a `keeplines` answer on it cannot throw, then refused
 * `spans-outside-result`: no span lies inside `1..0`, which is what the old
 * wire gate decided for the same row. The check runs on the ANSWER before any
 * keep-all reading is believed: a literal `keepall` is already refused
 * `action-not-in-grammar`, so an ANSWERED `keepall` on such a row can only be
 * the sentinel's normalization of a whole-range `keeplines` — and that answer
 * must not keep (F2).
 */
export function parseTableReply(
  text: string,
  indices: readonly number[],
  stamps: ReadonlyMap<number, { readonly unitId: string; readonly answeredInRound: number }>,
  table: readonly TableRow[],
  grammar: PrunePlanGrammar,
): PruneAnswerParse {
  if (!isTwoVerdictGrammar(grammar)) return parsePruneAnswer(text, { indices, stamps });
  const counts = new Map<number, number>();
  const zeroLine = new Set<number>();
  for (const row of table) {
    const count = rowLineCountOf(row.unit);
    if (count === null) {
      zeroLine.add(row.index);
      counts.set(row.index, 1);
    } else {
      counts.set(row.index, count);
    }
  }
  const reading = readJsonl20NoKeepallAnswer(text, indices, counts);
  const rows = reading.rows.map((row): PruneAnswerRow => {
    const stamp = stampFor(stamps, row.index);
    if (row.status === 'refused') {
      return { index: row.index, unitId: stamp.unitId, status: 'refused',
        code: BULK_CODE_OF[row.code], message: row.message, wireCode: null,
        detail: row.code };
    }
    if (zeroLine.has(row.index)
      && (row.answer.action === 'keeplines' || row.answer.action === 'keepall')) {
      return { index: row.index, unitId: stamp.unitId, status: 'refused',
        code: 'spans-outside-result',
        message: "The keeplines answer named a line outside that row's own 1..L; the row is"
          + ' kept.',
        wireCode: null, detail: 'spans-outside-result' };
    }
    // ADR-0127: a row the reader answered as the whole row because its
    // `keeplines` named a line past the row's end carries that fact to the
    // attempt counters, which journal it once per turn.
    return { index: row.index, unitId: stamp.unitId, status: 'answered',
      answer: wireAnswerOf(row.answer, stamp),
      ...(row.keptWhole === true ? { keptWhole: true as const } : {}) };
  });
  return { rows,
    rejected: reading.rejected.map((entry): PruneAnswerRejection => ({
      key: entry.key, index: entry.index, code: 'unknown-index', message: entry.message })) };
}

/** One index's stamp; a missing one is the same caller bug `parsePruneAnswer` names. */
function stampFor(
  stamps: ReadonlyMap<number, { readonly unitId: string; readonly answeredInRound: number }>,
  index: number,
): WireStamp {
  const stamp = stamps.get(index);
  if (stamp === undefined) throw new RangeError(`No stamp for index ${String(index)}.`);
  return stamp;
}

/**
 * One parsed entry answer back in the wire notation the apply path reads. The
 * stamp is the pass's own: identity and round never come from the answer.
 */
function wireAnswerOf(answer: EntryAnswer, stamp: WireStamp): WireAnswer {
  if (answer.action === 'keepall') {
    return { verdict: { unitId: stamp.unitId, answeredInRound: stamp.answeredInRound,
      action: 'keepall' } };
  }
  if (answer.action === 'forgetall') {
    return { verdict: { unitId: stamp.unitId, answeredInRound: stamp.answeredInRound,
      action: 'forgetall', summary: answer.summary } };
  }
  // `forgetlines` cannot leave the `jsonl-20` reader: its action list does not
  // carry it, so it is refused there. The arm keeps the type total.
  if (answer.action === 'forgetlines') {
    return { verdict: { unitId: stamp.unitId, answeredInRound: stamp.answeredInRound,
      action: 'forgetlines', ranges: answer.ranges },
    forgetlinesSummary: answer.summary };
  }
  return { verdict: { unitId: stamp.unitId, answeredInRound: stamp.answeredInRound,
    action: 'keeplines', ranges: answer.ranges }, keeplinesSummary: answer.summary };
}

/** A reply that answered nothing readable: every index of the table refuses. */
function unreadableCode(rows: readonly PruneAnswerRow[]): string | null {
  if (rows.length === 0) return null;
  const allRefused = rows.every(row => row.status === 'refused'
    && (row.code === 'answer-unreadable' || row.code === 'answer-not-an-object'));
  if (!allRefused) return null;
  const first = rows[0];
  return first?.status === 'refused' ? first.code : 'answer-unreadable';
}

/**
 * The turns one table sends: the shipped single ask, or Branch B's one turn per
 * unit kind (ADR-0081). Both are composed before the first append, so a refused
 * composition halts with nothing sent and every row still unasked.
 */
function turnsOfTable(
  rows: readonly TableRow[],
  grammar: PrunePlanGrammar,
  layout: PruneAskTurns,
  firstTrigger: boolean,
): readonly PruneAskTurn[] {
  if (layout === 'single') {
    return [{ kind: 'all', rows, text: tableAsk(rows, grammar, firstTrigger) }];
  }
  return tableAskTurns(rows, { grammar, firstTrigger, layout, final: true });
}

/** The distinct unit kinds of one turn's rows, in row order (the journal's `kinds`). */
function kindsOfTurn(rows: readonly TableRow[]): readonly string[] {
  const kinds: string[] = [];
  for (const row of rows) {
    if (!kinds.includes(row.unit.kind)) kinds.push(row.unit.kind);
  }
  return kinds;
}

/**
 * Send the pass's ONE table, then report what each assigned index got.
 *
 * A row the reply refuses or leaves unanswered is FINAL at its own table: its
 * unit keeps, and the fork is not sent again. The pass's one retry is the
 * informed correction turn (`retryRefusedRows`), which restates the refusal —
 * ADR-0022 §6, "exactly one correction turn … Exactly one retry, no loop" — so
 * no row is put to the model a third time (ISSUE-1224, owner ruling 2026-12-07:
 * "allows one retry only").
 */
export async function runTables(options: TableLoopOptions): Promise<TableLoopOutcome> {
  const { sessionId, round, journal, stamps } = options;
  const grammar = options.grammar ?? '3option';
  // Branch B's split is opt-in at this seam: a direct caller that omits it gets
  // today's single ask byte for byte. The mount resolves the product default.
  const layout = options.turns ?? 'single';
  let fork = options.fork;
  // ISSUE-508: the pass's first table states 70 percent, the session's later
  // passes 40. The flag moves only after a request actually left the seam.
  let firstTrigger = options.firstTrigger ?? true;
  const kept = new Map<number, AnsweredRow>();
  const refused = new Map<number, RowRefusal>();
  const rejected: (PruneAnswerRejection & { readonly table: number })[] = [];
  // No row cap: the table is every pending row (2026-11-16 owner ruling,
  // ADR-0060 §Amendment), and it is the pass's only table.
  const tableRows = options.rows;
  let tables = 0;
  let answeredTables = 0;
  let halted = false;
  /**
   * Rows no reply settled: the turn whose send failed and every turn after it,
   * or the whole table when the pass halted before its first send. The drain
   * below reports them as DEFERRED — each unit keeps, and nothing is decided.
   */
  let unasked: readonly TableRow[] = tableRows;
  /** One plan per turn settled: its settlement and its counters. */
  const settled: PruneCarryOverPlan[] = [];
  const attempts: PruneTableAttempt[] = [];
  const turnCounts: PruneAskTurnCount[] = [];
  // Core's table renderer is grammar-gated and throws RangeError on an unknown
  // name (a JS caller's typo'd config). Refuse by name before composing or
  // sending anything: halt cleanly so the drain below DEFERS every row (each
  // unit keeps) rather than unwinding past the rows the pass was about to ask
  // (ISSUE-346).
  if (!(PRUNE_ASK_GRAMMARS as readonly string[]).includes(grammar)) {
    journal('prune-skip', { sessionId, round, reason: 'invalid-grammar',
      code: 'invalid-grammar',
      message: `the bulk cremation has no grammar "${grammar}"; use one of ${PRUNE_ASK_GRAMMARS.join(', ')}`,
      indices: tableRows.map(row => row.index) });
    halted = true;
  }
  if (!halted && tableRows.length > 0) {
    let turns: readonly PruneAskTurn[];
    try {
      turns = turnsOfTable(tableRows, grammar, layout, firstTrigger);
    } catch (error) {
      // A layout this grammar cannot state (3option has no per-kind spelling)
      // or a repeat that no longer ends with the end anchor. Fail open: halt
      // cleanly, defer every row of the table, send nothing.
      journal('prune-skip', { sessionId, round, reason: 'ask-turns-refused',
        code: error instanceof RangeError ? 'ask-turns-refused' : null,
        message: messageOf(error), indices: tableRows.map(row => row.index) });
      halted = true;
      turns = [];
    }
    const perKind = layout === 'per-kind';
    // The rows the table has already had an answer for; a failed turn defers
    // itself and every turn after it, and never re-asks a settled row.
    const asked = new Set<number>();
    for (const turn of turns) {
      const turnRows = turn.rows;
      const indices = turnRows.map(row => row.index);
      // This turn and every turn after it are what a failure here defers, so the
      // set is taken BEFORE the append: a refused append or a failed send leaves
      // exactly these rows unasked, never a row already answered.
      unasked = tableRows.filter(row => !asked.has(row.index));
      const turnKinds = kindsOfTurn(turnRows);
      try {
        fork = appendAsk(fork, turn.text);
      } catch (error) {
        // With consecutive user turns legal, this is a drifted byte, not a role
        // repeat: a seed whose last turn is the user's appends fine (CRITIC-026
        // P2#5). The journal keeps the fork's own code for the drift.
        journal('prune-seed-refused', { sessionId, round,
          code: error instanceof ForkError ? error.code : null, message: messageOf(error) });
        halted = true;
        // This turn and every later turn are deferred; no ask is appended over a
        // missing answer.
        break;
      }
      tables += 1;
      // The pass's send ordinal, the turn the audit reads (ADR-0081). Branch B
      // adds it beside the kinds this send asked; a single-turn pass writes none.
      const turnField = perKind ? { turn: tables, kinds: turnKinds } : {};
      // The abort boundary the host sees (ISSUE-508 F6): captured BEFORE the send,
      // so a mid-stream abort is told apart from a signal already aborted.
      const abortedBeforeSend = options.signal?.aborted === true;
      let reply: StreamOutcome;
      try {
        reply = await askWire(options.llm,
          { system: fork.system, tools: fork.tools, messages: fork.messages,
            expected: { systemHash: fork.systemHash, toolsHash: fork.toolsHash } },
          { provider: options.route?.provider ?? '', model: options.route?.model ?? '',
            ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            // ISSUE-891: the ask names its host session so a session-routing
            // gateway can place it. The loop already holds the id.
            sessionId });
      } catch (error) {
        // The send seam re-asserted the fork's system/tool hashes and refused the
        // send; nothing left this process. Fail open like every other refusal.
        journal('prune-send-refused', { sessionId, round,
          code: error instanceof ForkError ? error.code : null, message: messageOf(error) });
        halted = true;
        break;
      }
      // ISSUE-508: a request left the seam, so this session's first table ask is
      // spent — whether it came back answered or was refused AFTER the send. A
      // pre-send refusal (no route, bad deadline, an already-aborted signal) and
      // a thrown send left nothing, so they move no flag.
      if (reply.status === 'answered'
        || (reply.status === 'refused' && requestLeft(reply, abortedBeforeSend))) {
        firstTrigger = false;
        options.onTableAskLeft?.();
      }
      if (reply.status === 'refused') {
        journal('prune-skip', { sessionId, round, reason: reply.reason,
          code: reply.code, message: reply.message, indices, ...turnField });
        // The send was paid for even though it produced no text (ISSUE-178). The
        // stream seam keeps the host's reading on the refusal; recording it here
        // is what makes the bulk prune's spend visible to the alarm, which
        // otherwise read this lane as zero.
        if (reply.usage !== undefined) {
          journal('prune-ask', { sessionId, round, tables, usage: reply.usage,
            status: 'refused', reason: reply.reason, code: reply.code, ...turnField });
        }
        // ADR-0081: the first failed send halts the pass. This turn and every
        // later one are deferred; the earlier turns' answers stand.
        halted = true;
        break;
      }
      answeredTables += 1;
      // The answered table's cost (ISSUE-178), under the entry lane's field
      // names, so one meter reads both lanes. A host that reported no `usage`
      // chunk leaves the field off — an unmeasured ask, never a zero one.
      // ISSUE-792: the line also records the reply's shape — head and tail
      // excerpts, character and line counts, one shape word — so the next
      // unreadable ask can be named instead of guessed.
      if (reply.usage !== undefined) {
        journal('prune-ask', { sessionId, round, tables, usage: reply.usage,
          status: 'answered', ...replyShapeOf(reply.text), ...turnField });
      }
      fork = appendVerdict(fork, reply.text);
      // ISSUE-508: the table's own grammar reads its reply. `nokeepall` is the
      // `jsonl-20-nokeepall` reader, which already applied the two-verdict gate;
      // `3option` is the shipped batch parser, byte for byte.
      const parsed = parseTableReply(reply.text, indices, stamps, turnRows, grammar);
      const rows = parsed.rows;
      for (const entry of parsed.rejected) rejected.push({ ...entry, table: tables });
      // A reply that is not one JSON object answers nothing, but its rows are
      // readable refusals, not a halt: they are FINAL here and wait for the
      // pass's one correction turn (ADR-0022 §6). Only a reply with no text is a
      // halt, and that path broke out above.
      const unreadable = unreadableCode(rows);
      if (unreadable !== null) {
        journal('prune-skip', { sessionId, round, reason: 'no-verdict', code: unreadable,
          message: 'the reply was not one JSON object; its rows wait for the pass\'s one '
            + 'correction.',
          indices, ...turnField });
      }
      let answeredInTurn = 0;
      for (const row of rows) {
        if (row.status !== 'answered') continue;
        kept.set(row.index, row);
        answeredInTurn += 1;
      }
      // The turn's settlement: every row it asked is either answered or FINAL,
      // and the plan's `carry` is empty by record — the pass's one retry is the
      // correction turn, never another table.
      const plan = planCarryOver(turnRows, rows);
      settled.push(plan);
      let refusedInTurn = 0;
      for (const entry of plan.final) {
        refused.set(entry.index, refusalOf(rows, entry.index, entry.code, tables));
        refusedInTurn += 1;
      }
      // One line per turn: `attempt` is the per-index attempt ordinal, never the
      // table's ordinal, and the same counters feed the pass record (ISSUE-022
      // chunk 6). Branch B adds the turn ordinal and the kinds it asked
      // (ADR-0081).
      const reading = summarizeTableAttempt(turnRows, rows, plan.attempt);
      attempts.push(reading);
      journal('prune-table', { sessionId, round, tables,
        carried: plan.carry.length, ...reading, ...turnField });
      for (const row of turnRows) asked.add(row.index);
      turnCounts.push({ turn: tables, kind: turn.kind, rows: turnRows.length,
        answered: answeredInTurn, refused: refusedInTurn, rejected: parsed.rejected.length });
    }
  }
  // Every row still unasked was either asked in a table whose reply never came
  // back, or never reached one: a halted pass has no readable answer for it, so
  // nothing about it is decided. Core's scheduler settles them as DEFERRED
  // (ISSUE-177) — the unit keeps, and no refusal is reported for an answer that
  // never arrived.
  const deferred: PruneCarryDeferred[] = [];
  let deferredTotal = 0;
  if (halted) {
    const plan = planCarryOver(unasked, [], { halted: true });
    deferred.push(...plan.deferred);
    deferredTotal = plan.deferred.length;
  }
  const totals = summarizePassAttempts(settled, tables);
  return { fork, halted, kept, refused, deferred, rejected, tables, answeredTables, attempts,
    turnCounts,
    // The totals' table count is this loop's own SENT count, never the number of
    // settled plans: Branch B settles one plan per kind turn, so a three-turn
    // pass would inflate it (CRITIC-022 P2 #4).
    attemptTotals: { ...totals, deferred: deferredTotal } };
}

/** One row's refusal, read off the reply's own row when it carried one. */
function refusalOf(rows: readonly PruneAnswerRow[], index: number,
  code: PruneAnswerRefusalCode, table: number): RowRefusal {
  const row = rows.find(entry => entry.index === index);
  return row?.status === 'refused'
    ? { code, message: row.message, wireCode: row.wireCode, table,
      ...(row.detail === undefined ? {} : { detail: row.detail }) }
    : { code, wireCode: null, table,
      message: `Index ${String(index)} was not answered; that unit is kept.` };
}
