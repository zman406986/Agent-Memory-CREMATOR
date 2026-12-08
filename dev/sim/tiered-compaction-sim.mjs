#!/usr/bin/env node
/**
 * Large-vanilla-context replay sim for the tiered compaction ladder (ADR-0095;
 * the tier-2 queue and host-compaction hijack are ADR-0099).
 *
 * Replays the three real vanilla dsh session histories under
 * `scratchpad/launch/2026-11-18-leak-safe-110/` through the PRODUCT modules —
 * `PruneWindowTrigger` and `runTieredBoundary` — on the real `dsh-session` and
 * `dsh-token-meter` packages. The host session is restored from the recorded
 * log and every replayed event is appended through the host's own
 * `Session.append`, so the spliced log is a real v4 log that reloads cleanly.
 * The live probe separately uses `planTieredCut`, `buildT3ForkRequest` and
 * `wrapSummary` on the real provider route.
 *
 * ## What is replayed, exactly
 *
 * - Readings are the host's recorded billed prompts: `inputTokens +
 *   cacheReadTokens` on each `assistant/message` usage row, fed one step stale
 *   at the boundary that closes that step (the mount's reading, ISSUE-092).
 *   The sim does NOT re-price future turns after a counterfactual splice: the
 *   recorded future is fixed, and the splice's own price is reported beside it.
 * - The host's own tool-result prune rows (`compaction/prune` plus their
 *   in-place replacements) are NOT replayed: the T1 stand-in below owns
 *   pruning in this counterfactual, so the host's maintenance is skipped.
 * - A native host compaction's rows (`compaction/start|summary|end`) are NOT
 *   replayed: the counterfactual keeps cremator's surface, and the latch is
 *   re-armed exactly as the mount re-arms at `compaction/end`
 *   (`noteNativeCompaction`). The recorded post-compaction readings then give
 *   the next cycle its below-bar excursion.
 * - T1 is SIMULATED: on every T1 fire the largest stale tool results
 *   (>= 512 host-estimated tokens, older than `keepReasoningTurns` assistant
 *   steps, tool name not `skill`, not already a receipt) are replaced by the
 *   product's `[not retained] ... · necromancy recall:sha256:<hex>` receipt,
 *   up to a fraction of the reading. Every removal is a real
 *   `compaction/prune` + surface-replacing `tool/result` append.
 * - The boundary ladder is tier-1 only. ADR-0099 queues tier 2 for the host's
 *   compaction hijack and fires no tier 2 or tier 3 at a crossing or at the
 *   70% line, so this walk (which calls `runTieredBoundary` and does not
 *   emulate the hijack) records no tier-2 or tier-3 pass. The T3 fork builder
 *   is exercised on its own by the live probe below, whose model is a
 *   deterministic stub (no socket, no key) unless the real transport is asked.
 *
 * ## The walk
 *
 * Events are appended in recorded order. At the `step/end` that closes a step
 * whose `assistant/message` carried usage, `runTieredBoundary` observes the
 * billed reading. T1 fires run the stand-in, then `noteT1Completed`. The walk
 * stops at the second native compaction.
 *
 * ## Evidence and secrets
 *
 * Offline runs write nothing unless `--evidence <dir>` is given. The live probe
 * (`--probe-t3-cache --transport deepseek --kill-ms <ms>`) reads the key in
 * process from `~/.dsh/.credentials.yaml` (`C:\Users\<user>\.dsh\...`; the
 * second device uses the same shape), never exports or prints it, sets a kill
 * timer, and writes ONLY
 * `scratchpad/launch/2026-12-02-tiered-sim/t3-cache-probe.json`.
 *
 * Usage (from the worktree root):
 *   node --experimental-strip-types --no-warnings \
 *     --import ./scripts/ts-resolve-hooks.mjs \
 *     dev/sim/tiered-compaction-sim.mjs [--histories all] [--json]
 *   node ... dev/sim/tiered-compaction-sim.mjs --probe-t3-cache --dry-run
 *   node ... dev/sim/tiered-compaction-sim.mjs --probe-t3-cache \
 *     --transport deepseek --kill-ms 600000
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  armKillTimer, credentialsPath, initChainSim, readKey, wireBuilder,
} from './stored-rebuild-send.mjs';

export const ROOT = resolve(import.meta.dirname, '..', '..');
export const VANILLA_RUN = join('scratchpad', 'launch', '2026-11-18-leak-safe-110');
export const EVIDENCE_DIR = join(ROOT, 'scratchpad', 'launch', '2026-12-02-tiered-sim');
export const PROBE_FILE = join(EVIDENCE_DIR, 't3-cache-probe.json');
export const WINDOW_TOKENS = 400_000;
export const T1_FLOOR_TOKENS = 512;
export const T1_SAVE_FRACTION = 0.08;
export const T1_MAX_ITEMS = 60;

/** The three real vanilla histories; `marks` are the task's own turn table. */
export const HISTORIES = Object.freeze([
  Object.freeze({
    id: 'n3', run: 'vanilla-n3-clean-guard2',
    sessionId: 'session-00000000-0000-4000-8000-0000000000e3',
    marks: Object.freeze({ 100_000: 85, 180_000: 162, 280_000: 247, compaction: 338 }),
  }),
  Object.freeze({
    id: 'v1', run: 'vanilla',
    sessionId: 'session-00000000-0000-4000-8000-0000000000e1',
    marks: Object.freeze({ 100_000: 76, 180_000: 129, 280_000: 184, compaction: 242 }),
  }),
  Object.freeze({
    id: 'n2', run: 'vanilla-n2-clean-guard',
    sessionId: 'session-00000000-0000-4000-8000-0000000000e2',
    marks: Object.freeze({ 100_000: 84, 180_000: 152, 280_000: 220, compaction: 287 }),
  }),
]);

