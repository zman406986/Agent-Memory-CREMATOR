/**
 * The renderers and the re-export surface for the model-facing copy.
 *
 * The copy itself — the marker and receipt templates, the inventory and the
 * shipped prompts — lives in `./assets-templates.ts`; every name it exports is
 * re-exported here, so `rules/assets.js` stays the one import site for callers
 * and for `index.ts`.
 */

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
  // Callers may supply the sentence explicitly; the PRD copy is the default.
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
  /** Empty means the whole node is not retained: no range segment ships. */
  readonly ranges: readonly LineRange[];
  /** Absent or blank ships the floor line without the model's description. */
  readonly label: string | null;
  readonly recallId: RecallId;
}

/**
 * The separator between a receipt's parts. A path or label comes from the host,
 * so it can spell this sequence itself; `neutralizedReceiptPart` keeps the
 * rendered line at one marker (ISSUE-911).
 */
const RECEIPT_SEPARATOR = " · ";

/**
 * One receipt part's text, one line and unable to spell the receipt's own
 * separator (ISSUE-911): every ` · ` becomes ` - `. A path like
 * `a · necromancy b` therefore cannot add a second `· necromancy` marker, so
 * the line parses back to exactly one receipt.
 */
function neutralizedReceiptPart(value: string): string {
  return oneLine(value).split(RECEIPT_SEPARATOR).join(" - ");
}

/**
 * The programmatic line that replaces a forgotten unit (PRD §6.3). It states
 * only "not retained": unselected content is not condemned. Path and label are
 * collapsed to one line and their separator neutralized so a receipt can never
 * grow extra lines or a second recall marker.
 */
export function receiptLine({
  path,
  ranges,
  label,
  recallId,
}: ReceiptLineInput): string {
  const target = neutralizedReceiptPart(path);
  // One <ranges> segment: `lines X–Y`, comma-joined when the spans are disjoint.
  const span = ranges.length === 0
    ? ""
    : ` lines ${ranges.map(range => `${range.startLine}–${range.endLineInclusive}`).join(", ")}`;
  const topic = label === null ? "" : neutralizedReceiptPart(label).trim();
  const about = topic.length === 0 ? "" : ` — about: ${topic}`;
  return `[not retained] ${target}${span}${about}${RECEIPT_SEPARATOR}necromancy ${recallId}`;
}
