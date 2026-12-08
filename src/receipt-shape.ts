/**
 * The receipt shape a removed unit leaves in place of its bytes (PRD §6.3).
 *
 * A receipt is one programmatic line — `[not retained] <path> <ranges> —
 * about: <label> · necromancy <recall id>` — written by the product, never by
 * the model. After ADR-0080 a one-line body is tableable, so the two-quotes
 * rule alone no longer keeps a receipt out of an ask table: this predicate is
 * the shape rule that does. ADR-0084 decision 3 keeps it in force when the
 * ledger behind that receipt is absent, which is exactly the upgraded session's
 * case.
 *
 * The test is exact rather than a prefix match: a row whose *whole* visible
 * text is one receipt line is the product's record and is never re-tabled. A
 * partially kept row — kept lines plus the receipt marker — holds content the
 * owner's re-table rule keeps eligible, so it is not this shape and stays
 * judged on its own bytes.
 */
const RECEIPT_LINE = /^\[not retained\] .+ · necromancy recall:sha256:[0-9a-f]{64}$/u;

/** The prefix every receipt line starts with; named for readers and tests. */
export const RECEIPT_LINE_PREFIX = '[not retained] ';

/** Whether the whole visible text is the receipt the product writes for a removal. */
export function isReceiptShapeText(text: string): boolean {
  const lines = text.split('\n');
  while (lines.length > 0 && (lines[lines.length - 1] ?? '') === '') lines.pop();
  if (lines.length !== 1) return false;
  const line = (lines[0] ?? '').endsWith('\r') ? (lines[0] ?? '').slice(0, -1) : lines[0] ?? '';
  return RECEIPT_LINE.test(line);
}
