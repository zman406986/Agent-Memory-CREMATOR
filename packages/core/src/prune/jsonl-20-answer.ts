/**
 * Reading the bulk table's `jsonl-20-nokeepall` answer (ISSUE-143; shipped by
 * ISSUE-183; ADR-0040; the per-row reading restored by ISSUE-187).
 *
 * One answer is one JSON object per line, one row per object: the key is that
 * row's index as a decimal string, the value is that row's verdict, an object
 * with exactly one action key (`forgetall`, `keeplines`) and a sibling
 * `forgotten` when the row forgets. This module turns that text into exactly
 * one result per assigned index, so a bad line costs its own row and nothing
 * else.
 *
 * EVERY line is read on its own, and a line's defect refuses its own row only:
 *
 * - a line that holds SEVERAL objects joined beside each other is split into
 *   those objects first, and each piece is read as its own line (ISSUE-803): a
 *   string-aware scan finds the complete top-level objects — braces and
 *   everything else inside a quoted string never count — and only whitespace may
 *   sit between them; every other line is read whole, exactly as before, so
 *   splitting changes nothing for an answer that is already one object per line;
 * - one object whose every top-level key is an assigned index and every value a
 *   plain object is the judge's whole answer wrapped once
 *   (`{"1":{...},"2":{...}}` — the 2026-11-29 live shape): each row inside is
 *   read through the same verdict reader as a one-row line (ISSUE-803). A
 *   stranger key, a non-object value or a repeated index on that line keeps the
 *   whole-line refusal — the verdict is never applied beside an extra key;
 * - a line whose only defect is its missing final `}` closers is re-read after
 *   appending exactly the still-open object count — braces inside strings are
 *   never counted, and no other character is added, changed or removed
 *   (ISSUE-792); a line that still does not parse but spells its leading
 *   `"<index>":` key refuses THAT row `answer-unreadable`; a line that does not
 *   parse and names no assigned row moves no unit, so the row it would have
 *   answered falls to `missing-index` (which keeps it too);
 * - one object carrying two or more top-level keys names more than one row on
 *   one line, so every assigned index it names is refused `mixed-keys` — the
 *   index-keyed verdict is never applied beside an extra key (the prompt's
 *   rule 7: "Add no other rows, keys, or text");
 * - a repeated index still supersedes its earlier reading and refuses that row
 *   `duplicate-index`. `JSON.parse` collapses two equal top-level keys to the
 *   last value, so the raw line is scanned as well: a line that spells the same
 *   assigned index twice is refused `duplicate-index`, never read last-wins.
 *
 * The ONLY whole-answer refusal left is an answer that carries no verdict at
 * all: no line parses as a JSON object and no line names a row of this ask —
 * empty, blank or whitespace-only text, prose, or only the trailing anchor.
 * Blank lines beside a real verdict are ignored, and ONE trailing line that
 * starts with `[[entry-ask-end:` is ignored; every other line is read on its
 * own.
 *
 * `lineCounts` is the per-row `L` the table showed. It is required for a
 * `keeplines` row: its bounds are checked against that row's own count, and a
 * missing count is a caller bug (a `RangeError`), never a silently unchecked
 * range. A count that is present but unprovable — the zero, negative or
 * non-integer the table already shows as `[0 lines]` — is not missing: that row
 * refuses `spans-outside-result` and keeps, so one such row never ends the whole
 * answer (ISSUE-562). A forgotten value has no length rule: the prompt suggests
 * under 50 words and the reader accepts any length (owner ruling 2026-12-08,
 * ADR-0124), so `summary-too-long` is retired here and nothing raises it.
 *
 * The action KEY is read case- and plural-insensitively (ISSUE-515):
 * `KEEPLINES`, `keepline`, `KEEPline` and `keepLines` are one action, through
 * `normalizeActionKey`. The prompt still teaches the canonical spelling, and a
 * true misspelling (`kleplines`) stays out. Two action keys that normalize to
 * one action are still two keys and still refused `mixed-keys`.
 *
 * The behaviour is the simulator's `jsonl20RowsOf`
 * (`dev/sim/sim-batch-grammar.mjs:506-680`) ported without a wording change to
 * the refusal rules. Pure and deterministic: same text, same indices, same
 * counts, same reading; nothing is mutated and nothing is added.
 */

