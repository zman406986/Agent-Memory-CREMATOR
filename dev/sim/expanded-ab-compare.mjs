#!/usr/bin/env node
/**
 * Compare Branch A with Branch B on the expanded-scope sim moments (EXPERIMENT,
 * ISSUE-656 B2; design `docs/plans/2026-11-28-expanded-scope-dsh/design.md`
 * §5, §7; ADR-0081).
 *
 * THE QUESTION. Branch A asks one table carrying three kinds of unit (tool
 * results, reasoning, tool-call arguments) and answers them in one reply.
 * Branch B asks the SAME rows in three per-kind turns in one conversation. This
 * lane compares their answers on the same moment, unit by unit. It sends
 * nothing, opens no socket, reads no key and calls no provider. It does not
 * score a branch: it counts agreement and names every disagreement.
 *
 * THE INPUTS are the draw records the send lane already wrote:
 *
 *   - A: the record `replay-expanded-ask.mjs` writes (commit 71a1b78), schema
 *     `racoons-replay-expanded-ask/1`: `momentId`, `rowMap[]`
 *     (`index`, `unitId`, `kind`, `call`, `lineCount`, `anchors`),
 *     `rowResults[]` (`index`, `status`, `code`, `detail`, `action`, `ranges`),
 *     the per-kind `kinds{}` blocks, `answer{text,bytes}`, `usage`,
 *     `refusalClasses` and `rowRefusalClasses`.
 *   - B: the same record shape per send, in any of the shapes a B lane may
 *     write: one record holding `turns[]` (or `sends[]`) of per-turn records,
 *     a send summary holding `records[]`, an array of per-turn records, or the
 *     per-turn files named on the command line with commas.
 *
 * THE JOIN. Moments join on `momentId` (falling back to `moment`); rows join on
 * `unitId`, NEVER on index. A per-turn record may renumber its rows locally
 * (the reference B lane keeps indices global, but this lane does not rely on
 * it); the number a row carries is provenance, not identity. A unit that is
 * absent on one side is counted `missingUnit` with the side named, never
 * silently paired with a neighbouring row.
 *
 * THE OUTPUT, per moment and per kind: row counts and status counts for each
 * side, prompt/completion/total usage (summed over B's turns), the reader's
 * refusal codes and the classifier's confusion classes, the bytes the
 * withheld kinds put at stake, the raw answer sizes, and the verdict agreement
 * buckets. The classifier is `expanded-answer-analysis.mjs` (commit 4cefa5a);
 * it names WHY a row was refused, and this lane never invents a class.
 *
 * THE AGREEMENT BUCKETS, disjoint and all reported:
 *
 *   sameAction            both answered, identical action
 *   sameActionRangesDiffer  the same action, different `keeplines` ranges (a
 *                         subset of `sameAction`, reported apart)
 *   forgetKeepFlip        both answered, one forgets and the other keeps
 *   otherDifference       both answered, same keep/forget family, different
 *                         action (e.g. `keepall` vs `keeplines`)
 *   aAnsweredBRefused     A answered, B refused
 *   bAnsweredARefused     B answered, A refused
 *   bothRefused           both refused
 *   missingUnit           the unit is on one side only (`missingFromA` /
 *                         `missingFromB` name the side)
 *   actionMissing         both answered, at least one carries no action
 *   unknownStatus         at least one side has no recorded status
 *   kindChanged           the same unit id names a different kind (record
 *                         corrupt; the A kind attributes the row)
 *
 * `kindChanged` and the `sameActionRangesDiffer` subset overlap their base
 * buckets; every other count is disjoint and sums to `units`.
 *
 * WHAT A RECORD MUST CARRY. The comparison trusts the record's own
 * `rowResults` on status, exactly as the classifier does: a run's reading is
 * evidence, and this lane is not a second reader. A record with no `rowMap`
 * contributes only its `rowResults` rows, which carry no unit ids and are
 * counted unjoinable; one whose rows carry no `unitId` is counted the same way,
 * never paired by position. A record with no `kinds` block has unknown bytes
 * (`-`), never zero; a record with no `usage` has unknown tokens, never zero.
 *
 * WHAT THIS LANE CANNOT CLAIM. Agreement is not quality: two sides can agree on
 * a wrong verdict, and a synthetic B record is a fixture, not a live result.
 * The tool will run on real B draws later; nothing here says which branch is
 * better.
 *
 * CLI:
 *   node dev/sim/expanded-ab-compare.mjs --a <file[,file]> --b <file[,file]> [--json]
 *        --a     the A draw record(s); repeatable and comma-separated
 *        --b     the B draw record(s); one three-turn record or its per-turn files
 *        --json  the whole comparison as JSON
 *
 * The A live draws are scratchpad evidence: disposable, never committed and
 * never cited here. The CLI smoke runs over whatever paths the caller names.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { optionsOf, parseDevArgs } from '../shared/args.mjs';
import { GRAMMARS, analyzeAnswer, mergeAnalyses } from './expanded-answer-analysis.mjs';

/** The comparison record's schema line. */
export const SCHEMA = 'racoons-expanded-ab-compare/1';
/** The three kinds, in table order; any other kind follows in its own name order. */
export const KINDS = Object.freeze(['tool-result', 'reasoning', 'tool-call-arguments']);
/** The kinds dsh can table but cannot apply: their bytes are withheld. */
export const WITHHELD_KINDS = Object.freeze(['reasoning', 'tool-call-arguments']);
/** The keep and forget action families, used for the flip count. */
export const KEEP_ACTIONS = Object.freeze(['keepall', 'keeplines']);
export const FORGET_ACTIONS = Object.freeze(['forgetall', 'forgetlines']);
/** The grammar every expanded-scope turn asks under (ADR-0081). */
export const DEFAULT_GRAMMAR = 'jsonl-20-nokeepall';
/** The key a record with neither `momentId` nor `moment` groups under. */
export const UNLABELLED = '(unlabelled)';
/** How many disagreement rows the one-screen report prints per moment. */
export const REPORT_DIFFS = 3;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const byteLength = (text) => Buffer.byteLength(String(text), 'utf8');