/** One named refusal; the CLI prints it and exits nonzero. */
export class Refusal extends Error {
  constructor(reason, detail) {
    super(`${reason}: ${detail}`);
    this.reason = reason;
    this.detail = detail;
  }
}
const refuse = (reason, detail) => { throw new Refusal(reason, detail); };

/**
 * One boundary's record for the sim's report. The `after` counters are the
 * latch's own, including `t2Queued` — the state ADR-0099 arms and the hijack
 * consumes (ISSUE-1019). No removed field is restated here (ISSUE-1011).
 * @param {{turn: number, reading: number, outcome: object, before: object, state: object}} args
 * @returns {object}
 */
export function boundaryRecord({ turn, reading, outcome, before, state }) {
  return {
    turn,
    reading,
    tier: outcome.decision.tier,
    reason: outcome.decision.reason,
    before,
    after: {
      t1Count: state.t1Count,
      t2Count: state.t2Count,
      t1Failed45: state.t1Failed45,
      t2Queued: state.t2Queued,
    },
  };
}

/** The candidate evidence roots for both devices (relative to this worktree). */
export function vanillaRoots() {
  const roots = [join(ROOT, VANILLA_RUN)];
  roots.push(join(resolve(ROOT, '..', '..', '..'), VANILLA_RUN));
  return [...new Set(roots)];
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.name === 'session.v4.jsonl') out.push(full);
  }
  return out;
}

/** The history's log file, or null when the disposable evidence is absent. */
export function findHistoryFile(history) {
  for (const root of vanillaRoots()) {
    const sessions = join(root, history.run, 'evidence', 'sessions');
    const hit = walkFiles(sessions).find((file) => dirname(file).endsWith(history.sessionId));
    if (hit !== undefined) return hit;
  }
  return null;
}

/** Parse a v4 log strictly: every line must parse. */
export function readHistory(file) {
  const raw = readFileSync(file, 'utf8');
  const lines = raw.split(/\r?\n/u).filter((line) => line !== '');
  const header = JSON.parse(lines[0]);
  if (header.type !== 'session' || header.version !== 4) {
    refuse('history-shape', `${file} is not a v4 session header`);
  }
  const events = [];
  for (let index = 1; index < lines.length; index += 1) {
    try {
      events.push(JSON.parse(lines[index]));
    } catch (error) {
      refuse('history-json', `${file}:${index + 1}: ${error.message}`);
    }
  }
  return { header, events };
}

/** The host's billed prompt for one usage row. */
export function billedOf(usage) {
  if (usage === null || typeof usage !== 'object') return null;
  const input = Number.isSafeInteger(usage.inputTokens) ? usage.inputTokens : 0;
  const cache = Number.isSafeInteger(usage.cacheReadTokens) ? usage.cacheReadTokens : 0;
  return input + cache;
}

// ---------------------------------------------------------------- the installed dsh
let DSH = null;

