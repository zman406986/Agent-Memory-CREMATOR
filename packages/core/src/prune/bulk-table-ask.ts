/**
 * The bulk table's ask message (ISSUE-117 chunk B2; ADR-0035 §4–§5; ISSUE-508).
 *
 * One table asks N rows in ONE message: one contract, one index-keyed row per
 * unit, one closing line. This module owns that message's bytes and nothing
 * else: the trigger is the pass's own, the fork and the applies are the
 * mount's.
 *
 * The rows are `renderPruneAskRows` (`./ask-message.js`), so a table row reads
 * as the prune renderer writes it: `index. [call] (call #n) — quotes`. The
 * message is the sim's three-piece `jsonl-20-nokeepall` layout — the pre-table
 * prompt, the rendered table with each row's `[N line(s)]` count, then the
 * post-table repeat — and it ends on `ENTRY_ASK_END_ANCHOR`, so a rig's end
 * anchor classifies it as the product's one ask.
 *
 * The share line follows the fire (ISSUE-194): `firstTrigger` states the 70
 * percent keep target for the session's first table ask and 40 percent for every
 * later one, in both halves of the message. One message never states both.
 *
 * The count suffix is this grammar's alone; the splice is a function
 * replacement so a table carrying `$&` or `` $` `` lands literally (ISSUE-172).
 *
 * Pure and deterministic: same rows, same bytes, no I/O, nothing mutated. Only
 * invalid options throw, because those are caller bugs, not answer data.
 */

import type { PruneAnchorRefusal, PruneAnchorResult, PruneRowDetail } from "./anchor.js";
import { renderPruneAskRows } from "./ask-message.js";
import type { PruneAskRow } from "./ask-message.js";
import {
  PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_REPEAT, PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_SYSTEM_PROMPT,
  PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT, PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT,
  PRUNE_ASK_JSONL_20_SLOT,
} from "../rules/assets.js";
import type { ProcessingUnit } from "../units/types.js";

/** One row of a bulk table ask: the address, the call that made it, its quotes. */
export interface BulkTableRow {
  /** 1-based, assigned by the pass over the table's rows; the answer's key. */
  readonly index: number;
  /**
   * The call that made this result, as the pass names it — the host's tool name
   * and its target, e.g. `Read config.ts`. It rides the row's `[kind]` slot, so
   * it is collapsed to one line by the renderer exactly as a table row's is.
   */
  readonly call: string;
  /**
   * The call's target, when the caller knows one. It rides the row's path slot,
   * so a row the prune pass asks reads exactly as the prune renderer writes it
   * (`[Read] config.ts`).
   */
  readonly path?: string;
  /** The quotes from the unit's own lines, rendered by the anchor subsystem. */
  readonly anchorLines: readonly string[];
  /**
   * Why the row has no quotes (a refused prune anchor). When present the row
   * renders the refusal note instead of an anchor list, never an empty one that
   * would read as "no anchor needed".
   */
  readonly anchorRefusal?: PruneAnchorRefusal;
  /**
   * The occurrence ordinal of this row's whole call (same kind and path), when
   * the caller already computed one. The pass's own `anchor.callOrdinal` rides
   * here, so a row reads the same ordinal in every message of a pass —
   * including a carried re-ask. Absent numbers the row by its own
   * `call`/`path` within this message.
   */
  readonly callOrdinal?: number;
  /**
   * The row's own `(turn T step S)` (ADR-0079): carried by a scope row — the
   * arguments and reasoning kinds — whose unit has no repeated call to number.
   * Present, the renderer prints the turn and step and the `(call #n)` byte is
   * not emitted; absent, a result row keeps today's parenthetical exactly.
   */
  readonly rowDetail?: PruneRowDetail;
  /**
   * The result's line count `L`. Required: the table shows each row's count and
   * the reader checks a `keeplines` bound against it.
   */
  readonly lineCount?: number;
  /**
   * A later call wrote one of this read's paths (ADR-0123). The row then reads
   * with the same change marker the prune renderer writes; absent, the row's
   * bytes are exactly today's.
   */
  readonly changedSinceRead?: boolean;
}

/**
 * The one user message a table ask appends: the pre-table contract with its
 * table slot replaced by the rows, then the post-table repeat. Every row line
 * carries its ` [N line(s)]`, because the prompt's rule 5 makes a `keeplines`
 * bound refer to "L ... shown in the table".
 *
 * `firstTrigger` selects the share line (ISSUE-194): `true` — the default, and
 * the session's first table ask — states the 70 percent keep target; `false`
 * states 40 percent for every later ask. Both halves of the message come from
 * the same variant, so one message never states both.
 */
