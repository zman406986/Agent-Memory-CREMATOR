// vanilla-moments.mjs — ISSUE-793 (the frozen table of the three vanilla moments
// and its pin check) and ISSUE-794 (the stand-in draw through the product's own
// unit tracking). Plan: docs/plans/2026-11-29-dsh-stored-rebuild/vanilla-moments.md.
// Offline: no key, no socket, no provider; dsh boots only on a fresh temporary
// DSH_HOME and nothing under the real ~/.dsh is read.
//
//   node --experimental-strip-types --no-warnings --import ./scripts/ts-resolve-hooks.mjs \
//     dev/sim/vanilla-moments.mjs pin|stand-in v1|v2|v3 [--run-folder <dir>] [--dsh-root <path>]
//
// `pin` reads the run's stored session log and prints one line
// `MOMENT_RESULT {...}`: `ok: true` with the pins read back off the log, or
// `ok: false` with a named refusal — `moment-input` (no single log under the run
// folder), `session-pin`, `cut-seq-pin`, `step-pin`, `billed-prompt-pin`,
// `prefix-pin`. The prefix hash covers the header line and every event through
// the cut: sha256 over the raw lines joined with newlines and a trailing
// newline, cut to the first 16 hex characters the plan states. The last billed
// prompt is input plus cache read plus cache write of the last assistant usage
// before the cut.
//
// `stand-in` pins first, then builds the plan §5 stand-in draw — forget every
// two-kind unit of 512 bytes and up, minted by the product's own UnitTracker —
// and hands the shape dev/sim/stored-rebuild-send.mjs hands to the rebuild
// (`options.rebuildHandoffs`, `handoffOf`'s `{ verdicts, removedUnits }` marked
// `judge: "stand-in"`). It is not a judge answer.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const HERE = import.meta.dirname;
const REPO_ROOT = resolve(HERE, '..', '..');

/** The vanilla logs live in the evidence root the sim already reads (`MOMENTS_ROOT`,
 * dev/sim/stored-rebuild-send.mjs:69): one folder per run below it, the log under
 * `<run>/evidence/sessions/`, as the bench runner writes it (bench-run.mjs:204-207). */
export const MOMENTS_ROOT = join(REPO_ROOT, 'scratchpad', 'launch', '2026-11-18-leak-safe-110');

/**
 * The frozen table (vanilla-moments.md §2). A vanilla run has no ask and no
 * journal, so the anchor is the second native compaction: the moment is the last
 * `step/start` before it whose last recorded prompt is at most 260,000 tokens.
 * `billedPrompt` is the plan's "last billed prompt"; `prefixSha256` is the plan's
 * first-16 prefix hash; `eventsInPrefix` counts the events through the cut (the
 * cut seq plus one, the log's first event seq being 0).
 */
export const VANILLA_MOMENTS = Object.freeze({
  v1: Object.freeze({
    id: 'v1', run: 'vanilla', sessionId: 'session-00000000-0000-4000-8000-0000000000e1',
    cutSeq: 2428, turn: 3, step: 14, eventsInPrefix: 2429, billedPrompt: 259_182,
    prefixSha256: '2a79580c9dfce369',
  }),
  v2: Object.freeze({
    id: 'v2', run: 'vanilla-n2-clean-guard', sessionId: 'session-00000000-0000-4000-8000-0000000000e2',
    cutSeq: 2850, turn: 3, step: 24, eventsInPrefix: 2851, billedPrompt: 259_657,
    prefixSha256: 'c0fb3ec813283017',
  }),
  v3: Object.freeze({
    id: 'v3', run: 'vanilla-n3-clean-guard2', sessionId: 'session-00000000-0000-4000-8000-0000000000e3',
    cutSeq: 3129, turn: 3, step: 76, eventsInPrefix: 3130, billedPrompt: 259_630,
    prefixSha256: 'a9f76ab942abf8bf',
  }),
});

