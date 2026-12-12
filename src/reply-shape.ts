/**
 * The judge reply's own shape, recorded on every answered table ask (ISSUE-792).
 *
 * The 2026-11-29 study of the recorded runs could not name why 104 of 490 asks
 * refused every row, because the reply text was never recorded. From this build
 * on the answered `prune-ask` line carries the reply's first and last 160
 * characters, its character and line counts, and one shape word decided here.
 * The excerpts are a recording bound on the journal line, never a cap on the
 * reply; the judge's reply is the model's answer about our table and holds no
 * secret beyond what the journal already does.
 *
 * The shape names are the study's vocabulary, decided from the text alone:
 *
 * - `empty` — no text, or nothing but whitespace;
 * - `fenced` — a markdown code fence opens the reply, whatever follows;
 * - `json-document` — the whole text parses as one JSON document (the recorded
 *   runs' contract, and the "one object with every key" drift the line ask
 *   still sees);
 * - `jsonl` — the whole does not parse, but every unit the reader reads is one
 *   JSON object: one object per line under the shipped tolerance for missing
 *   final `}` closers (ISSUE-792), and a line holding several joined objects
 *   split into those objects (ISSUE-803), so a reply that reads also names
 *   itself `jsonl`;
 * - `prose-mixed` — at least one line is one JSON object and at least one is
 *   not: prose around the table, or one broken line among good ones;
 * - `unparsable` — no line is JSON at all.
 *
 * Pure and deterministic: same text, same fields; nothing is read, written or
 * mutated.
 */

import { jsonl20AnswerLinesOf } from '@cremator/core';

/** The shape words one ask's reply can be named with. */
export type ReplyShapeName =
  | 'jsonl' | 'json-document' | 'fenced' | 'prose-mixed' | 'empty' | 'unparsable';

/** The excerpt size: how much of the reply one journal line records. */
const REPLY_EXCERPT_CHARS = 160;

/** Everything the ask journal records about one reply's shape. */
export interface ReplyShapeFields {
  /** The reply's first 160 characters, verbatim. */
  readonly replyHead: string;
  /** The reply's last 160 characters, verbatim. */
  readonly replyTail: string;
  /** The reply's whole character count. */
  readonly replyChars: number;
  /** The reply's non-blank line count. */
  readonly replyLines: number;
  /** One shape word for the reply, decided by `replyShapeOf`. */
  readonly replyShape: ReplyShapeName;
}

/** Reads one reply's shape and excerpts, as the ask journal records them. */
export function replyShapeOf(text: string): ReplyShapeFields {
  const trimmed = text.trim();
  const lines = trimmed === ''
    ? []
    : trimmed.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '');
  let shape: ReplyShapeName;
  if (lines.length === 0) shape = 'empty';
  else if (trimmed.startsWith('```')) shape = 'fenced';
  else if (parsesAsWholeDocument(trimmed)) shape = 'json-document';
  else {
    // The probe reads the reader's own line units (ISSUE-803): blanks dropped,
    // the one trailing anchor echo skipped, and a line holding several joined
    // objects split into its objects — a reply the reader reads names itself
    // `jsonl`, never `unparsable`. A reply that echoes only the anchor leaves
    // zero units: `every` over none would be vacuously true, so the empty read
    // names itself `unparsable` — the same text the reader refuses
    // `answer-unreadable` (V-01). `replyLines` above stays the raw non-blank
    // count the journal always recorded.
    const read = jsonl20AnswerLinesOf(text).map(line => parsesAsObjectLine(line));
    shape = read.length > 0 && read.every(entry => entry) ? 'jsonl'
      : read.some(entry => entry) ? 'prose-mixed'
      : 'unparsable';
  }
  return {
    replyHead: text.slice(0, REPLY_EXCERPT_CHARS),
    replyTail: text.slice(-REPLY_EXCERPT_CHARS),
    replyChars: text.length,
    replyLines: lines.length,
    replyShape: shape,
  };
}

/** True when the whole text parses as one JSON document. */
function parsesAsWholeDocument(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when one line is one JSON object, under the shipped reader's own
 * tolerance: a line that fails only for its missing final `}` closers is re-read
 * after appending exactly the still-open object count, braces inside strings
 * never counted (ISSUE-792).
 */
function parsesAsObjectLine(line: string): boolean {
  let candidate: unknown;
  try {
    candidate = JSON.parse(line);
  } catch {
    const open = openObjectDepthOf(line);
    if (open <= 0) return false;
    try {
      candidate = JSON.parse(line + '}'.repeat(open));
    } catch {
      return false;
    }
  }
  return candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate);
}

/** The still-open `{` objects in `line`, ignoring every brace inside a string. */
function openObjectDepthOf(line: string): number {
  let depth = 0;
  let inString = false;
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at];
    if (inString) {
      if (char === '\\') at += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
  }
  return depth;
}