import { normalizeTwoVerdictAnswer } from "./two-verdict.js";
import { normalizeActionKey } from "../verdicts/action-keys.js";
import type { EntryAnswer } from "../verdicts/entry-wire.js";

/** The prefix of the one trailing anchor line an answer may carry. */
export const JSONL_20_CLOSING_PREFIX = "[[entry-ask-end:";

/** The three actions a verdict may carry. */
const JSONL_20_ACTIONS: readonly string[] = Object.freeze(["keepall", "forgetall", "keeplines"]);

/**
 * Every refusal a row or answer can earn. `action-not-in-grammar`,
 * `summary-too-long` and `malformed-row` are the product's own names (the last
 * for a `forgetall` that is not exactly `true`); the rest are this grammar's
 * line-oriented codes. Each keeps the row it names.
 *
 * `unknown-index` is listed for the vocabulary's completeness but is a
 * REJECTION, not a row refusal: it names no assigned row, so it moves no unit.
 */
export const JSONL_20_REFUSAL_CODES = Object.freeze([
  "answer-unreadable", "unknown-index", "duplicate-index", "missing-index",
  "action-not-in-grammar", "malformed-row", "mixed-keys",
  "both-forgotten-and-summary", "summary-missing",
  "summary-too-long", "bad-range", "ranges-unordered", "spans-outside-result",
] as const);

/** Every code the reader can name, on a row or on a key. */
export type Jsonl20RefusalCode = (typeof JSONL_20_REFUSAL_CODES)[number];

/** The codes a refused ROW can carry; `unknown-index` addresses no row. */
export type Jsonl20RowRefusalCode = Exclude<Jsonl20RefusalCode, "unknown-index">;

/** One row's reading: the entry answer to apply, or the refusal that keeps it. */
export type Jsonl20RowResult =
  | {
    readonly index: number;
    readonly status: "answered";
    readonly answer: EntryAnswer;
    /**
     * ADR-0127: the answer's `keeplines` named a line past this row's own count,
     * so the row's answer is the whole row. The journal counts it; the apply path
     * sees an ordinary `keepall`.
     */
    readonly keptWhole?: true;
  }
  | {
    readonly index: number;
    readonly status: "refused";
    readonly code: Jsonl20RowRefusalCode;
    /** The fixed sentence for this code, for a journal's detail slot. */
    readonly message: string;
  };

/** A key the answer carried that names no row of this ask; no row is affected. */
export interface Jsonl20Rejection {
  readonly key: string;
  /** The key read as an index, or null when it is not a canonical integer. */
  readonly index: number | null;
  readonly code: "unknown-index";
  readonly message: string;
}

/** One reading: one row per assigned index in the ask's order, plus stray keys. */
export interface Jsonl20Reading {
  readonly rows: readonly Jsonl20RowResult[];
  readonly rejected: readonly Jsonl20Rejection[];
}

/**
 * Reads one answer into one result per assigned index.
 *
 * The returned rows follow `indices`' own order, never the answer's line order,
 * and every assigned index appears exactly once: an unanswered row is
 * `missing-index`, and a repeated key supersedes its earlier reading and refuses
 * that row `duplicate-index`. Every line is read on its own, so one bad line
 * moves its own row and no other (ISSUE-187); only an answer that carries no
 * verdict at all — no readable object, no line naming a row — refuses as a whole.
 */