/** A named refusal: a bad argument or an unreadable record (exit 2). */
export class AbCompareRefusal extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'AbCompareRefusal';
    this.code = code;
  }
}

function fail(code, detail) {
  throw new AbCompareRefusal(code, detail);
}

// ---------------------------------------------------------------------------
// Small shared shapes
// ---------------------------------------------------------------------------

/**
 * Every agreement counter, zeroed. `sameActionRangesDiffer` is a subset of
 * `sameAction`; `missingFromA` / `missingFromB` are subsets of `missingUnit`;
 * `forgetToKeep` / `keepToForget` are subsets of `forgetKeepFlip`. Every other
 * counter is disjoint, and the disjoint ones sum to `units`.
 */
export function emptyBuckets() {
  return {
    units: 0,
    sameAction: 0,
    sameActionRangesDiffer: 0,
    forgetKeepFlip: 0,
    forgetToKeep: 0,
    keepToForget: 0,
    otherDifference: 0,
    aAnsweredBRefused: 0,
    bAnsweredARefused: 0,
    bothRefused: 0,
    missingUnit: 0,
    missingFromA: 0,
    missingFromB: 0,
    kindChanged: 0,
    actionMissing: 0,
    unknownStatus: 0,
  };
}

/** The disjoint counters' sum; it must equal `units`. */
export function bucketTotal(buckets) {
  return buckets.sameAction + buckets.forgetKeepFlip + buckets.otherDifference
    + buckets.aAnsweredBRefused + buckets.bAnsweredARefused + buckets.bothRefused
    + buckets.missingUnit + buckets.actionMissing + buckets.unknownStatus;
}

/** `keep`, `forget` or `other`, from a verdict action. */
export function familyOf(action) {
  if (KEEP_ACTIONS.includes(action)) return 'keep';
  if (FORGET_ACTIONS.includes(action)) return 'forget';
  return 'other';
}

/** The standard kinds, zeroed, for a per-kind map that always has all three. */
function zeroKinds() {
  const out = {};
  for (const kind of KINDS) out[kind] = emptyBuckets();
  return out;
}

function zeroCounts() {
  return Object.fromEntries(KINDS.map((kind) => [kind, 0]));
}

function addCounts(target, source) {
  if (!isRecord(source)) return target;
  for (const [key, count] of Object.entries(source)) {
    if (Number.isFinite(count) && count > 0) target[key] = (target[key] ?? 0) + count;
  }
  return target;
}

/** A sum, or null when any term is unknown. Never a zero for missing data. */
function sumOrNull(values) {
  let total = null;
  for (const value of values) {
    if (!Number.isFinite(value)) return null;
    total = (total ?? 0) + value;
  }
  return total;
}

// ---------------------------------------------------------------------------
// Loading and record shapes
// ---------------------------------------------------------------------------

/** Fields a per-turn record inherits from its envelope when it does not state them. */
const IDENTITY_KEYS = Object.freeze([
  'schema', 'experiment', 'testClass', 'moment', 'momentId', 'momentSet',
  'draw', 'draws', 'transport', 'model', 'base',
]);

/** A turn record with the envelope's identity, never its rows or totals. */
function withIdentity(envelope, turn, turnNo) {
  const out = { turn: Number.isSafeInteger(turn.turn) ? turn.turn : turnNo };
  for (const key of IDENTITY_KEYS) {
    if (turn[key] === undefined && envelope[key] !== undefined) out[key] = envelope[key];
  }
  return { ...out, ...turn };
}

/**
 * Every record one input value holds, flattened. `turns[]` (or `sends[]`)
 * expands only when a turn carries its own `rowMap`; a `turns[]` block that is
 * pure metadata leaves the record whole. A `records[]` wrapper (the send
 * summary) expands always. The source label travels with each record so a JSON
 * reader can say which file and which turn a row came from.
 */
export function expandRecords(value, source = '(in-memory)') {
  if (Array.isArray(value)) {
    return value.flatMap((entry, at) => expandRecords(entry, `${source}[${at}]`));
  }
  if (!isRecord(value)) fail('record-shape', `${source}: not a record object`);
  const turns = Array.isArray(value.turns) ? value.turns
    : Array.isArray(value.sends) ? value.sends : null;
  if (turns !== null && turns.some((turn) => isRecord(turn) && Array.isArray(turn.rowMap))) {
    return turns.map((turn, at) => {
      if (!isRecord(turn)) fail('record-shape', `${source}: turn ${at + 1} is not an object`);
      const turnNo = Number.isSafeInteger(turn.turn) ? turn.turn : at + 1;
      return { record: withIdentity(value, turn, turnNo), source: `${source}#turn${turnNo}` };
    });
  }
  if (Array.isArray(value.records)) {
    return value.records.flatMap((entry, at) => expandRecords(entry, `${source}#records[${at}]`));
  }
  return [{ record: value, source }];
}

