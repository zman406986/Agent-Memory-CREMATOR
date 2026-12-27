
import type { LineRange, RecallId } from "../types/identity.js";
import type { PathEvidence } from "../types/transcript.js";
import { NONE_MATCHED } from "./assets-templates.js";

export {
  ENTRY_ASK_END_ANCHOR,
  KEEP_WHOLE_RULE, KEEP_WHOLE_SUMMARY,
  MODEL_FACING_STRINGS,
  PRUNE_ASK_JSONL_20_NOKEEPALL_FIRST_TARGET, PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_REPEAT,
  PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_SYSTEM_PROMPT, PRUNE_ASK_JSONL_20_NOKEEPALL_LATER_TARGET,
  PRUNE_ASK_JSONL_20_NOKEEPALL_REPEAT, PRUNE_ASK_JSONL_20_NOKEEPALL_SYSTEM_PROMPT,
  PRUNE_ASK_JSONL_20_SLOT,
  PRUNE_ASK_NOKEEPALL_SYSTEM_PROMPT,
  PRUNE_ASK_SYSTEM_PROMPT, PRUNE_ASK_TWO_OPTION_SYSTEM_PROMPT,
  RECALL_TOOL_DESCRIPTION,
} from "./assets-templates.js";

interface NegativeFactInput {
  readonly target: string;
  readonly entries: readonly PathEvidence[];
  readonly noneMatched?: string;
}

function oneLine(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/gu, " ");
}

export { oneLine };

export function negativeFact({
  target,
  entries,
  noneMatched = NONE_MATCHED,
}: NegativeFactInput): string {
  const label = oneLine(target);
  const sentence = oneLine(noneMatched);
  const misses = entries.filter((entry) => entry.outcome === "miss");
  if (misses.length === 0) return `[search: ${label}] ${sentence}`;

  const paths = misses.map((entry) => {
    const segments = [oneLine(entry.displayPath)];
    if (entry.title !== null && entry.title.length > 0) segments.push(oneLine(entry.title));
    if (entry.lineCount !== null) segments.push(`${entry.lineCount} lines`);
    if (entry.byteLength !== null) segments.push(`${entry.byteLength} bytes`);
    return segments.join(" · ");
  });
  return `[search: ${label}] not found in: ${paths.join(", ")}\n${sentence}`;
}

interface SpanMarkerInput {
  readonly shownLines: LineRange;
  readonly totalLines: number;
  readonly path: string;
  readonly recallId: RecallId;
}

export function spanMarker({
  shownLines,
  totalLines,
  path,
  recallId,
}: SpanMarkerInput): string {
  return `[Showing lines ${shownLines.startLine}–${shownLines.endLineInclusive} of ${totalLines} in ${path}. Full content restorable via necromancy ${recallId}.]`;
}

interface ReceiptLineInput {
  readonly path: string;
  readonly ranges: readonly LineRange[];
  readonly label: string | null;
  readonly recallId: RecallId | null;
}

const RECEIPT_SEPARATOR = " · ";

/** The machine marker a removal leaves where no tombstone text is written. */
export const REMOVED_MARKER = '{"cremator":"removed","v":1}';

function neutralizedReceiptPart(value: string): string {
  return oneLine(value).split(RECEIPT_SEPARATOR).join(" - ");
}

/** A null recall id means necromancy is off: the result is the marker, not a tombstone line. */
export function receiptLine({
  path,
  ranges,
  label,
  recallId,
}: ReceiptLineInput): string {
  if (recallId === null) return REMOVED_MARKER;
  const target = neutralizedReceiptPart(path);
  const span = ranges.length === 0
    ? ""
    : ` lines ${ranges.map(range => `${range.startLine}–${range.endLineInclusive}`).join(", ")}`;
  const topic = label === null ? "" : neutralizedReceiptPart(label).trim();
  const about = topic.length === 0 ? "" : ` — about: ${topic}`;
  const recall = `${RECEIPT_SEPARATOR}necromancy ${recallId}`;
  return `[not retained] ${target}${span}${about}${recall}`;
}
