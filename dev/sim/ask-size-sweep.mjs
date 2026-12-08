#!/usr/bin/env node
// ask-size-sweep.mjs — ISSUE-880: ask-size sweep simulation driver.
//
// Measures how model answers, refusals, and halts to a removal ask depend on
// offer table size, context size, scope (results vs expanded), and unit floor
// (512B product default vs 256B longer-table variant), using saved vanilla dsh
// session histories under (both owner devices use the same shape):
//   C:\Users\<user>\Desktop\racoons\scratchpad\launch\2026-11-18-leak-safe-110\
//
// Binding rules:
//   - NO SYNTHETIC ROWS: every row is a real unit minted by UnitTracker +
//     planPrunePass from the real vanilla history at the chosen cut. The driver
//     only trims real rows (never pads, invents, duplicates, or tops up a short
//     kind from another kind).
//   - Expanded trimming uses fixed 40/30/30 quotas (results / arguments /
//     reasoning), oldest within each kind.
//   - Product message verbatim with firstTrigger: false, no max_tokens sent,
//     and the product's two-send sequence (the table, then at most one
//     correction; a row refused a second time is final and keeps its unit; no
//     retry after action-not-in-grammar or after a send-level halt).
//   - Timeouts: 300s for >= 200 rows, 180s otherwise. Because
//     dev/sim/live-judge-seam.mjs hard-caps timeoutMs at 120s and writes raw
//     replies without hashing unit text, this driver performs the one-send HTTP
//     call itself with the same request shape and guards (reusing
//     billedEstimateOf, armKillTimer, credentialsPath, readKey, writeGrant,
//     ROUTE, and wireBuilder).
//   - Redaction: no task text, report text, prompt prose, local absolute paths,
//     or key bytes in any output; model replies have string payloads replaced by
//     sha256 hashes; the evidence folder is checked for private text before
//     summary.jsonl is written (nonzero exit on failure).
//
// Run from repo root:
//   node --experimental-strip-types --no-warnings --import ./scripts/ts-resolve-hooks.mjs \
//     dev/sim/ask-size-sweep.mjs --chunk c0-dry --context all --scope all \
//     --histories v1,v2,v3 --transport stub \
//     --evidence scratchpad/launch/2026-12-01-ask-size-sim/c0-dry
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { timerDelayRefusal } from '../shared/timer-ms.mjs';
import { billedEstimateOf } from './live-judge-seam.mjs';
import {
  armKillTimer, bootStore, copyLogInto, credentialsPath, initChainSim,
  readKey, ROUTE, surfaceOf, wireBuilder, writeGrant,
} from './stored-rebuild-send.mjs';

const HERE = import.meta.dirname;
const REPO_ROOT = resolve(HERE, '..', '..');
const MAIN_REPO_ROOT = resolve(REPO_ROOT, '..', '..', '..');
const PRIVACY_GATE_SCRIPT = join(REPO_ROOT, 'dev', 'privacy', 'private-text-gate.mjs');
const CREDENTIALS_ENV = 'DSH_CREDENTIALS_FILE';
const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '[::1]', '::1']);
const KEY_SHAPE = /\bsk-[A-Za-z0-9_-]{16,}\b/gu;
const HOME_PREFIX = 'dsh-ask-size-sweep-';

export const CONTEXT_LEVELS = Object.freeze(['60k', '120k', '200k', '300k']);
export const CONTEXT_TARGET_TOKENS = Object.freeze({
  '60k': 60_000,
  '120k': 120_000,
  '200k': 200_000,
  '300k': 300_000,
});
export const CUT_TOLERANCE_RATIO = 0.15;
export const HISTORIES = Object.freeze(['v1', 'v2', 'v3']);
export const DEFAULT_FLOOR_BYTES = 512;
export const SUPPORTED_FLOORS = Object.freeze([512, 256]);
/** Sends one ask may make: the table, then the pass's one correction. */
export const DEFAULT_MAX_ATTEMPTS = 2;
export const TIMEOUT_MS_SMALL = 180_000;
export const TIMEOUT_MS_LARGE = 300_000;
export const UNIT_KINDS = Object.freeze(['tool-result', 'tool-call-arguments', 'assistant-reasoning']);

export const HISTORY_RUNS = Object.freeze({
  v1: 'vanilla',
  v2: 'vanilla-n2-clean-guard',
  v3: 'vanilla-n3-clean-guard2',
});

export const NOMINAL_CUT_TURNS = Object.freeze({
  v1: Object.freeze({ '60k': 38, '120k': 90, '200k': 141, '300k': 196 }),
  v2: Object.freeze({ '60k': 44, '120k': 103, '200k': 166, '300k': 234 }),
  v3: Object.freeze({ '60k': 46, '120k': 110, '200k': 179, '300k': 273 }),
});

/** The owner's 11-cell sweep plan: A-G at 512B (chunk 1), H-K at 256B (chunk 2). */
export const CELL_PLAN_11 = Object.freeze([
  Object.freeze({ label: 'A', context: '60k', scope: 'expanded', rows: 10, history: 'v1', floorBytes: 512, repeat: 1 }),
  Object.freeze({ label: 'B', context: '120k', scope: 'expanded', rows: 50, history: 'v2', floorBytes: 512, repeat: 1 }),
  Object.freeze({ label: 'C', context: '200k', scope: 'expanded', rows: 100, history: 'v3', floorBytes: 512, repeat: 1 }),
  Object.freeze({ label: 'D', context: '300k', scope: 'results', rows: 100, history: 'v3', floorBytes: 512, repeat: 1 }),
  Object.freeze({ label: 'E', context: '300k', scope: 'results', rows: 200, history: 'v3', floorBytes: 512, repeat: 1 }),
  Object.freeze({ label: 'F', context: '300k', scope: 'expanded', rows: 100, history: 'v3', floorBytes: 512, repeat: 1 }),
  Object.freeze({ label: 'G', context: '300k', scope: 'expanded', rows: 200, history: 'v3', floorBytes: 512, repeat: 1 }),
  Object.freeze({ label: 'H', context: '300k', scope: 'expanded', rows: 400, history: 'v3', floorBytes: 256, repeat: 1 }),
  Object.freeze({ label: 'I', context: '300k', scope: 'results', rows: 300, history: 'v3', floorBytes: 256, repeat: 1 }),
  Object.freeze({ label: 'J', context: '300k', scope: 'expanded', rows: 'all', history: 'v3', floorBytes: 256, repeat: 1 }),
  Object.freeze({ label: 'K', context: '300k', scope: 'expanded', rows: 'all', history: 'v3', floorBytes: 256, repeat: 2 }),
]);

export const CHUNK_CELLS = Object.freeze({
  c1: Object.freeze(['A', 'B', 'C', 'D', 'E', 'F', 'G']),
  c2: Object.freeze(['H', 'I', 'J', 'K']),
});

/** Mapping from jsonl-20-nokeepall finer refusal codes to bulk PruneAnswerRefusalCode. */
const BULK_CODE_OF = Object.freeze({
  'answer-unreadable': 'answer-unreadable',
  'missing-index': 'missing-index',
  'duplicate-index': 'duplicate-index',
  'action-not-in-grammar': 'action-not-in-grammar',
  'malformed-row': 'malformed-row',
  'mixed-keys': 'malformed-row',
  'both-forgotten-and-summary': 'malformed-row',
  'summary-missing': 'malformed-row',
  'summary-too-long': 'malformed-row',
  'bad-range': 'malformed-row',
  'ranges-unordered': 'malformed-row',
  'spans-outside-result': 'spans-outside-result',
});

export class SweepRefusal extends Error {
  constructor(reason, detail, details = null) {
    const safe = redactSecrets(detail, null);
    super(`${reason}: ${safe}`);
    this.name = 'SweepRefusal';
    this.reason = reason;
    this.detail = safe;
    this.details = details;
  }
}

const refuse = (reason, detail, details = null) => {
  throw new SweepRefusal(reason, detail, details);
};

const sha256Hex = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');
const sha256Short = (text) => `sha256:${sha256Hex(text).slice(0, 16)}`;
const utf8Bytes = (text) => Buffer.byteLength(String(text), 'utf8');

// ---------------------------------------------------------------- pure functions

/** Fixed 40/30/30 rounded kind quota for expanded scope (results / arguments / reasoning). */
export function expandedKindQuota(rowCount) {
  if (!Number.isSafeInteger(rowCount) || rowCount < 1) {
    throw new RangeError(`rowCount must be a positive safe integer; got ${String(rowCount)}`);
  }
  const results = Math.round(rowCount * 0.4);
  const args = Math.round(rowCount * 0.3);
  const reasoning = rowCount - results - args;
  return {
    'tool-result': results,
    'tool-call-arguments': args,
    'assistant-reasoning': reasoning,
  };
}

/** Per-call HTTP timeout: 300s for 200 rows or more, 180s below 200 rows. */
export function timeoutForRowCount(rowCount) {
  if (!Number.isSafeInteger(rowCount) || rowCount < 1) {
    throw new RangeError(`rowCount must be a positive safe integer; got ${String(rowCount)}`);
  }
  return rowCount >= 200 ? TIMEOUT_MS_LARGE : TIMEOUT_MS_SMALL;
}