function readJsonl20Answer(
  text: string,
  indices: readonly number[],
  lineCounts: ReadonlyMap<number, number> = new Map(),
): Jsonl20Reading {
  const assigned = new Set(indices);
  const answered = new Map<number, EntryAnswer>();
  // ADR-0127: rows the reader answered as the whole row because a span ran past
  // the row's own L. Kept beside `answered` so the row can carry the fact.
  const keptWhole = new Set<number>();
  const refusals = new Map<number, Jsonl20RowRefusalCode>();
  const rejected: Jsonl20Rejection[] = [];
  const unreadable = (): Jsonl20Reading => ({
    rows: indices.map(index => refused(index, "answer-unreadable")),
    rejected,
  });
  if (typeof text !== "string") return unreadable();
  const lines = jsonl20AnswerLinesOf(text);
  // Nothing left to read: an empty answer is not "every row missing", it is an
  // answer that carries no verdict at all.
  if (lines.length === 0) return unreadable();

  /**
   * A repeated index supersedes its earlier reading and refuses the row: the
   * same rule whether the second mention is a verdict, a broken line, or an
   * extra top-level key.
   */
  const claim = (index: number, code: Jsonl20RowRefusalCode): void => {
    answered.delete(index);
    keptWhole.delete(index);
    refusals.set(index, code);
  };
  const claimed = (index: number): boolean => answered.has(index) || refusals.has(index);
  /** A row refusal, or `duplicate-index` when that index was already named. */
  const refuseRow = (index: number, code: Jsonl20RowRefusalCode): void => {
    claim(index, claimed(index) ? "duplicate-index" : code);
  };
  // At least one line said something about a row: only an answer with none at
  // all is a whole-answer refusal.
  let readAnything = false;

  for (const line of lines) {
    let parsed: unknown;
    let readable = true;
    try {
      parsed = JSON.parse(line);
    } catch {
      // ISSUE-792: the only defect a line can make up by closing is its missing
      // final `}` closers (the stored draws' shape: every line but the last one
      // brace short). The re-read appends exactly the still-open object count
      // and accepts only a plain object; every other defect still refuses the
      // line exactly as below.
      const repaired = reparsedAfterClosingBraces(line);
      if (repaired === null) readable = false;
      else parsed = repaired;
    }
    if (!readable) {
      // The line is not JSON. Its leading `"<index>":` key, when it still
      // spells one, is the row it was meant for; otherwise it names no row and
      // moves no unit.
      const key = leadingKeyOf(line);
      const index = key === null ? null : decimalIndexOf(key);
      if (index !== null && assigned.has(index)) {
        readAnything = true;
        refuseRow(index, "answer-unreadable");
      }
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 0) continue;
    readAnything = true;
    // A line that spells the same top-level key twice is collapsed by
    // `JSON.parse` before `keys` is read, so only the raw text still carries the
    // duplicate. A repeated assigned index is refused as `duplicate-index`; its
    // last value is never applied.
    const repeated = repeatedAssignedIndexes(line, assigned);
    if (repeated.length > 0) {
      for (const index of repeated) refuseRow(index, "duplicate-index");
      // A multi-key line still refuses its OTHER assigned keys `mixed-keys`
      // (ISSUE-325); the repeated index stays claimed, so `refuseRow` below
      // keeps its `duplicate-index`. A single-key duplicate line is done here.
      if (keys.length === 1) continue;
    }
    if (keys.length > 1) {
      // ISSUE-803: the live judge wrapped every row object in ONE object on one
      // line: `{"1":{...},"2":{...},...}`. When every top-level key is an
      // assigned index and every value a plain object, that wrapper names its
      // rows as surely as one line per row, so each is read through the same
      // verdict reader. A stranger key, a non-object value, or a repeated index
      // on the raw line keeps the whole-line refusal below: the verdict is
      // still never applied beside an extra key (ISSUE-187; prompt rule 7).
      if (repeated.length === 0 && isWrappedRowObject(record, keys, assigned)) {
        readAnything = true;
        for (const key of keys) {
          const index = decimalIndexOf(key);
          if (index === null) continue;
          if (claimed(index)) {
            refuseRow(index, "duplicate-index");
            continue;
          }
          const reading = readingOfValue(record[key], lineCounts, index);
          if ("answer" in reading) {
            answered.set(index, reading.answer);
            if (reading.keptWhole === true) keptWhole.add(index);
          } else refusals.set(index, reading.code);
        }
        continue;
      }
      // One object naming more than one row: the prompt allows one row per
      // line, so every row it names is refused and kept, and no verdict beside
      // the extra key is applied (ISSUE-187; prompt rule 7).
      for (const key of keys) {
        const index = decimalIndexOf(key);
        if (index === null || !assigned.has(index)) continue;
        refuseRow(index, "mixed-keys");
      }
      continue;
    }
    const key = keys[0];
    if (key === undefined) continue;
    const index = decimalIndexOf(key);
    if (index === null || !assigned.has(index)) {
      rejected.push({
        key, index, code: "unknown-index",
        message: `Index ${JSON.stringify(key)} was not assigned by this ask;`
          + " no row is affected.",
      });
      continue;
    }
    if (claimed(index)) {
      refuseRow(index, "duplicate-index");
      continue;
    }
    const reading = readingOfValue(record[key], lineCounts, index);
    if ("answer" in reading) {
      answered.set(index, reading.answer);
      if (reading.keptWhole === true) keptWhole.add(index);
    } else refusals.set(index, reading.code);
  }
  // No line carried a verdict: prose, an empty answer, or only the anchor.
  if (!readAnything) return unreadable();
  const rows = indices.map((index): Jsonl20RowResult => {
    const answer = answered.get(index);
    if (answer !== undefined) {
      return {
        index, status: "answered", answer,
        ...(keptWhole.has(index) ? { keptWhole: true as const } : {}),
      };
    }
    return refused(index, refusals.get(index) ?? "missing-index");
  });
  return { rows, rejected };
}

