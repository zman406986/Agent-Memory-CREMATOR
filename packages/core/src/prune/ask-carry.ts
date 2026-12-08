/**
 * The L2 ask's table settlement (ISSUE-022 chunk 2; ADR-0009 §Amendment
 * 2026-10-24; the 12-row table cap that amendment also set was removed by the
 * 2026-11-16 owner ruling recorded in ADR-0060 §Amendment).
 *
 * Owner's rule: a valid JSON answer is accepted as-is, and an index whose answer
 * is invalid or that was not answered is FINAL at its own table — the row's unit
 * is kept. The pass's ONE retry is the informed correction turn
 * (`pruneCorrectionMessage`, ISSUE-113), which restates what was wrong with the
 * refused answer; ADR-0022 §6 fixes that bound — "an answer whose ranges do not
 * land on real line boundaries gets exactly one correction turn … Exactly one
 * retry, no loop" — and §4 forbids a re-ask. The blind carry-over re-ask of
 * ADR-0009's amendment put the same row to the model a third time, with no
 * statement of the refusal; it is removed (ISSUE-1224, owner ruling 2026-12-07:
 * "allows one retry only"), so a refused row is asked at most twice in one pass:
 * once in the table, once in the correction.
 *
 * Fail-open: a row that will not be read again is final and its unit is kept.
 * There is no catch-up table, so a plan's `carry` is always empty and every
 * unread row is `final` at the attempt ordinal it was asked at; the field stays
 * because `summarizePassAttempts` (`./attempts.ts`) folds it. A reply with no
 * text is a halt, not silent answers: every row is DEFERRED — not final, and not
 * refused. A halt produces no answer, so there is no refusal to name: recording
 * one would report a decision the pass never made (ISSUE-177). The unit is kept
 * either way; the difference is that a deferred row is counted as deferred,
 * never as decided.
 *
 * The attempt counters (`summarizeTableAttempt`, `summarizePassAttempts`) and the
 * answer-reading primitives live in `./attempts.ts`, split out when this file hit
 * the 250-line cap: the tune-by-wrong-answer-rate needs them, and the dsh table
 * loop journals them per attempt group.
 */

import type { UnitId } from "../types/identity.js";
import type { PruneAnswerRefusalCode, PruneAnswerRow } from "./ask-answer.js";
import { checkedAttempt, checkedTable, codeOf, outcomeMap } from "./attempts.js";
import type { PruneAskRow } from "./ask-message.js";

/**
 * Re-ask rounds a table grants its own rows: none. The owner's ruling of
 * 2026-12-07 ("allows one retry only", ISSUE-1224) leaves one retry in the whole
 * pass, and it is the informed correction turn — so a table never asks a row a
 * second time. Exported so the bound is stated in one place, and pinned by test.
 */
export const PRUNE_ASK_REASK_ROUNDS = 0;

/**
 * One row handed from a table to a re-ask. No pass builds one since ISSUE-1224:
 * the retry is the correction turn, not another table. The type stays because the
 * plan below and the package's export surface name it.
 */
export interface PruneCarryEntry {
  /** The row as it was asked; its index and anchor travel unchanged. */
  readonly row: PruneAskRow;
  readonly index: number;
  readonly unitId: UnitId;
  /** Why this attempt produced no verdict; an absent outcome reads as missing. */
  readonly code: PruneAnswerRefusalCode;
  readonly attempt: number;
}

/** One row the pass stops asking; its unit is kept (fail-open). */
export interface PruneCarryFinal {
  readonly row: PruneAskRow;
  readonly index: number;
  readonly unitId: UnitId;
  /** The code of the LAST attempt, and the attempt that produced it. */
  readonly code: PruneAnswerRefusalCode;
  readonly attempt: number;
  /** The last attempt's own refusal message, or the halt/absent wording. */
  readonly message: string;
}