/** Parse `--scope` spec like `results:100,200;expanded:10,50,all` or `all`. */
export function parseScopeSpec(spec) {
  if (typeof spec !== 'string' || spec.trim() === '') {
    refuse('argument', 'scope spec must be non-empty');
  }
  const trimmed = spec.trim();
  if (trimmed === 'all') return 'all';
  const out = { results: [], expanded: [] };
  const seenScopes = new Set();
  for (const segment of trimmed.split(';')) {
    const part = segment.trim();
    if (part === '') refuse('argument', `empty segment in scope spec "${spec}"`);
    const colon = part.indexOf(':');
    if (colon < 1) refuse('argument', `scope segment must be <scope>:<counts>; got "${part}"`);
    const scopeName = part.slice(0, colon).trim();
    if (scopeName !== 'results' && scopeName !== 'expanded') {
      refuse('argument', `scope must be results or expanded; got "${scopeName}"`);
    }
    if (seenScopes.has(scopeName)) {
      refuse('argument', `duplicate scope "${scopeName}" in "${spec}"`);
    }
    seenScopes.add(scopeName);
    const rawCounts = part.slice(colon + 1).split(',').map((s) => s.trim()).filter(Boolean);
    if (rawCounts.length === 0) {
      refuse('argument', `scope "${scopeName}" needs at least one row count`);
    }
    const seenCounts = new Set();
    for (const token of rawCounts) {
      if (token === 'all') {
        if (seenCounts.has('all')) refuse('argument', `duplicate "all" in scope "${scopeName}"`);
        seenCounts.add('all');
        out[scopeName].push('all');
        continue;
      }
      if (!/^[1-9]\d*$/u.test(token)) {
        refuse('argument', `row count must be a positive integer or "all"; got "${token}"`);
      }
      const n = Number(token);
      if (!Number.isSafeInteger(n) || n < 1) {
        refuse('argument', `invalid row count "${token}"`);
      }
      if (seenCounts.has(n)) refuse('argument', `duplicate row count ${n} in scope "${scopeName}"`);
      seenCounts.add(n);
      out[scopeName].push(n);
    }
  }
  return out;
}

function validateFloor(floorBytes) {
  if (!SUPPORTED_FLOORS.includes(floorBytes)) {
    refuse('argument', `--floor-bytes must be one of ${SUPPORTED_FLOORS.join(', ')}; got ${String(floorBytes)}`);
  }
  return floorBytes;
}

function parseContexts(context) {
  if (context === 'all' || context === undefined || context === null) return [...CONTEXT_LEVELS];
  const raw = Array.isArray(context) ? context : String(context).split(',');
  const chosen = [];
  for (const item of raw.map((s) => String(s).trim()).filter(Boolean)) {
    if (!CONTEXT_LEVELS.includes(item)) {
      refuse('argument', `--context must be one of ${CONTEXT_LEVELS.join(', ')} or all; got "${item}"`);
    }
    if (!chosen.includes(item)) chosen.push(item);
  }
  if (chosen.length === 0) refuse('argument', '--context must name at least one context level');
  return CONTEXT_LEVELS.filter((lvl) => chosen.includes(lvl));
}

function parseHistories(histories) {
  if (histories === 'all' || histories === undefined || histories === null) return [...HISTORIES];
  const raw = Array.isArray(histories) ? histories : String(histories).split(',');
  const chosen = [];
  for (const item of raw.map((s) => String(s).trim()).filter(Boolean)) {
    if (!HISTORIES.includes(item)) {
      refuse('argument', `--histories must be a subset of ${HISTORIES.join(', ')}; got "${item}"`);
    }
    if (!chosen.includes(item)) chosen.push(item);
  }
  if (chosen.length === 0) refuse('argument', '--histories must name at least one history');
  return chosen;
}

function cellDescriptorOf({ label, context, scope, rows, history, floorBytes, repeat }) {
  const rowsLabel = rows === 'all' ? 'all' : String(rows);
  const id = `${label}:${context}:${scope}:${rowsLabel}:f${floorBytes}`;
  const quota = rows === 'all'
    ? null
    : (scope === 'results' ? { 'tool-result': rows } : expandedKindQuota(rows));
  return {
    id,
    label,
    cell: `${context}:${scope}:${rowsLabel}:f${floorBytes}`,
    context,
    scope,
    rows,
    history,
    floorBytes,
    repeat,
    quota,
  };
}

/**
 * Build the list of cells and scheduled runs.
 * - With `cells` (`'all'`, `'c1'`, `'c2'`, or comma-separated labels like `'A,B,C,D,E,F,G'`)
 *   OR default `context: 'all', scope: 'all'`, selects from `CELL_PLAN_11` (filtered by
 *   optional `floorBytes`, `context`, `histories`).
 * - With explicit `--scope` (not `'all'`), builds custom cells over selected contexts and
 *   histories at `floorBytes` (default 512).
 */
export function planCells({
  cells = null,
  context = 'all',
  scope = 'all',
  histories = HISTORIES,
  floorBytes = null,
} = {}) {
  const checkedFloor = floorBytes === null || floorBytes === undefined
    ? null
    : validateFloor(Number(floorBytes));
  const parsedScope = parseScopeSpec(scope);
  const chosenContexts = parseContexts(context);
  const chosenHistories = parseHistories(histories);

  if (cells !== null || parsedScope === 'all') {
    let selected = [...CELL_PLAN_11];
    if (cells !== null && cells !== 'all') {
      const token = String(cells).trim();
      const wantedLabels = CHUNK_CELLS[token] !== undefined
        ? [...CHUNK_CELLS[token]]
        : token.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
      const validLabels = new Set(CELL_PLAN_11.map((c) => c.label));
      for (const lbl of wantedLabels) {
        if (!validLabels.has(lbl)) {
          refuse('argument', `unknown cell label "${lbl}"; valid labels are ${[...validLabels].join(', ')}`);
        }
      }
      const wantedSet = new Set(wantedLabels);
      selected = selected.filter((c) => wantedSet.has(c.label));
    }
    if (checkedFloor !== null) {
      selected = selected.filter((c) => c.floorBytes === checkedFloor);
    }
    selected = selected.filter((c) => chosenContexts.includes(c.context) && chosenHistories.includes(c.history));
    if (selected.length === 0) {
      refuse('argument', 'cell selection produced 0 cells');
    }
    const built = selected.map(cellDescriptorOf);
    return { cells: built, runs: built };
  }

  // Custom explicit scope spec over chosen contexts & histories at chosen floor (default 512)
  const effectiveFloor = checkedFloor ?? DEFAULT_FLOOR_BYTES;
  const built = [];
  let seqNum = 1;
  for (const ctx of chosenContexts) {
    for (const scopeName of ['results', 'expanded']) {
      for (const r of parsedScope[scopeName]) {
        for (const hist of chosenHistories) {
          built.push(cellDescriptorOf({
            label: `X${seqNum}`,
            context: ctx,
            scope: scopeName,
            rows: r,
            history: hist,
            floorBytes: effectiveFloor,
            repeat: 1,
          }));
          seqNum += 1;
        }
      }
    }
  }
  if (built.length === 0) refuse('argument', 'custom scope produced 0 runs');
  return { cells: built, runs: built };
}