/** One file's records. A missing or malformed file refuses by name. */
export function loadEntries(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    fail('record-unreadable', `${file}: ${error?.message ?? error}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    fail('record-unreadable', `${file}: ${error?.message ?? error}`);
  }
  return expandRecords(parsed, file);
}

// ---------------------------------------------------------------------------
// One side of one moment
// ---------------------------------------------------------------------------

/** The moment key a record names, or null when it names none. */
function momentKeyOf(record) {
  if (typeof record.momentId === 'string' && record.momentId !== '') return record.momentId;
  if (typeof record.moment === 'string' && record.moment !== '') return record.moment;
  return null;
}

/** Group entries by moment key, preserving read order. */
function groupEntries(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const key = momentKeyOf(entry.record) ?? UNLABELLED;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return groups;
}

/**
 * Re-key a side's lone unlabelled group onto the other side's only moment.
 * This is a convenience for a hand-written record that names no moment, and it
 * is allowed only when there is exactly one candidate: a record that could
 * belong to several moments stays unlabelled and reports as a missing moment.
 */
function rekeyUnlabelled(groups, candidateKeys) {
  if (!groups.has(UNLABELLED) || candidateKeys.length !== 1) return groups;
  const moved = groups.get(UNLABELLED);
  const out = new Map(groups);
  out.delete(UNLABELLED);
  out.set(candidateKeys[0], [...moved]);
  return out;
}

function momentLabelOf(entries) {
  for (const entry of entries) {
    if (typeof entry.record.moment === 'string' && entry.record.moment !== '') {
      return entry.record.moment;
    }
  }
  return null;
}

/** The result for one row index, keyed by the record's own `rowResults`. */
function resultMapOf(record) {
  const out = new Map();
  for (const entry of Array.isArray(record.rowResults) ? record.rowResults : []) {
    if (!isRecord(entry)) continue;
    const index = Number(entry.index);
    if (Number.isSafeInteger(index)) out.set(index, entry);
  }
  return out;
}

/**
 * Every row the record tabled, with the verdict its own `rowResults` recorded.
 * A row whose result is absent is `refused` only when the send itself failed
 * (`ok: false`); otherwise it is `unknown`, never guessed. `unitId` is the join
 * key and stays null when the record states none.
 */
export function rowsOfRecord(record) {
  const rowMap = Array.isArray(record.rowMap) ? record.rowMap.filter(isRecord) : [];
  const results = resultMapOf(record);
  const source = rowMap.length > 0 ? rowMap
    : (Array.isArray(record.rowResults) ? record.rowResults.filter(isRecord) : []);
  const sendFailed = record.ok === false;
  const rows = [];
  for (const [at, raw] of source.entries()) {
    const index = Number(raw.index);
    const got = results.get(index);
    let status = 'unknown';
    if (got !== undefined) {
      status = got.status === 'answered' ? 'answered'
        : got.status === 'refused' ? 'refused' : 'unknown';
    } else if (sendFailed) status = 'refused';
    rows.push({
      unitId: typeof raw.unitId === 'string' && raw.unitId !== '' ? raw.unitId : null,
      index: Number.isSafeInteger(index) ? index : at + 1,
      kind: typeof raw.kind === 'string' && raw.kind !== '' ? raw.kind : 'unknown',
      call: typeof raw.call === 'string' ? raw.call : null,
      lineCount: Number.isSafeInteger(raw.lineCount) ? raw.lineCount : null,
      status,
      action: got?.action ?? null,
      ranges: got?.ranges ?? null,
      code: got?.code ?? got?.detail ?? null,
    });
  }
  return rows;
}

function statusCountsOf(rows) {
  const counts = { answered: 0, refused: 0, unknown: 0 };
  for (const row of rows) counts[row.status] += 1;
  return counts;
}

/** One usage reading normalized; `total` falls back to prompt + completion. */
function readingOf(reading) {
  if (!isRecord(reading)) return null;
  const prompt = [reading.prompt_tokens, reading.promptTokens]
    .find((value) => Number.isFinite(value)) ?? null;
  const completion = [reading.completion_tokens, reading.completionTokens]
    .find((value) => Number.isFinite(value)) ?? null;
  const stated = [reading.total_tokens, reading.totalTokens]
    .find((value) => Number.isFinite(value));
  const total = Number.isFinite(stated) ? stated
    : prompt !== null && completion !== null ? prompt + completion : null;
  if (prompt === null && completion === null && total === null) return null;
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: total,
    ruler: typeof reading.ruler === 'string' ? reading.ruler : null,
  };
}

/** A record's usage, summed over its own readings. Absent values stay null. */
export function usageOfRecord(record) {
  const usage = isRecord(record.usage) ? record.usage : null;
  const empty = { reads: 0, promptTokens: null, completionTokens: null, totalTokens: null,
    chargedTokens: null, rulers: [] };
  if (usage === null) return empty;
  const readings = (Array.isArray(usage.readings) ? usage.readings : [usage])
    .map(readingOf).filter((entry) => entry !== null);
  if (readings.length === 0) {
    return { ...empty, chargedTokens: Number.isFinite(record.chargedTokens)
      ? record.chargedTokens : null };
  }
  const rulers = new Set(readings.map((entry) => entry.ruler).filter(Boolean));
  if (typeof usage.ruler === 'string') rulers.add(usage.ruler);
  return {
    reads: readings.length,
    promptTokens: sumOrNull(readings.map((entry) => entry.promptTokens)),
    completionTokens: sumOrNull(readings.map((entry) => entry.completionTokens)),
    totalTokens: sumOrNull(readings.map((entry) => entry.totalTokens)),
    chargedTokens: Number.isFinite(record.chargedTokens) ? record.chargedTokens : null,
    rulers: [...rulers],
  };
}

/** The answer text a record captured, in either lane's spelling. */
function answerTextOf(record) {
  if (isRecord(record.answer) && typeof record.answer.text === 'string') return record.answer.text;
  if (typeof record.firstContent === 'string') return record.firstContent;
  if (typeof record.text === 'string') return record.text;
  return null;
}

function answerBytesOf(record) {
  if (isRecord(record.answer) && Number.isSafeInteger(record.answer.bytes)) {
    return record.answer.bytes;
  }
  const text = answerTextOf(record);
  return text === null ? null : byteLength(text);
}

function answerLinesOf(record) {
  const text = answerTextOf(record);
  if (text === null) return null;
  return text === '' ? 0 : text.split(/\r?\n/u).length;
}

/** A kind block for a row set, matching the lane's `perKindBlockOf` fields. */
function newKindBlock(kind) {
  return { kind, rows: 0, answered: 0, refused: 0, unknown: 0, withheldRows: null,
    bytesAtStake: null, refusedByCode: {}, classes: {}, top: null };
}

/**
 * Merge the record's own `kinds{}` block into the side's kind blocks. Rows and
 * status counts come from `rowMap`; this pass supplies the recorded bytes, the
 * recorded withheld count and the recorded refusal codes, which `rowMap` does
 * not carry. A B turn's block describes that turn's own rows, so summing across
 * turns is the side's total.
 */
function mergeRecordedKinds(kinds, record) {
  if (!isRecord(record.kinds)) return;
  for (const [kind, raw] of Object.entries(record.kinds)) {
    if (!isRecord(raw)) continue;
    const block = kinds[kind] ?? (kinds[kind] = newKindBlock(kind));
    if (Number.isFinite(raw.bytesAtStake)) {
      block.bytesAtStake = (block.bytesAtStake ?? 0) + raw.bytesAtStake;
    }
    if (Number.isFinite(raw.withheldRows)) {
      block.withheldRows = (block.withheldRows ?? 0) + raw.withheldRows;
    }
    addCounts(block.refusedByCode, raw.refusedByCode);
  }
}

/**
 * One side's rows, verdicts, bytes and classes. The recorded verdicts are the
 * identity map (`unitId` -> row); a repeated unit (two draws of one moment
 * passed together) is counted, never silently kept twice.
 */
function sideOf(entries, grammar) {
  const summary = {
    records: entries.length,
    turns: [],
    rows: 0,
    answered: 0,
    refused: 0,
    unknown: 0,
    rowsWithoutUnitId: 0,
    duplicateUnits: 0,
    summaryOnly: false,
    rowsPerKind: zeroCounts(),
    kinds: {},
    bytesAtStake: null,
    withheldRows: null,
    withheldBytes: null,
    sendRefusals: {},
    rowRefusals: {},
    classes: {},
    topClass: null,
    transports: [],
    usage: { reads: 0, promptTokens: null, completionTokens: null, totalTokens: null,
      chargedTokens: null, rulers: [] },
    answerBytes: null,
    answerLines: null,
  };
  const verdicts = new Map();
  const analyses = [];
  const collected = {
    prompt: [], completion: [], total: [], charged: [], answerBytes: [], answerLines: [],
  };
  let anyRowMap = false;
  for (const [at, entry] of entries.entries()) {
    const record = entry.record;
    const turnNo = Number.isSafeInteger(record.turn) ? record.turn
      : (entries.length > 1 ? at + 1 : null);
    if (Array.isArray(record.rowMap)) anyRowMap = true;
    if (typeof record.transport === 'string' && record.transport !== ''
      && !summary.transports.includes(record.transport)) {
      summary.transports.push(record.transport);
    }
    const rows = rowsOfRecord(record);
    const counts = statusCountsOf(rows);
    const usage = usageOfRecord(record);
    for (const row of rows) {
      summary.rowsPerKind[row.kind] = (summary.rowsPerKind[row.kind] ?? 0) + 1;
      const block = summary.kinds[row.kind] ?? (summary.kinds[row.kind] = newKindBlock(row.kind));
      block.rows += 1;
      block[`${row.status}`] += 1;
      if (row.unitId === null) summary.rowsWithoutUnitId += 1;
      else if (verdicts.has(row.unitId)) summary.duplicateUnits += 1;
      else verdicts.set(row.unitId, row);
    }
    mergeRecordedKinds(summary.kinds, record);
    summary.rows += rows.length;
    summary.answered += counts.answered;
    summary.refused += counts.refused;
    summary.unknown += counts.unknown;
    addCounts(summary.sendRefusals, record.refusalClasses);
    addCounts(summary.rowRefusals, record.rowRefusalClasses);
    const usageSummary = usage;
    summary.usage.reads += usageSummary.reads;
    const missingUsage = usageSummary.reads === 0;
    collected.prompt.push(missingUsage ? null : usageSummary.promptTokens);
    collected.completion.push(missingUsage ? null : usageSummary.completionTokens);
    collected.total.push(missingUsage ? null : usageSummary.totalTokens);
    collected.charged.push(usageSummary.chargedTokens);
    for (const ruler of usageSummary.rulers) {
      if (!summary.usage.rulers.includes(ruler)) summary.usage.rulers.push(ruler);
    }
    const answerBytes = answerBytesOf(record);
    const answerLines = answerLinesOf(record);
    collected.answerBytes.push(answerBytes);
    collected.answerLines.push(answerLines);
    summary.turns.push({
      turn: turnNo,
      source: entry.source,
      ok: typeof record.ok === 'boolean' ? record.ok : null,
      rows: rows.length,
      rowsPerKind: rowsPerKindOf(rows),
      answered: counts.answered,
      refused: counts.refused,
      unknown: counts.unknown,
      usage,
      answerBytes,
      sendRefusals: isRecord(record.refusalClasses) ? { ...record.refusalClasses } : {},
    });
    analyses.push(analyzeAnswer(record, { grammar }));
  }
  // A record that kept only its per-kind summary (no rowMap at all) still
  // reports its counts; it yields no joinable units and says so.
  if (!anyRowMap && summary.rows === 0) {
    for (const [kind, raw] of Object.entries(summary.kinds)) {
      if (!Number.isFinite(raw.rows) || raw.rows <= 0) continue;
      summary.summaryOnly = true;
      raw.refused = Math.max(0, raw.rows - (Number.isFinite(raw.answered) ? raw.answered : 0));
      summary.rowsPerKind[kind] = raw.rows;
      summary.rows += raw.rows;
      summary.answered += Number.isFinite(raw.answered) ? raw.answered : 0;
      summary.refused += raw.refused;
    }
  }
  const merged = analyses.length > 1 ? mergeAnalyses(analyses)
    : analyses[0] ?? { kinds: {}, totals: { classes: {}, top: null } };
  for (const [kind, block] of Object.entries(summary.kinds)) {
    const analysed = merged.kinds[kind];
    if (analysed !== undefined) {
      block.classes = { ...(isRecord(analysed.classes) ? analysed.classes : {}) };
      block.top = analysed.top ?? null;
    }
  }
  summary.classes = { ...(isRecord(merged.totals?.classes) ? merged.totals.classes : {}) };
  summary.topClass = merged.totals?.top ?? null;
  summary.usage.promptTokens = sumOrNull(collected.prompt);
  summary.usage.completionTokens = sumOrNull(collected.completion);
  summary.usage.totalTokens = sumOrNull(collected.total);
  summary.usage.chargedTokens = sumOrNull(collected.charged);
  summary.answerBytes = sumOrNull(collected.answerBytes);
  summary.answerLines = sumOrNull(collected.answerLines);
  fillKindBytes(summary);
  return { summary, verdicts };
}

function rowsPerKindOf(rows) {
  const counts = {};
  for (const row of rows) counts[row.kind] = (counts[row.kind] ?? 0) + 1;
  return counts;
}

/**
 * Fill the byte fields after every turn is read. A recorded `bytesAtStake`
 * wins (the lane measured it); a zero-row kind is 0; a kind with rows but no
 * recorded bytes is null. For a withheld kind, the recorded bytes the answer
 * left unapplied stand in for the withheld bytes, so the two are never guessed
 * apart.
 */
function fillKindBytes(summary) {
  const withheldRows = [];
  const withheldBytes = [];
  for (const [kind, block] of Object.entries(summary.kinds)) {
    if (block.bytesAtStake === null) block.bytesAtStake = block.rows === 0 ? 0 : null;
    if (!WITHHELD_KINDS.includes(kind)) continue;
    if (block.withheldRows === null) block.withheldRows = block.answered;
    withheldRows.push(block.withheldRows);
    withheldBytes.push(block.bytesAtStake);
  }
  for (const kind of WITHHELD_KINDS) {
    if (summary.kinds[kind] === undefined) {
      withheldRows.push(0);
      withheldBytes.push(0);
    }
  }
  const allBytes = Object.values(summary.kinds).map((block) => block.bytesAtStake);
  summary.bytesAtStake = sumOrNull(allBytes);
  summary.withheldRows = sumOrNull(withheldRows);
  summary.withheldBytes = sumOrNull(withheldBytes);
}

// ---------------------------------------------------------------------------
// Agreement
// ---------------------------------------------------------------------------

function sameRanges(left, right) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function kindOf(a, b) {
  if (a !== undefined && a.kind !== 'unknown') return a.kind;
  if (b !== undefined && b.kind !== 'unknown') return b.kind;
  return 'unknown';
}

function statusText(row) {
  if (row === null || row === undefined) return 'missing';
  if (row.status === 'answered') return row.action === null ? 'answered(no-action)' : row.action;
  if (row.status === 'refused') return `refused(${row.code ?? '?'})`;
  return 'unknown';
}

function differenceOf(unitId, kind, bucket, a, b) {
  const view = (row) => (row === undefined ? null : {
    index: row.index, status: row.status, action: row.action, ranges: row.ranges,
  });
  return { unitId, kind, bucket, a: view(a), b: view(b),
    aText: statusText(a), bText: statusText(b) };
}

/**
 * The per-unit comparison. Every unit in either side's identity map is visited
 * once; the A order leads and B-only units follow. The counters are disjoint by
 * construction and the invariant is asserted, so a bucket can never be lost.
 */
export function compareSides(aVerdicts, bVerdicts, meta = {}) {
  const buckets = emptyBuckets();
  const byKind = zeroKinds();
  const differences = [];
  let indexMismatches = 0;
  const unitIds = [...aVerdicts.keys(),
    ...[...bVerdicts.keys()].filter((unitId) => !aVerdicts.has(unitId))];
  for (const unitId of unitIds) {
    const a = aVerdicts.get(unitId);
    const b = bVerdicts.get(unitId);
    const kind = kindOf(a, b);
    const block = byKind[kind] ?? (byKind[kind] = emptyBuckets());
    let bucket;
    let rangeDiff = false;
    if (a === undefined) {
      bucket = 'missingUnit';
      buckets.missingFromA += 1;
      block.missingFromA += 1;
    } else if (b === undefined) {
      bucket = 'missingUnit';
      buckets.missingFromB += 1;
      block.missingFromB += 1;
    } else {
      if (a.index !== b.index) indexMismatches += 1;
      if (a.kind !== b.kind && a.kind !== 'unknown' && b.kind !== 'unknown') {
        buckets.kindChanged += 1;
        block.kindChanged += 1;
      }
      if (a.status === 'answered' && b.status === 'answered') {
        if (a.action === null || b.action === null) bucket = 'actionMissing';
        else if (a.action === b.action) {
          bucket = 'sameAction';
          rangeDiff = !sameRanges(a.ranges, b.ranges);
          if (rangeDiff) {
            buckets.sameActionRangesDiffer += 1;
            block.sameActionRangesDiffer += 1;
          }
        } else if (familyOf(a.action) !== familyOf(b.action)
          && familyOf(a.action) !== 'other' && familyOf(b.action) !== 'other') {
          bucket = 'forgetKeepFlip';
          if (familyOf(a.action) === 'forget') {
            buckets.forgetToKeep += 1;
            block.forgetToKeep += 1;
          } else {
            buckets.keepToForget += 1;
            block.keepToForget += 1;
          }
        } else bucket = 'otherDifference';
      } else if (a.status === 'answered' && b.status === 'refused') {
        bucket = 'aAnsweredBRefused';
      } else if (a.status === 'refused' && b.status === 'answered') {
        bucket = 'bAnsweredARefused';
      } else if (a.status === 'refused' && b.status === 'refused') {
        bucket = 'bothRefused';
      } else bucket = 'unknownStatus';
    }
    buckets.units += 1;
    block.units += 1;
    buckets[bucket] += 1;
    block[bucket] += 1;
    if (bucket !== 'sameAction' || rangeDiff) {
      differences.push(differenceOf(unitId, kind,
        bucket === 'sameAction' ? 'sameActionRangesDiffer' : bucket, a, b));
    }
  }
  if (bucketTotal(buckets) !== buckets.units) {
    fail('agreement-invariant', `${String(bucketTotal(buckets))} counter(s) for`
      + ` ${String(buckets.units)} unit(s)`);
  }
  return {
    units: buckets.units,
    buckets,
    byKind,
    differences,
    indexMismatches,
    unjoinable: { a: meta.aUnjoinable ?? 0, b: meta.bUnjoinable ?? 0 },
    duplicateUnits: { a: meta.aDuplicates ?? 0, b: meta.bDuplicates ?? 0 },
  };
}

function compareMoment(momentId, aEntries, bEntries, grammar) {
  const a = aEntries.length > 0 ? sideOf(aEntries, grammar) : null;
  const b = bEntries.length > 0 ? sideOf(bEntries, grammar) : null;
  const agreement = compareSides(a?.verdicts ?? new Map(), b?.verdicts ?? new Map(), {
    aUnjoinable: a?.summary.rowsWithoutUnitId ?? 0,
    bUnjoinable: b?.summary.rowsWithoutUnitId ?? 0,
    aDuplicates: a?.summary.duplicateUnits ?? 0,
    bDuplicates: b?.summary.duplicateUnits ?? 0,
  });
  return {
    momentId,
    moment: momentLabelOf([...aEntries, ...bEntries]),
    present: { a: a !== null, b: b !== null },
    records: { a: a?.summary.records ?? 0, b: b?.summary.records ?? 0 },
    a: a?.summary ?? null,
    b: b?.summary ?? null,
    agreement,
  };
}

function totalsOf(moments) {
  const buckets = emptyBuckets();
  const byKind = zeroKinds();
  const sides = { a: emptySideTotals(), b: emptySideTotals() };
  const collected = { a: emptyCollected(), b: emptyCollected() };
  let missingMoments = 0;
  for (const moment of moments) {
    addCounts(buckets, moment.agreement.buckets);
    for (const [kind, block] of Object.entries(moment.agreement.byKind)) {
      addCounts(byKind[kind] ?? (byKind[kind] = emptyBuckets()), block);
    }
    for (const side of ['a', 'b']) {
      if (moment[side] === null) {
        sides[side].absentMoments += 1;
        continue;
      }
      addSide(sides[side], moment[side]);
      collectSide(collected[side], moment[side]);
    }
    if (!moment.present.a || !moment.present.b) missingMoments += 1;
  }
  for (const side of ['a', 'b']) {
    const total = sides[side];
    const values = collected[side];
    total.bytesAtStake = sumOrNull(values.bytesAtStake);
    total.withheldBytes = sumOrNull(values.withheldBytes);
    total.withheldRows = sumOrNull(values.withheldRows);
    total.answerBytes = sumOrNull(values.answerBytes);
    total.answerLines = sumOrNull(values.answerLines);
    total.usage.promptTokens = sumOrNull(values.prompt);
    total.usage.completionTokens = sumOrNull(values.completion);
    total.usage.totalTokens = sumOrNull(values.total);
    total.usage.chargedTokens = sumOrNull(values.charged);
  }
  return { moments: moments.length, missingMoments, units: buckets.units, buckets, byKind, sides };
}

/** The per-moment nullable values, summed only when every moment stated one. */
function emptyCollected() {
  return {
    bytesAtStake: [], withheldBytes: [], withheldRows: [], answerBytes: [],
    answerLines: [], prompt: [], completion: [], total: [], charged: [],
  };
}

function collectSide(collected, side) {
  collected.bytesAtStake.push(side.bytesAtStake);
  collected.withheldBytes.push(side.withheldBytes);
  collected.withheldRows.push(side.withheldRows);
  collected.answerBytes.push(side.answerBytes);
  collected.answerLines.push(side.answerLines);
  collected.prompt.push(side.usage.promptTokens);
  collected.completion.push(side.usage.completionTokens);
  collected.total.push(side.usage.totalTokens);
  collected.charged.push(side.usage.chargedTokens);
}

function emptySideTotals() {
  return {
    presentMoments: 0, absentMoments: 0, records: 0, turnCount: 0,
    rows: 0, answered: 0, refused: 0, unknown: 0,
    rowsWithoutUnitId: 0, duplicateUnits: 0, summaryOnly: 0,
    bytesAtStake: null, withheldBytes: null, withheldRows: null,
    answerBytes: null, answerLines: null,
    usage: { reads: 0, promptTokens: null, completionTokens: null, totalTokens: null,
      chargedTokens: null, rulers: [] },
    sendRefusals: {}, rowRefusals: {}, classes: {},
  };
}

function addSide(target, side) {
  target.presentMoments += 1;
  for (const key of ['records', 'rows', 'answered', 'refused', 'unknown',
    'rowsWithoutUnitId', 'duplicateUnits']) {
    target[key] += side[key] ?? 0;
  }
  target.turnCount += side.turns.length;
  if (side.summaryOnly === true) target.summaryOnly += 1;
  target.usage.reads += side.usage.reads;
  for (const ruler of side.usage.rulers ?? []) {
    if (!target.usage.rulers.includes(ruler)) target.usage.rulers.push(ruler);
  }
  addCounts(target.sendRefusals, side.sendRefusals);
  addCounts(target.rowRefusals, side.rowRefusals);
  addCounts(target.classes, side.classes);
}

// ---------------------------------------------------------------------------
// The comparison
// ---------------------------------------------------------------------------

/**
 * Compare two sets of loaded entries. Moments join by id; a moment present on
 * one side only reports every unit missing from the other, never a zero.
 */
export function compareEntries(aEntries, bEntries, options = {}) {
  const grammar = options.grammar ?? DEFAULT_GRAMMAR;
  if (!GRAMMARS.includes(grammar)) fail('grammar', `unknown grammar ${JSON.stringify(grammar)}`);
  let aGroups = groupEntries(aEntries);
  let bGroups = groupEntries(bEntries);
  const labelledKeys = (groups) => [...groups.keys()].filter((key) => key !== UNLABELLED);
  bGroups = rekeyUnlabelled(bGroups, labelledKeys(aGroups));
  aGroups = rekeyUnlabelled(aGroups, labelledKeys(bGroups));
  const keys = [...aGroups.keys()];
  for (const key of bGroups.keys()) if (!keys.includes(key)) keys.push(key);
  if (keys.length === 0) fail('record-empty', 'no record on either side');
  const moments = keys.map((key) => compareMoment(key,
    aGroups.get(key) ?? [], bGroups.get(key) ?? [], grammar));
  return {
    schema: SCHEMA,
    grammar,
    inputs: options.inputs ?? null,
    moments,
    totals: totalsOf(moments),
  };
}

/**
 * The task's entry point: an A record (or array/summary) and a B value that may
 * be one three-turn record, three per-turn records, or a send summary.
 */
export function compareRecords(aRecord, bRecords, options = {}) {
  return compareEntries(
    expandRecords(aRecord, options.aSource ?? 'a'),
    expandRecords(bRecords, options.bSource ?? 'b'),
    options,
  );
}

// ---------------------------------------------------------------------------
// The one-screen report
// ---------------------------------------------------------------------------

const shortKind = (kind) => (kind === 'tool-call-arguments' ? 'arguments' : kind);
const shown = (value) => (Number.isFinite(value) ? String(value) : '-');
const classText = (classes) => {
  const entries = Object.entries(classes ?? {}).filter(([, count]) => count > 0);
  return entries.length === 0 ? 'none'
    : entries.map(([name, count]) => `${name} ${String(count)}`).join(', ');
};
const rowsText = (rowsPerKind, kinds = KINDS) => kinds
  .map((kind) => `${shortKind(kind)} ${String(rowsPerKind?.[kind] ?? 0)}`).join(' ');
const nonZeroRowsText = (rowsPerKind, kinds = KINDS) => {
  const pieces = kinds.filter((kind) => (rowsPerKind?.[kind] ?? 0) > 0)
    .map((kind) => `${shortKind(kind)} ${String(rowsPerKind[kind])}`);
  return pieces.length === 0 ? 'no rows' : pieces.join(' ');
};

function sideLines(label, side) {
  if (side === null) return [`[${label}] absent`];
  const lines = [];
  lines.push(`[${label}] answered ${String(side.answered)}/${String(side.rows)},`
    + ` refused ${String(side.refused)}, unknown ${String(side.unknown)}`
    + ` | transport ${side.transports.length === 0 ? 'unknown'
      : side.transports.join(',')}`
    + ` | rows ${rowsText(side.rowsPerKind, kindList(side))}`
    + ` | withheld ${shown(side.withheldRows)} row(s) ${shown(side.withheldBytes)} B`
    + ` / ${shown(side.bytesAtStake)} B at stake`
    + ` | prompt ${shown(side.usage.promptTokens)} + completion`
    + ` ${shown(side.usage.completionTokens)} = ${shown(side.usage.totalTokens)}`
    + `${side.usage.reads > 1 ? ` (${String(side.usage.reads)} reads)` : ''}`
    + ` | answer ${shown(side.answerBytes)} B/${shown(side.answerLines)} line(s)`
    + ` | send ${classText(side.sendRefusals)}`);
  if (side.turns.length > 1) {
    for (const turn of side.turns) {
      lines.push(`[turn] ${turn.turn === null ? '?' : String(turn.turn)}`
        + ` ${nonZeroRowsText(turn.rowsPerKind, kindList(turn))}`
        + ` answered ${String(turn.answered)}/${String(turn.rows)}`
        + ` | prompt ${shown(turn.usage.promptTokens)} + completion`
        + ` ${shown(turn.usage.completionTokens)}`
        + ` | answer ${shown(turn.answerBytes)} B`);
    }
  }
  return lines;
}

function kindList(side) {
  const extra = Object.keys(side?.rowsPerKind ?? {})
    .filter((kind) => !KINDS.includes(kind)).sort();
  return [...KINDS, ...extra];
}

function kindLine(kind, block, a, b) {
  return `[kind] ${kind} units ${String(block.units)}:`
    + ` same ${String(block.sameAction)}, flip ${String(block.forgetKeepFlip)}`
    + ` (forget->keep ${String(block.forgetToKeep)}, keep->forget ${String(block.keepToForget)}),`
    + ` other-diff ${String(block.otherDifference)}`
    + ` | a-ans/b-ref ${String(block.aAnsweredBRefused)},`
    + ` b-ans/a-ref ${String(block.bAnsweredARefused)},`
    + ` both-ref ${String(block.bothRefused)}, missing ${String(block.missingUnit)}`
    + ` | classes A ${classText(a?.kinds?.[kind]?.classes)}`
    + ` / B ${classText(b?.kinds?.[kind]?.classes)}`;
}

function agreeLine(agreement) {
  const b = agreement.buckets;
  const ranges = b.sameActionRangesDiffer > 0
    ? ` (ranges differ ${String(b.sameActionRangesDiffer)})` : '';
  return `[agree] ${String(b.units)} unit(s): same ${String(b.sameAction)}${ranges},`
    + ` flip ${String(b.forgetKeepFlip)} (forget->keep ${String(b.forgetToKeep)},`
    + ` keep->forget ${String(b.keepToForget)}), other-diff ${String(b.otherDifference)},`
    + ` A-ans/B-ref ${String(b.aAnsweredBRefused)},`
    + ` B-ans/A-ref ${String(b.bAnsweredARefused)}, both-refused ${String(b.bothRefused)},`
    + ` missing ${String(b.missingUnit)}`
    + ` (A ${String(b.missingFromA)}, B ${String(b.missingFromB)}),`
    + ` kind-changed ${String(b.kindChanged)},`
    + ` action-missing ${String(b.actionMissing)}, unknown ${String(b.unknownStatus)}`
    + `${agreement.indexMismatches > 0
      ? `; index-mismatch ${String(agreement.indexMismatches)} (joined by unitId)` : ''}`
    + `${agreement.unjoinable.a + agreement.unjoinable.b > 0
      ? `; unjoinable A ${String(agreement.unjoinable.a)}`
        + ` B ${String(agreement.unjoinable.b)}` : ''}`
    + `${agreement.duplicateUnits.a + agreement.duplicateUnits.b > 0
      ? `; duplicate-unit A ${String(agreement.duplicateUnits.a)}`
        + ` B ${String(agreement.duplicateUnits.b)}` : ''}`;
}

/** The report as lines; `formatReport` joins them. */
export function reportLines(result) {
  const lines = [];
  const sides = result.totals.sides;
  lines.push(`expanded-ab-compare: ${String(result.totals.moments)} moment(s) —`
    + ` A ${String(sides.a.records)} record(s), B ${String(sides.b.turnCount)} turn(s)`
    + ` (${String(sides.b.records)} record(s))`);
  if (result.inputs !== null) {
    lines.push(`[inputs] a=${(result.inputs.a ?? []).join(', ')};`
      + ` b=${(result.inputs.b ?? []).join(', ')}`);
  }
  for (const moment of result.moments) {
    lines.push('');
    lines.push(`[ab] ${moment.momentId}`
      + `${moment.moment === null || moment.moment === moment.momentId
        ? '' : ` (${moment.moment})`} —`
      + `${moment.present.a && moment.present.b
        ? ` units ${String(moment.agreement.units)}`
        : moment.present.a ? ' only on A' : ' only on B'}`
      + ` · A ${String(moment.records.a)} record(s),`
      + ` ${String(moment.a?.rows ?? 0)} row(s)`
      + ` · B ${String(moment.b?.turns.length ?? moment.records.b)} turn(s),`
      + ` ${String(moment.b?.rows ?? 0)} row(s)`);
    for (const line of sideLines('a', moment.a)) lines.push(`  ${line}`);
    for (const line of sideLines('b', moment.b)) lines.push(`  ${line}`);
    for (const [kind, block] of Object.entries(moment.agreement.byKind)) {
      lines.push(`  ${kindLine(kind, block, moment.a, moment.b)}`);
    }
    lines.push(`  ${agreeLine(moment.agreement)}`);
    for (const diff of moment.agreement.differences.slice(0, REPORT_DIFFS)) {
      lines.push(`  [diff] ${shortUnitId(diff.unitId)} ${diff.kind}`
        + ` a #${String(diff.a?.index ?? '-')} ${diff.aText}`
        + ` -> b #${String(diff.b?.index ?? '-')} ${diff.bText} (${diff.bucket})`);
    }
    if (moment.agreement.differences.length > REPORT_DIFFS) {
      lines.push(`  [diff] ... ${String(moment.agreement.differences.length
        - REPORT_DIFFS)} more (see --json)`);
    }
  }
  lines.push('');
  lines.push(`[total] moments ${String(result.totals.moments)}`
    + ` (${String(result.totals.missingMoments)} without a side)`
    + ` · ${agreeLine({ buckets: result.totals.buckets, indexMismatches: 0,
      unjoinable: { a: sides.a.rowsWithoutUnitId, b: sides.b.rowsWithoutUnitId },
      duplicateUnits: { a: sides.a.duplicateUnits, b: sides.b.duplicateUnits } })
      .replace(/^\[agree\] /u, '')}`);
  lines.push(`[total] A ${String(sides.a.records)} record(s), ${String(sides.a.rows)} row(s),`
    + ` answered ${String(sides.a.answered)}, refused ${String(sides.a.refused)};`
    + ` withheld ${shown(sides.a.withheldBytes)} B / ${shown(sides.a.bytesAtStake)} B;`
    + ` prompt ${shown(sides.a.usage.promptTokens)}, completion`
    + ` ${shown(sides.a.usage.completionTokens)}, answer ${shown(sides.a.answerBytes)} B`);
  lines.push(`[total] B ${String(sides.b.turnCount)} turn(s)/${String(sides.b.records)} record(s),`
    + ` ${String(sides.b.rows)} row(s), answered ${String(sides.b.answered)},`
    + ` refused ${String(sides.b.refused)};`
    + ` withheld ${shown(sides.b.withheldBytes)} B / ${shown(sides.b.bytesAtStake)} B;`
    + ` prompt ${shown(sides.b.usage.promptTokens)}, completion`
    + ` ${shown(sides.b.usage.completionTokens)}, answer ${shown(sides.b.answerBytes)} B`);
  return lines;
}