/**
 * The units an answer is read with, in order: every non-blank trimmed
 * line, the one trailing anchor line removed, and every line that holds SEVERAL
 * joined top-level objects split into those objects (ISSUE-803). One object per
 * line yields exactly that line, so an answer in the shipped shape is unchanged;
 * other readers of the judge's reply split their lines through this same
 * function, never through their own.
 */
export function jsonl20AnswerLinesOf(text: string): readonly string[] {
  if (typeof text !== "string") return [];
  const lines = text.split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line.length > 0);
  // The runner's closing anchor is the ask's last line; a reply may echo it.
  if (lines.length > 0 && lines[lines.length - 1]?.startsWith(JSONL_20_CLOSING_PREFIX)) lines.pop();
  return lines.flatMap(line => joinedTopLevelObjectsOf(line));
}

/**
 * The top-level objects one line holds, in order (ISSUE-803). The scan counts
 * `{`/`}` only and is string-aware — a quoted string's braces, escapes and any
 * other content never count, so a brace or an escaped quote inside a summary
 * never splits anything. Complete objects may sit beside each other with only
 * whitespace between them (`}{`, `} {`); a scan that ends inside one more
 * object yields the complete pieces and the truncated tail as the last piece,
 * so the tail is closers-repaired or refused exactly as a standalone truncated
 * line is (ISSUE-792). Every other line — one object, prose, a scalar, junk
 * between objects — comes back whole, which is the reading this reader always
 * applied.
 */
function joinedTopLevelObjectsOf(line: string): readonly string[] {
  const pieces: string[] = [];
  let at = skipSpace(line, 0);
  let start = at;
  let depth = 0;
  let inString = false;
  let escaped = false;
  while (at < line.length) {
    const char = line[at];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      at += 1;
      continue;
    }
    if (char === '"') {
      // A quoted string at the top level is not a row-object piece: the line
      // stays the one unit it always was.
      if (depth === 0) return [line];
      inString = true;
      escaped = false;
      at += 1;
      continue;
    }
    if (depth === 0) {
      // Only `{` may open a piece; whitespace was skipped already, so any other
      // top-level character — a scalar, a bracket, a stray closer, prose —
      // leaves the line the one unit it always was.
      if (char !== "{") return [line];
      depth += 1;
      at += 1;
      continue;
    }
    if (char === "{") {
      depth += 1;
      at += 1;
      continue;
    }
    if (char === "}") {
      depth -= 1;
      at += 1;
      if (depth === 0) {
        pieces.push(line.slice(start, at));
        const next = skipSpace(line, at);
        if (next >= line.length) return pieces;
        // Pieces resume only at another object; anything else between them
        // keeps the line whole.
        if (line[next] !== "{") return [line];
        start = next;
        at = next;
        continue;
      }
      continue;
    }
    at += 1;
  }
  // The scan ended inside one value: a truncated tail. With complete pieces
  // beside it the tail rides as the last piece; with none, the whole line is
  // the one (truncated) unit the reader always read.
  if (pieces.length > 0) pieces.push(line.slice(start));
  return pieces.length > 0 ? pieces : [line];
}

