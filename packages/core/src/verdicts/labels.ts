import { oneLine } from "../rules/assets.js";

/**
 * The receipt label cap the product advertises, in characters. It is the
 * owner's ruled 40 (research §4) and a constant, not configuration: the gate
 * tuning that once supplied it is gone (ADR-0028), and the manual forget
 * receipt is its only reader.
 */
export const RECEIPT_LABEL_CHAR_LIMIT = 40;

/**
 * The enforced label length: the advertised cap plus one quarter of hidden
 * headroom. Agents miscount their own output and retry in loops; the slack
 * absorbs the overshoot. 40 advertised is 50 enforced.
 */
export function enforcedLabelLimit(configured: number = RECEIPT_LABEL_CHAR_LIMIT): number {
  return Math.ceil(configured * 5 / 4);
}

/**
 * One line, trimmed. CR, LF, U+2028 and U+2029 collapse to a single space, so a
 * label cannot smuggle extra lines into a receipt.
 *
 * The forgetall descriptor has no length rule: the owner ruled on 2026-12-08
 * that "The product always accept any length, the 20/50 are just suggestions"
 * (ADR-0124). Nothing counts its words, refuses it, or cuts it. This one-line
 * collapse is the marker's shape, not a length rule; the character cap below
 * belongs to the manual forget request's own topic label (`labelIssue`), a
 * different field.
 */
export function normalizeLabel(label: string): string {
  return oneLine(label).trim();
}

/**
 * The length verdict for one label. Reported only after normalisation, and
 * counted in characters (code points), so one emoji is one character. An
 * empty normalised label is not a length failure: it means the floor receipt
 * line ships without a label.
 */
export function labelIssue(
  label: string, configured: number = RECEIPT_LABEL_CHAR_LIMIT,
): "label-too-long" | null {
  return [...normalizeLabel(label)].length > enforcedLabelLimit(configured)
    ? "label-too-long" : null;
}