/** Deterministic Mulberry32 PRNG seeded from sha256(seed). */
function prngOf(seed) {
  const digest = createHash('sha256').update(String(seed), 'utf8').digest();
  let state = digest.readUInt32BE(0) >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic Fisher-Yates shuffle; never mutates input. */
export function seededShuffle(items, seed) {
  const out = [...items];
  const next = prngOf(seed);
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

/**
 * Schedule runs: per history in v1..v3 order, contexts strictly ascending
 * (60k -> 120k -> 200k -> 300k), grouped by floorBytes (512 then 256), with the
 * runs at each (history, context, floorBytes) cut visited in a seeded random
 * order so warm prefix cache does not always favor one row count.
 */
export function scheduleRuns({ runs, seed = 'default' }) {
  const groups = new Map();
  for (const run of runs) {
    const key = `${run.history}|${run.context}|${run.floorBytes}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }
  const historyOrder = new Map(HISTORIES.map((h, i) => [h, i]));
  const contextOrder = new Map(CONTEXT_LEVELS.map((c, i) => [c, i]));
  const floorOrder = new Map(SUPPORTED_FLOORS.map((f, i) => [f, i]));
  const sortedKeys = [...groups.keys()].sort((a, b) => {
    const [ha, ca, fa] = a.split('|');
    const [hb, cb, fb] = b.split('|');
    return (historyOrder.get(ha) - historyOrder.get(hb))
      || (contextOrder.get(ca) - contextOrder.get(cb))
      || (floorOrder.get(Number(fa)) - floorOrder.get(Number(fb)));
  });

  const orderedRuns = [];
  const visitOrder = [];
  for (const key of sortedKeys) {
    const [history, context, floorStr] = key.split('|');
    const floorBytes = Number(floorStr);
    const cutSeed = `${String(seed)}:${history}:${context}:f${floorBytes}`;
    const shuffled = seededShuffle(groups.get(key), cutSeed);
    visitOrder.push({
      history,
      context,
      floorBytes,
      cutSeed,
      order: shuffled.map((r) => ({
        label: r.label,
        cell: r.cell,
        scope: r.scope,
        rows: r.rows,
        repeat: r.repeat,
      })),
    });
    for (let idx = 0; idx < shuffled.length; idx += 1) {
      orderedRuns.push({ ...shuffled[idx], cutSeed, orderIndex: idx + 1 });
    }
  }
  return { seed: String(seed), orderedRuns, visitOrder };
}

function emptyKindCounts() {
  return { 'tool-result': 0, 'tool-call-arguments': 0, 'assistant-reasoning': 0 };
}

/**
 * Trim real offered rows (NO SYNTHETIC ROWS: never pad, never invent, never
 * duplicate, never top up a short kind from another kind).
 *
 * - `results`: oldest `min(count, availableResults)` tool-result rows.
 * - `expanded`, finite `count`: 40/30/30 quota, oldest `min(quota[k], avail[k])`
 *   within each kind, preserved in original relative order, re-indexed `1..N`.
 * - `expanded`, `'all'`: every real offered row, re-indexed `1..N`.
 * - With `{ strict: true }`, throws `SweepRefusal('insufficient-rows', ...)` if
 *   any kind cannot fill its quota. Default `{ strict: false }` returns all real
 *   rows available within quota and records exact `shortfall`.
 */
export function sliceOfferedRows(rows, targetCount, scope = 'results', { strict = false } = {}) {
  if (!Array.isArray(rows)) {
    throw new TypeError('rows must be an array');
  }
  if (scope !== 'results' && scope !== 'expanded') {
    throw new RangeError(`scope must be "results" or "expanded"; got ${String(scope)}`);
  }
  if (targetCount !== 'all' && (!Number.isSafeInteger(targetCount) || targetCount < 1)) {
    throw new RangeError(`targetCount must be a positive safe integer or "all"; got ${String(targetCount)}`);
  }

  const byKind = {
    'tool-result': [],
    'tool-call-arguments': [],
    'assistant-reasoning': [],
  };
  for (const row of rows) {
    const kind = row?.unit?.kind;
    if (kind === 'tool-result' || kind === 'tool-call-arguments' || kind === 'assistant-reasoning') {
      byKind[kind].push(row);
    }
  }

  const availableByKind = scope === 'results'
    ? { 'tool-result': byKind['tool-result'].length, 'tool-call-arguments': 0, 'assistant-reasoning': 0 }
    : {
      'tool-result': byKind['tool-result'].length,
      'tool-call-arguments': byKind['tool-call-arguments'].length,
      'assistant-reasoning': byKind['assistant-reasoning'].length,
    };
  const offeredRowsBeforeTrimming = availableByKind['tool-result']
    + availableByKind['tool-call-arguments']
    + availableByKind['assistant-reasoning'];

  if (targetCount === 'all') {
    const eligible = scope === 'results' ? byKind['tool-result'] : rows.filter((r) => UNIT_KINDS.includes(r?.unit?.kind));
    if (eligible.length === 0) {
      refuse('insufficient-rows', `no real rows available for ${scope}`);
    }
    const reindexed = eligible.map((row, at) => ({ ...row, index: at + 1 }));
    return {
      rows: reindexed,
      offeredRowsBeforeTrimming,
      rowsAfterTrimming: reindexed.length,
      rowsDropped: 0,
      availableByKind,
      keptByKind: { ...availableByKind },
      droppedByKind: emptyKindCounts(),
      quota: null,
      shortfall: null,
    };
  }

  const quota = scope === 'results'
    ? { 'tool-result': targetCount, 'tool-call-arguments': 0, 'assistant-reasoning': 0 }
    : expandedKindQuota(targetCount);

  const shortByKind = {};
  for (const kind of UNIT_KINDS) {
    if (availableByKind[kind] < quota[kind]) {
      shortByKind[kind] = quota[kind] - availableByKind[kind];
    }
  }
  const hasShortfall = Object.keys(shortByKind).length > 0;
  if (hasShortfall && strict) {
    refuse(
      'insufficient-rows',
      `scope ${scope} target ${targetCount} short: ${JSON.stringify(shortByKind)}`,
      { scope, requested: targetCount, availableByKind, quota, shortByKind },
    );
  }

  const selected = new Set();
  const keptByKind = emptyKindCounts();
  for (const kind of UNIT_KINDS) {
    const take = Math.min(quota[kind], availableByKind[kind]);
    for (let i = 0; i < take; i += 1) selected.add(byKind[kind][i]);
    keptByKind[kind] = take;
  }

  // Keep original relative order from offered rows, re-indexed 1..actual
  const kept = rows.filter((row) => selected.has(row)).map((row, at) => ({ ...row, index: at + 1 }));
  if (kept.length === 0) {
    refuse('insufficient-rows', `0 real rows available for ${scope} target ${targetCount}`);
  }
  const droppedByKind = {
    'tool-result': availableByKind['tool-result'] - keptByKind['tool-result'],
    'tool-call-arguments': availableByKind['tool-call-arguments'] - keptByKind['tool-call-arguments'],
    'assistant-reasoning': availableByKind['assistant-reasoning'] - keptByKind['assistant-reasoning'],
  };
  const shortfall = hasShortfall
    ? {
      requested: targetCount,
      actual: kept.length,
      deficit: targetCount - kept.length,
      shortByKind,
    }
    : null;

  return {
    rows: kept,
    offeredRowsBeforeTrimming,
    rowsAfterTrimming: kept.length,
    rowsDropped: offeredRowsBeforeTrimming - kept.length,
    availableByKind,
    keptByKind,
    droppedByKind,
    quota,
    shortfall,
  };
}

/**
 * Select the cut turn inside the +-15% billed-prompt window of `level`:
 *   1. If `nominalTurn` fills `requirements`, keep `nominalTurn`.
 *   2. Else pick the nearest later turn inside +-15% that fills `requirements`.
 *   3. Else (no turn inside +-15% fills `requirements`), pick the earliest turn
 *      inside +-15% that maximizes real fillable rows toward `requirements`,
 *      and mark `filled: false` so the shortfall is reported.
 */
export function selectCutTurn({ level, nominalTurn, candidates, requirements }) {
  const target = CONTEXT_TARGET_TOKENS[level];
  if (target === undefined) refuse('argument', `unknown context level "${String(level)}"`);
  const minPrompt = Math.ceil(target * (1 - CUT_TOLERANCE_RATIO));
  const maxPrompt = Math.floor(target * (1 + CUT_TOLERANCE_RATIO));
  const req = {
    'tool-result': requirements?.['tool-result'] ?? 0,
    'tool-call-arguments': requirements?.['tool-call-arguments'] ?? 0,
    'assistant-reasoning': requirements?.['assistant-reasoning'] ?? 0,
  };
  const fills = (c) => UNIT_KINDS.every((k) => (c.counts?.[k] ?? 0) >= req[k]);
  const fillableScore = (c) => UNIT_KINDS.reduce((sum, k) => sum + Math.min(req[k], c.counts?.[k] ?? 0), 0);

  const nominal = candidates.find((c) => c.turn === nominalTurn);
  if (nominal === undefined) {
    refuse('cut-missing', `nominal turn ${nominalTurn} absent for level ${level}`);
  }
  if (fills(nominal)) {
    return {
      filled: true, moved: false, nominalTurn, cut: nominal, minPrompt, maxPrompt,
    };
  }
  const inWindow = candidates.filter(
    (c) => c.turn >= nominalTurn && c.billedPrompt >= minPrompt && c.billedPrompt <= maxPrompt,
  );
  const firstFill = inWindow.find(fills);
  if (firstFill !== undefined) {
    return {
      filled: true,
      moved: firstFill.turn !== nominalTurn,
      nominalTurn,
      cut: firstFill,
      minPrompt,
      maxPrompt,
    };
  }
  // Cannot fill within +-15%: pick earliest in-window turn maximizing real fillable rows
  let best = nominal;
  let bestScore = fillableScore(nominal);
  for (const cand of inWindow) {
    const score = fillableScore(cand);
    if (score > bestScore) {
      best = cand;
      bestScore = score;
    }
  }
  return {
    filled: false,
    moved: best.turn !== nominalTurn,
    nominalTurn,
    cut: best,
    minPrompt,
    maxPrompt,
  };
}

// ---------------------------------------------------------------- redaction

/** Strip key bytes, provider key shapes, authorization headers, and bearer tokens. */
export function redactSecrets(text, key = null) {
  if (text === null || text === undefined) return text;
  let out = String(text);
  out = out.replace(/authorization\s*[:=].*/giu, 'authorization: [redacted]');
  out = out.replace(/bearer\s+\S+/giu, 'bearer [redacted]');
  out = out.replace(KEY_SHAPE, '[redacted]');
  if (typeof key === 'string' && key !== '') out = out.split(key).join('[redacted]');
  return out;
}

function hashStringsDeep(value) {
  if (typeof value === 'string') return sha256Short(value);
  if (Array.isArray(value)) return value.map(hashStringsDeep);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      // Keep structural keys (row index, action name, forgotten/summary) and hash non-structural string values
      out[k] = hashStringsDeep(v);
    }
    return out;
  }
  return value;
}

/**
 * Redact a raw model reply for evidence storage:
 * - key material and auth tokens stripped first;
 * - JSON lines preserve structure (row index, action key, booleans, numeric line
 *   ranges) while EVERY string value (summary/forgotten/unit text) is replaced
 *   by `sha256:<16hex>`;
 * - non-JSON lines are replaced by a hash and byte count so no task text or
 *   prompt prose ever reaches disk.
 */
export function redactRawReply(replyText, key = null) {
  const safe = redactSecrets(replyText ?? '', key);
  const rawLines = safe.split(/\r?\n/u).filter((l) => l.trim() !== '');
  const lines = rawLines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('[[entry-ask-end:')) {
      return { kind: 'end-anchor', hash: sha256Short(trimmed), bytes: utf8Bytes(trimmed) };
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { kind: 'json', parsed: hashStringsDeep(parsed), bytes: utf8Bytes(trimmed) };
      }
    } catch {
      // fall through to hashed non-json line
    }
    return { kind: 'non-json', hash: sha256Short(trimmed), bytes: utf8Bytes(trimmed) };
  });
  return {
    replySha256: sha256Hex(safe),
    replyBytes: utf8Bytes(safe),
    replyLines: rawLines.length,
    lines,
  };
}

// ---------------------------------------------------------------- answer parsing & product two-send retry loop

function lineCountsOf(rows, rowLineCountOf) {
  const counts = new Map();
  const zeroLine = new Set();
  for (const row of rows) {
    const count = rowLineCountOf(row.unit);
    if (count === null) {
      zeroLine.add(row.index);
      counts.set(row.index, 1);
    } else {
      counts.set(row.index, count);
    }
  }
  return { counts, zeroLine };
}

function parseNoKeepallReply(replyText, rows, core) {
  const indices = rows.map((r) => r.index);
  const { counts, zeroLine } = lineCountsOf(rows, core.rowLineCountOf);
  const reading = core.readJsonl20NoKeepallAnswer(replyText, indices, counts);
  const rowByIndex = new Map(rows.map((r) => [r.index, r]));
  const pruneOutcomes = [];
  const finerCodeByIndex = new Map();
  const answeredByIndex = new Map();

  for (const r of reading.rows) {
    const askRow = rowByIndex.get(r.index);
    const unitId = askRow.unit.id;
    if (r.status === 'refused') {
      const bulkCode = BULK_CODE_OF[r.code] ?? 'malformed-row';
      finerCodeByIndex.set(r.index, r.code);
      pruneOutcomes.push({
        index: r.index,
        unitId,
        status: 'refused',
        code: bulkCode,
        message: r.message,
        wireCode: null,
        detail: r.code,
      });
      continue;
    }
    if (zeroLine.has(r.index) && (r.answer.action === 'keeplines' || r.answer.action === 'keepall')) {
      finerCodeByIndex.set(r.index, 'spans-outside-result');
      pruneOutcomes.push({
        index: r.index,
        unitId,
        status: 'refused',
        code: 'spans-outside-result',
        message: "The keeplines answer named a line outside that row's own 1..L; the row is kept.",
        wireCode: null,
        detail: 'spans-outside-result',
      });
      continue;
    }
    answeredByIndex.set(r.index, r.answer);
    pruneOutcomes.push({
      index: r.index,
      unitId,
      status: 'answered',
      answer: {
        verdict: r.answer.action === 'keepall'
          ? { unitId, answeredInRound: 1, action: 'keepall' }
          : r.answer.action === 'forgetall'
            ? { unitId, answeredInRound: 1, action: 'forgetall', summary: r.answer.summary }
            : { unitId, answeredInRound: 1, action: 'keeplines', ranges: r.answer.ranges },
      },
    });
  }
  return { pruneOutcomes, finerCodeByIndex, answeredByIndex, rejectedCount: reading.rejected.length };
}

function classifyAnswered(answersIterable) {
  let keep = 0;
  let partial = 0;
  let forget = 0;
  for (const ans of answersIterable) {
    if (ans.action === 'keepall') keep += 1;
    else if (ans.action === 'keeplines') partial += 1;
    else if (ans.action === 'forgetall') forget += 1;
  }
  return { keep, partial, forget, total: keep + partial + forget };
}

function countByCode(codeIterable) {
  const counts = {};
  for (const code of codeIterable) {
    counts[code] = (counts[code] ?? 0) + 1;
  }
  return counts;
}

function withCachedRatio(tokens) {
  const prompt = tokens?.prompt ?? null;
  const cached = tokens?.cached ?? null;
  const uncached = tokens?.uncached ?? null;
  const completion = tokens?.completion ?? null;
  const cachedOverPrompt = prompt !== null && prompt > 0 && cached !== null
    ? Number((cached / prompt).toFixed(6))
    : null;
  return { prompt, cached, uncached, completion, cachedOverPrompt };
}

function stripMaxTokens(body) {
  const cleaned = { ...body };
  delete cleaned.max_tokens;
  delete cleaned.max_completion_tokens;
  return cleaned;
}

/**
 * The product's sequence on one ask, at most two sends (`dist/prune-retry.js`;
 * `packages/core/src/prune/ask-carry.ts`):
 *   - Send 1: the table (`bulkTableAskMessage(..., false)`). Every row it does not
 *     answer is FINAL there: `planCarryOver`'s `carry` is empty by record because
 *     there is no second table.
 *   - Send 2: the pass's ONE correction (`pruneCorrectionMessage`) over the rows
 *     that refused and may be retried; `action-not-in-grammar` is terminal and is
 *     never re-asked. A row that refuses here too is final: its unit is kept and
 *     the correction's own code is the one reported.
 *   - Send-level halts (`length`, `max-tokens`, `timeout`, `send-error`, `no-text`,
 *     non-2xx) stop immediately: recorded as `halted`, NEVER as refused rows, and
 *     a halted pass sends no correction.
 */
export async function runAskWithRetries({
  slicedRows,
  baseMessages,
  tools,
  capture,
  sendAttempt,
  core,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  key = null,
}) {
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(`maxAttempts must be a positive safe integer; got ${String(maxAttempts)}`);
  }

  const forkMessages = [...baseMessages];
  const bankedAnswers = new Map(); // index -> EntryAnswer
  const finalRefusals = new Map(); // index -> { bulkCode, detail }
  const attemptRecords = [];
  const redactedReplies = [];
  let halted = false;
  let haltReason = null;
  let haltedRows = 0;
  let attempt1Summary = null;
  let askMessageBytes = 0;
  let askMessageSha256 = null;
  let wireBytes = 0;
  let wireMessages = 0;
  let estimatedBilledPromptTokens = 0;

  // Send 1 is the table; send 2 is the pass's one correction.
  let pendingRows = [...slicedRows];
  let correctionReasons = null; // non-null only on the correction send
  let attempt = 1;

  while (pendingRows.length > 0 && attempt <= maxAttempts && !halted) {
    const isCorrection = correctionReasons !== null;
    const sendKind = attempt === 1 ? 'table' : 'correction';
    const askText = isCorrection
      ? core.pruneCorrectionMessage({
        refused: pendingRows,
        totalRows: slicedRows.length,
        reasons: correctionReasons,
        grammar: 'jsonl-20-nokeepall',
      })
      : core.bulkTableAskMessage(
        core.bulkTableRowsOf(pendingRows),
        false, // pinned steady-state share line (firstTrigger = false)
      );

    const userMsg = { role: 'user', content: [{ type: 'text', text: askText }] };
    const note = { degraded: [] };
    const rawBody = await capture([...forkMessages, userMsg], tools, note);
    const body = stripMaxTokens(rawBody);
    const bodyBytes = utf8Bytes(JSON.stringify(body));
    const estimate = billedEstimateOf(body);
    const timeoutMs = timeoutForRowCount(pendingRows.length);

    if (attempt === 1) {
      askMessageBytes = utf8Bytes(askText);
      askMessageSha256 = sha256Hex(askText).slice(0, 16);
      wireBytes = bodyBytes;
      wireMessages = body.messages?.length ?? 0;
      estimatedBilledPromptTokens = estimate;
    }

    const reply = await sendAttempt({
      attempt,
      kind: sendKind,
      rows: pendingRows,
      askText,
      body,
      estimate,
      timeoutMs,
    });

    const tokens = withCachedRatio(reply.tokens);
    const finishReason = reply.finishReason ?? null;
    const replyText = typeof reply.replyText === 'string' ? reply.replyText : '';
    const isLengthHalt = finishReason === 'length' || finishReason === 'max-tokens';
    const isErrorFinish = finishReason === 'error' || finishReason === 'aborted';
    const isEmptyText = replyText.trim() === '';
    const attemptHalted = reply.halted === true || reply.ok !== true || isLengthHalt || isErrorFinish || isEmptyText;
    const attemptHaltReason = attemptHalted
      ? (reply.haltReason ?? (isLengthHalt ? finishReason : (isErrorFinish ? finishReason : (isEmptyText ? 'no-text' : 'send-error'))))
      : null;

    if (replyText !== '') {
      redactedReplies.push({ attempt, ...redactRawReply(replyText, key) });
    } else {
      redactedReplies.push({ attempt, replySha256: sha256Hex(''), replyBytes: 0, replyLines: 0, lines: [] });
    }

    if (attemptHalted) {
      // Halts are NEVER refusals; planCarryOver with halted: true defers every pending row
      const haltedPlan = core.planCarryOver(pendingRows, [], { attempt, halted: true });
      halted = true;
      haltReason = attemptHaltReason;
      haltedRows = haltedPlan.deferred.length;
      const rec = {
        attempt,
        kind: sendKind,
        rowsAsked: pendingRows.length,
        rowsAnswered: 0,
        rowsRefused: 0,
        rowsHalted: haltedRows,
        rowsRecovered: 0,
        halted: true,
        haltReason,
        answered: { keep: 0, partial: 0, forget: 0, total: 0 },
        refusedByCode: {},
        latencyMs: reply.latencyMs ?? 0,
        finishReason,
        timeoutMs,
        tokens,
      };
      attemptRecords.push(rec);
      if (attempt === 1) attempt1Summary = rec;
      break;
    }

    // Parse answer with product reader
    const parsed = parseNoKeepallReply(replyText, pendingRows, core);
    const attemptAnswered = classifyAnswered(parsed.answeredByIndex.values());
    const attemptRefusedByCode = countByCode(parsed.finerCodeByIndex.values());
    let newlyRecovered = 0;
    for (const [idx, ans] of parsed.answeredByIndex.entries()) {
      bankedAnswers.set(idx, ans);
      if (attempt > 1) newlyRecovered += 1;
    }

    // Append exchange to fork for prefix cache continuity
    forkMessages.push(userMsg);
    forkMessages.push({ role: 'assistant', content: [{ type: 'text', text: replyText }] });

    const rec = {
      attempt,
      kind: sendKind,
      rowsAsked: pendingRows.length,
      rowsAnswered: parsed.answeredByIndex.size,
      rowsRefused: parsed.finerCodeByIndex.size,
      rowsHalted: 0,
      rowsRecovered: newlyRecovered,
      halted: false,
      haltReason: null,
      answered: attemptAnswered,
      refusedByCode: attemptRefusedByCode,
      rejectedUnknownKeys: parsed.rejectedCount,
      latencyMs: reply.latencyMs ?? 0,
      finishReason,
      timeoutMs,
      tokens,
    };
    attemptRecords.push(rec);
    if (attempt === 1) attempt1Summary = rec;

    if (isCorrection || attempt >= maxAttempts) {
      // Final attempt (correction or maxAttempts reached): settle remaining refusals
      for (const [idx, detail] of parsed.finerCodeByIndex.entries()) {
        finalRefusals.set(idx, { bulkCode: BULK_CODE_OF[detail] ?? 'malformed-row', detail });
      }
      break;
    }

    // The table settles its own rows: `planCarryOver` carries nothing (no second
    // table exists), so every row it did not answer is FINAL there. The pass's one
    // retry is the reason-bearing correction, which `action-not-in-grammar` — the
    // terminal grammar gate — never earns.
    const plan = core.planCarryOver(pendingRows, parsed.pruneOutcomes, { attempt, halted: false });
    if (plan.carry.length > 0) {
      refuse(
        'product-drift',
        `planCarryOver carried ${String(plan.carry.length)} row(s); the product has no second table`,
      );
    }
    const retryable = [];
    const reasons = [];
    for (const fin of plan.final) {
      const detail = parsed.finerCodeByIndex.get(fin.index) ?? fin.code;
      if (fin.code === 'action-not-in-grammar') {
        finalRefusals.set(fin.index, { bulkCode: fin.code, detail });
        continue;
      }
      retryable.push(fin.row);
      reasons.push({ index: fin.index, code: fin.code, ...(detail === fin.code ? {} : { detail }) });
    }
    if (retryable.length === 0 || attempt + 1 > maxAttempts) {
      // Nothing may be re-asked, or no send is left: every remaining row is final.
      for (const fin of plan.final) {
        if (finalRefusals.has(fin.index)) continue;
        const detail = parsed.finerCodeByIndex.get(fin.index) ?? fin.code;
        finalRefusals.set(fin.index, { bulkCode: fin.code, detail });
      }
      break;
    }
    pendingRows = retryable;
    correctionReasons = reasons;
    attempt += 1;
  }

  const finalAnswered = classifyAnswered(bankedAnswers.values());
  const finalRefusedByCode = countByCode([...finalRefusals.values()].map((r) => r.detail));
  const retryAttempts = attemptRecords.slice(1);
  const sumTokenField = (list, field) => {
    const vals = list.map((a) => a.tokens?.[field]).filter((v) => Number.isSafeInteger(v));
    return vals.length === 0 ? null : vals.reduce((s, v) => s + v, 0);
  };
  const retryTokens = {
    prompt: sumTokenField(retryAttempts, 'prompt'),
    cached: sumTokenField(retryAttempts, 'cached'),
    uncached: sumTokenField(retryAttempts, 'uncached'),
    completion: sumTokenField(retryAttempts, 'completion'),
  };

  return {
    halted,
    haltReason,
    haltedRows,
    askMessageBytes,
    askMessageSha256,
    wireBytes,
    wireMessages,
    estimatedBilledPromptTokens,
    attempt1: attempt1Summary,
    answered: finalAnswered,
    refusedByCode: finalRefusedByCode,
    neverAnsweredAfterRetry: finalRefusals.size,
    usedForgetall: finalAnswered.forget > 0,
    latencyMs: attempt1Summary?.latencyMs ?? 0,
    totalLatencyMs: attemptRecords.reduce((s, a) => s + (a.latencyMs ?? 0), 0),
    finishReason: attemptRecords.at(-1)?.finishReason ?? null,
    tokens: attempt1Summary?.tokens ?? withCachedRatio(null),
    retry: {
      maxAttempts,
      attemptsRun: attemptRecords.length,
      attempts: attemptRecords,
      rowsReasked: retryAttempts.reduce((s, a) => s + a.rowsAsked, 0),
      recovered: retryAttempts.reduce((s, a) => s + a.rowsRecovered, 0),
      retryTokens,
    },
    redactedReplies,
  };
}

// ---------------------------------------------------------------- paid & stub transports

function parseUsage(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;
  const int = (v) => (Number.isSafeInteger(v) ? v : null);
  const prompt = int(raw.prompt_tokens);
  const cached = int(raw.prompt_cache_hit_tokens) ?? int(raw.prompt_tokens_details?.cached_tokens);
  let uncached = int(raw.prompt_cache_miss_tokens);
  if (uncached === null && prompt !== null && cached !== null) uncached = prompt - cached;
  return { prompt, cached, uncached, completion: int(raw.completion_tokens) };
}

function parseProviderReply(text, contentType) {
  const whole = { text: '', finish: null, usage: null };
  if (!String(contentType).includes('text/event-stream') && !text.trimStart().startsWith('data:')) {
    let json;
    try { json = JSON.parse(text); } catch { return whole; }
    const choice = json?.choices?.[0];
    const content = choice?.message?.content;
    whole.text = typeof content === 'string'
      ? content
      : Array.isArray(content) ? content.map((p) => p?.text ?? '').join('') : '';
    whole.finish = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
    whole.usage = json?.usage ?? null;
    return whole;
  }
  for (const line of text.split(/\r?\n/u)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice('data:'.length).trim();
    if (payload === '' || payload === '[DONE]') continue;
    let chunk;
    try { chunk = JSON.parse(payload); } catch { continue; }
    if (chunk?.usage !== undefined && chunk.usage !== null) whole.usage = chunk.usage;
    const choice = chunk?.choices?.[0];
    if (choice === undefined) continue;
    const delta = choice.delta?.content;
    if (typeof delta === 'string') whole.text += delta;
    if (typeof choice.finish_reason === 'string') whole.finish = choice.finish_reason;
  }
  return whole;
}

/**
 * One paid HTTP send (no retry inside a send, redirect: 'error', AbortController
 * timeout of 180s or 300s). Checks token grant before sending and debits billed
 * prompt + completion tokens after the reply arrives.
 */
async function sendDeepseekOnce({ body, estimate, timeoutMs, baseURL, key, grant }) {
  if (estimate > grant.remaining) {
    refuse('grant-exhausted', `attempt estimates ${estimate} billed prompt tokens; grant has ${grant.remaining} left`);
  }
  const started = Date.now();
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), timeoutMs);
  let status = null;
  let contentType = '';
  let raw = '';
  try {
    const response = await fetch(`${String(baseURL).replace(/\/+$/u, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: 'error',
    });
    status = response.status;
    contentType = response.headers.get('content-type') ?? '';
    raw = await response.text();
  } catch (error) {
    const latencyMs = Date.now() - started;
    if (controller.signal.aborted) {
      return {
        ok: false, halted: true, haltReason: 'timeout', httpStatus: null,
        finishReason: null, latencyMs, tokens: null, replyText: '',
      };
    }
    return {
      ok: false, halted: true, haltReason: 'send-error', httpStatus: null,
      finishReason: null, latencyMs, tokens: null, replyText: '',
      error: redactSecrets(error instanceof Error ? error.message : String(error), key),
    };
  } finally {
    clearTimeout(abort);
  }
  const latencyMs = Date.now() - started;
  if (status < 200 || status >= 300) {
    return {
      ok: false, halted: true, haltReason: `http-${status}`, httpStatus: status,
      finishReason: null, latencyMs, tokens: null, replyText: '',
    };
  }
  const parsed = parseProviderReply(raw, contentType);
  const usage = parseUsage(parsed.usage);
  const billed = usage === null ? 0 : (usage.prompt ?? 0) + (usage.completion ?? 0);
  if (billed > 0) {
    grant.used += billed;
    grant.remaining = Math.max(0, grant.granted - grant.used);
    writeGrant(grant, null);
  }
  const finishReason = parsed.finish === null ? null : redactSecrets(parsed.finish, key);
  const halted = finishReason === 'length' || finishReason === 'max-tokens'
    || finishReason === 'error' || finishReason === 'aborted'
    || parsed.text.trim() === '';
  return {
    ok: !halted,
    halted,
    haltReason: halted ? (finishReason ?? 'no-text') : null,
    httpStatus: status,
    finishReason,
    latencyMs,
    tokens: usage,
    replyText: parsed.text,
  };
}

/**
 * Offline stub transport: never reads credentials, never opens a socket.
 * Returns a deterministic valid jsonl-20-nokeepall answer covering every row so
 * every code path (table build, wire capture, parsing, keep/partial/forget
 * classification, redaction, JSON output, privacy gate) runs offline.
 */
function sendStubOnce({ rows, rowLineCountOf }) {
  const lines = rows.map((row) => {
    const L = rowLineCountOf(row.unit);
    if (row.index % 3 === 1 || L === null) {
      return JSON.stringify({ [row.index]: { forgetall: true, forgotten: `stub forget row ${row.index}` } });
    }
    if (row.index % 3 === 2) {
      return JSON.stringify({ [row.index]: { keeplines: [[1, L]], forgotten: 'None' } });
    }
    if (L >= 2) {
      return JSON.stringify({ [row.index]: { keeplines: [[1, 1]], forgotten: `stub partial row ${row.index}` } });
    }
    return JSON.stringify({ [row.index]: { forgetall: true, forgotten: `stub forget row ${row.index}` } });
  });
  return {
    ok: true,
    halted: false,
    haltReason: null,
    httpStatus: null,
    finishReason: 'stop',
    latencyMs: 0,
    tokens: { prompt: null, cached: null, uncached: null, completion: null },
    replyText: `${lines.join('\n')}\n`,
  };
}

// ---------------------------------------------------------------- vanilla history loading & cut resolution

function launchRootsOf(override) {
  if (override) return [resolve(override)];
  return [
    join(REPO_ROOT, 'scratchpad', 'launch', '2026-11-18-leak-safe-110'),
    join(MAIN_REPO_ROOT, 'scratchpad', 'launch', '2026-11-18-leak-safe-110'),
  ];
}

function findSessionLog(historyId, momentsRoot) {
  const runName = HISTORY_RUNS[historyId];
  if (runName === undefined) refuse('argument', `unknown history "${historyId}"`);
  for (const root of launchRootsOf(momentsRoot)) {
    const sessionsDir = join(root, runName, 'evidence', 'sessions');
    if (!existsSync(sessionsDir)) continue;
    const found = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name === 'session.v4.jsonl') found.push(full);
      }
    };
    walk(sessionsDir);
    if (found.length === 1) return found[0];
  }
  refuse('history-missing', `session.v4.jsonl for ${historyId} (${runName}) not found under launch roots`);
}