/** Resolve the installed dsh packages (`npm root -g`), else the node beside us. */
function installedPackages() {
  const candidates = [];
  const npm = spawnSync('npm root -g', { encoding: 'utf8', shell: true, windowsHide: true });
  if (npm.status === 0 && typeof npm.stdout === 'string') candidates.push(npm.stdout.trim());
  candidates.push(join(dirname(process.execPath), 'node_modules'));
  for (const root of candidates) {
    const packages = join(root, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai');
    if (existsSync(join(packages, 'dsh-session', 'lib', 'index.js'))) return packages;
  }
  return null;
}

/** Load the real host session service, projection registry, meter, and message estimate. */
export async function loadDsh() {
  if (DSH !== null) return DSH;
  const packages = installedPackages();
  if (packages === null) refuse('dsh-missing', 'the installed dsh packages were not found');
  const load = (rel) => import(pathToFileURL(join(packages, rel)).href);
  const { Context } = await load('cordis/lib/index.js');
  const sessionPkg = await load('dsh-session/lib/index.js');
  const catalog = await load('dsh-session-format-catalog/lib/types/message-projections.js');
  const projectionPkg = await load('dsh-session-projection/lib/index.js');
  const meterPkg = await load('dsh-token-meter/lib/index.js');
  const estimateMod = await load('dsh-token-meter/lib/types/estimate.js');
  if (typeof sessionPkg.Session?.fromRestore !== 'function') {
    refuse('dsh-shape', 'the installed dsh-session exposes no Session.fromRestore');
  }
  if (typeof estimateMod.estimateMessage !== 'function') {
    refuse('dsh-shape', 'the installed dsh-token-meter exposes no estimateMessage');
  }
  DSH = {
    Session: sessionPkg.Session,
    projections: catalog.currentSessionMessageProjections,
    estimateMessage: estimateMod.estimateMessage,
    makeContext: () => new Context(),
    projectionPkg, meterPkg, packages,
  };
  return DSH;
}

/** A fresh context with the projection registry and the token meter started. */
async function makeMeterContext(dsh) {
  const ctx = dsh.makeContext();
  await ctx.plugin(dsh.projectionPkg.SessionProjectionRegistry, {}).await();
  await ctx.plugin(dsh.meterPkg.TokenMeter, {}).await();
  return ctx;
}

function restore(dsh, header, rows) {
  return dsh.Session.fromRestore(header.id, rows, header, 0, 'detached', dsh.projections);
}

// ---------------------------------------------------------------- the product
let PRODUCT = null;

export async function loadProduct() {
  if (PRODUCT !== null) return PRODUCT;
  const core = await import('@cremator/core');
  const tiered = await import(pathToFileURL(join(ROOT, 'src', 'tiered-compaction.ts')).href);
  const cut = await import(pathToFileURL(join(ROOT, 'src', 'tiered-cut.ts')).href);
  const t3 = await import(pathToFileURL(join(ROOT, 'src', 't3-summary.ts')).href);
  PRODUCT = {
    PruneWindowTrigger: core.PruneWindowTrigger,
    DEFAULT_TIERED_COMPACTION: core.DEFAULT_TIERED_COMPACTION,
    wrapSummary: core.wrapSummary,
    planTieredCut: cut.planTieredCut,
    buildT3ForkRequest: t3.buildT3ForkRequest,
    runTieredBoundary: tiered.runTieredBoundary,
  };
  return PRODUCT;
}

// ---------------------------------------------------------------- helpers over one session
function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function textOfMessage(message) {
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return '';
  return message.content
    .filter((block) => block !== null && typeof block === 'object' && block.type === 'text')
    .map((block) => block.text).join('');
}

function firstLineLabel(text, fallback) {
  const path = /<path>([^<]+)<\/path>/u.exec(text);
  if (path?.[1] !== undefined) return path[1].replace(/[\r\n\t]+/gu, ' ').trim();
  const line = text.split(/\r?\n/u)[0]?.replace(/[\r\n\t]+/gu, ' ').trim() ?? '';
  return line.length > 0 ? line.slice(0, 120) : fallback;
}

/** The tool name of every call, read once from the recorded log. */
function toolNamesOf(events) {
  const names = new Map();
  for (const event of events) {
    if (event.type !== 'tool/call') continue;
    if (typeof event.data?.callId === 'string' && typeof event.data?.name === 'string') {
      names.set(event.data.callId, event.data.name);
    }
  }
  return names;
}

/**
 * Replace the largest stale tool results with receipts, up to a fraction of
 * the reading. Every removal is the product's own two-row shape, appended
 * through the host.
 */
function applyT1StandIn({ session, rows, reading, estimateMessage, toolNameByCallId, keepTurns }) {
  const surface = session.surface.nodes;
  let assistantsSeen = 0;
  let totalAssistants = 0;
  for (const seq of surface) if (session.eventAt(seq)?.type === 'assistant/message') totalAssistants += 1;
  const candidates = [];
  for (const seq of surface) {
    const event = session.eventAt(seq);
    if (event?.type === 'assistant/message') { assistantsSeen += 1; continue; }
    if (event?.type !== 'tool/result') continue;
    if (totalAssistants - assistantsSeen < keepTurns) continue;
    const message = session.deriveEventMessage(event);
    if (message === null) continue;
    const text = textOfMessage(message);
    if (text.trim().startsWith('[not retained]')) continue;
    const callId = message.source?.callId ?? message.toolCallId ?? null;
    if (callId !== null && toolNameByCallId.get(callId) === 'skill') continue;
    const tokens = estimateMessage(message);
    if (tokens < T1_FLOOR_TOKENS) continue;
    candidates.push({ seq, tokens, message, text });
  }
  candidates.sort((left, right) => right.tokens - left.tokens || left.seq - right.seq);
  const target = Math.ceil(reading * T1_SAVE_FRACTION);
  let shadowed = 0;
  let replacement = 0;
  let removed = 0;
  for (const candidate of candidates) {
    if (removed >= T1_MAX_ITEMS || shadowed >= target) break;
    const receipt = {
      ...candidate.message,
      content: [{
        type: 'text',
        text: `[not retained] ${firstLineLabel(candidate.text, 'tool output')}`
          + ` · necromancy recall:sha256:${sha256(candidate.text)}`,
      }],
    };
    const replacementTokens = estimateMessage(receipt);
    const source = session.eventAt(candidate.seq);
    try {
      const priceRow = session.append('compaction/prune', {
        shadowedRange: { start: candidate.seq, end: candidate.seq },
        shadowedSeqs: [candidate.seq],
        shadowedTokenCount: candidate.tokens,
      });
      const receiptRow = session.append('tool/result', {
        ...source.data,
        message: receipt,
      }, {
        surfaceOp: { op: 'replace', startSeq: candidate.seq, endSeq: candidate.seq },
        sourceEventSeqs: [candidate.seq, priceRow.seq],
      });
      rows.push(priceRow, receiptRow);
    } catch (error) {
      refuse('t1-append', `the T1 receipt append was refused: ${error.message}`);
    }
    shadowed += candidate.tokens;
    replacement += replacementTokens;
    removed += 1;
  }
  return { removed, shadowedTokens: shadowed, replacementTokens: replacement,
    saved: shadowed - replacement, target };
}

// ---------------------------------------------------------------- the T3 stub
/** The deterministic offline model seam: one short checkpoint line, no socket. */
function stubLlm(captured) {
  return {
    stream(request) {
      captured.push(request);
      const text = textOfMessage(request.messages.at(-1));
      const part = /part="(\d+)"/u.exec(text)?.[1] ?? '1';
      const reply = `Checkpoint part ${part} (offline stub): earlier session context was folded `
        + 'into this checkpoint; exact paths, commands and identifiers stay in the retained tail.';
      const inputTokens = 1_000;
      const chunks = [
        { type: 'text-delta', text: reply },
        { type: 'usage', usage: { inputTokens, outputTokens: 24, totalTokens: inputTokens + 24, cacheReadTokens: 0 } },
        { type: 'finish', reason: 'stop' },
      ];
      return (async function* stream() { yield* chunks; }());
    },
  };
}

// ---------------------------------------------------------------- one history walk
/**
 * Replay one history. `options.file` overrides the path; a native compaction
 * boundary re-arms the latch and the walk stops at the second one.
 */
export async function runHistory(history, options = {}) {
  const file = options.file ?? findHistoryFile(history);
  if (file === null) refuse('history-missing', `${history.run} has no session.v4.jsonl`);
  const { header, events } = readHistory(file);
  const dsh = await loadDsh();
  const product = await loadProduct();
  const estimateMessage = dsh.estimateMessage;

  const ctx = await makeMeterContext(dsh);
  const seed = events[0];
  if (seed === undefined) refuse('history-empty', `${file} carries no session events`);
  // The host seed must be contiguous from seq 0; its first row is the seed, and
  // the constructor appends one `session/end-seed` row right after it.
  const session = restore(dsh, header, [seed]);
  const rows = [seed];
  const endSeed = session.eventAt(1);
  if (endSeed !== undefined) rows.push(endSeed);
  const journalRows = [];
  const journal = (kind, data) => journalRows.push({ kind, ...data });
  const trigger = new product.PruneWindowTrigger(
    WINDOW_TOKENS, product.DEFAULT_TIERED_COMPACTION.pruneThresholdTokens,
    product.DEFAULT_TIERED_COMPACTION,
  );
  const entry = {
    sessionId: header.id,
    copyOriginBySeq: new Map(),
    compactionGeneration: 0,
    pruneRounds: 0,
    billedPromptTokens: null,
    windowTokens: WINDOW_TOKENS,
    pruneTrigger: trigger,
    port: { snapshot: async () => ({}) },
  };
  const toolNameByCallId = toolNamesOf(events);
  const captured = [];
  const llm = stubLlm(captured);

  const fired = [];
  const t1Fires = [];
  const marks = {};
  const compactionObserved = [];
  let assistants = 0;
  let pending = null;
  let inCompaction = false;
  let skipReplacement = false;
  let stopped = null;
  let lastTurn = 0;

  const boundary = async (reading) => {
    const turn = assistants;
    entry.billedPromptTokens = reading;
    const meter = ctx.tokenMeter.measure(session);
    const estimate = {
      contentTokens: meter.surfaceTokens, prefixTokens: 0, totalTokens: meter.surfaceTokens,
    };
    const seqFrom = session.seq;
    const beforeState = { ...trigger.tierState };
    const outcome = await product.runTieredBoundary({
      session, entry, tiered: product.DEFAULT_TIERED_COMPACTION, turn: 0, step: turn,
      reading, estimate, prefix: null, windowSource: 'config', llm,
      target: undefined, journal,
      syncPass: () => {},
      measureRequest: () => {
        const after = ctx.tokenMeter.measure(session);
        return { contentTokens: after.surfaceTokens, prefixTokens: 0, totalTokens: after.surfaceTokens };
      },
      estimateMessage,
    });
    // Record every row the product appends so the serialized log stays
    // contiguous; a crossing under ADR-0099 appends none. T1's stand-in appends
    // its own rows below.
    for (let seq = seqFrom; seq < session.seq; seq += 1) rows.push(session.eventAt(seq));
    const state = trigger.tierState;
    const record = boundaryRecord({ turn, reading, outcome, before: beforeState, state });
    if (outcome.decision.fired) fired.push(record);
    if (outcome.pendingT1) {
      const t1 = applyT1StandIn({
        session, rows, reading, estimateMessage, toolNameByCallId,
        keepTurns: product.DEFAULT_TIERED_COMPACTION.keepReasoningTurns,
      });
      trigger.noteT1Completed();
      t1Fires.push({ turn, reading, ...t1 });
    }
    return record;
  };

  for (let index = 1; index < events.length; index += 1) {
    const event = events[index];
    if (skipReplacement) {
      skipReplacement = false;
      if (event.surfaceOp !== undefined && typeof event.surfaceOp === 'object') continue;
    }
    if (event.type === 'compaction/prune') {
      // The host's own prune row and its in-place replacement are skipped: the
      // T1 stand-in owns pruning in this counterfactual.
      skipReplacement = true;
      continue;
    }
    if (event.type === 'compaction/start') { inCompaction = true; continue; }
    if (inCompaction) {
      if (event.type === 'compaction/end') {
        inCompaction = false;
        entry.compactionGeneration += 1;
        trigger.noteNativeCompaction();
        marks.compaction = assistants;
        compactionObserved.push({ turn: assistants, seq: event.seq,
          note: 'surface kept; latch re-armed at compaction/end' });
        if (stopped === null && compactionObserved.length >= 2) stopped = 'second-native-compaction';
      }
      continue;
    }
    const eventOptions = event.surfaceOp === 'append'
      ? { surfaceOp: 'append' }
      : event.surfaceOp !== undefined && typeof event.surfaceOp === 'object'
        ? { surfaceOp: event.surfaceOp, sourceEventSeqs: event.sourceEventSeqs }
        : undefined;
    let appended;
    try {
      appended = session.append(event.type, event.data, eventOptions);
    } catch (error) {
      refuse('replay-append', `${event.type} at seq ${event.seq} was refused: ${error.message}`);
    }
    rows.push(appended);
    if (event.type === 'assistant/message') {
      const reading = billedOf(event.data?.usage);
      if (reading !== null) {
        assistants += 1;
        for (const mark of [100_000, 180_000, 280_000]) {
          if (marks[mark] === undefined && reading >= mark) marks[mark] = assistants;
        }
        pending = reading;
      }
    }
    if (event.type === 'step/end' && pending !== null) {
      lastTurn = assistants;
      await boundary(pending);
      pending = null;
      if (stopped !== null) break;
    }
  }
  if (pending !== null && stopped === null) {
    lastTurn = assistants;
    await boundary(pending);
  }

  // Reload: serialize the spliced log, restore it in a fresh host context, and
  // compare the token meter projection exactly.
  if (session.seq !== rows.length) {
    refuse('log-gap', `the session log is at seq ${session.seq} but ${rows.length} rows were kept`);
  }
  const logText = [JSON.stringify(header), ...rows.map((row) => JSON.stringify(row))]
    .join('\n') + '\n';
  const reloadCtx = await makeMeterContext(dsh);
  let reload;
  try {
    const parsedRows = logText.split('\n').filter((line) => line !== '').slice(1)
      .map((line) => JSON.parse(line));
    const reloaded = restore(dsh, header, parsedRows);
    const liveMeasure = ctx.tokenMeter.measure(session);
    const reloadedMeasure = reloadCtx.tokenMeter.measure(reloaded);
    const liveMessages = session.deriveMessages();
    const reloadedMessages = reloaded.deriveMessages();
    reload = {
      ok: true,
      formatErrors: 0,
      rows: parsedRows.length,
      surfaceNodes: { live: session.surface.nodes.length, reloaded: reloaded.surface.nodes.length },
      messages: { live: liveMessages.length, reloaded: reloadedMessages.length },
      meter: {
        live: { surfaceTokens: liveMeasure.surfaceTokens, totalTokens: liveMeasure.totalTokens,
          nodes: liveMeasure.nodes?.length ?? null, logRevision: liveMeasure.logRevision },
        reloaded: { surfaceTokens: reloadedMeasure.surfaceTokens,
          totalTokens: reloadedMeasure.totalTokens,
          nodes: reloadedMeasure.nodes?.length ?? null,
          logRevision: reloadedMeasure.logRevision },
        // The reload's constructor appends one `session/end-seed` row, so the
        // log revision differs by one by design; the projection itself must match,
        // including every node's priced token count.
        nodesExact: JSON.stringify(liveMeasure.nodes) === JSON.stringify(reloadedMeasure.nodes),
        baselineExact: JSON.stringify(liveMeasure.baseline)
          === JSON.stringify(reloadedMeasure.baseline),
        exact: liveMeasure.surfaceTokens === reloadedMeasure.surfaceTokens
          && liveMeasure.totalTokens === reloadedMeasure.totalTokens
          && JSON.stringify(liveMeasure.nodes) === JSON.stringify(reloadedMeasure.nodes),
      },
      summaries: reloadedMessages
        .filter((message) => message.source?.kind === 'cremator-summary')
        .map((message) => ({ part: message.source.part,
          textHead: textOfMessage(message).slice(0, 80) })),
    };
  } catch (error) {
    reload = { ok: false, formatErrors: 1, error: error.message };
  } finally {
    try { reloadCtx.scope?.dispose?.(); } catch { /* best effort */ }
  }
  try { ctx.scope?.dispose?.(); } catch { /* best effort */ }

  return {
    id: history.id, run: history.run, sessionId: history.sessionId, file,
    events: rows.length, lastTurn, stopped: stopped ?? 'walk-end',
    marks, t1Fires,
    compactionObserved, reload, fired,
    fixed: {
      reading: 'recorded billed prompts replayed as recorded; future turns not re-priced',
      t1StandIn: { floorTokens: T1_FLOOR_TOKENS, saveFraction: T1_SAVE_FRACTION,
        maxItems: T1_MAX_ITEMS },
      tiered: { ...product.DEFAULT_TIERED_COMPACTION },
      windowTokens: WINDOW_TOKENS,
    },
    logText,
  };
}

// ---------------------------------------------------------------- the live probe
function parseReply(text, contentType) {
  const whole = { text: '', finish: null, usage: null };
  if (!String(contentType).includes('text/event-stream') && !text.trimStart().startsWith('data:')) {
    let json;
    try { json = JSON.parse(text); } catch { return whole; }
    const choice = json?.choices?.[0];
    const content = choice?.message?.content;
    whole.text = typeof content === 'string' ? content : '';
    whole.finish = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
    whole.usage = json?.usage ?? null;
    return whole;
  }
  for (const line of text.split(/\r?\n/u)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (payload === '' || payload === '[DONE]') continue;
    let chunk;
    try { chunk = JSON.parse(payload); } catch { continue; }
    if (chunk?.usage !== undefined && chunk.usage !== null) whole.usage = chunk.usage;
    const choice = chunk?.choices?.[0];
    if (choice === undefined) continue;
    if (typeof choice.delta?.content === 'string') whole.text += choice.delta.content;
    if (typeof choice.finish_reason === 'string') whole.finish = choice.finish_reason;
  }
  return whole;
}

function usageOf(raw) {
  const int = (value) => (Number.isSafeInteger(value) ? value : null);
  const prompt = int(raw?.prompt_tokens);
  const hit = int(raw?.prompt_cache_hit_tokens) ?? int(raw?.prompt_tokens_details?.cached_tokens);
  const miss = int(raw?.prompt_cache_miss_tokens);
  const inputTokens = miss ?? (prompt !== null && hit !== null ? prompt - hit : prompt);
  const cacheReadTokens = hit;
  const outputTokens = int(raw?.completion_tokens);
  return {
    inputTokens, cacheReadTokens, outputTokens, promptTokens: prompt,
    cacheHitPct: hit !== null && inputTokens !== null && hit + inputTokens > 0
      ? hit / (hit + inputTokens) : null,
  };
}

async function sendOnce({ body, key, baseURL, timeoutMs }) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  let raw;
  try {
    response = await fetch(`${String(baseURL).replace(/\/+$/u, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: 'error',
    });
    raw = await response.text();
  } catch (error) {
    return { ok: false, httpStatus: null, latencyMs: Date.now() - started,
      aborted: controller.signal.aborted,
      error: error instanceof Error ? error.message : String(error) };
  } finally {
    clearTimeout(timer);
  }
  const parsed = parseReply(raw, response.headers.get('content-type') ?? '');
  return {
    ok: response.status >= 200 && response.status < 300,
    httpStatus: response.status,
    latencyMs: Date.now() - started,
    usage: usageOf(parsed.usage),
    finish: parsed.finish,
    replyText: parsed.text,
  };
}

/** Build both probe bodies over the recorded prefix; no socket. */
export async function buildProbeBodies(history, atTurn) {
  const file = findHistoryFile(history);
  if (file === null) refuse('history-missing', `${history.run} has no session.v4.jsonl`);
  const { header, events } = readHistory(file);
  const dsh = await loadDsh();
  const product = await loadProduct();
  initChainSim({});
  const ctx = await makeMeterContext(dsh);
  const seed = events[0];
  if (seed === undefined) refuse('history-empty', `${file} carries no session events`);
  const session = restore(dsh, header, [seed]);
  const rows = [seed];
  const endSeed = session.eventAt(1);
  if (endSeed !== undefined) rows.push(endSeed);
  let assistantTurn = 0;
  let reached = false;
  let inCompaction = false;
  let skipReplacement = false;
  for (const event of events.slice(1)) {
    if (skipReplacement) {
      skipReplacement = false;
      if (event.surfaceOp !== undefined && typeof event.surfaceOp === 'object') continue;
    }
    if (event.type === 'compaction/prune') { skipReplacement = true; continue; }
    if (event.type === 'compaction/start') { inCompaction = true; continue; }
    if (inCompaction) { if (event.type === 'compaction/end') inCompaction = false; continue; }
    const eventOptions = event.surfaceOp === 'append'
      ? { surfaceOp: 'append' }
      : event.surfaceOp !== undefined && typeof event.surfaceOp === 'object'
        ? { surfaceOp: event.surfaceOp, sourceEventSeqs: event.sourceEventSeqs }
        : undefined;
    rows.push(session.append(event.type, event.data, eventOptions));
    if (event.type === 'assistant/message') {
      assistantTurn += 1;
      if (assistantTurn >= atTurn) reached = true;
    }
    if (reached && event.type === 'step/end') break;
  }
  if (!reached) refuse('probe-turn', `the history has fewer than ${atTurn} assistant turns`);
  const cut = product.planTieredCut(session, product.DEFAULT_TIERED_COMPACTION.keepReasoningTurns);
  if (!cut.ok) refuse('probe-cut', `no T3 cut exists at turn ${atTurn} (${cut.reason})`);
  const request = product.buildT3ForkRequest(session, cut.prefixSeqs, 1);
  if (request === null) refuse('probe-request', 'the session exposes no request header for the fork');
  const note = { degraded: [] };
  const { capture } = await wireBuilder();
  const mainMessages = [...request.messages.slice(0, -1), {
    role: 'user', content: [{ type: 'text', text: 'Reply with the single word OK.' }],
  }];
  const warmBody = await capture(mainMessages, request.tools, note);
  const forkBody = await capture(request.messages, request.tools, note);
  const prefixIdentical = JSON.stringify(warmBody.messages.slice(0, -1))
    === JSON.stringify(forkBody.messages.slice(0, -1));
  const toolsIdentical = JSON.stringify(warmBody.tools) === JSON.stringify(forkBody.tools);
  const estimated = request.messages.reduce((sum, message) => sum + dsh.estimateMessage(message), 0);
  const headerNow = session.requestHeader();
  const built = {
    file, atTurn, rows: rows.length,
    cut: { ok: cut.ok, startIdx: cut.startIdx, cutIdx: cut.cutIdx,
      shadowed: cut.shadowedSeqs.length, prefix: cut.prefixSeqs.length,
      keptTurns: cut.keptTurns, basis: cut.cutBasis },
    estimatedPromptTokens: estimated,
    headerTools: Array.isArray(headerNow?.tools) ? headerNow.tools.length : null,
    requestTools: Array.isArray(request.tools) ? request.tools.length : null,
    prefixMessages: request.messages.length - 1, prefixIdentical, toolsIdentical,
    warmBody, forkBody,
  };
  try { ctx.scope?.dispose?.(); } catch { /* best effort */ }
  return built;
}

/** The T3 cache probe: warm the exact prefix, then fork over it. */
export async function probeT3Cache(options) {
  const history = HISTORIES.find((item) => item.id === (options.history ?? 'n3'));
  if (history === undefined) refuse('probe-history', `unknown history ${options.history}`);
  if (options.transport !== 'deepseek' && options.dryRun !== true) {
    refuse('probe-transport', 'a real probe needs --transport deepseek; use --dry-run to build bodies');
  }
  const atTurn = options.atTurn ?? 85;
  const built = await buildProbeBodies(history, atTurn);
  const result = {
    startedAt: new Date().toISOString(),
    history: history.id, run: history.run, atTurn,
    route: { provider: 'deepseek', model: 'deepseek-flash',
      baseURL: 'https://api.deepseek.com/v1' },
    evidence: PROBE_FILE,
    prefix: {
      messages: built.prefixMessages,
      identical: built.prefixIdentical,
      toolsIdentical: built.toolsIdentical,
      headerTools: built.headerTools,
      requestTools: built.requestTools,
      estimatedPromptTokens: built.estimatedPromptTokens,
      cut: built.cut,
    },
  };
  if (options.dryRun === true) {
    result.dryRun = true;
    result.ok = built.prefixIdentical && built.toolsIdentical;
    return result;
  }
  if (!Number.isSafeInteger(options.killMs) || options.killMs <= 0) {
    refuse('probe-kill-ms', 'a live probe needs --kill-ms <milliseconds>');
  }
  const killTimer = armKillTimer(options.killMs);
  const keyResult = readKey();
  if (keyResult.key === null || keyResult.key === '') {
    clearTimeout(killTimer);
    refuse('key-missing', `no DEEPSEEK_API_KEY found at ${credentialsPath()}`);
  }
  initChainSim({ key: keyResult.key });
  result.credentials = { file: credentialsPath(), key: 'found' };
  const timeoutMs = Math.min(120_000, options.killMs);
  let warm;
  let fork;
  try {
    warm = await sendOnce({ body: built.warmBody, key: keyResult.key,
      baseURL: result.route.baseURL, timeoutMs });
    fork = await sendOnce({ body: built.forkBody, key: keyResult.key,
      baseURL: result.route.baseURL, timeoutMs });
  } finally {
    clearTimeout(killTimer);
  }
  const product = await loadProduct();
  const wrapped = product.wrapSummary(1, fork.replyText ?? '');
  result.calls = [
    { name: 'main-warm', ok: warm.ok, httpStatus: warm.httpStatus, latencyMs: warm.latencyMs,
      finish: warm.finish, usage: warm.usage },
    { name: 't3-fork', ok: fork.ok, httpStatus: fork.httpStatus, latencyMs: fork.latencyMs,
      finish: fork.finish, usage: fork.usage, replyHead: (fork.replyText ?? '').slice(0, 160) },
  ];
  if (warm.ok === false) result.calls[0].error = warm.error;
  if (fork.ok === false) result.calls[1].error = fork.error;
  result.cache = { warm: warm.usage, fork: fork.usage };
  // Conciseness is a report, not a gate: a checkpoint is concise when its
  // estimated tokens stay under a quarter of the prompt it replaces.
  const summaryTokensEstimate = Math.ceil(wrapped.length / 4);
  const replacedPromptTokens = fork.usage?.promptTokens ?? null;
  result.summary = {
    wrapped: wrapped.startsWith('<cremator-summary part="1">')
      && wrapped.endsWith('</cremator-summary>'),
    chars: wrapped.length,
    lines: wrapped === '' ? 0 : wrapped.split(/\r?\n/u).length,
    summaryTokensEstimate,
    replacedPromptTokens,
    concise: replacedPromptTokens === null ? null
      : summaryTokensEstimate > 0 && summaryTokensEstimate <= 0.25 * replacedPromptTokens,
    text: wrapped,
  };
  result.ok = warm.ok && fork.ok && built.prefixIdentical && built.toolsIdentical
    && result.summary.wrapped;
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  writeFileSync(PROBE_FILE, `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

// ---------------------------------------------------------------- the CLI
function parseArgs(argv) {
  const out = {
    histories: 'all', json: false, evidence: null, probe: false, transport: 'stub',
    dryRun: false, history: 'n3', atTurn: 85, killMs: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--histories') out.histories = String(argv[++index]);
    else if (arg === '--json') out.json = true;
    else if (arg === '--evidence') out.evidence = resolve(String(argv[++index]));
    else if (arg === '--probe-t3-cache') out.probe = true;
    else if (arg === '--transport') out.transport = String(argv[++index]);
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--history') out.history = String(argv[++index]);
    else if (arg === '--at-turn') out.atTurn = Number(argv[++index]);
    else if (arg === '--kill-ms') out.killMs = Number(argv[++index]);
    else refuse('argument', `unknown argument ${arg}`);
  }
  return out;
}

function printHistory(record) {
  const line = (label, value) => `${label.padEnd(22)} ${value}`;
  console.log(`\n== ${record.id} (${record.run}) ==`);
  console.log(line('marks', JSON.stringify(record.marks)));
  console.log(line('stop', `${record.stopped} at turn ${record.lastTurn}`));
  console.log(line('fires', record.fired.map((fire) =>
    `T${fire.tier.at(-1)}@${fire.turn}:${fire.reason}`).join(' ') || 'none'));
  console.log(line('T1 fires', record.t1Fires.map((fire) =>
    `turn ${fire.turn} @ ${fire.reading} removed ${fire.removed} (${fire.saved} tokens)`).join(' | ')
    || 'none'));
  for (const compaction of record.compactionObserved) {
    console.log(line('native compaction', `turn ${compaction.turn} seq ${compaction.seq}: ${compaction.note}`));
  }
  console.log(line('reload', record.reload.ok
    ? `ok, format errors ${record.reload.formatErrors}, meter exact ${record.reload.meter.exact}, `
      + `surface ${record.reload.surfaceNodes.live}, summaries ${JSON.stringify(record.reload.summaries.map((s) => s.part))}`
    : `FAILED: ${record.reload.error}`));
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.probe) {
    const result = await probeT3Cache(args);
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(`probe ${result.dryRun === true ? '(dry-run)' : ''} history ${result.history} at turn ${result.atTurn}`);
      console.log(`prefix messages ${result.prefix.messages}, identical ${result.prefix.identical}, `
        + `tools identical ${result.prefix.toolsIdentical}, est tokens ${result.prefix.estimatedPromptTokens}`);
      if (result.calls !== undefined) {
        for (const call of result.calls) {
          const pct = call.usage?.cacheHitPct;
          console.log(`${call.name}: http ${call.httpStatus}, usage ${JSON.stringify(call.usage)}, `
            + `cache ${pct === null || pct === undefined ? 'n/a' : `${(pct * 100).toFixed(2)}%`}`);
        }
        console.log(`summary wrapped ${result.summary.wrapped}, chars ${result.summary.chars}, `
          + `concise ${result.summary.concise}`);
        console.log(`evidence ${PROBE_FILE}`);
      }
    }
    return result.ok === false ? 1 : 0;
  }
  const ids = args.histories === 'all'
    ? HISTORIES.map((history) => history.id)
    : args.histories.split(',').map((value) => value.trim()).filter(Boolean);
  const selected = ids.map((id) => {
    const history = HISTORIES.find((item) => item.id === id);
    if (history === undefined) refuse('argument', `unknown history ${id}`);
    return history;
  });
  const records = [];
  for (const history of selected) {
    const file = findHistoryFile(history);
    if (file === null) {
      records.push({ id: history.id, run: history.run, skipped: 'history-missing' });
      continue;
    }
    const record = await runHistory(history, { file });
    if (args.evidence !== null) {
      mkdirSync(args.evidence, { recursive: true });
      writeFileSync(join(args.evidence, `${history.id}.spliced.v4.jsonl`), record.logText);
    }
    records.push(record);
  }
  if (args.json) {
    console.log(JSON.stringify({ histories: records.map(({ logText, ...rest }) => rest) }, null, 2));
  } else {
    for (const record of records) {
      if (record.skipped !== undefined) console.log(`\n== ${record.id} skipped: ${record.skipped} ==`);
      else printHistory(record);
    }
  }
  return 0;
}

if (process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch((error) => {
    if (error instanceof Refusal) {
      process.stderr.write(`refused: ${error.reason}: ${error.detail}\n`);
      process.exit(2);
    }
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exit(3);
  });
}