/**
 * Whether one parsed object is the judge's whole answer wrapped once
 * (ISSUE-803): every top-level key is an ASSIGNED row index and every value a
 * plain object. Any stranger key or non-object value leaves the line to the
 * multi-key refusal.
 */
function isWrappedRowObject(
  record: Record<string, unknown>,
  keys: readonly string[],
  assigned: ReadonlySet<number>,
): boolean {
  return keys.every(key => {
    const value = record[key];
    const index = decimalIndexOf(key);
    return index !== null && assigned.has(index)
      && value !== null && typeof value === "object" && !Array.isArray(value);
  });
}

/**
 * Reads one `jsonl-20-nokeepall` answer. It is the shipped reading first, then
 * the one action this grammar removes: a `keepall` row is answered by the
 * reader (the wire knows it), so it becomes `action-not-in-grammar` and the unit
 * keeps. A whole-range `keeplines` — whatever its summary says — is normalized
 * to a clean `keepall` before it leaves the reader, so the apply path never sees
 * a both-ends keep. Every other shape is the shipped reading, including every
 * partial `keeplines` and every `forgetall`.
 *
 * `lineCounts` is required exactly where `readJsonl20Answer` requires it: for a
 * `keeplines` row, whose bounds are checked against that row's own L. The
 * grammar gate itself needs no count.
 */
export function readJsonl20NoKeepallAnswer(
  text: string,
  indices: readonly number[],
  lineCounts: ReadonlyMap<number, number> = new Map(),
): Jsonl20Reading {
  const reading = readJsonl20Answer(text, indices, lineCounts);
  return {
    rejected: reading.rejected,
    rows: reading.rows.map(row => noKeepallRow(row, lineCounts)),
  };
}

/** One shipped reading under the no-keepall grammar, row by row. */
function noKeepallRow(
  row: Jsonl20RowResult,
  lineCounts: ReadonlyMap<number, number>,
): Jsonl20RowResult {
  if (row.status !== "answered") return row;
  if (row.answer.action === "keepall") {
    // ADR-0127: the reader's own keep-whole for a span past the row's end is not
    // the `keepall` action this grammar does not offer; it stays answered.
    if (row.keptWhole === true) return row;
    return refused(row.index, "action-not-in-grammar");
  }
  if (row.answer.action !== "keeplines") return row;
  // `readJsonl20Answer` already demanded this count for a keeplines row, so a
  // missing one here is the same caller bug, named the same way.
  const total = lineCounts.get(row.index);
  if (total === undefined) {
    throw new RangeError(`the jsonl-20 reader needs index ${String(row.index)}'s line count`);
  }
  const normalized = normalizeTwoVerdictAnswer(row.answer, total);
  return normalized.status === "answered"
    ? {
      index: row.index, status: "answered", answer: normalized.answer,
      ...(normalized.keptWhole === true ? { keptWhole: true as const } : {}),
    }
    : refused(row.index, normalized.code);
}

/** One refusal row, carrying the fixed sentence for its code. */
function refused(index: number, code: Jsonl20RowRefusalCode): Jsonl20RowResult {
  return { index, status: "refused", code, message: jsonl20MessageOf(code) };
}