function loadRawHistory(filePath) {
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/u).filter(Boolean);
  const header = JSON.parse(lines[0]);
  const rawEvents = lines.slice(1);
  const events = rawEvents.map((l) => JSON.parse(l));
  const firstCompactionSeq = events.find((e) => e.type === 'compaction/start')?.seq ?? Number.POSITIVE_INFINITY;
  const preCompactionSteps = [];
  let stepCount = 0;
  let lastPrompt = 0;
  for (const ev of events) {
    if (ev.seq >= firstCompactionSeq) break;
    if (ev.type === 'assistant/message') {
      const u = ev.data?.message?.usage ?? ev.data?.usage;
      if (u) {
        lastPrompt = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
      }
    }
    if (ev.type === 'step/end') {
      stepCount += 1;
      preCompactionSteps.push({ turn: stepCount, seq: ev.seq, billedPrompt: lastPrompt });
    }
  }
  return { header, rawEvents, events, firstCompactionSeq, preCompactionSteps };
}

/** Fast surface fold up to `cutSeq` excluding host-pruned (`compaction/prune`) rows for cut-turn selection. */
function fastUnitCountsAt({ history, cutSeq, floorBytes, product }) {
  const { header, events } = history;
  const surface = [];
  const prunedSeqs = new Set();
  for (const ev of events) {
    if (ev.seq > cutSeq) break;
    if (ev.type === 'compaction/prune') {
      for (const s of ev.data?.shadowedSeqs ?? []) prunedSeqs.add(s);
    }
    if (ev.surfaceOp === 'append') surface.push(ev.seq);
    else if (ev.surfaceOp && ev.surfaceOp.op === 'replace') {
      const a = surface.indexOf(ev.surfaceOp.startSeq);
      const b = surface.indexOf(ev.surfaceOp.endSeq);
      if (a >= 0 && b >= a) surface.splice(a, b - a + 1, ev.seq);
    }
  }
  const liveSurface = surface.filter((s) => !prunedSeqs.has(s));
  const sync = product.plugin.surfaceTranscript(
    { id: header.id, seq: cutSeq + 1, eventAt: (s) => (s <= cutSeq ? events[s] : undefined), surface: { nodes: liveSurface } },
    { sessionId: header.id },
  );
  const nodes = product.dsh.toCoreTranscript(sync.items).map((e) => e.node);
  const scopeNodes = product.dsh.toCoreTranscript(sync.scopeItems).map((e) => e.node);
  const units = new product.core.UnitTracker({ sessionId: header.id, barBytes: floorBytes }).units({
    sessionId: header.id,
    revision: `scan-${cutSeq}`,
    nodes,
    scopeNodes,
    currentTurnOrdinal: sync.currentTurnOrdinal,
    currentStepOrdinal: sync.currentStepOrdinal,
    completedThroughTurnOrdinal: sync.completedThroughTurnOrdinal,
  }).filter((u) => product.retention.dshRetentionOf(u.nodeId, sync.items) === null);

  return {
    'tool-result': units.filter((u) => u.kind === 'tool-result').length,
    'tool-call-arguments': units.filter((u) => u.kind === 'tool-call-arguments').length,
    'assistant-reasoning': units.filter((u) => u.kind === 'assistant-reasoning').length,
  };
}