class Refusal extends Error {
  constructor(reason, detail) {
    super(`${reason}: ${detail}`); this.reason = reason; this.detail = detail;
  }
}
const refuse = (reason, detail) => { throw new Refusal(reason, detail); };
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** The run's one stored session log, found under `<runFolder>/evidence/sessions/`. */
function sessionLogOf(runFolder) {
  const sessions = join(runFolder, 'evidence', 'sessions');
  const logs = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'session.v4.jsonl') logs.push(full);
    }
  };
  walk(sessions);
  if (logs.length !== 1) {
    refuse('moment-input', `one stored session log expected under ${sessions}, found ${logs.length}`);
  }
  return logs[0];
}

/** The run's raw log lines: the header line and the events through the cut. */
function momentLinesOf(spec, runFolder) {
  const log = sessionLogOf(runFolder);
  const lines = readFileSync(log, 'utf8').split(/\r?\n/u).filter((line) => line !== '');
  const headerLine = lines[0];
  // Event seq k sits on line k+1; the events through the cut are lines 1..cutSeq+1.
  return { log, headerLine, events: lines.slice(1, spec.cutSeq + 2) };
}

/**
 * The pin check. Reads the run's stored log (never written) and refuses by name
 * when the session id, the cut seq, the step id, the last billed prompt or the
 * prefix hash differs from the table. Returns the pins as read off the log.
 */
export function pinMoment(moment, runFolder) {
  const spec = typeof moment === 'string' ? VANILLA_MOMENTS[moment] : moment;
  if (spec === undefined || spec === null) {
    refuse('argument', `moment must be one of ${Object.keys(VANILLA_MOMENTS).join(', ')} or a table row`);
  }
  const folder = runFolder ?? join(MOMENTS_ROOT, spec.run);
  const { log, headerLine, events } = momentLinesOf(spec, folder);
  const header = JSON.parse(headerLine);
  if (header.id !== spec.sessionId) {
    refuse('session-pin', `the stored log holds session ${header.id}; the table pins ${spec.sessionId}`);
  }
  const cut = events[spec.cutSeq] === undefined ? undefined : JSON.parse(events[spec.cutSeq]);
  if (cut === undefined || cut.seq !== spec.cutSeq || cut.type !== 'step/start') {
    refuse('cut-seq-pin', `seq ${spec.cutSeq} is ${cut === undefined ? 'absent' : `${cut.type} at seq ${String(cut.seq)}`}; the table pins the committing step/start there`);
  }
  if (cut.data?.turn !== spec.turn || cut.data?.step !== spec.step) {
    refuse('step-pin', `the step at seq ${spec.cutSeq} is ${String(cut.data?.turn)}:${String(cut.data?.step)}; the table pins ${spec.turn}:${spec.step}`);
  }
  let billed = null;
  for (const line of events) {
    const event = JSON.parse(line);
    if (event.type !== 'assistant/message') continue;
    const usage = event.data?.message?.usage ?? event.data?.usage ?? event.usage;
    if (usage === undefined || usage === null) continue;
    billed = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  }
  if (billed !== spec.billedPrompt) {
    refuse('billed-prompt-pin', `the last billed prompt before the cut is ${String(billed)}; the table pins ${spec.billedPrompt}`);
  }
  const digest = sha256(`${[headerLine, ...events].join('\n')}\n`).slice(0, 16);
  if (digest !== spec.prefixSha256) {
    refuse('prefix-pin', `the prefix through seq ${spec.cutSeq} hashes to ${digest}; the table pins ${spec.prefixSha256}`);
  }
  return {
    moment: spec.id, run: spec.run, sessionId: header.id, cutSeq: spec.cutSeq,
    step: { turn: spec.turn, step: spec.step }, billedPrompt: billed,
    prefixSha256: digest, eventsInPrefix: events.length, log,
  };
}

// ---------------------------------------------------------------- the store, loaded by path
// The installed dsh packages and the boot order are the sim's own
// (stored-rebuild-send.mjs): session store, projection, token meter, jsonl
// persistence, all on the fresh temporary DSH_HOME the caller sets.
let DSH_ROOT = null;
const loadDsh = (rel) => import(pathToFileURL(join(DSH_ROOT, rel)).href);