function shortUnitId(unitId) {
  const match = /^unit:sha256:([0-9a-f]+)$/u.exec(unitId);
  return match === null ? unitId : `sha256:${match[1].slice(0, 12)}…`;
}

export function formatReport(result) {
  return reportLines(result).join('\n');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = [
  'usage: expanded-ab-compare.mjs --a <file[,file]> --b <file[,file]> [--json]',
  '       --a     the A draw record(s): one record, an array, or a send summary;',
  '               repeatable and comma-separated',
  '       --b     the B draw record(s): one record with turns[], an array of',
  '               per-turn records, or a send summary; repeatable and',
  '               comma-separated',
  '       --json  the whole comparison as JSON instead of the report',
  '       offline only: no socket, no key, no provider call.',
].join('\n');

function parseArgs(argv) {
  const { values } = parseDevArgs(argv, {
    options: optionsOf([
      ['--a', 'string', 'a', { multiple: true }],
      ['--b', 'string', 'b', { multiple: true }],
      ['--json', 'boolean'],
    ]),
    refuse: (message) => fail('usage', message),
    help: USAGE,
  });
  const files = (list) => (list ?? [])
    .flatMap((entry) => String(entry).split(',').map((part) => part.trim()))
    .filter((part) => part !== '');
  const a = files(values.a);
  const b = files(values.b);
  if (a.length === 0) fail('usage', '--a is required');
  if (b.length === 0) fail('usage', '--b is required');
  return { a, b, json: values.json === true };
}

/**
 * The CLI entry: load both sides, compare, report. A readable input always
 * exits 0 — a disagreement is data, not a failure. A missing or malformed
 * argument or file exits 2.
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
    const aEntries = opts.a.flatMap(loadEntries);
    const bEntries = opts.b.flatMap(loadEntries);
    if (aEntries.length === 0) fail('record-empty', '--a named no record');
    if (bEntries.length === 0) fail('record-empty', '--b named no record');
    const result = compareEntries(aEntries, bEntries,
      { inputs: { a: opts.a, b: opts.b } });
    out(opts.json ? JSON.stringify(result, null, 2) : formatReport(result));
    return 0;
  } catch (error) {
    const code = error instanceof AbCompareRefusal ? `${error.code}: ` : '';
    err(`expanded-ab-compare: REFUSED — ${code}${error?.message ?? error}`);
    if (error instanceof AbCompareRefusal && error.code === 'usage') err(USAGE);
    return 2;
  }
}

const invoked = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) process.exit(main(process.argv.slice(2)));