/** One refusal's sentence, for the run record's detail slot. */
function jsonl20MessageOf(code: Jsonl20RefusalCode): string {
  if (code === "answer-unreadable") {
    // One sentence for both uses: a single line that would not read as one JSON
    // object (ISSUE-187), and the whole-answer case, where every row says it.
    return "A line is not one JSON object; the row is kept.";
  }
  if (code === "unknown-index") return "That index was not assigned by this ask; no row is affected.";
  if (code === "duplicate-index") return "That index appears more than once; the row is kept.";
  if (code === "missing-index") return "No decision was given for that index; the row is kept.";
  if (code === "malformed-row") {
    return "The forgetall flag is not exactly true; the row is kept.";
  }
  if (code === "mixed-keys") {
    return "The decision had more than one action key or an extra key; the row is kept.";
  }
  if (code === "both-forgotten-and-summary") {
    return "The decision had both forgotten and summary; the row is kept.";
  }
  if (code === "summary-missing") {
    return "The decision had no forgotten value (legacy summary is accepted); the row is kept.";
  }
  if (code === "summary-too-long") {
    // Retired 2026-12-08 (ADR-0124): no length is refused, so no reader raises
    // this. The sentence stays for a journal written before that ruling.
    return "The forgotten value was measured against a length rule this build no longer applies; the row is kept.";
  }
  if (code === "bad-range") {
    return "keeplines is not an array of positive [start,end] integer pairs; the row is kept.";
  }
  if (code === "ranges-unordered") {
    return "keeplines ranges are not strictly ascending and non-overlapping; the row is kept.";
  }
  if (code === "spans-outside-result") {
    return "keeplines names a line past that row's own line count; the row is kept.";
  }
  return "The decision used an action this grammar does not offer; the row is kept.";
}

/** A canonical row index: a positive decimal string, never "01" or "1.5". */
function decimalIndexOf(key: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(key)) return null;
  const index = Number(key);
  return Number.isSafeInteger(index) ? index : null;
}

/**
 * One line re-read after appending only the `}` closers it is missing
 * (ISSUE-792). The count is the line's still-open `{` objects, scanned while
 * ignoring every brace inside a string; no other character is added, changed or
 * removed. The result is accepted only when it parses to one plain object;
 * `null` means the line is rejected exactly as before the re-read.
 */
function reparsedAfterClosingBraces(line: string): Record<string, unknown> | null {
  const open = openObjectDepthOf(line);
  if (open <= 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line + "}".repeat(open));
  } catch {
    return null;
  }
  return parsed === null || typeof parsed !== "object" || Array.isArray(parsed)
    ? null
    : parsed as Record<string, unknown>;
}

/** The still-open `{` objects in `line`, ignoring every brace inside a string. */
function openObjectDepthOf(line: string): number {
  let depth = 0;
  let inString = false;
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at];
    if (inString) {
      if (char === "\\") at += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") depth -= 1;
  }
  return depth;
}

/**
 * The first top-level key a line that does not parse still spells, e.g.
 * `{"2":{"keepall":true "forgotten":"x"}}` — a missing comma no closing run can
 * repair — reads `"2"`. Only an unescaped simple key can be a canonical index,
 * so the match needs no unescaping; every other shape returns null and the line
 * names no row.
 */
function leadingKeyOf(line: string): string | null {
  const match = /^\{\s*"([^"\\]*)"/u.exec(line);
  return match?.[1] ?? null;
}

/**
 * The assigned row indices this line's top-level keys repeat. `JSON.parse` keeps
 * only the last value of a repeated key, so the raw text is the only witness.
 * The line already parsed as one JSON object; `null` from the scanner means its
 * member structure could not be followed, and then no duplicate is claimed (the
 * parsed object stays authoritative). Keys are decoded with `JSON.parse`, so an
 * escaped spelling and its literal are one key.
 */
function repeatedAssignedIndexes(line: string, assigned: ReadonlySet<number>): readonly number[] {
  const keys = topLevelKeysOf(line);
  if (keys === null) return [];
  const seen = new Set<string>();
  const repeated = new Set<number>();
  for (const key of keys) {
    if (seen.has(key)) {
      const index = decimalIndexOf(key);
      if (index !== null && assigned.has(index)) repeated.add(index);
    } else {
      seen.add(key);
    }
  }
  return [...repeated];
}

/**
 * The top-level keys a JSON object line spells, in source order including
 * repeats. Values are skipped structurally (strings, escapes and nested
 * brackets), so a key inside a value is never read as a member. `null` means the
 * text is not one object whose members could all be followed.
 */
