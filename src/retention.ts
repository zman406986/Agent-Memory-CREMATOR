/**
 * The retention rules a dsh removal candidate must clear (ISSUE-519, ADR-0084
 * decision 3).
 *
 * opencode carries the same pair under the same names (`opencodeRetentionOf`),
 * so the two adapters speak one vocabulary: `contained-in-live-result` when
 * another live result already carries this text, and `receipt-text-retained`
 * for a receipt the product wrote for an earlier removal — that record is never
 * tabled again, and the rule reads the row's own bytes so it holds when the
 * ledger behind it is absent. A unit either rule keeps stays live: no ask
 * describes it, nothing is planned for it, and the caller names the marker in
 * its journal.
 *
 * Which tool produced a result is not a rule (ADR-0118). A recall answer —
 * the `necromancy` tool's own result — is a normal tool-call result: it clears
 * these rules like any other result and may be planned, removed and banked.
 * The only thing the product's restore changes is the bytes' provenance, never
 * their eligibility. `recall-answer-retained` is therefore gone from the
 * vocabulary (it is named here only so a reader who finds an old journal row
 * knows what it meant).
 *
 * Every rule answers a FIRST-TIME offer only. They read the live transcript the
 * caller holds at admission; a unit whose bytes are already banked is the
 * caller's business, not this module's.
 */
import type { DshTranscriptItem, DshToolResultItem } from './envelope.js';
import { isDshToolResultItem } from './envelope.js';
import { isReceiptShapeText } from './receipt-shape.js';

/** The named refusals (ISSUE-519; opencode's `OpencodeRetentionCode` plus ADR-0084's). */
export type DshRetentionCode = 'contained-in-live-result' | 'receipt-text-retained';

/** One candidate a retention rule keeps, with the fact that kept it. */
export interface DshRetentionVerdict {
  readonly code: DshRetentionCode;
  /** The live result whose exact text contains the candidate; null otherwise. */
  readonly containedInNodeId: string | null;
}

/**
 * The exact text of one live result, decoded once per item. The caller passes
 * one transcript array across a whole admission scan, so each result decodes at
 * most once even when many candidates consult it as a container.
 */
const textCache = new WeakMap<DshToolResultItem, string>();

function textOf(item: DshToolResultItem): string {
  const cached = textCache.get(item);
  if (cached !== undefined) return cached;
  const text = new TextDecoder().decode(item.bytes);
  textCache.set(item, text);
  return text;
}

/**
 * Why this node may not be removed, or `null` when it may.
 *
 *   - `receipt-text-retained` — the result is the receipt line the product wrote
 *     for an earlier removal (ADR-0084 decision 3); re-tabling it would ask the
 *     agent to decide a record, not content;
 *   - `contained-in-live-result` — the candidate's exact result text is a proper
 *     substring of another live result's exact text, so removing it frees no
 *     byte the model still holds. Equality is not containment: a byte-identical
 *     duplicate is left to the dedupe's own proof.
 *
 * A recall answer is not a case here: it is an ordinary result (ADR-0118), and
 * only the two rules above can keep it. A node that is not a live tool result is
 * not this rule's subject and clears.
 */
export function dshRetentionOf(
  nodeId: string, live: readonly DshTranscriptItem[],
): DshRetentionVerdict | null {
  const self = live.find((item): item is DshToolResultItem =>
    item.id === nodeId && isDshToolResultItem(item));
  if (self === undefined) return null;
  const text = textOf(self);
  if (isReceiptShapeText(text)) {
    return { code: 'receipt-text-retained', containedInNodeId: null };
  }
  if (text.length === 0) return null;
  const container = live.find((item): item is DshToolResultItem =>
    isDshToolResultItem(item) && item.id !== self.id
      && textOf(item).length > text.length && textOf(item).includes(text));
  return container === undefined
    ? null
    : { code: 'contained-in-live-result', containedInNodeId: container.id };
}