/** One table's settlement: what moves to the next table and what is finished. */
export interface PruneCarryOverPlan {
  /** This table's attempt ordinal, 1-based; a re-ask table is 2 or more. */
  readonly attempt: number;
  /** The rows this table asked, in table order, unchanged. */
  readonly table: readonly PruneAskRow[];
  /**
   * Rows the next table carries. Empty by record: there is no next table
   * (ADR-0022 §6), the pass's one retry being the correction turn. The field is
   * kept because `summarizePassAttempts` folds it.
   */
  readonly carry: readonly PruneCarryEntry[];
  /** Rows not asked again; each names its unit's last refusal code. */
  readonly final: readonly PruneCarryFinal[];
  /**
   * Rows this table could not decide because the pass HALTED: asked, but no
   * answer was readable, so there is nothing to report as refused.
   *
   * A deferred row's unit is kept, exactly like a final one, and it appears
   * here INSTEAD of `final`: the pass is not claiming it was tried and refused,
   * only that no answer arrived. Always present; empty unless the pass halted.
   * There is no `code` — a halt names no refusal, and inventing one would make
   * a deferral readable as a decision in every count that sums refusal codes.
   */
  readonly deferred: readonly PruneCarryDeferred[];
}

/**
 * One row a halted table leaves undecided. It carries the attempt it WOULD have
 * been asked at, so a reader can see the deferral was not a completed attempt.
 */
export interface PruneCarryDeferred {
  readonly row: PruneAskRow;
  readonly index: number;
  readonly unitId: UnitId;
  /** The attempt ordinal this row would have taken; the halt spent no round. */
  readonly attempt: number;
}

/** Options for `planCarryOver`; production passes none. */
export interface PlanCarryOverOptions {
  /** This table's attempt ordinal, 1-based. Default 1. */
  readonly attempt?: number;
  /** True when the model sent no text at all; nothing is carried. Default false. */
  readonly halted?: boolean;
}

/**
 * Settles one table. A row is FINAL iff its outcome is `refused` (any code) or
 * the index is ABSENT from the reply — it records this attempt's code and its
 * unit is kept; an answered row is done. Nothing is ever carried: the pass asks a
 * row once here and once in the correction turn (ADR-0022 §6, ISSUE-1224).
 *
 * A halted reply ignores `outcomes` on purpose: there was no answer to read, so
 * every row is DEFERRED — no carry, no final, no refusal code (ISSUE-177). A
 * halt is not a refusal: nothing was tried and nothing was read.
 * A repeated outcome for one index keeps the LAST, so the latest attempt decides;
 * a duplicated or invalid table index is a caller bug and throws.
 */
export function planCarryOver(
  table: readonly PruneAskRow[],
  outcomes: readonly PruneAnswerRow[],
  options: PlanCarryOverOptions = {},
): PruneCarryOverPlan {
  checkedTable(table);
  const attempt = checkedAttempt(options.attempt ?? 1);
  const byIndex = outcomeMap(outcomes);
  const carry: PruneCarryEntry[] = [];
  const final: PruneCarryFinal[] = [];
  const deferred: PruneCarryDeferred[] = [];
  const halted = options.halted ?? false;
  for (const row of table) {
    if (halted) {
      // ISSUE-177: a halt produced no answer, so nothing about this row is
      // decided. It is deferred with no code — the unit keeps, and no count that
      // sums refusal codes can read it as a verdict the pass gave.
      deferred.push({ row, index: row.index, unitId: row.unit.id, attempt: attempt + 1 });
      continue;
    }
    const outcome = byIndex.get(row.index);
    if (outcome?.status === "answered") continue;
    const code = codeOf(outcome);
    // Every unread row is final here, whatever its code: the table is its only
    // table ask. The pass's one retry is the correction turn, which excludes the
    // terminal grammar gate itself (ISSUE-221).
    final.push({ row, index: row.index, unitId: row.unit.id, code, attempt,
      message: finalMessage(row.index, outcome) });
  }
  return { attempt, table, carry, final, deferred };
}

/** A final row's message: the last attempt's own, or the absent wording. */
function finalMessage(index: number, outcome: PruneAnswerRow | undefined): string {
  return outcome?.status === "refused" ? outcome.message
    : `Index ${String(index)} was not answered; that unit is kept.`;
}