/** Resolve the cut turn for one (history, context, floorBytes) group using selectCutTurn. */
function resolveGroupCut({ historyId, history, context, floorBytes, groupRuns, product }) {
  const nominalTurn = NOMINAL_CUT_TURNS[historyId][context];
  const requirements = { 'tool-result': 0, 'tool-call-arguments': 0, 'assistant-reasoning': 0 };
  for (const run of groupRuns) {
    if (run.rows === 'all') continue;
    const q = run.scope === 'results'
      ? { 'tool-result': run.rows, 'tool-call-arguments': 0, 'assistant-reasoning': 0 }
      : expandedKindQuota(run.rows);
    for (const k of UNIT_KINDS) requirements[k] = Math.max(requirements[k], q[k]);
  }
  const target = CONTEXT_TARGET_TOKENS[context];
  const minPrompt = Math.ceil(target * (1 - CUT_TOLERANCE_RATIO));
  const maxPrompt = Math.floor(target * (1 + CUT_TOLERANCE_RATIO));
  const windowSteps = history.preCompactionSteps.filter(
    (s) => s.turn === nominalTurn || (s.turn > nominalTurn && s.billedPrompt >= minPrompt && s.billedPrompt <= maxPrompt),
  );
  // Check nominal first so we skip scanning later steps when nominal already fills every run in the group
  const nomStep = windowSteps.find((s) => s.turn === nominalTurn);
  if (nomStep === undefined) refuse('cut-missing', `nominal turn ${nominalTurn} absent in ${historyId}`);
  const nomCounts = fastUnitCountsAt({ history, cutSeq: nomStep.seq, floorBytes, product });
  const nomFills = UNIT_KINDS.every((k) => nomCounts[k] >= requirements[k]);
  if (nomFills) {
    return {
      filled: true,
      moved: false,
      nominalTurn,
      cut: { ...nomStep, counts: nomCounts },
      minPrompt,
      maxPrompt,
    };
  }
  const candidates = windowSteps.map((s) => ({
    ...s,
    counts: s.turn === nominalTurn ? nomCounts : fastUnitCountsAt({ history, cutSeq: s.seq, floorBytes, product }),
  }));
  return selectCutTurn({ level: context, nominalTurn, candidates, requirements });
}

