/**
 * One decoded answer to a bulk table row (ISSUE-056 chunk C1, adapted by
 * ISSUE-058 chunk P2; ADR-0022 §9, design §1 "A separate parser (G2)").
 *
 * The vocabulary is exactly four answers:
 *
 * ```
 * {"keepall":true}
 * {"keeplines":[[start,end],...,"summary <= 25 words"]}
 * {"forgetall":"summary <= 25 words"}
 * {"forgetlines":[[start,end],...,"summary of the dropped lines, <= 25 words"]}
 * ```
 *
 * A partial answer may spell its summary in the action's array or in a sibling
 * `summary` key beside it (ADR-0033); both spellings decode to one answer.
 *
 * `forgetlines` names the lines that LEAVE and keeps every other line of the
 * unit; it is `keeplines` with the opposite polarity in the same shape
 * (ADR-0026). Keeping that shape single-variable is what makes the K-versus-F
 * comparison one difference (ADR-0027).
 *
 * There is no keep-first-N form and no byte offset (ADR-0022 §9).
 *
 * This module owns the answer SHAPE only. The readers that produce it are
 * `prune/jsonl-20-answer.ts` (the `jsonl-20-nokeepall` line reader) and
 * `prune/two-verdict.ts` (the two-verdict gate); the bulk table's ask message
 * is `prune/bulk-table-ask.ts`.
 */

import type { KeptLineSpan } from "./types.js";

/**
 * One decoded answer. No unit id and no round: the mount stamps those on the
 * event, never the answer.
 *
 * A `keeplines` answer names the lines that stay and the summary of what leaves.
 * A `forgetlines` answer names the lines that leave and the summary of those
 * same lines — the complement inside the unit is kept (ADR-0026 §2, §4).
 * `forgetall` names nothing that stays and carries the summary of the whole.
 */
export type EntryAnswer =
  | { readonly action: "keepall" }
  | {
    readonly action: "keeplines";
    readonly ranges: readonly KeptLineSpan[];
    readonly summary: string;
  }
  | {
    readonly action: "forgetlines";
    readonly ranges: readonly KeptLineSpan[];
    readonly summary: string;
  }
  | { readonly action: "forgetall"; readonly summary: string };
