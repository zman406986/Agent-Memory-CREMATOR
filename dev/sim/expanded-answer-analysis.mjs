#!/usr/bin/env node
/**
 * What the tabled-ask answer was confused about (EXPERIMENT, ISSUE-655; design
 * `docs/plans/2026-11-28-expanded-scope-dsh/design.md` §7).
 *
 * THE QUESTION. The expanded-scope lane asks one table to carry three kinds of
 * unit (tool results, tool-call arguments, the model's own reasoning). A refused
 * row is evidence, but the reader's code alone does not say WHAT the model got
 * wrong: it may have written prose instead of JSONL, one JSON array, one object
 * for every row, an index off by one, an action the grammar does not offer, a
 * line past a row's L, a missing or too-long summary, or the `NOT VISIBLE`
 * answer ISSUE-652 recorded. This lane reads the answer text ALREADY CAPTURED on
 * a replay record and names that confusion per row and per kind. It sends
 * nothing, opens no socket, reads no key and calls no provider.
 *
 * THE INPUT is the replay record's own shape, whichever lane wrote it:
 * `firstContent` (the depth-table lane) or `answer.text` (the expanded-ask
 * lane); the table's `rowMap[]` (or `rows[]`/`askRows[]`) for each row's index,
 * kind, call and line count; and `rowResults[]` for the status and code the run
 * recorded. A record with only `kinds` blocks still yields a per-kind summary,
 * labelled as summary-only. The synthetic tests need no live data.
 *
 * THE CLASSES. Every refused row carries exactly one:
 *
 *   empty                 the answer carried no verdict at all
 *   not-json              prose with no JSON object anywhere
 *   json-array            one JSON array at the top
 *   prose-around-json     a JSON object exists, but not as one line of its own
 *   wrong-wrapper         rows wrapped in another object, or several rows on one line
 *   unknown-index         a key naming no row of this ask (a rejection, not a row)
 *   missing-index         no verdict for that row
 *   duplicate-index       the same row named twice
 *   action-not-in-grammar an action this grammar does not offer (e.g. keepall here)
 *   summary-missing       a forgetting verdict with no summary
 *   summary-too-long      the summary runs past the reader's 30-word tolerance
 *   spans-outside-result  keeplines names a line past that row's own L
 *   ranges-unordered      keeplines ranges are not strictly ascending
 *   malformed-row         a line addressed to the row that is not one JSON object
 *   reasoning-not-visible the exact `NOT VISIBLE` / no-quote shape (ISSUE-652)
 *   other                 a refusal this lane cannot attribute
 *
 * An ANSWERED row carries `class: null`: it had no confusion. The part groups
 * say what KIND of thing went wrong: format, index, action, range, summary,
 * visibility, row shape, or other.
 *
 * THE SOURCE OF TRUTH. Codes come from the shipped reader
 * (`readJsonl20NoKeepallAnswer`), so the analysis cannot invent a code the
 * product would not, and every refused row it returns carries the reader's own
 * sentence. A
 * recorded `rowResults[]` entry wins on STATUS; when it agrees with the raw
 * text the finer reader code is used, so a record that stored a collapsed bulk
 * code still gets the specific class. Raw text is never rewritten and evidence
 * is the first offending line, bounded to 200 characters.
 *
 * CLI:
 *   node dev/sim/expanded-answer-analysis.mjs --record <file>[,<file>] [--json]
 *        [--grammar jsonl-20-nokeepall]
 *
 * `--record` may repeat; a file may hold one record, an array of records, or a
 * send summary with a `records[]` array. The live run invokes it on each
 * `scratchpad/launch/2026-11-28-sim-tail-skip/<run>-r<round>/draw-NN.json` or on
 * that flight's `send-summary.json`; scratchpad is disposable and never
 * committed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  jsonl20AnswerLinesOf, readJsonl20NoKeepallAnswer,
} from '@cremator/core';
import { BULK_CODE_OF } from 'cremator-dsh';
import { optionsOf, parseDevArgs } from '../shared/args.mjs';

/** The analysis record's schema line. */
export const SCHEMA = 'racoons-expanded-answer-analysis/1';
/** The evidence bound the task names: the first offending line, 200 characters. */
export const EVIDENCE_MAX = 200;
/** The default grammar: the expanded lane asks under the two-verdict reader. */
export const DEFAULT_GRAMMAR = 'jsonl-20-nokeepall';
/** The grammar names this lane reads. */
export const GRAMMARS = Object.freeze(['jsonl-20-nokeepall']);
/** Every class, in the order a tie picks its top. */
export const CONFUSION_CLASSES = Object.freeze([
  'empty', 'not-json', 'json-array', 'prose-around-json', 'wrong-wrapper',
  'unknown-index', 'missing-index', 'duplicate-index', 'action-not-in-grammar',
  'summary-missing', 'summary-too-long', 'spans-outside-result', 'ranges-unordered',
  'malformed-row', 'reasoning-not-visible', 'other',
]);
/** The part each class belongs to, for "which part was it confused about". */
export const CLASS_PART = Object.freeze({
  empty: 'format',
  'not-json': 'format',
  'json-array': 'format',
  'prose-around-json': 'format',
  'wrong-wrapper': 'format',
  'unknown-index': 'index',
  'missing-index': 'index',
  'duplicate-index': 'index',
  'action-not-in-grammar': 'action',
  'summary-missing': 'summary',
  'summary-too-long': 'summary',
  'spans-outside-result': 'range',
  'ranges-unordered': 'range',
  'malformed-row': 'row',
  'reasoning-not-visible': 'visibility',
  other: 'other',
});
/** The part order a report prints. `none` is an answered row. */
export const PARTS = Object.freeze([
  'format', 'index', 'action', 'range', 'summary', 'visibility', 'row', 'other', 'none',
]);
/** The kind order the report prints; any other kind follows in its own name order. */
export const KIND_ORDER = Object.freeze(['tool-result', 'reasoning', 'tool-call-arguments']);
/** The depth-table lane slices its stored answer at this size. */
export const FIRST_CONTENT_MAX = 256 * 1024;
/** A row whose L the record does not state: no span can be proved OUTSIDE it. */
const UNKNOWN_LINE_COUNT = 1_000_000_000;