/**
 * Load one resolved cut through dsh's real SessionStore in a fresh temporary
 * DSH_HOME, verify no host-pruned row remains on the surface, build both
 * `results` and `expanded` plans at `floorBytes`, and return baseMessages + tools.
 */
async function buildCutContext({ history, cut, floorBytes, product }) {
  const { header, rawEvents } = history;
  if (cut.seq >= history.firstCompactionSeq) {
    refuse('cut-after-compaction', `cut seq ${cut.seq} is at or after first compaction ${history.firstCompactionSeq}`);
  }
  const prefixRaw = rawEvents.slice(0, cut.seq + 1);
  const home = mkdtempSync(join(tmpdir(), HOME_PREFIX));
  const realDsh = join(homedir(), '.dsh');
  if (home === realDsh || home.startsWith(realDsh)) {
    throw new Error('temporary DSH_HOME landed inside real ~/.dsh');
  }
  const outerHome = process.env.DSH_HOME;
  let ctx = null;
  let handle = null;
  try {
    process.env.DSH_HOME = home;
    ctx = (await bootStore()).ctx;
    copyLogInto(home, header.id, header, prefixRaw);
    handle = await ctx.sessionPersistence.open(header.id, 'write');
    const slice = await handle.read(0);
    const session = ctx.sessions.prepare(header.id, {
      seed: [...slice.events],
      meta: structuredClone(handle.header),
      inheritedEventCount: handle.inheritedEventCount,
      eventState: slice.eventState,
    });
    const unstored = session.snapshotEvents(slice.events.length);
    if (unstored.length > 0) await handle.append(unstored);

    const surf = surfaceOf(session);
    // Gate: verify host-pruned (compaction/prune) seqs are absent from surface.nodes
    const prunedSeqs = new Set();
    for (let s = 0; s < session.seq; s += 1) {
      const ev = session.eventAt(s);
      if (ev?.type === 'compaction/prune') {
        for (const seq of ev.data?.shadowedSeqs ?? []) prunedSeqs.add(seq);
      }
    }
    const leakedPruned = surf.nodes.filter((s) => prunedSeqs.has(s));
    if (leakedPruned.length > 0) {
      refuse('host-pruned-on-surface', `${leakedPruned.length} host-pruned seq(s) remained on surface`);
    }

    const sync = product.plugin.surfaceTranscript(
      { id: header.id, seq: session.seq, eventAt: (s) => session.eventAt(s), surface: { nodes: surf.nodes } },
      { sessionId: header.id },
    );
    const nodes = product.dsh.toCoreTranscript(sync.items).map((e) => e.node);
    const scopeNodes = product.dsh.toCoreTranscript(sync.scopeItems).map((e) => e.node);
    const snapshot = {
      sessionId: header.id,
      revision: `cut-${cut.turn}-f${floorBytes}`,
      nodes,
      scopeNodes,
      currentTurnOrdinal: sync.currentTurnOrdinal,
      currentStepOrdinal: sync.currentStepOrdinal,
      completedThroughTurnOrdinal: sync.completedThroughTurnOrdinal,
    };
    const allUnits = new product.core.UnitTracker({ sessionId: header.id, barBytes: floorBytes })
      .units(snapshot)
      .filter((u) => product.retention.dshRetentionOf(u.nodeId, sync.items) === null);
    const resUnits = allUnits.filter((u) => u.apply !== 'withheld');
    const trNodes = nodes.filter((n) => n.kind === 'tool-result');
    const episodes = new product.core.EpisodeTracker({ noNewPathSteps: null }).detect({
      sessionId: header.id,
      results: trNodes,
      currentStepOrdinal: snapshot.currentStepOrdinal,
      completedThroughTurnOrdinal: snapshot.completedThroughTurnOrdinal,
    });
    const callFacts = product.dsh.callFactsOf(sync.items, sync.scopeItems);
    const planResults = product.core.planPrunePass({
      units: resUnits,
      nodes: trNodes,
      transcriptNodes: nodes,
      episodes,
      callFacts,
      round: 1,
      classes: {},
      grammar: 'jsonl-20-nokeepall',
    });
    const planExpanded = product.core.planPrunePass({
      units: allUnits,
      nodes: trNodes,
      transcriptNodes: nodes,
      scopeNodes,
      episodes,
      callFacts,
      round: 1,
      classes: {},
      grammar: 'jsonl-20-nokeepall',
    });
    const tools = session.requestHeader?.()?.tools ?? [];
    return {
      sessionId: header.id,
      baseMessages: surf.messages,
      tools,
      hostPrunedExcluded: prunedSeqs.size,
      plans: { results: planResults, expanded: planExpanded },
    };
  } finally {
    try { await handle?.close(); } catch { /* cleaned below */ }
    try { await ctx?.stop?.(); } catch { /* cleaned below */ }
    if (outerHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = outerHome;
    try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* best effort */ }
  }
}