function topLevelKeysOf(line: string): readonly string[] | null {
  let at = skipSpace(line, 0);
  if (line[at] !== "{") return null;
  at = skipSpace(line, at + 1);
  const keys: string[] = [];
  if (line[at] === "}") return skipSpace(line, at + 1) === line.length ? keys : null;
  while (at < line.length) {
    if (line[at] !== '"') return null;
    const end = stringEnd(line, at);
    if (end < 0) return null;
    let key: unknown;
    try {
      key = JSON.parse(line.slice(at, end));
    } catch {
      return null;
    }
    if (typeof key !== "string") return null;
    keys.push(key);
    at = skipSpace(line, end);
    if (line[at] !== ":") return null;
    at = skipValue(line, skipSpace(line, at + 1));
    if (at < 0) return null;
    at = skipSpace(line, at);
    if (line[at] === ",") {
      at = skipSpace(line, at + 1);
      continue;
    }
    if (line[at] !== "}") return null;
    return skipSpace(line, at + 1) === line.length ? keys : null;
  }
  return null;
}

/** The index after whitespace from `at`. */
function skipSpace(text: string, at: number): number {
  let cursor = at;
  while (cursor < text.length && /\s/u.test(text[cursor] as string)) cursor += 1;
  return cursor;
}

/** The index just past the JSON string starting at `at`, or -1 when unterminated. */
function stringEnd(text: string, at: number): number {
  let cursor = at + 1;
  while (cursor < text.length) {
    const char = text[cursor];
    if (char === "\\") {
      cursor += 2;
      continue;
    }
    if (char === '"') return cursor + 1;
    cursor += 1;
  }
  return -1;
}

/** The index just past the JSON value starting at `at`, or -1. */
function skipValue(text: string, at: number): number {
  const head = text[at];
  if (head === '"') return stringEnd(text, at);
  if (head === "{" || head === "[") {
    let depth = 0;
    let cursor = at;
    while (cursor < text.length) {
      const char = text[cursor];
      if (char === '"') {
        const end = stringEnd(text, cursor);
        if (end < 0) return -1;
        cursor = end;
        continue;
      }
      if (char === "{" || char === "[") depth += 1;
      else if (char === "}" || char === "]") {
        depth -= 1;
        if (depth === 0) return cursor + 1;
      }
      cursor += 1;
    }
    return -1;
  }
  let cursor = at;
  while (cursor < text.length && text[cursor] !== "," && text[cursor] !== "}"
    && text[cursor] !== "]") cursor += 1;
  return cursor;
}

/**
 * One line's verdict. `mixed-keys` is any second action key or any key other
 * than the action and `forgotten` (legacy alias `summary`); `action-not-in-grammar`
 * is no action key at
 * all, an action this grammar does not offer, or a `keepall` that is not
 * exactly `true`; `malformed-row` is a `forgetall` that is not exactly `true`.
 * Keys are matched through `normalizeActionKey`, and the payload is read from
 * the key's own raw spelling.
 */
function readingOfValue(
  value: unknown,
  lineCounts: ReadonlyMap<number, number>,
  index: number,
): { readonly answer: EntryAnswer; readonly keptWhole?: true }
  | { readonly code: Jsonl20RowRefusalCode } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { code: "action-not-in-grammar" };
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  // A key that names an action in any case, singular or plural, is an action
  // key. `summary` is not one and is never normalized.
  const actionKeys = keys.filter(key => normalizeActionKey(key) !== null);
  if (actionKeys.length === 0) return { code: "action-not-in-grammar" };
  // Two action keys stay two keys even when they normalize to one action.
  if (actionKeys.length > 1) return { code: "mixed-keys" };
  const rawAction = actionKeys[0];
  if (rawAction === undefined) return { code: "action-not-in-grammar" };
  const action = normalizeActionKey(rawAction);
  if (action === null || !JSONL_20_ACTIONS.includes(action)) {
    return { code: "action-not-in-grammar" };
  }
  if (keys.some(key => key !== rawAction && key !== "forgotten" && key !== "summary")) {
    return { code: "mixed-keys" };
  }
  const descriptors = keys.filter(key => key === "forgotten" || key === "summary");
  if (descriptors.length > 1) return { code: "both-forgotten-and-summary" };
  const payload = record[rawAction];
  if (action === "keepall") {
    if (keys.length !== 1) return { code: "mixed-keys" };
    return payload === true
      ? { answer: { action: "keepall" } }
      : { code: "action-not-in-grammar" };
  }
  if (action === "forgetall" && payload !== true) return { code: "malformed-row" };
  // `forgotten` is the canonical wire key; `summary` is the legacy alias.
  const summary = record["forgotten"] ?? record["summary"];
  if (typeof summary !== "string") return { code: "summary-missing" };
  // No length rule: any forgotten value is kept whole (owner ruling 2026-12-08, ADR-0124).
  if (action === "forgetall") return { answer: { action: "forgetall", summary } };
  return readingOfKeeps(payload, summary, lineCounts, index);
}