const NO_PARSE = Symbol('no-parse');
const VISIBLE = /NOT\s+VISIBLE/iu;
const CANONICAL_INDEX = /^[1-9][0-9]*$/u;
const LEADING_KEY = /^\{\s*"([^"\\]*)"/u;

/** The bulk code a finer reader code lands on (the product's own map). */
const PRODUCT_CODE_OF = (code) => (code === null ? null : BULK_CODE_OF[code] ?? code);

/** A class for a code the record stored without the raw text to inspect. */
const CLASS_BY_PRODUCT_CODE = Object.freeze({
  'answer-unreadable': 'other',
  'missing-index': 'missing-index',
  'duplicate-index': 'duplicate-index',
  'action-not-in-grammar': 'action-not-in-grammar',
  'malformed-row': 'malformed-row',
  'spans-outside-result': 'spans-outside-result',
});

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * A named refusal: a bad argument or an unreadable record. The CLI turns it
 * into exit 2; the analysis never throws on data it can describe instead.
 */
export class AnalysisRefusal extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'AnalysisRefusal';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Reading the record's own text and rows
// ---------------------------------------------------------------------------

/**
 * The answer text a record carries, with whether it was captured and whether
 * the recording truncated it. `firstContent` (depth lane) and `answer.text`
 * (expanded lane) are both accepted; nothing is reconstructed.
 */
export function answerTextInfoOf(record) {
  if (!isRecord(record)) return { text: '', present: false, truncated: false };
  if (typeof record.firstContent === 'string') {
    return {
      text: record.firstContent,
      present: true,
      truncated: record.firstContent.length >= FIRST_CONTENT_MAX
        || record.firstContentTruncated === true,
    };
  }
  if (isRecord(record.answer) && typeof record.answer.text === 'string') {
    return {
      text: record.answer.text,
      present: true,
      truncated: record.answer.truncated === true,
    };
  }
  if (typeof record.text === 'string') return { text: record.text, present: true, truncated: false };
  return { text: '', present: false, truncated: false };
}

/** The answer text as a plain string, or '' when the record captured none. */
export function answerTextOf(record) {
  return answerTextInfoOf(record).text;
}

/** The table rows the ask put at stake: `rowMap`, then `rows`, then `askRows`. */
export function rowDescriptorsOf(record) {
  if (!isRecord(record)) return [];
  const lists = [record.rowMap, record.rows, record.askRows];
  const list = lists.find((candidate) => Array.isArray(candidate)) ?? [];
  const rows = [];
  for (const [at, row] of list.entries()) {
    if (!isRecord(row)) continue;
    const index = Number(row.index);
    rows.push({
      index: Number.isSafeInteger(index) && index > 0 ? index : at + 1,
      kind: typeof row.kind === 'string' && row.kind !== '' ? row.kind : 'unknown',
      call: typeof row.call === 'string' ? row.call : null,
      lineCount: Number.isSafeInteger(row.lineCount) ? row.lineCount : null,
    });
  }
  return rows;
}

/** The per-index results the run recorded, keyed by index. */
function recordedResultsOf(record) {
  const list = isRecord(record) && Array.isArray(record.rowResults) ? record.rowResults : [];
  const map = new Map();
  for (const row of list) {
    if (!isRecord(row)) continue;
    const index = Number(row.index);
    if (Number.isSafeInteger(index)) map.set(index, row);
  }
  return map;
}

/**
 * Each row's own L, from the record. A row the ask tabled as `[0 lines]` gets
 * the product's sentinel 1 and is marked zero-line (the reader cannot span
 * `1..0`); a row whose L the record does not state gets a large sentinel, so no
 * span is called outside a range that was never stated.
 */