/** The installed dsh packages: `npm root -g`, else the folder beside node. */
function dshRootOf(override) {
  if (override) return resolve(override);
  const candidates = [];
  const npm = spawnSync('npm root -g', { encoding: 'utf8', shell: true });
  if (npm.status === 0) candidates.push(npm.stdout.trim());
  candidates.push(join(dirname(process.execPath), 'node_modules'));
  for (const root of candidates) {
    const packages = join(root, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai');
    if (existsSync(join(packages, 'dsh-session', 'lib', 'index.js'))) return packages;
  }
  refuse('dsh-root', 'the installed dsh packages were not found; pass --dsh-root');
}

async function bootStore() {
  const cordis = await loadDsh('cordis/lib/index.js');
  const sessionMod = await loadDsh('dsh-session/lib/index.js');
  const jsonl = await loadDsh('dsh-session-persistence-jsonl/lib/index.js');
  const projectionMod = await loadDsh('dsh-session-projection/lib/index.js');
  const meterMod = await loadDsh('dsh-token-meter/lib/index.js');
  const ctx = new cordis.Context();
  ctx.plugin(sessionMod.SessionStore);
  ctx.plugin(projectionMod.default);
  ctx.plugin(meterMod.default);
  ctx.plugin({ name: jsonl.name, apply: jsonl.apply, Config: jsonl.Config },
    { root: join(process.env.DSH_HOME, 'sessions'), compression: 'none', listConcurrency: 3 });
  if (typeof ctx.start === 'function') await ctx.start();
  const ready = async (name) => {
    for (let i = 0; i < 250 && typeof ctx.get(name) !== 'object'; i += 1) {
      await new Promise((done) => setTimeout(done, 20));
    }
  };
  await ready('sessionPersistence');
  await ready('tokenMeter');
  await new Promise((done) => setTimeout(done, 100));
  return { ctx };
}

/**
 * The store names a project directory with its own `projectKey` (the installed
 * dsh-session-persistence-jsonl, `lib/index.js`): separators collapse to one
 * `-`, safe characters pass, anything else escapes as `~XXXX`, leading dashes
 * go, and the key is wrapped `--...--` on both sides. The copied log must sit
 * exactly where that key puts it — one dash off and the store's identity check
 * refuses the copy as `corrupt session log`.
 */
function projectKeyOf(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path');
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/u.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

function copyLogInto(home, sessionId, headerRow, rawEvents) {
  const cwd = join(home, 'work');
  mkdirSync(cwd, { recursive: true });
  const rewritten = JSON.stringify({ ...headerRow, cwd });
  const dir = join(home, 'sessions', projectKeyOf(cwd), sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session.v4.jsonl'), `${[rewritten, ...rawEvents].join('\n')}\n`);
}

// ---------------------------------------------------------------- the stand-in draw
/**
 * The stand-in's rule on one loaded surface (ISSUE-794, plan §5): forget every two-kind
 * unit of the bar's bytes and up, minted by the product's own `UnitTracker` — its logic is
 * never copied. ISSUE-805 S1d-2 lifts the rule here so the chain driver
 * (dev/sim/increment-chain-run.mjs) reads it off a chain log as well as off a vanilla
 * prefix: one owner for the rule, two surfaces. The surface is read the pass's way:
 * `surfaceTranscript` harvests the scope items, `toCoreTranscript` lifts their nodes,
 * `UnitTracker` mints the units. A node below the bar yields no unit; a message never
 * yields one at all. Returns `handoffOf`'s `{ verdicts, removedUnits }` (the shape
 * dev/sim/stored-rebuild-send.mjs hands to the plugin), or refuses by name:
 * `verdict-unmapped` (a unit names a node that carries no scope item), `verdict-none`
 * (no two-kind unit at or over the bar).
 */
export function standInHandoffOfSurface({ sessionId, seq, eventAt, surfaceNodes, plugin, core, dsh }) {
  const sync = plugin.surfaceTranscript(
    { id: sessionId, seq, eventAt, surface: { nodes: surfaceNodes } }, { sessionId });
  const barBytes = core.DEFAULT_CONFIG.protocol.barBytes;
  const scopeNodes = dsh.toCoreTranscript(sync.scopeItems).map((envelope) => envelope.node);
  const units = new core.UnitTracker({ sessionId, barBytes }).units({
    sessionId, revision: 'replay', nodes: [], scopeNodes,
    currentTurnOrdinal: sync.currentTurnOrdinal, currentStepOrdinal: sync.currentStepOrdinal,
    completedThroughTurnOrdinal: sync.completedThroughTurnOrdinal,
  });
  const itemById = new Map(sync.scopeItems.map((item) => [item.id, item]));
  const verdicts = [];
  const removedUnits = new Map();
  for (const unit of units) {
    if (unit.kind !== 'tool-call-arguments' && unit.kind !== 'assistant-reasoning') continue;
    if (unit.byteLength < barBytes) continue; // the stand-in: 512 bytes and up
    const item = itemById.get(unit.nodeId);
    if (item === undefined) {
      refuse('verdict-unmapped', `unit ${unit.id} names node ${unit.nodeId}, which carries no scope item`);
    }
    const range = unit.span.byteRange;
    const bytes = item.bytes.slice(range.startByte, range.endByteExclusive);
    const at = item.parentMessageId.lastIndexOf(':');
    const seqOfItem = at >= 0 ? Number(item.parentMessageId.slice(at + 1)) : Number.NaN;
    verdicts.push({
      unitId: unit.id, kind: unit.kind, action: 'forgetall',
      nodeSeq: Number.isSafeInteger(seqOfItem) ? seqOfItem : null, digest: core.sha256Sync(bytes),
    });
    removedUnits.set(unit.id, unit.kind === 'tool-call-arguments'
      ? { kind: unit.kind, unitId: unit.id, nodeId: unit.nodeId, bytes, callId: item.callId,
        callOrdinal: 1, toolName: item.toolName ?? null }
      : { kind: unit.kind, unitId: unit.id, nodeId: unit.nodeId, bytes,
        blockOrdinals: [...item.blockOrdinals],
        turnOrdinal: item.turnOrdinal, stepOrdinal: item.stepOrdinal });
  }
  if (verdicts.length === 0) {
    refuse('verdict-none', 'no two-kind unit at or over the bar at this moment');
  }
  verdicts.sort((left, right) => (left.nodeSeq ?? -1) - (right.nodeSeq ?? -1));
  return { verdicts, removedUnits };
}

/**
 * The stand-in draw (ISSUE-794, plan §5): forget every two-kind unit of 512
 * bytes and up, minted by the product's own `UnitTracker` — its logic is never
 * copied. Pins first (`pinMoment` refuses by name before any work), then loads
 * the stored prefix through the store in a fresh temporary `DSH_HOME` and
 * returns `judge: "stand-in"` plus `rebuildHandoffs`, the same map shape
 * dev/sim/stored-rebuild-send.mjs hands to the plugin (`handoffOf`'s
 * `{ verdicts, removedUnits }` keyed by session id).
 */
export async function standInDrawOf(moment, runFolder, options = {}) {
  const spec = typeof moment === 'string' ? VANILLA_MOMENTS[moment] : moment;
  if (spec === undefined || spec === null) {
    refuse('argument', `moment must be one of ${Object.keys(VANILLA_MOMENTS).join(', ')} or a table row`);
  }
  const folder = runFolder ?? join(MOMENTS_ROOT, spec.run);
  const pins = pinMoment(spec, folder);
  DSH_ROOT = dshRootOf(options.dshRoot ?? null);
  const home = mkdtempSync(join(tmpdir(), 'dsh-vanilla-moments-'));
  const realDsh = join(homedir(), '.dsh');
  if (home === realDsh || home.startsWith(realDsh)) {
    throw new Error('the temporary DSH_HOME lands inside the real ~/.dsh');
  }
  const outerHome = process.env.DSH_HOME;
  let ctx = null;
  let handle = null;
  try {
    process.env.DSH_HOME = home;
    ctx = (await bootStore()).ctx;
    const { headerLine, events } = momentLinesOf(spec, folder);
    const header = JSON.parse(headerLine);
    const sessionId = header.id;
    copyLogInto(home, sessionId, header, events);
    handle = await ctx.sessionPersistence.open(sessionId, 'write');
    const slice = await handle.read(0);
    const session = ctx.sessions.prepare(sessionId, {
      seed: [...slice.events], meta: structuredClone(handle.header),
      inheritedEventCount: handle.inheritedEventCount, eventState: slice.eventState,
    });
    const unstored = session.snapshotEvents(slice.events.length);
    if (unstored.length > 0) await handle.append(unstored);
    // The hand-off's own inputs: surfaceTranscript harvests the scope items,
    // toCoreTranscript lifts their nodes, UnitTracker mints the units. A node
    // below the bar yields no unit; a message never yields one at all.
    const core = await import('@cremator/core');
    const dsh = await import('../../src/index.js');
    const plugin = await import('../../src/plugin.js');
    const handoff = standInHandoffOfSurface({ sessionId, seq: session.seq,
      eventAt: (seq) => session.eventAt(seq), surfaceNodes: session.surface.nodes,
      plugin, core, dsh });
    return {
      judge: 'stand-in', moment: spec.id, sessionId, pins,
      rebuildHandoffs: new Map([[sessionId, handoff]]),
    };
  } finally {
    try { await handle?.close(); } catch { /* the home goes below */ }
    try { await ctx?.stop?.(); } catch { /* same */ }
    if (outerHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = outerHome;
    try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* best effort */ }
  }
}

// ---------------------------------------------------------------- main
const emit = (out) => { process.stdout.write(`MOMENT_RESULT ${JSON.stringify(out)}\n`); };

async function main(argv) {
  const [command, name] = argv;
  if (command !== 'pin' && command !== 'stand-in') {
    refuse('argument', 'usage: vanilla-moments.mjs pin|stand-in v1|v2|v3 [--run-folder <dir>] [--dsh-root <path>]');
  }
  let runFolder = null;
  let dshRoot = null;
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--run-folder') runFolder = resolve(argv[(i += 1)]);
    else if (argv[i] === '--dsh-root') dshRoot = String(argv[(i += 1)]);
    else refuse('argument', `unknown argument ${argv[i]}`);
  }
  const spec = VANILLA_MOMENTS[name];
  if (spec === undefined) {
    refuse('argument', `moment must be one of ${Object.keys(VANILLA_MOMENTS).join(', ')}`);
  }
  if (command === 'pin') {
    emit({ ok: true, pins: pinMoment(spec, runFolder) });
    return 0;
  }
  const draw = await standInDrawOf(spec, runFolder, { dshRoot });
  const handoff = draw.rebuildHandoffs.get(draw.sessionId);
  const byKind = {};
  for (const verdict of handoff.verdicts) byKind[verdict.kind] = (byKind[verdict.kind] ?? 0) + 1;
  emit({
    ok: true, judge: draw.judge, moment: draw.moment, sessionId: draw.sessionId,
    verdicts: { handed: handoff.verdicts.length, byKind, first: handoff.verdicts[0] },
    removedUnits: handoff.removedUnits.size,
  });
  return 0;
}

// main() runs only when this file is the entry script; as an import, the module
// stays quiet and offers MOMENTS_ROOT, VANILLA_MOMENTS, pinMoment,
// standInHandoffOfSurface and standInDrawOf.
if (process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof Refusal) {
      emit({ ok: false, reason: error.reason, detail: error.detail });
      process.exitCode = 1;
    } else {
      process.stderr.write(`vanilla-moments failed: ${error.message}\n`);
      process.exitCode = 2;
    }
  }
}