// ---------------------------------------------------------------- privacy gate

function runPrivacyGate(evidenceDir) {
  const gateArgs = [PRIVACY_GATE_SCRIPT, '--root', evidenceDir];
  for (const root of [REPO_ROOT, MAIN_REPO_ROOT]) {
    const candidate = join(root, 'dev', 'privacy', 'private-tokens.local.txt');
    if (existsSync(candidate)) {
      gateArgs.push('--tokens', candidate);
      break;
    }
  }
  const res = spawnSync(process.execPath, gateArgs, { encoding: 'utf8' });
  const ok = res.status === 0;
  const output = `${res.stdout ?? ''}${res.stderr ?? ''}`.trim();
  return { ok, status: res.status, output };
}

// ---------------------------------------------------------------- CLI args & evidence guard

function assertEvidenceUnderLaunch(evidenceDir) {
  const abs = resolve(evidenceDir);
  const allowedBases = [
    resolve(REPO_ROOT, 'scratchpad', 'launch'),
    resolve(MAIN_REPO_ROOT, 'scratchpad', 'launch'),
  ];
  const inside = allowedBases.some((base) => {
    const rel = relative(base, abs);
    return rel !== '' && !rel.startsWith('..') && !rel.includes(`..${sep}`);
  });
  if (!inside) {
    refuse('argument', '--evidence must point to a subfolder under scratchpad/launch/');
  }
  return abs;
}

function parseArgs(argv) {
  const out = {
    chunk: 'dry',
    cells: null,
    context: 'all',
    scope: 'all',
    histories: 'v1,v2,v3',
    floorBytes: null,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    transport: 'stub',
    killMs: null,
    tokenGrant: null,
    evidence: null,
    seed: null,
    dshRoot: null,
    momentsRoot: null,
    baseURL: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) refuse('argument', `${flag} needs a value`);
      return argv[(i += 1)];
    };
    if (flag === '--chunk') out.chunk = String(next());
    else if (flag === '--cells') out.cells = String(next());
    else if (flag === '--context') out.context = String(next());
    else if (flag === '--scope') out.scope = String(next());
    else if (flag === '--histories') out.histories = String(next());
    else if (flag === '--floor-bytes') out.floorBytes = Number(next());
    else if (flag === '--max-attempts') out.maxAttempts = Number(next());
    else if (flag === '--transport') out.transport = String(next());
    else if (flag === '--kill-ms') out.killMs = Number(next());
    else if (flag === '--token-grant') out.tokenGrant = Number(next());
    else if (flag === '--evidence') out.evidence = String(next());
    else if (flag === '--seed') out.seed = String(next());
    else if (flag === '--dsh-root') out.dshRoot = String(next());
    else if (flag === '--moments-root') out.momentsRoot = String(next());
    else if (flag === '--base-url') out.baseURL = String(next());
    else refuse('argument', `unknown argument ${flag}`);
  }
  if (!/^[A-Za-z0-9._-]+$/u.test(out.chunk)) {
    refuse('argument', '--chunk must contain only letters, digits, ., _, -');
  }
  if (out.transport !== 'stub' && out.transport !== 'deepseek') {
    refuse('argument', `--transport must be stub or deepseek; got "${out.transport}"`);
  }
  if (!Number.isSafeInteger(out.maxAttempts) || out.maxAttempts < 1) {
    refuse('argument', `--max-attempts must be a positive safe integer; got ${String(out.maxAttempts)}`);
  }
  if (out.maxAttempts > 2) {
    // The product sends the table and at most one correction; a third attempt
    // would record a send that cannot happen.
    refuse('argument', `--max-attempts above 2 adds no send; got ${String(out.maxAttempts)}`);
  }
  if (out.evidence === null) {
    out.evidence = join(REPO_ROOT, 'scratchpad', 'launch', '2026-12-01-ask-size-sim', out.chunk);
  }
  out.evidence = assertEvidenceUnderLaunch(out.evidence);
  if (out.seed === null) out.seed = out.chunk;
  return out;
}

// ---------------------------------------------------------------- main

async function loadProduct() {
  return {
    core: await import('@cremator/core'),
    dsh: await import('../../src/index.js'),
    plugin: await import('../../src/plugin.js'),
    retention: await import('../../src/retention.js'),
  };
}