function lineCountsOf(rows) {
  const counts = new Map();
  const zeroLine = new Set();
  for (const row of rows) {
    const count = row.lineCount;
    if (Number.isSafeInteger(count) && count >= 1) counts.set(row.index, count);
    else if (Number.isSafeInteger(count) && count < 1) {
      zeroLine.add(row.index);
      counts.set(row.index, 1);
    } else counts.set(row.index, UNKNOWN_LINE_COUNT);
  }
  return { counts, zeroLine };
}

/** `JSON.parse`, with a sentinel so a failure is distinguishable from `null`. */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return NO_PARSE;
  }
}

function trimmed(text) {
  return typeof text === 'string' ? text.trim() : '';
}

/**
 * The lines the reader itself reads (ISSUE-803): trimmed, blanks dropped, the
 * one trailing `[[entry-ask-end:` echo removed, and a line holding several
 * joined objects split into its objects. Core owns every rule; this is a
 * delegate, so the analysis and the reader can never drift apart again.
 */
function bodyLines(text) {
  return jsonl20AnswerLinesOf(String(text ?? ''));
}

/** A canonical row index, or null (the reader refuses `01` and `1.5`). */
function canonicalIndex(key) {
  if (typeof key !== 'string' || !CANONICAL_INDEX.test(key)) return null;
  const index = Number(key);
  return Number.isSafeInteger(index) ? index : null;
}

/** Bound one line to the evidence cap. */
function bound(text) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  return value.length <= EVIDENCE_MAX ? value : value.slice(0, EVIDENCE_MAX);
}

/**
 * One object that wraps rows instead of one row per line: two or more
 * index keys, or a non-index key whose value is an object or array.
 */
function isWrapperObject(object) {
  const keys = Object.keys(object);
  if (keys.length === 0) return false;
  const numeric = keys.filter((key) => canonicalIndex(key) !== null);
  if (numeric.length >= 2) return true;
  return keys.some((key) => canonicalIndex(key) === null
    && (isRecord(object[key]) || Array.isArray(object[key])));
}

/** The first balanced JSON span inside a prose line, or null. */
function embeddedJsonOf(lines) {
  const joined = lines.join('\n');
  for (const [open, close] of [['{', '}'], ['[', ']']]) {
    const start = joined.indexOf(open);
    const end = joined.lastIndexOf(close);
    if (start < 0 || end <= start) continue;
    if (parseJson(joined.slice(start, end + 1)) === NO_PARSE) continue;
    return { line: lines.find((line) => line.includes(open)) ?? lines[0] };
  }
  return null;
}

/**
 * The answer's whole shape, from its text alone. This is what names a
 * whole-answer confusion (`empty`, `not-json`, `json-array`,
 * `prose-around-json`, `wrong-wrapper`, `not-visible`) before any row is read.
 * `evidence` is the first line that shows it.
 */
export function answerShapeOf(text) {
  const lines = bodyLines(text);
  if (lines.length === 0) return { shape: 'empty', evidence: '' };
  if (lines.every((line) => VISIBLE.test(line) && parseJson(line) === NO_PARSE)) {
    return { shape: 'not-visible', evidence: bound(lines[0]) };
  }
  const whole = parseJson(trimmed(text));
  if (Array.isArray(whole)) return { shape: 'json-array', evidence: bound(lines[0]) };
  if (isRecord(whole) && isWrapperObject(whole)) {
    return { shape: 'wrong-wrapper', evidence: bound(lines[0]) };
  }
  let objectLines = 0;
  let arrayLines = 0;
  let singleKeyLines = 0;
  let mixedLine = null;
  let firstArrayLine = null;
  for (const line of lines) {
    const parsed = parseJson(line);
    if (Array.isArray(parsed)) {
      arrayLines += 1;
      firstArrayLine ??= line;
      continue;
    }
    if (!isRecord(parsed)) continue;
    objectLines += 1;
    if (Object.keys(parsed).length === 1) singleKeyLines += 1;
    else mixedLine ??= line;
  }
  if (objectLines === 0 && arrayLines > 0) {
    return { shape: 'json-array', evidence: bound(firstArrayLine ?? lines[0]) };
  }
  if (objectLines === 0) {
    const embedded = embeddedJsonOf(lines);
    return embedded === null
      ? { shape: 'not-json', evidence: bound(lines[0]) }
      : { shape: 'prose-around-json', evidence: bound(embedded.line) };
  }
  if (singleKeyLines === 0 && mixedLine !== null) {
    return { shape: 'wrong-wrapper', evidence: bound(mixedLine) };
  }
  return { shape: 'jsonl', evidence: '' };
}