/**
 * `keeplines`' payload: pairs of positive integers, strictly ascending and
 * non-overlapping, each inside 1..L. Shape and type are `bad-range`, order or
 * overlap is `ranges-unordered`, and an all-lines pair keeps the whole row. A
 * row whose count the ask tabled as `[0 lines]` (a zero, a negative or a
 * non-integer) has no span inside `1..0`, so it is `spans-outside-result` and
 * keeps (ISSUE-562). ADR-0127: a span that runs past L is not a refusal — the
 * row is answered as the whole row, marked `keptWhole`, and no correction turn
 * pays for it.
 */
function readingOfKeeps(
  payload: unknown,
  summary: string,
  lineCounts: ReadonlyMap<number, number>,
  index: number,
): { readonly answer: EntryAnswer; readonly keptWhole?: true }
  | { readonly code: Jsonl20RowRefusalCode } {
  if (!Array.isArray(payload) || payload.length === 0) return { code: "bad-range" };
  const pairs: { readonly from: number; readonly to: number }[] = [];
  for (const pair of payload) {
    if (!Array.isArray(pair) || pair.length !== 2) return { code: "bad-range" };
    const from: unknown = pair[0];
    const to: unknown = pair[1];
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return { code: "bad-range" };
    if ((from as number) < 1 || (to as number) < (from as number)) return { code: "bad-range" };
    pairs.push({ from: from as number, to: to as number });
  }
  const total = lineCountOf(lineCounts, index);
  // A count the ask tabled as `[0 lines]` proves no span: nothing lies inside
  // `1..0`, so this row refuses and keeps, never ends the whole answer
  // (ISSUE-562).
  if (!Number.isSafeInteger(total) || total < 1) return { code: "spans-outside-result" };
  // ADR-0127 (owner, 2026-12-08: "auto accept a range greater than what a file
  // has, just keeping the whole file"): a span whose end runs past L keeps the
  // row whole. A span that starts past L is such a span, so it lands here too.
  if (pairs.some(pair => pair.to > total)) return { answer: { action: "keepall" }, keptWhole: true };
  for (let at = 1; at < pairs.length; at += 1) {
    const previous = pairs[at - 1];
    const current = pairs[at];
    if (previous !== undefined && current !== undefined && current.from <= previous.to) {
      return { code: "ranges-unordered" };
    }
  }
  return { answer: { action: "keeplines", ranges: pairs, summary } };
}

/**
 * One row's L, or a caller bug: a row with NO count at all throws, because the
 * reader never guesses a count. A count that is present but unprovable — a
 * zero, a negative from an inverted `lineRange`, or a non-integer — is NOT a
 * missing one: the ask tabled that row as `[0 lines]` (ISSUE-334, ISSUE-369), so
 * `readingOfKeeps` refuses the row instead of ending the whole answer
 * (ISSUE-562).
 */
function lineCountOf(lineCounts: ReadonlyMap<number, number>, index: number): number {
  const total = lineCounts.get(index);
  if (total === undefined) {
    throw new RangeError(`the jsonl-20 reader needs index ${String(index)}'s line count`);
  }
  return total;
}