async function main(argv) {
  const args = parseArgs(argv);
  const isPaid = args.transport === 'deepseek';
  let killTimer = null;
  let key = null;
  let credentialsFileTouched = false;
  let grant = null;
  let baseURL = ROUTE.baseURL;

  // Paid guards: arm kill timer BEFORE reading key or opening any input
  if (isPaid) {
    if (args.killMs === null || !Number.isSafeInteger(args.killMs) || args.killMs <= 0) {
      refuse('kill-ms-invalid', '--kill-ms <ms> is required for --transport deepseek and must be a positive integer');
    }
    const killErr = timerDelayRefusal(args.killMs, '--kill-ms');
    if (killErr !== null) refuse('kill-ms-invalid', killErr);
    killTimer = armKillTimer(args.killMs);

    if (args.tokenGrant === null || !Number.isSafeInteger(args.tokenGrant) || args.tokenGrant <= 0) {
      refuse('token-grant-invalid', '--token-grant <n> is required for --transport deepseek and must be a positive integer');
    }
    const credOverride = process.env[CREDENTIALS_ENV];
    if (args.baseURL !== null) {
      if (credOverride === undefined || credOverride === '') {
        refuse('base-url-with-real-key', '--base-url requires DSH_CREDENTIALS_FILE pointing at a test credentials file');
      }
      if (!LOOPBACK_HOSTS.includes(new URL(args.baseURL).hostname)) {
        refuse('base-url-not-loopback', '--base-url may only target loopback');
      }
      baseURL = args.baseURL;
    }
    if (existsSync(args.evidence) && readdirSync(args.evidence).length > 0) {
      refuse('evidence-not-new', 'evidence directory already has files; use a fresh folder for a paid chunk');
    }

    // Read key in-process only; never printed, never exported
    credentialsFileTouched = true;
    const keyResult = readKey();
    if (keyResult.key === null || keyResult.key === '') {
      refuse('key-missing', `no DEEPSEEK_API_KEY found at ${credentialsPath()}`);
    }
    key = keyResult.key;
  } else if (args.baseURL !== null) {
    refuse('argument', '--base-url is only valid with --transport deepseek');
  }

  try {
    const plan = planCells({
      cells: args.cells,
      context: args.context,
      scope: args.scope,
      histories: args.histories,
      floorBytes: args.floorBytes,
    });
    const schedule = scheduleRuns({ runs: plan.runs, seed: args.seed });

    initChainSim({ dshRoot: args.dshRoot, key });
    const product = await loadProduct();
    const { capture } = await wireBuilder();

    mkdirSync(args.evidence, { recursive: true });
    if (isPaid) {
      grant = {
        granted: args.tokenGrant,
        used: 0,
        remaining: args.tokenGrant,
        path: join(args.evidence, 'grant.json'),
        keyState: undefined,
      };
      writeGrant(grant, 'found');
    }

    const startedAt = new Date().toISOString();
    const historyCache = new Map();
    const cutContextCache = new Map();
    const askRecords = [];
    const errors = [];

    // Group runs by (history, context, floorBytes) to resolve cuts consistently and cache SessionStore builds
    const runsByGroup = new Map();
    for (const run of schedule.orderedRuns) {
      const gkey = `${run.history}|${run.context}|${run.floorBytes}`;
      if (!runsByGroup.has(gkey)) runsByGroup.set(gkey, []);
      runsByGroup.get(gkey).push(run);
    }

    for (const run of schedule.orderedRuns) {
      if (!historyCache.has(run.history)) {
        const logPath = findSessionLog(run.history, args.momentsRoot);
        historyCache.set(run.history, loadRawHistory(logPath));
      }
      const rawHist = historyCache.get(run.history);
      const gkey = `${run.history}|${run.context}|${run.floorBytes}`;
      if (!cutContextCache.has(gkey)) {
        const resolved = resolveGroupCut({
          historyId: run.history,
          history: rawHist,
          context: run.context,
          floorBytes: run.floorBytes,
          groupRuns: runsByGroup.get(gkey),
          product,
        });
        const built = await buildCutContext({
          history: rawHist,
          cut: resolved.cut,
          floorBytes: run.floorBytes,
          product,
        });
        cutContextCache.set(gkey, { resolved, built });
      }
      const { resolved, built } = cutContextCache.get(gkey);
      const scopePlan = built.plans[run.scope];
      const trimmed = sliceOfferedRows(scopePlan.askRows, run.rows, run.scope, { strict: false });

      // Estimate table tokens on the trimmed table via core's nextTable + estimatePassTokens
      const tableEstimate = product.core.estimatePassTokens({
        ...scopePlan,
        askRows: trimmed.rows,
        tables: [product.core.nextTable(trimmed.rows)],
      });

      const outcome = await runAskWithRetries({
        slicedRows: trimmed.rows,
        baseMessages: built.baseMessages,
        tools: built.tools,
        capture,
        core: product.core,
        maxAttempts: args.maxAttempts,
        key,
        sendAttempt: async ({ rows, body, estimate, timeoutMs }) => {
          if (!isPaid) return sendStubOnce({ rows, rowLineCountOf: product.core.rowLineCountOf });
          return sendDeepseekOnce({ body, estimate, timeoutMs, baseURL, key, grant });
        },
      });

      const askRecord = {
        type: 'ask',
        chunk: args.chunk,
        label: run.label,
        cell: run.cell,
        context: run.context,
        scope: run.scope,
        floorBytes: run.floorBytes,
        history: run.history,
        repeat: run.repeat,
        orderIndex: run.orderIndex,
        cutSeed: run.cutSeed,
        nominalCutTurn: resolved.nominalTurn,
        cutTurn: resolved.cut.turn,
        cutMoved: resolved.moved,
        cutSeq: resolved.cut.seq,
        cutBilledPrompt: resolved.cut.billedPrompt,
        hostPrunedExcluded: built.hostPrunedExcluded,
        transport: args.transport,
        requestedRows: run.rows,
        offeredRowsBeforeTrimming: trimmed.offeredRowsBeforeTrimming,
        availableByKind: trimmed.availableByKind,
        rowsAfterTrimming: trimmed.rowsAfterTrimming,
        keptByKind: trimmed.keptByKind,
        rowsDropped: trimmed.rowsDropped,
        droppedByKind: trimmed.droppedByKind,
        quota: trimmed.quota,
        shortfall: trimmed.shortfall,
        askTableTokens: tableEstimate.askTableTokens,
        askMessageBytes: outcome.askMessageBytes,
        askMessageSha256: outcome.askMessageSha256,
        wireBytes: outcome.wireBytes,
        wireMessages: outcome.wireMessages,
        estimatedBilledPromptTokens: outcome.estimatedBilledPromptTokens,
        timeoutMs: timeoutForRowCount(trimmed.rowsAfterTrimming),
        halted: outcome.halted,
        haltReason: outcome.haltReason,
        haltedRows: outcome.haltedRows,
        attempt1: outcome.attempt1,
        answered: outcome.answered,
        refusedByCode: outcome.refusedByCode,
        neverAnsweredAfterRetry: outcome.neverAnsweredAfterRetry,
        usedForgetall: outcome.usedForgetall,
        latencyMs: outcome.latencyMs,
        totalLatencyMs: outcome.totalLatencyMs,
        finishReason: outcome.finishReason,
        tokens: outcome.tokens,
        retry: outcome.retry,
      };

      const fileSlug = `${args.chunk}-${run.label}-${run.context}-${run.scope}-${run.rows}-f${run.floorBytes}-${run.history}-r${run.repeat}.json`;
      writeFileSync(
        join(args.evidence, fileSlug),
        `${JSON.stringify({ ...askRecord, redactedReplies: outcome.redactedReplies }, null, 2)}\n`,
      );
      askRecords.push(askRecord);
      if (isPaid && outcome.halted) {
        errors.push({ label: run.label, cell: run.cell, reason: `halted:${outcome.haltReason}` });
      }
    }

    // Run private-text gate BEFORE summary.jsonl is written; failure is a nonzero exit
    const preGate = runPrivacyGate(args.evidence);
    if (!preGate.ok) {
      refuse('privacy-gate', `private-text-gate failed before summary write (exit ${preGate.status})`);
    }

    const metaLine = {
      type: 'run-meta',
      chunk: args.chunk,
      transport: args.transport,
      credentialsFileTouched,
      seed: schedule.seed,
      visitOrder: schedule.visitOrder,
      plannedCells: plan.cells.length,
      plannedAsks: schedule.orderedRuns.length,
      maxAttempts: args.maxAttempts,
      killMs: isPaid ? args.killMs : null,
      tokenGrant: isPaid ? args.tokenGrant : null,
      startedAt,
    };
    const summaryLine = {
      type: 'run-summary',
      chunk: args.chunk,
      transport: args.transport,
      credentialsFileTouched,
      seed: schedule.seed,
      cellsBuilt: askRecords.length,
      shortfalls: askRecords.filter((r) => r.shortfall !== null).map((r) => ({
        label: r.label, cell: r.cell, cutTurn: r.cutTurn, cutBilledPrompt: r.cutBilledPrompt,
        shortfall: r.shortfall,
      })),
      errors,
      privacyGate: 'pass',
      grantUsed: grant?.used ?? null,
      finishedAt: new Date().toISOString(),
    };
    const summaryPath = join(args.evidence, 'summary.jsonl');
    const jsonlLines = [
      JSON.stringify(metaLine),
      ...askRecords.map((r) => JSON.stringify(r)),
      JSON.stringify(summaryLine),
    ];
    writeFileSync(summaryPath, `${jsonlLines.join('\n')}\n`);

    // Re-verify privacy gate over the complete evidence folder including summary.jsonl
    const postGate = runPrivacyGate(args.evidence);
    if (!postGate.ok) {
      refuse('privacy-gate', `private-text-gate failed after summary write (exit ${postGate.status})`);
    }

    // Compact strictly redacted stdout report (counts, codes, hashes, tokens only)
    process.stdout.write(`transport: ${args.transport} (credentialsFileTouched=${credentialsFileTouched})\n`);
    process.stdout.write(`chunk: ${args.chunk} seed=${schedule.seed} cells=${askRecords.length} errors=${errors.length} privacyGate=PASS\n`);
    const fmtKind = (k) => `${k['tool-result']}/${k['tool-call-arguments']}/${k['assistant-reasoning']}`;
    for (const r of askRecords) {
      const sf = r.shortfall === null ? 'exact' : `shortfall(-${r.shortfall.deficit})`;
      process.stdout.write(
        `  ${r.label} ${r.context} ${r.scope} f=${r.floorBytes} ${r.history} t=${r.cutTurn}${r.cutMoved ? `(from ${r.nominalCutTurn})` : ''} p=${r.cutBilledPrompt}`
        + ` | avail=${r.offeredRowsBeforeTrimming}(${fmtKind(r.availableByKind)})`
        + ` kept=${r.rowsAfterTrimming}(${fmtKind(r.keptByKind)}) drop=${r.rowsDropped} [${sf}]`
        + ` | tblTok=${r.askTableTokens} estPrompt=${r.estimatedBilledPromptTokens} to=${r.timeoutMs / 1000}s\n`,
      );
    }
    return errors.length === 0 ? 0 : 1;
  } finally {
    if (killTimer !== null) clearTimeout(killTimer);
  }
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      const msg = error instanceof SweepRefusal
        ? `${error.reason}: ${error.detail}`
        : redactSecrets(error instanceof Error ? error.message : String(error), null);
      process.stderr.write(`ask-size-sweep refused: ${msg}\n`);
      process.exitCode = 2;
    },
  );
}