/** Every line that addresses one index (a parsed key, or a broken leading key). */
function linesNamedByIndex(lines, index) {
  const wanted = String(index);
  const out = [];
  for (const line of lines) {
    const parsed = parseJson(line);
    if (isRecord(parsed) && Object.hasOwn(parsed, wanted)) {
      out.push(line);
      continue;
    }
    const leading = LEADING_KEY.exec(line)?.[1];
    if (leading === wanted) out.push(line);
  }
  return out;
}

/** The first line that spells one rejected key, or null. */
function lineWithKey(lines, key) {
  for (const line of lines) {
    const parsed = parseJson(line);
    if (isRecord(parsed) && Object.hasOwn(parsed, key)) return line;
    if (line.includes(`"${key}"`)) return line;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Classifying one row
// ---------------------------------------------------------------------------

/**
 * One row's confusion, from its status, its reader code, the whole-answer
 * shape, and the line that addresses it. Status wins: an answered row has no
 * confusion unless the product refuses a zero-line keep.
 */
function confusionOfRow({ status, code, shape, line, zeroLine, action }) {
  if (status === 'answered') {
    return zeroLine && (action === 'keeplines' || action === 'keepall')
      ? 'spans-outside-result' : null;
  }
  if (code === 'answer-unreadable') {
    if (shape === 'not-visible') return 'reasoning-not-visible';
    if (line !== null && VISIBLE.test(line)) return 'reasoning-not-visible';
    // A line that starts with the row's own index but does not parse is a
    // malformed row, whatever the rest of the answer looks like.
    if (line !== null) return 'malformed-row';
    if (shape === 'empty') return 'empty';
    if (shape === 'not-json') return 'not-json';
    if (shape === 'json-array') return 'json-array';
    if (shape === 'prose-around-json') return 'prose-around-json';
    if (shape === 'wrong-wrapper') return 'wrong-wrapper';
    return 'other';
  }
  if (code === 'missing-index') {
    return shape === 'wrong-wrapper' ? 'wrong-wrapper' : 'missing-index';
  }
  if (code === 'duplicate-index') return 'duplicate-index';
  if (code === 'action-not-in-grammar') return 'action-not-in-grammar';
  if (code === 'summary-missing') return 'summary-missing';
  if (code === 'summary-too-long') return 'summary-too-long';
  if (code === 'spans-outside-result') return 'spans-outside-result';
  if (code === 'ranges-unordered') return 'ranges-unordered';
  if (code === 'malformed-row' || code === 'bad-range'
    || code === 'both-forgotten-and-summary') return 'malformed-row';
  if (code === 'mixed-keys') return 'wrong-wrapper';
  return 'other';
}

/** The refusal sentence for a code, as the reader states it. */
function messageOf(code, readerMessage) {
  if (code === null) return 'No refusal code was recorded for this row.';
  if (typeof readerMessage === 'string' && readerMessage !== '') return readerMessage;
  return `The row was refused ${code}.`;
}

/**
 * One record's rows, classified. Each row is
 * `{index, kind, call, lineCount, status, parserCode, productCode, class,
 * evidence}`; an answered row carries `class: null` and no evidence.
 *
 * The recorded `rowResults` wins on status. The shipped reader runs over the
 * raw text too, truncated or not: when the two agree its finer code names the
 * class, and when they disagree the record's own status and detail stand. No
 * answer text means every row is labelled from the record alone, with
 * `(no answer text captured)` as its evidence.
 */
export function analyzeRows(record, options = {}) {
  return analyzeRecord(record, options).rows;
}

/**
 * One record's whole analysis: the answer's shape, the classified rows, the
 * stray keys, and the per-kind and per-part summaries.
 */
export function analyzeAnswer(record, options = {}) {
  return analyzeRecord(record, options);
}

function analyzeRecord(record, options) {
  const grammar = options.grammar ?? DEFAULT_GRAMMAR;
  if (!GRAMMARS.includes(grammar)) {
    throw new AnalysisRefusal('grammar', `unknown grammar ${JSON.stringify(grammar)}`);
  }
  const info = answerTextInfoOf(record);
  const shape = info.present ? answerShapeOf(info.text) : { shape: 'absent', evidence: '' };
  const lines = info.present ? bodyLines(info.text) : [];
  const recorded = recordedResultsOf(record);
  const described = rowDescriptorsOf(record);
  const rowDescriptors = described.length > 0 ? described
    : [...recorded.values()].map((row) => ({
      index: Number(row.index), kind: 'unknown', call: null, lineCount: null,
    }));
  const { counts, zeroLine } = lineCountsOf(rowDescriptors);
  const indices = rowDescriptors.map((row) => row.index);

  let reading = { rows: [], rejected: [], error: null };
  if (info.present && indices.length > 0) {
    try {
      reading = readJsonl20NoKeepallAnswer(info.text, indices, counts);
    } catch (error) {
      reading = { rows: [], rejected: [], error: String(error?.message ?? error) };
    }
  }
  const computed = new Map(reading.rows.map((row) => [row.index, row]));
  // A bare `NOT VISIBLE` line names no index, so the reader leaves its row
  // `missing-index`. On a reasoning row that line IS the answer's failure, and
  // the analysis says so instead of reporting an index defect.
  const visibilityLine = lines.find((line) => VISIBLE.test(line) && parseJson(line) === NO_PARSE)
    ?? null;

  const rows = rowDescriptors.map((row) => {
    const got = computed.get(row.index);
    const rec = recorded.get(row.index);
    let status;
    let code;
    if (rec !== undefined) {
      status = rec.status === 'answered' ? 'answered' : 'refused';
      code = got !== undefined && got.status === status
        ? got.code ?? rec.detail ?? rec.code ?? null
        : rec.detail ?? rec.code ?? got?.code ?? null;
    } else if (got !== undefined) {
      status = got.status === 'answered' ? 'answered' : 'refused';
      code = got.code ?? null;
    } else {
      status = 'unknown';
      code = null;
    }
    // An answered row has no refusal code, whatever a truncated re-read says:
    // the recorded status is the run's own reading and it accepted the row.
    if (status === 'answered') code = null;
    const action = got?.answer?.action ?? rec?.action ?? null;
    const zeroRefused = status === 'answered'
      && zeroLine.has(row.index) && (action === 'keeplines' || action === 'keepall');
    const effectiveStatus = zeroRefused ? 'refused' : status;
    const named = linesNamedByIndex(lines, row.index);
    const line = code === 'duplicate-index' ? named[named.length - 1] ?? null : named[0] ?? null;
    const confusion = confusionOfRow({
      status: effectiveStatus,
      code: zeroRefused ? 'spans-outside-result' : code,
      shape: shape.shape, line, zeroLine: zeroLine.has(row.index), action,
    });
    let namedClass = confusion;
    let evidenceLine = line;
    if (namedClass === 'missing-index' && row.kind === 'reasoning'
      && visibilityLine !== null) {
      namedClass = 'reasoning-not-visible';
      evidenceLine = visibilityLine;
    }
    let evidence = null;
    if (effectiveStatus !== 'answered' && namedClass !== null) {
      if (evidenceLine !== null) evidence = bound(evidenceLine);
      else if (shape.shape === 'empty') evidence = '(empty answer)';
      else if (shape.shape === 'absent') evidence = '(no answer text captured)';
      else if (shape.shape === 'not-visible') evidence = shape.evidence;
      else if (shape.evidence !== '') evidence = shape.evidence;
      else if (typeof rec?.message === 'string') evidence = bound(rec.message);
      else if (typeof reading.error === 'string') evidence = bound(reading.error);
      else evidence = bound(messageOf(code, got?.message));
    }
    return {
      index: row.index,
      kind: row.kind,
      call: row.call,
      lineCount: row.lineCount,
      status: effectiveStatus,
      parserCode: zeroRefused ? 'spans-outside-result' : code,
      productCode: zeroRefused ? 'spans-outside-result' : PRODUCT_CODE_OF(code),
      class: namedClass,
      evidence,
    };
  });

  const rejected = reading.rejected.map((entry) => ({
    key: entry.key,
    index: entry.index ?? canonicalIndex(entry.key),
    class: 'unknown-index',
    parserCode: entry.code,
    evidence: bound(lineWithKey(lines, entry.key) ?? '(no line captured for that key)'),
  }));

  const kinds = rows.length > 0 ? summarizeKinds(rows, rejected) : kindsFromRecord(record);
  const totals = totalsOf(rows, rejected, kinds);
  return {
    schema: SCHEMA,
    source: typeof record?.sourcePath === 'string' ? record.sourcePath : null,
    moment: typeof record?.moment === 'string' ? record.moment : null,
    momentId: typeof record?.momentId === 'string' ? record.momentId : null,
    draw: Number.isSafeInteger(record?.draw) ? record.draw : null,
    transport: typeof record?.transport === 'string' ? record.transport : null,
    grammar,
    send: {
      ok: typeof record?.ok === 'boolean' ? record.ok : null,
      refusalClasses: isRecord(record?.refusalClasses) ? record.refusalClasses : null,
    },
    answer: {
      present: info.present,
      truncated: info.truncated,
      bytes: Buffer.byteLength(info.text, 'utf8'),
      lines: lines.length,
      shape: shape.shape,
      shapeEvidence: shape.evidence,
      readerError: typeof reading.error === 'string' ? reading.error : null,
    },
    rows,
    rejected,
    kinds,
    totals,
    parts: partCountsOf(rows, rejected),
  };
}

/** The top class by count; a tie follows `CONFUSION_CLASSES`' order. */
function topOf(classes) {
  let best = null;
  for (const [name, count] of Object.entries(classes)) {
    if (count <= 0) continue;
    if (best === null || count > best.count
      || (count === best.count
        && CONFUSION_CLASSES.indexOf(name) < CONFUSION_CLASSES.indexOf(best.class))) {
      best = { class: name, count };
    }
  }
  return best;
}

/** Per-kind blocks: rows, answered, refused, class counts, the top confusion. */
function summarizeKinds(rows, rejected) {
  const names = [...new Set(rows.map((row) => row.kind))]
    .sort((left, right) => {
      const at = KIND_ORDER.indexOf(left);
      const bt = KIND_ORDER.indexOf(right);
      if (at >= 0 && bt >= 0) return at - bt;
      if (at >= 0) return -1;
      if (bt >= 0) return 1;
      return left.localeCompare(right);
    });
  const kinds = {};
  for (const kind of names) {
    const group = rows.filter((row) => row.kind === kind);
    const classes = {};
    let answered = 0;
    for (const row of group) {
      if (row.status === 'answered') answered += 1;
      if (row.class !== null) classes[row.class] = (classes[row.class] ?? 0) + 1;
    }
    const top = topOf(classes);
    kinds[kind] = {
      kind,
      rows: group.length,
      answered,
      refused: group.length - answered,
      classes,
      top: top?.class ?? null,
      topCount: top?.count ?? 0,
    };
  }
  // A rejection has no kind: its own `unknown-index` count is kept on the
  // totals, never folded into a kind's rows.
  return kinds;
}

/** A summary-only record (no per-index rows): the recorded `kinds` blocks. */
function kindsFromRecord(record) {
  const source = isRecord(record?.kinds) ? record.kinds : null;
  if (source === null) return {};
  const kinds = {};
  for (const [kind, block] of Object.entries(source)) {
    if (!isRecord(block)) continue;
    const classes = {};
    for (const [code, count] of Object.entries(isRecord(block.refusedByCode) ? block.refusedByCode : {})) {
      const confusion = CLASS_BY_PRODUCT_CODE[code] ?? 'other';
      classes[confusion] = (classes[confusion] ?? 0) + count;
    }
    const rows = Number.isSafeInteger(block.rows) ? block.rows : 0;
    const answered = Number.isSafeInteger(block.answered) ? block.answered : 0;
    const top = topOf(classes);
    kinds[kind] = {
      kind, rows, answered, refused: rows - answered, classes,
      top: top?.class ?? null, topCount: top?.count ?? 0,
    };
  }
  return kinds;
}

/** Totals over rows and rejections; `unknown-index` counts as a stray key. */
function totalsOf(rows, rejected, kinds) {
  const classes = {};
  let answered = 0;
  let refused = 0;
  if (rows.length > 0) {
    for (const row of rows) {
      if (row.status === 'answered') answered += 1;
      else refused += 1;
      if (row.class !== null) classes[row.class] = (classes[row.class] ?? 0) + 1;
    }
  } else {
    // A summary-only record has no per-index rows; its own kind blocks are the
    // counts, and their class names already come from the same vocabulary.
    for (const block of Object.values(kinds)) {
      answered += block.answered ?? 0;
      refused += block.refused ?? 0;
      for (const [name, count] of Object.entries(isRecord(block.classes) ? block.classes : {})) {
        classes[name] = (classes[name] ?? 0) + count;
      }
    }
  }
  for (const entry of rejected) {
    classes[entry.class] = (classes[entry.class] ?? 0) + 1;
  }
  const top = topOf(classes);
  return {
    rows: rows.length > 0 ? rows.length : answered + refused,
    answered,
    refused,
    rejected: rejected.length,
    kinds: Object.keys(kinds).length,
    classes,
    top: top?.class ?? null,
    topCount: top?.count ?? 0,
  };
}

/** Row and rejection counts per part; `none` is an answered row. */
function partCountsOf(rows, rejected) {
  const counts = Object.fromEntries(PARTS.map((part) => [part, 0]));
  for (const row of rows) {
    const part = row.class === null ? 'none' : CLASS_PART[row.class] ?? 'other';
    counts[part] += 1;
  }
  for (let at = 0; at < rejected.length; at += 1) counts.index += 1;
  return counts;
}

// ---------------------------------------------------------------------------
// Aggregating several records
// ---------------------------------------------------------------------------

/**
 * Several analyses as one: rows and rejections concatenated, kinds merged,
 * totals and parts recomputed, and each record's shape counted. This is what a
 * flight of draws reports as its aggregate.
 */
export function mergeAnalyses(analyses) {
  const list = (Array.isArray(analyses) ? analyses : [analyses]).filter(isRecord);
  const rows = list.flatMap((analysis) => (Array.isArray(analysis.rows) ? analysis.rows : []));
  const rejected = list.flatMap((analysis) => (Array.isArray(analysis.rejected) ? analysis.rejected : []));
  const kinds = {};
  for (const analysis of list) {
    for (const [kind, block] of Object.entries(isRecord(analysis.kinds) ? analysis.kinds : {})) {
      if (!isRecord(block)) continue;
      const target = kinds[kind] ?? { kind, rows: 0, answered: 0, refused: 0, classes: {} };
      target.rows += block.rows ?? 0;
      target.answered += block.answered ?? 0;
      target.refused += block.refused ?? 0;
      for (const [name, count] of Object.entries(isRecord(block.classes) ? block.classes : {})) {
        target.classes[name] = (target.classes[name] ?? 0) + count;
      }
      const top = topOf(target.classes);
      target.top = top?.class ?? null;
      target.topCount = top?.count ?? 0;
      kinds[kind] = target;
    }
  }
  const ordered = {};
  const names = Object.keys(kinds).sort((left, right) => {
    const at = KIND_ORDER.indexOf(left);
    const bt = KIND_ORDER.indexOf(right);
    if (at >= 0 && bt >= 0) return at - bt;
    if (at >= 0) return -1;
    if (bt >= 0) return 1;
    return left.localeCompare(right);
  });
  for (const kind of names) ordered[kind] = kinds[kind];
  const shapes = {};
  for (const analysis of list) {
    const shape = analysis.answer?.shape ?? 'absent';
    shapes[shape] = (shapes[shape] ?? 0) + 1;
  }
  return {
    schema: SCHEMA,
    records: list.length,
    rows,
    rejected,
    kinds: ordered,
    totals: totalsOf(rows, rejected, ordered),
    parts: partCountsOf(rows, rejected),
    shapes,
  };
}

// ---------------------------------------------------------------------------
// The one-screen report
// ---------------------------------------------------------------------------

/** The last two path segments, so a scratchpad path stays on one screen. */
function shortSource(source) {
  if (typeof source !== 'string' || source === '') return '(no source)';
  return path.join(path.basename(path.dirname(source)), path.basename(source));
}

/** `label count, label count` for the non-zero parts. */
function partLine(parts) {
  const pieces = PARTS.filter((part) => (parts[part] ?? 0) > 0)
    .map((part) => `${part} ${parts[part]}`);
  return pieces.length === 0 ? 'nothing refused' : pieces.join(', ');
}

/** Per-kind lines, indented by the caller. */
function kindLines(kinds, indent) {
  const lines = [];
  for (const block of Object.values(kinds)) {
    lines.push(`${indent}${block.kind.padEnd(21)}`
      + ` ${String(block.rows).padStart(4)} row(s)`
      + ` ${String(block.answered).padStart(4)} answered`
      + ` ${String(block.refused).padStart(4)} refused`
      + `  top: ${block.top === null ? 'none' : `${block.top} (${block.topCount})`}`);
    const entries = Object.entries(block.classes).filter(([, count]) => count > 0);
    if (entries.length > 0) {
      lines.push(`${indent}  classes: ${entries.map(([name, count]) => `${name} ${count}`).join(', ')}`);
    }
  }
  return lines;
}

/** Up to `limit` refused rows, one per distinct class first. */
function exampleRows(rows, limit) {
  const seen = new Set();
  const unique = [];
  const rest = [];
  for (const row of rows) {
    if (row.class === null || row.status === 'answered') continue;
    if (seen.has(row.class)) rest.push(row);
    else {
      seen.add(row.class);
      unique.push(row);
    }
  }
  return [...unique, ...rest].slice(0, limit);
}

function exampleLine(row) {
  return `#${row.index} ${row.kind} refused [${row.parserCode ?? '-'}] ${row.class}`
    + ` — ${row.evidence ?? '(no line)'}`;
}

/** The report as lines; `formatReport` joins them. */
export function reportLines(analyses) {
  const list = Array.isArray(analyses) ? analyses : [analyses];
  const lines = [];
  const merged = list.length > 1 ? mergeAnalyses(list) : null;
  const head = merged ?? list[0];
  if (head === undefined) return ['expanded-answer-analysis: no records'];
  lines.push(`expanded-answer-analysis: ${list.length} record(s),`
    + ` ${head.totals.rows} row(s) — ${head.totals.answered} answered,`
    + ` ${head.totals.refused} refused`
    + `${head.totals.rejected > 0 ? `, ${head.totals.rejected} stray key(s)` : ''}`);
  lines.push(`grammar ${list[0].grammar}; an answered row carries class null;`
    + ' classes are the reader\'s own verdicts');
  for (const [at, analysis] of list.entries()) {
    lines.push('');
    lines.push(`record ${at + 1}/${list.length}: ${shortSource(analysis.source)}`
      + `${analysis.moment === null ? '' : ` · ${analysis.moment}`}`
      + `${analysis.draw === null ? '' : ` · draw ${analysis.draw}`}`);
    lines.push(`  transport ${analysis.transport ?? 'unknown'} ·`
      + ` ${analysis.send.ok === true ? 'send ok'
        : analysis.send.ok === false ? 'send failed' : 'send not recorded'} ·`
      + ` ${analysis.answer.bytes} B / ${analysis.answer.lines} line(s) ·`
      + ` shape ${analysis.answer.shape}`
      + `${analysis.answer.truncated ? ' (truncated)' : ''}`
      + `${analysis.answer.present ? '' : ' (no text captured)'}`);
    lines.push(`  confused about: ${partLine(analysis.parts)}`);
    lines.push(...kindLines(analysis.kinds, '    '));
    const picked = exampleRows(analysis.rows, 3);
    if (picked.length > 0) {
      lines.push('  examples:');
      for (const row of picked) lines.push(`    ${exampleLine(row)}`);
    }
    for (const entry of analysis.rejected.slice(0, 2)) {
      lines.push(`    key ${JSON.stringify(entry.key)} rejected [${entry.parserCode}]`
        + ` unknown-index — ${entry.evidence}`);
    }
    if (typeof analysis.answer.readerError === 'string') {
      lines.push(`  reader: ${analysis.answer.readerError}`);
    }
  }
  if (merged !== null) {
    lines.push('');
    lines.push(`aggregate: ${merged.totals.rows} row(s) —`
      + ` ${merged.totals.answered} answered, ${merged.totals.refused} refused,`
      + ` ${merged.totals.rejected} stray key(s);`
      + ` shapes ${Object.entries(merged.shapes).map(([shape, count]) => `${shape} ${count}`).join(', ')}`);
    lines.push(`  confused about: ${partLine(merged.parts)}`);
    lines.push(...kindLines(merged.kinds, '    '));
  }
  return lines;
}

/** The report as one string. */
export function formatReport(analyses) {
  return reportLines(analyses).join('\n');
}

// ---------------------------------------------------------------------------
// The CLI
// ---------------------------------------------------------------------------

const USAGE = 'usage: expanded-answer-analysis.mjs --record <file>[,<file>]... [--json]\n'
    + '       [--grammar jsonl-20-nokeepall]\n'
  + '       --record   one replay record, an array of records, or a send summary\n'
  + '                  with a records[] array; repeatable and comma-separated\n'
  + '       --grammar  the reader the table asked under (default nokeepall)\n'
  + '       --json     the analyses and their aggregate, as JSON\n'
  + '       offline only: no socket, no key, no provider call.';

function parseArgs(argv) {
  const { values } = parseDevArgs(argv, {
    options: optionsOf([
      ['--record', 'string', 'record', { multiple: true }],
      ['--json', 'boolean'],
      ['--grammar', 'string'],
    ]),
    refuse: (message) => { throw new AnalysisRefusal('usage', message); },
  });
  const files = (values.record ?? [])
    .flatMap((entry) => entry.split(',').map((part) => part.trim()))
    .filter((part) => part !== '');
  if (files.length === 0) throw new AnalysisRefusal('usage', '--record is required');
  const grammar = values.grammar ?? DEFAULT_GRAMMAR;
  if (!GRAMMARS.includes(grammar)) {
    throw new AnalysisRefusal('grammar', `unknown grammar ${JSON.stringify(grammar)}`);
  }
  return { files, json: values.json === true, grammar };
}

/** One file's records; a `records[]` wrapper is expanded, never hidden. */
export function recordsFromFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new AnalysisRefusal('record-unreadable', `${file}: ${error?.message ?? error}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new AnalysisRefusal('record-unreadable', `${file}: ${error?.message ?? error}`);
  }
  const list = Array.isArray(parsed) ? parsed
    : isRecord(parsed) && Array.isArray(parsed.records) ? parsed.records : [parsed];
  return list.map((record, at) => {
    if (!isRecord(record)) {
      throw new AnalysisRefusal('record-shape', `${file}: entry ${at} is not a record object`);
    }
    return { ...record, sourcePath: list.length > 1 ? `${file}#${at}` : file };
  });
}