export function bulkTableAskMessage(
  rows: readonly BulkTableRow[],
  firstTrigger = true,
): string {
  const checked = checkedRows(rows);
  const prompt = firstTrigger
    ? PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT
    : PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_SYSTEM_PROMPT;
  const repeat = firstTrigger
    ? PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT
    : PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_REPEAT;
  if (!prompt.includes(PRUNE_ASK_JSONL_20_SLOT)) {
    throw new RangeError("the jsonl-20-nokeepall prompt lost its table slot");
  }
  const rendered = renderPruneAskRows(rendererRows(checked)).split("\n");
  const table = rendered.map((line, at) => `${line}${lineCountLabelOf(checked[at])}`).join("\n");
  return `${prompt.replace(PRUNE_ASK_JSONL_20_SLOT, () => table)}\n\n${repeat}`;
}

/**
 * The `[N line(s)]` suffix one row line carries. A missing count is a caller
 * bug, never a blank suffix: the prompt promises every row shows its L. A
 * present but unprovable count — the inverted-lineRange arithmetic (`< 1`), a
 * zero, or a non-integer — is fail-open like the prune renderer's uncountable
 * range (ISSUE-334, ISSUE-369): the row states `[0 lines]` and the table builds
 * instead of one bad row aborting every row's ask.
 */
function lineCountLabelOf(row: BulkTableRow | undefined): string {
  const count = row?.lineCount;
  if (count === undefined) {
    throw new RangeError(`the jsonl-20-nokeepall table needs index ${String(row?.index)}'s line count`);
  }
  if (!Number.isSafeInteger(count) || count < 1) return " [0 lines]";
  return ` [${String(count)} line${count === 1 ? "" : "s"}]`;
}

/** The rows in index order, one address per index; a caller bug otherwise. */
function checkedRows(rows: readonly BulkTableRow[]): readonly BulkTableRow[] {
  if (rows.length === 0) throw new RangeError("A table ask renders at least one row.");
  const seen = new Set<number>();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.index) || row.index < 1) {
      throw new RangeError("Every table row's index must be a positive safe integer.");
    }
    if (seen.has(row.index)) {
      throw new RangeError(`A table ask names index ${String(row.index)} twice.`);
    }
    seen.add(row.index);
  }
  return [...rows].sort((left, right) => left.index - right.index);
}

/**
 * The table renderer's own row shape, built from the table's data. `call` rides
 * the `[kind]` slot so the row reads "1. [Read] config.ts (call #1) — …" and no
 * row grammar is restated here.
 *
 * The ordinal is the row's own `callOrdinal` when the caller computed one (the
 * pass's `assignCallOrdinals` value), so one unit keeps its number across every
 * message of a pass, carried re-asks included. Absent, this message numbers
 * identical calls — same kind AND same target, the same key
 * `assignCallOrdinals` uses — 1, 2, 3… in row order.
 */
function rendererRows(rows: readonly BulkTableRow[]): readonly PruneAskRow[] {
  const counts = new Map<string, number>();
  return rows.map(row => {
    const key = `${row.call}\u0000${row.path ?? ''}`;
    const next = (counts.get(key) ?? 0) + 1;
    counts.set(key, next);
    return {
      index: row.index,
      // The renderer reads `anchor` alone; `unit` is the table's carry key and
      // never leaves this module, so the slot holds a placeholder of its shape.
      unit: placeholderUnit(row.index),
      anchor: anchorOf(row, row.callOrdinal ?? next),
      ...(row.changedSinceRead === true ? { changedSinceRead: true } : {}),
    };
  });
}

/**
 * The row's anchor, exactly as the prune renderer writes it (refusal included).
 * A scope row passes its `rowDetail` through so the renderer prints
 * `(turn T step S)`; a result row carries none and keeps `(call #n)` byte for
 * byte (ADR-0079).
 */
function anchorOf(row: BulkTableRow, ordinal: number): PruneAnchorResult {
  const head = {
    kind: row.call,
    ...(row.path === undefined ? {} : { path: row.path }),
    callOrdinal: ordinal,
    ...(row.rowDetail === undefined ? {} : { rowDetail: row.rowDetail }),
  };
  return row.anchorRefusal === undefined
    ? { ...head, anchors: [...row.anchorLines] }
    : { ...head, refusal: row.anchorRefusal };
}

/** A unit-shaped hole for `renderPruneAskRows`, which never reads it. */
function placeholderUnit(index: number): ProcessingUnit {
  return {
    id: `bulk-table-row:${String(index)}`,
    nodeId: "",
    kind: "tool-result",
    source: { nodeId: "", sha256: "", byteLength: 0 },
    path: null,
    span: { byteRange: { startByte: 0, endByteExclusive: 0 }, lineRange: null },
    byteLength: 0,
  };
}