/**
 * The CLI entry: reads the named records, prints the report (or `--json`) and
 * returns the exit code. It refuses a missing argument or an unreadable file
 * with exit 2; a confused model is data, never a failure, so a readable record
 * always exits 0.
 */
export function main(argv, io = {}) {
  const out = io.out ?? ((text) => process.stdout.write(`${text}\n`));
  const err = io.err ?? ((text) => process.stderr.write(`${text}\n`));
  if (argv.includes('--help') || argv.includes('-h')) {
    out(USAGE);
    return 0;
  }
  try {
    const opts = parseArgs(argv);
    const records = opts.files.flatMap((file) => recordsFromFile(file));
    const analyses = records.map((record) => analyzeAnswer(record, { grammar: opts.grammar }));
    if (opts.json) {
      out(JSON.stringify({
        schema: SCHEMA,
        records: analyses,
        aggregate: mergeAnalyses(analyses),
      }, null, 2));
      return 0;
    }
    out(formatReport(analyses));
    return 0;
  } catch (error) {
    const code = error instanceof AnalysisRefusal ? `${error.code}: ` : '';
    err(`expanded-answer-analysis: REFUSED — ${code}${error?.message ?? error}`);
    if (error instanceof AnalysisRefusal && error.code === 'usage') err(USAGE);
    return 2;
  }
}

const invoked = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) process.exit(main(process.argv.slice(2)));
