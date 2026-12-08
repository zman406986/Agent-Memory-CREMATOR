// replay-stored-rebuild.mjs — ISSUE-702. Offline test of the stored rebuild on
// a recorded moment. No key, no socket.
//
//   node --experimental-strip-types --no-warnings --import ./scripts/ts-resolve-hooks.mjs \
//     dev/sim/replay-stored-rebuild.mjs --moment n1|n2|n3|all [--out <dir>] [--dsh-root <path>]
//   ... --fixture <file.jsonl>   (a small committed moment; see the fixture line below)
//
// For each moment the script:
//   1. copies the moment's session log (the prefix through the committing
//      step's `step/start`) into a fresh temporary DSH_HOME it deletes after;
//   2. opens it through the installed session store and mounts the product
//      plugin with `pruneAskScope: "expanded"`;
//   3. hands the moment's `forgetall` verdicts on the two scope kinds to the
//      listener through the product's own in-memory hand-off
//      (`RebuildHandoff`), derived through the product's own
//      `surfaceTranscript` + `UnitTracker`, exactly as the pass does;
//   4. dispatches a real `agent/request` waterfall so the listener lands one
//      block;
//   5. reads the journal lines and the rebuild rows;
//   6. reloads the stored log through the installed reader in a fresh child
//      process and rebuilds the surface (deriveMessages);
//   7. writes the request messages before and after and their byte sizes.
//
// The moments are real dsh session logs recorded on 2026-11-18. Their journals
// hold no verdict on the two scope kinds (the recorded runs tabled tool
// results only; n1 round 25 is a failed recording), so the verdicts come from
// the 2026-11-28 sim draw of the same moment and are reported as such.
//
// A moment is refused by name if a pin moved (the journal's crossing and plan
// lines, the plan cut, the committing step). Nothing here is product code.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = import.meta.dirname;
const REPO_ROOT = resolve(HERE, '..', '..');
const MOMENTS_ROOT = join(REPO_ROOT, 'scratchpad', 'launch', '2026-11-18-leak-safe-110');
const DRAW_ROOT = join(REPO_ROOT, 'scratchpad', 'launch', '2026-11-28-sim-tail-skip');
const DEFAULT_OUT = join(REPO_ROOT, 'scratchpad', 'launch', '2026-11-29-stored-rebuild-sim');
const HOME_PREFIX = 'dsh-stored-rebuild-sim-';

/** The three recorded moments, pinned (the pins live in replay-expanded-ask.mjs:138-165). */
const MOMENTS = Object.freeze({
  n1: { run: 'racoons-n1-correct', round: 25, crossLine: 5589, planLine: 5590, planCut: 4550, turn: 4, step: 131 },
  n2: { run: 'racoons-n2-correct', round: 29, crossLine: 7509, planLine: 7510, planCut: 6403, turn: 5, step: 52 },
  n3: { run: 'racoons-n3-correct-3', round: 22, crossLine: 7918, planLine: 7919, planCut: 6598, turn: 5, step: 102 },
});
/** The draw's kind name → the product's verdict kind. */
const KIND_OF_DRAW = Object.freeze({ reasoning: 'assistant-reasoning', 'tool-call-arguments': 'tool-call-arguments' });
/** The fixture's synthesized verdict line. It is not a session event. */
const FIXTURE_DRAW_TYPE = 'replay-verdict-draw';

class Refusal extends Error {
  constructor(reason, detail) { super(`${reason}: ${detail}`); this.reason = reason; this.detail = detail; }
}
const refuse = (reason, detail) => { throw new Refusal(reason, detail); };
const errorText = (error) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error));
const utf8 = (value) => Buffer.byteLength(value, 'utf8');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const readJsonl = (file) => readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

// ---------------------------------------------------------------- arguments
function parseArgs(argv) {
  const out = { moment: null, out: DEFAULT_OUT, dshRoot: null, fixture: null, reload: null,
    momentsRoot: MOMENTS_ROOT, drawRoot: DRAW_ROOT };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--moment') out.moment = argv[++i];
    else if (a === '--out') out.out = resolve(argv[++i]);
    else if (a === '--moments-root') out.momentsRoot = resolve(argv[++i]);
    else if (a === '--draw-root') out.drawRoot = resolve(argv[++i]);
    else if (a === '--dsh-root') out.dshRoot = argv[++i];
    else if (a === '--fixture') out.fixture = resolve(argv[++i]);
    else if (a === '--reload') out.reload = argv[++i];
    else refuse('argument', `unknown argument ${a}`);
  }
  return out;
}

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

function walkFiles(dir, name, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, name, out);
    else if (entry.name === name) out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------- the host, loaded by path
let DSH_ROOT = null;
const loadDsh = (rel) => import(pathToFileURL(join(DSH_ROOT, rel)).href);

async function bootStore({ meter }) {
  const cordis = await loadDsh('cordis/lib/index.js');
  const sessionMod = await loadDsh('dsh-session/lib/index.js');
  const jsonl = await loadDsh('dsh-session-persistence-jsonl/lib/index.js');
  const ctx = new cordis.Context();
  ctx.plugin(sessionMod.SessionStore);
  if (meter) {
    const projectionMod = await loadDsh('dsh-session-projection/lib/index.js');
    const meterMod = await loadDsh('dsh-token-meter/lib/index.js');
    ctx.plugin(projectionMod.default);
    ctx.plugin(meterMod.default);
  }
  ctx.plugin({ name: jsonl.name, apply: jsonl.apply, Config: jsonl.Config },
    { root: join(process.env.DSH_HOME, 'sessions'), compression: 'none', listConcurrency: 3 });
  if (typeof ctx.start === 'function') await ctx.start();
  for (let i = 0; i < 250 && typeof ctx.get('sessionPersistence') !== 'object'; i += 1) {
    await new Promise((done) => setTimeout(done, 20));
  }
  if (meter) {
    for (let i = 0; i < 250 && typeof ctx.get('tokenMeter') !== 'object'; i += 1) {
      await new Promise((done) => setTimeout(done, 20));
    }
  }
  await new Promise((done) => setTimeout(done, 100));
  return { ctx, sessionMod };
}

// ---------------------------------------------------------------- the copied log
/** The bucket the jsonl store groups sessions under: the cwd, non-alphanumerics as '-'. */
const bucketOf = (cwd) => `--${cwd.replace(/[^A-Za-z0-9]+/gu, '-')}--`;

/**
 * Copy the moment's session log into the temporary home: the header (its `cwd`
 * rewritten to a folder inside the home, so no recorded work folder is
 * opened) and every recorded event through the committing step's `step/start`,
 * raw bytes kept.
 */
function copyLogInto(home, sessionId, header, rawEvents) {
  const cwd = join(home, 'work');
  mkdirSync(cwd, { recursive: true });
  const rewritten = JSON.stringify({ ...header, cwd });
  const dir = join(home, 'sessions', bucketOf(cwd), sessionId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'session.v4.jsonl');
  writeFileSync(file, `${[rewritten, ...rawEvents].join('\n')}\n`);
  return { file, cwd };
}

// ---------------------------------------------------------------- the hand-off, built the pass's way
/**
 * Build the product's in-memory hand-off from the moment as loaded and the
 * recorded verdicts: each `forgetall` is resolved to its unit through the
 * product's own `UnitTracker` and to its bytes through the scope transcript,
 * exactly as `createRacoonsPlugin`'s pass does before it fills the map.
 */
async function handoffOf({ sessionId, sync, drawRows, product }) {
  const { UnitTracker, DEFAULT_CONFIG, sha256Sync } = product.core;
  const barBytes = DEFAULT_CONFIG.protocol.barBytes;
  const scopeNodes = product.dsh.toCoreTranscript(sync.scopeItems).map((envelope) => envelope.node);
  const units = new UnitTracker({ sessionId, barBytes }).units({
    sessionId, revision: 'replay', nodes: [], scopeNodes,
    currentTurnOrdinal: sync.currentTurnOrdinal, currentStepOrdinal: sync.currentStepOrdinal,
    completedThroughTurnOrdinal: sync.completedThroughTurnOrdinal,
  });
  const unitById = new Map(units.map((unit) => [unit.id, unit]));
  const itemById = new Map(sync.scopeItems.map((item) => [item.id, item]));
  const verdicts = [];
  const removedUnits = new Map();
  const unmapped = [];
  for (const row of drawRows) {
    const kind = KIND_OF_DRAW[row.kind];
    if (kind === undefined) continue;
    const unit = row.unitId !== undefined
      ? unitById.get(row.unitId)
      : units.find((candidate) => candidate.kind === kind
        && (row.callId === undefined || itemById.get(candidate.nodeId)?.callId === row.callId)
        && (row.blockOrdinals === undefined
          || JSON.stringify([...(itemById.get(candidate.nodeId)?.blockOrdinals ?? [])]) === JSON.stringify(row.blockOrdinals)));
    const item = unit === undefined ? undefined : itemById.get(unit.nodeId);
    if (unit === undefined || item === undefined || unit.kind !== kind) { unmapped.push(row.unitId ?? row.kind); continue; }
    const range = unit.span.byteRange;
    const bytes = item.bytes.slice(range.startByte, range.endByteExclusive);
    const at = item.parentMessageId.lastIndexOf(':');
    const seq = at >= 0 ? Number(item.parentMessageId.slice(at + 1)) : Number.NaN;
    verdicts.push({
      unitId: unit.id, kind, action: 'forgetall',
      nodeSeq: Number.isSafeInteger(seq) ? seq : null, digest: sha256Sync(bytes),
    });
    removedUnits.set(unit.id, kind === 'tool-call-arguments'
      ? { kind, unitId: unit.id, nodeId: unit.nodeId, bytes, callId: item.callId,
        callOrdinal: 1, toolName: item.toolName ?? null }
      : { kind, unitId: unit.id, nodeId: unit.nodeId, bytes,
        blockOrdinals: [...item.blockOrdinals],
        turnOrdinal: item.turnOrdinal, stepOrdinal: item.stepOrdinal });
  }
  if (unmapped.length > 0) refuse('verdict-unmapped', `${unmapped.length} verdict row(s) name a unit the product does not derive at this moment: ${unmapped.join(', ')}`);
  if (verdicts.length === 0) refuse('verdict-none', 'no forgetall verdict on the two kinds at this moment');
  verdicts.sort((left, right) => (left.nodeSeq ?? -1) - (right.nodeSeq ?? -1));
  return { verdicts, removedUnits };
}

// ---------------------------------------------------------------- the surface reading
function surfaceOf(session) {
  const messages = session.deriveMessages();
  const messagesJson = JSON.stringify(messages);
  return {
    nodes: [...session.surface.nodes],
    messages,
    bytes: utf8(messagesJson),
    callIds: messages.flatMap((message) => (message.content ?? [])
      .filter((block) => block.type === 'tool-call').map((block) => block.id)),
    resultCallIds: messages.filter((message) => message.role === 'tool').map((message) => message.toolCallId),
    digests: messages.map((message) => sha256(JSON.stringify(message))),
  };
}

/** The first message index whose bytes differ; -1 when every message is the same. */
function firstChanged(before, after) {
  const length = Math.max(before.length, after.length);
  for (let i = 0; i < length; i += 1) {
    if (JSON.stringify(before[i]) !== JSON.stringify(after[i])) return i;
  }
  return -1;
}

// ---------------------------------------------------------------- reload child
async function reloadChild(args) {
  const HOME = process.env.DSH_HOME;
  if (typeof HOME !== 'string' || !HOME.split(/[\\/]/u).at(-1).startsWith(HOME_PREFIX)) {
    throw new Error(`reload child refuses DSH_HOME ${String(HOME)}`);
  }
  const expected = JSON.parse(readFileSync(args.reload, 'utf8'));
  const { ctx, sessionMod } = await bootStore({ meter: false });
  const { toolPairingBalancedAfter } = await loadDsh('dsh-compaction/lib/index.js');
  const result = { ok: false, stage: 'cold read' };
  try {
    const reader = await ctx.sessionPersistence.open(expected.sessionId, 'read');
    const slice = await reader.read(0);
    await reader.close();
    result.coldRead = { events: slice.events.length, eventState: slice.eventState,
      headerVersion: reader.header.version };
    result.stage = 'resume path (interruptedTurnClosers + sessions.prepare)';
    const closers = sessionMod.interruptedTurnClosers(slice.events);
    result.closers = closers.map((event) => event.type);
    const session = ctx.sessions.prepare(expected.sessionId, {
      seed: [...slice.events, ...closers], meta: structuredClone(reader.header),
      inheritedEventCount: reader.inheritedEventCount, eventState: slice.eventState,
    });
    const got = surfaceOf(session);
    const last = got.nodes.at(-1);
    const differs = ['nodes', 'digests'].filter((key) => JSON.stringify(got[key]) !== JSON.stringify(expected[key]));
    result.surface = {
      nodes: got.nodes.length, messages: got.messages.length,
      equalsBeforeReload: differs.length === 0, differs,
      lastNode: last, balancedAfterLast: toolPairingBalancedAfter(session, last),
    };
    result.ok = differs.length === 0 && result.surface.balancedAfterLast;
    result.stage = 'done';
  } catch (error) {
    result.error = errorText(error);
  }
  await ctx.stop?.();
  process.stdout.write(`RELOAD_RESULT ${JSON.stringify(result)}\n`);
}

// ---------------------------------------------------------------- one moment
async function replay(name, spec, args) {
  const home = mkdtempSync(join(tmpdir(), HOME_PREFIX));
  const realDsh = join(homedir(), '.dsh');
  if (home === realDsh || home.startsWith(realDsh)) throw new Error('the temporary DSH_HOME lands inside the real ~/.dsh');
  const row = { moment: name, ok: false, refusals: [] };
  const detachDisposers = [];
  let ctx = null;
  let handle = null;
  try {
    process.env.DSH_HOME = home;
    const { ctx: booted, sessionMod } = await bootStore({ meter: true });
    ctx = booted;

    // ---- the moment's inputs, pins first
    let headerRow;
    let rawEvents;
    let drawRows;
    let pins;
    if (spec.fixture !== undefined) {
      const lines = readFileSync(spec.fixture, 'utf8').split(/\r?\n/u).filter(Boolean);
      const draws = lines.filter((line) => JSON.parse(line).type === FIXTURE_DRAW_TYPE);
      const log = lines.filter((line) => JSON.parse(line).type !== FIXTURE_DRAW_TYPE);
      headerRow = JSON.parse(log[0]);
      rawEvents = log.slice(1);
      drawRows = draws.flatMap((line) => JSON.parse(line).rows);
      pins = { fixture: spec.fixture, events: rawEvents.length };
    } else {
      const evidence = join(args.momentsRoot, spec.run, 'evidence');
      const journalPath = join(evidence, 'racoons', 'cremator-events.jsonl');
      const sessionFiles = walkFiles(join(evidence, 'sessions'), 'session.v4.jsonl');
      if (!existsSync(journalPath) || sessionFiles.length !== 1) {
        refuse('moment-input', `journal or one session log is absent under ${evidence}`);
      }
      const journal = readJsonl(journalPath);
      const recorded = readJsonl(sessionFiles[0]);
      const cross = journal[spec.crossLine - 1];
      const plan = journal[spec.planLine - 1];
      if (!(cross?.kind === 'prune-threshold' && cross.crossed === true
        && plan?.kind === 'prune-plan' && plan.round === spec.round)) {
        refuse('moment-shape', `journal lines ${spec.crossLine} and ${spec.planLine} are not a crossing and a plan at round ${spec.round}`);
      }
      const planCut = recorded.reduce((cut, event) => (typeof event.seq === 'number'
        && typeof event.time === 'number' && event.time <= plan.atMs ? Math.max(cut, event.seq) : cut), -1);
      if (planCut !== spec.planCut) refuse('plan-cut-pin', `the pass cut the log at seq ${planCut}; pinned ${spec.planCut}`);
      const commitRow = recorded.find((event) => event.type === 'step/start' && event.seq > planCut);
      if (commitRow === undefined) refuse('committing-step', 'no step opens after the pass');
      if (commitRow.data.turn !== spec.turn || commitRow.data.step !== spec.step) {
        refuse('committing-step-pin', `the block would commit in step ${commitRow.data.turn}:${commitRow.data.step}; pinned ${spec.turn}:${spec.step}`);
      }
      const prefixEnd = commitRow.seq;
      headerRow = recorded[0];
      const logLines = readFileSync(sessionFiles[0], 'utf8').split(/\r?\n/u).filter(Boolean);
      rawEvents = logLines.slice(1).filter((line) => {
        const seq = JSON.parse(line).seq;
        return typeof seq === 'number' && seq <= prefixEnd;
      });
      const drawPath = join(args.drawRoot, `${spec.run}-r${spec.round}`, `${spec.run}-r${spec.round}`, 'draw-01.json');
      if (!existsSync(drawPath)) refuse('draw-absent', `no recorded judge answer for this moment at ${drawPath}`);
      const draw = JSON.parse(readFileSync(drawPath, 'utf8'));
      const answerOf = new Map((draw.rowResults ?? []).map((answer) => [answer.index, answer]));
      drawRows = (draw.rowMap ?? [])
        .filter((drawRow) => KIND_OF_DRAW[drawRow.kind] !== undefined
          && answerOf.get(drawRow.index)?.action === 'forgetall')
        .map((drawRow) => ({ unitId: drawRow.unitId, kind: drawRow.kind }));
      const roundVerdicts = journal.filter((line) => line.kind === 'prune-verdict'
        && line.round === spec.round);
      const twoKindIds = new Set(drawRows.map((drawRow) => drawRow.unitId));
      pins = {
        run: spec.run, round: spec.round, planCut,
        committingStep: { turn: spec.turn, step: spec.step, startSeq: prefixEnd, endSeq: prefixEnd },
        prefixEvents: rawEvents.length,
        journal: {
          pruneVerdictLinesOfTheRound: roundVerdicts.length,
          verdictsOnTheTwoKinds: roundVerdicts.filter((line) => twoKindIds.has(line.unitId)).length,
          note: 'the recorded run tabled tool results only; no journal line names either scope kind',
        },
        draw: {
          path: drawPath,
          rows: drawRows.length,
          reasoning: drawRows.filter((drawRow) => drawRow.kind === 'reasoning').length,
          arguments: drawRows.filter((drawRow) => drawRow.kind === 'tool-call-arguments').length,
        },
      };
    }
    const sessionId = headerRow.id;
    row.pins = pins;

    // ---- copy the log into the fresh home and load it through the store
    const copied = copyLogInto(home, sessionId, headerRow, rawEvents);
    handle = await ctx.sessionPersistence.open(sessionId, 'write');
    const slice = await handle.read(0);
    // The prefix ends with the committing step's own `step/start`: the moment
    // is that open step. No resume closers are written; the block lands inside
    // the step, as the real listener's request does. The host's closers are
    // named in the row so the choice is visible.
    const closers = sessionMod.interruptedTurnClosers(slice.events);
    const session = ctx.sessions.prepare(sessionId, {
      seed: [...slice.events], meta: structuredClone(handle.header),
      inheritedEventCount: handle.inheritedEventCount, eventState: slice.eventState,
    });
    // `prepare` builds an unpublished session and appends the host's own
    // `session/end-seed` marker to it. The loop's resume path stores that
    // suffix through the write handle before publication (its
    // `appendUnstoredSuffix`), then enters and announces; the same order here,
    // so the block's first row follows the stored log exactly.
    const unstored = session.snapshotEvents(slice.events.length);
    if (unstored.length > 0) await handle.append(unstored);
    const detach = ctx.sessions.enter(session);
    ctx.sessions.announce(session);
    detachDisposers.push(detach);
    // The committing step is the last `step/start` in the copied prefix: the
    // step the moment's request runs in. The real moments' pins checked it.
    let commitStep = { turn: 0, step: 0 };
    for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
      const event = session.eventAt(seq);
      if (event?.type === 'step/start') { commitStep = { turn: event.data.turn, step: event.data.step }; break; }
    }
    row.load = { events: slice.events.length, surfaceNodes: session.surface.nodes.length,
      logLength: session.seq, headerVersion: handle.header.version,
      tailClosersAvailableButNotWritten: closers.map((event) => event.type),
      unstoredSuffixStored: unstored.map((event) => event.type),
      copiedFile: 'a copy under the temporary DSH_HOME; the recorded work folder is not opened' };

    // ---- the product, its own surface reading, and the hand-off
    const product = {
      core: await import('@cremator/core'),
      dsh: await import('../../src/index.js'),
      plugin: await import('../../src/plugin.js'),
      mountState: await import('../../src/mount-state.js'),
      storage: await import('../../src/storage.js'),
    };
    const sync = product.plugin.surfaceTranscript(
      { id: sessionId, seq: session.seq, eventAt: (seq) => session.eventAt(seq), surface: { nodes: session.surface.nodes } },
      { sessionId });
    const handoff = await handoffOf({ sessionId, sync, drawRows, product });

    const journal = [];
    const handoffs = new Map([[sessionId, handoff]]);
    const header = session.requestHeader?.();
    const config = { ...(header?.config ?? {}) };
    if (typeof config.provider !== 'string') refuse('route-absent', 'the moment\'s stored header names no provider');
    const crematorRoot = join(home, 'storages', 'cremator');
    const ctxLike = Object.create(ctx);
    const disposes = [];
    (ctxLike).effect = (register) => {
      const result = register();
      if (typeof result === 'function') disposes.push(result);
      return result;
    };
    await product.plugin.createRacoonsPlugin({
      storage: { root: crematorRoot },
      journal: (record) => { journal.push(record); },
      rebuildHostBase: DSH_ROOT,
      rebuildHandoffs: handoffs,
      judgeRoute: { provider: config.provider, model: String(config.model ?? '') },
      config: { contextWindowTokens: 400_000, pruneThresholdTokens: 1,
        entryAskTrigger: { mode: 'off' }, episodeNoNewPathSteps: null,
        pruneAskScope: 'expanded' },
    }).apply(ctxLike, {});
    row.disposes = disposes;

    const { scopeTarget } = await loadDsh('dsh-scope/lib/index.js');
    const agent = { session, options: {} };
    const surfaceSeqs = [...session.surface.nodes];
    const visible = new Set(surfaceSeqs);
    const messageTypes = new Set(['assistant/message', 'tool/result', 'user/message',
      'system/message', 'developer/message']);
    const logOrder = [];
    for (let seq = 0; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq);
      if (event !== undefined && messageTypes.has(event.type) && visible.has(seq)) logOrder.push(seq);
    }
    row.order = { surface: surfaceSeqs.length, logOrder: logOrder.length,
      same: logOrder.length === surfaceSeqs.length
        && logOrder.every((seq, index) => seq === surfaceSeqs[index]),
      firstDivergence: (() => {
        for (let i = 0; i < Math.max(surfaceSeqs.length, logOrder.length); i += 1) {
          if (surfaceSeqs[i] !== logOrder[i]) {
            return { index: i, surfaceNode: surfaceSeqs[i] ?? null, logOrderNode: logOrder[i] ?? null };
          }
        }
        return null;
      })() };
    const meter = () => ctx.tokenMeter.measure(session);
    const before = surfaceOf(session);
    const meterBefore = meter();
    const entrySeq = session.seq;
    const dispatched = await ctx.waterfall(scopeTarget(agent, agent), 'agent/request',
      { agent, turn: commitStep.turn, step: commitStep.step, signal: new AbortController().signal },
      () => Promise.resolve(config));
    const after = surfaceOf(session);
    const meterAfter = meter();
    await ctx.sessions?.flush?.(session);
    await handle.close();
    handle = null;

    // ---- the journal lines and the rebuild rows
    const durableRoot = product.storage.resolveStorage({ root: crematorRoot }, undefined).root ?? crematorRoot;
    const sessionStorage = product.storage.resolveSessionStorage(durableRoot, sessionId);
    const rebuildRows = product.mountState.readRebuildRows(sessionStorage, session.seq);
    const kindsOf = (kind) => journal.filter((record) => record.kind === kind);
    const applied = kindsOf('rebuild-applied');
    const withheld = kindsOf('rebuild-withheld');
    const refused = kindsOf('rebuild-refused');
    // The price row the block wrote: the host's own admission re-reads this
    // span, so the row reports it beside the boundary.
    const priceEvent = (() => {
      for (let seq = entrySeq; seq < session.seq; seq += 1) {
        const event = session.eventAt(seq);
        if (event?.type === 'compaction/prune') return event;
      }
      return null;
    })();
    row.price = priceEvent === null ? null : {
      shadowedRange: priceEvent.data.shadowedRange,
      shadowedSeqs: priceEvent.data.shadowedSeqs.length,
      // Shadowed nodes whose place on the surface BEFORE the block is before
      // the boundary: a non-zero count means the span is not a surface span.
      shadowedBeforeBoundary: priceEvent.data.shadowedSeqs
        .filter((seq) => before.nodes.indexOf(seq) >= 0
          && before.nodes.indexOf(seq) < (firstChanged(before.messages, after.messages)))
        .length,
      boundarySurfacePosition: firstChanged(before.messages, after.messages),
    };
    const receiptEvent = (() => {
      for (let seq = entrySeq; seq < session.seq; seq += 1) {
        const event = session.eventAt(seq);
        if (event?.type !== 'user/message') continue;
        // A user row's data is the message itself; the other rows wrap one.
        const data = event.data ?? {};
        const message = data.message !== undefined ? data.message : data;
        if (message?.source?.kind === 'cremator-receipt') return event;
      }
      return null;
    })();
    const receiptMessage = receiptEvent === null ? null
      : (receiptEvent.data.message !== undefined ? receiptEvent.data.message : receiptEvent.data);
    const receiptText = receiptMessage === null ? ''
      : (receiptMessage.content ?? []).map((block) => block.text ?? '').join('');
    const appliedIds = new Set();
    for (const line of applied) {
      // `rebuild-applied` names no ids; the handed-in verdicts minus the
      // withheld ones are the applied ones.
      void line;
    }
    // Nothing is applied when no `rebuild-applied` line landed (a refusal
    // applies nothing, whatever the plan would have removed).
    if (applied.length > 0) {
      for (const verdict of handoff.verdicts) {
        if (!withheld.some((line) => line.unitId === verdict.unitId)) appliedIds.add(verdict.unitId);
      }
    }
    const handedBytes = (kind) => [...handoff.removedUnits.values()]
      .filter((unit) => unit.kind === kind).reduce((sum, unit) => sum + unit.bytes.length, 0);
    const removedOfKind = (kind) => [...appliedIds]
      .map((unitId) => handoff.removedUnits.get(unitId))
      .filter((unit) => unit !== undefined && unit.kind === kind)
      .reduce((sum, unit) => sum + unit.bytes.length, 0);

    // ---- the boundary and the prefix
    const change = firstChanged(before.messages, after.messages);
    const boundaryIndex = change;
    const boundaryNode = boundaryIndex >= 0 ? (before.nodes[boundaryIndex] ?? null) : null;
    const prefixIdentical = change > 0
      ? JSON.stringify(before.messages.slice(0, change)) === JSON.stringify(after.messages.slice(0, change))
      : change === 0 ? true : false;
    const nodesPrefixSame = change >= 0
      ? JSON.stringify(before.nodes.slice(0, change)) === JSON.stringify(after.nodes.slice(0, change))
      : true;

    // ---- reload in a fresh child
    const expectPath = join(home, 'reload-expect.json');
    writeFileSync(expectPath, JSON.stringify({ sessionId, nodes: after.nodes, digests: after.digests }));
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--reload', expectPath,
      '--dsh-root', DSH_ROOT], { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8', timeout: 240_000 });
    const line = String(child.stdout ?? '').split(/\r?\n/u).find((text) => text.startsWith('RELOAD_RESULT '));
    const reload = line === undefined
      ? { ok: false, stage: 'child process', error: `exit ${String(child.status)}: ${String(child.stderr ?? '').slice(-600)}` }
      : JSON.parse(line.slice('RELOAD_RESULT '.length));

    // ---- the request messages before and after
    mkdirSync(args.out, { recursive: true });
    const prefix = name === 'fixture' ? 'fixture' : args.moment === 'all' ? name : name;
    const files = {
      before: join(args.out, `${prefix}-messages-before.json`),
      after: join(args.out, `${prefix}-messages-after.json`),
    };
    writeFileSync(files.before, `${JSON.stringify(before.messages, null, 1)}\n`);
    writeFileSync(files.after, `${JSON.stringify(after.messages, null, 1)}\n`);

    // The moment's own route, for the report only: a verdict on reasoning is
    // planned whatever the provider and the transport (ISSUE-1246), so there is
    // no route answer left to record.
    const route = { provider: String(config.provider), model: String(config.model ?? '') };
    row.table = {
      nodesBefore: before.nodes.length, nodesAfter: after.nodes.length,
      bytesBefore: before.bytes, bytesAfter: after.bytes,
      removed: { arguments: removedOfKind('tool-call-arguments'), reasoning: removedOfKind('assistant-reasoning') },
      handedBytes: { arguments: handedBytes('tool-call-arguments'), reasoning: handedBytes('assistant-reasoning') },
      receipt: { bytes: utf8(receiptText), lines: receiptText === '' ? 0 : receiptText.split('\n').length },
      boundary: { surfaceIndex: boundaryIndex, node: boundaryNode, change: change },
      // Null when the surface did not change at all: no boundary exists.
      bytesBeforeBoundaryIdentical: change < 0 ? null : prefixIdentical,
      nodesBeforeBoundaryUnmoved: change < 0 ? null : nodesPrefixSame,
      meter: {
        before: { surfaceTokens: meterBefore.surfaceTokens, totalTokens: meterBefore.totalTokens },
        after: { surfaceTokens: meterAfter.surfaceTokens, totalTokens: meterAfter.totalTokens },
      },
      reload: { ok: reload.ok === true, stage: reload.stage, error: reload.error ?? null },
      pairing: { callIds: after.callIds.length, resultCallIds: after.resultCallIds.length,
        balanced: after.callIds.length === after.resultCallIds.length },
      // Every call an assistant message advertises must have its result copy in
      // the run of messages directly after it, one per call, before any other
      // message. One count per assistant message that misses that adjacency.
      copiesNotAdjacent: (() => {
        let misses = 0;
        for (let i = 0; i < after.messages.length; i += 1) {
          const message = after.messages[i];
          if (message.role !== 'assistant') continue;
          const ids = (message.content ?? []).filter((block) => block.type === 'tool-call')
            .map((block) => block.id);
          if (ids.length === 0) continue;
          const run = after.messages.slice(i + 1, i + 1 + ids.length);
          const answered = new Set(run.filter((next) => next.role === 'tool').map((next) => next.toolCallId));
          if (run.length !== ids.length || ids.some((id) => !answered.has(id))
            || answered.size !== ids.length) misses += 1;
        }
        return misses;
      })(),
      // One call id that is advertised twice, or one that gets two result
      // messages, is a duplicated call/result pair. A normal pair counts once.
      duplicatedPairs: (() => {
        const calls = new Map();
        for (const id of after.callIds) calls.set(id, (calls.get(id) ?? 0) + 1);
        const results = new Map();
        for (const id of after.resultCallIds) results.set(id, (results.get(id) ?? 0) + 1);
        const ids = new Set([...calls.keys(), ...results.keys()]);
        return [...ids].filter((id) => (calls.get(id) ?? 0) > 1 || (results.get(id) ?? 0) > 1).length;
      })(),
      verdicts: { handed: handoff.verdicts.length, applied: appliedIds.size,
        withheld: withheld.map((line) => ({ kind: line.unitKind, reason: line.reason })) },
      route,
      order: row.order,
      journal: { applied: applied.length, withheld: withheld.length, refused: refused.map((line) => line.reason) },
      rebuildRows: { begin: rebuildRows.length, finish: rebuildRows.filter((row) => row.finish !== null).length,
        open: rebuildRows.filter((row) => row.open).length },
      requests: files,
    };
    row.ok = applied.length === 1 && withheld.length === 0 && reload.ok === true && prefixIdentical;
    if (refused.length > 0) refuse('rebuild-refused', `the product refused the block: ${refused.map((line) => line.reason).join(', ')}`);
    if (applied.length !== 1) refuse('rebuild-not-applied', `the listener wrote ${applied.length} rebuild-applied line(s), ${withheld.length} withheld`);
    return row;
  } catch (error) {
    if (error instanceof Refusal) { row.refusals.push({ reason: error.reason, detail: error.detail }); return row; }
    // Any other throw is recorded on the row (the ticket's "record the failure
    // exactly"), never swallowed into a fabricated pass.
    row.error = errorText(error); return row;
  } finally {
    try { await handle?.close(); } catch { /* the home goes below */ }
    for (const detach of detachDisposers) {
      try { detach(); } catch { /* best effort */ }
    }
    for (const dispose of [...(row.disposes ?? [])].reverse()) {
      try { await dispose(); } catch { /* best effort */ }
    }
    try { await ctx?.stop?.(); } catch { /* same */ }
    try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* the flag says so */ }
    row.tempHomeRemoved = !existsSync(home);
    row.tempHome = HOME_PREFIX + '...';
  }
}

// ---------------------------------------------------------------- main
async function main(args) {
  if (args.reload !== null) { DSH_ROOT = dshRootOf(args.dshRoot); await reloadChild(args); return 0; }
  DSH_ROOT = dshRootOf(args.dshRoot);
  const names = args.fixture !== null ? ['fixture']
    : args.moment === 'all' ? Object.keys(MOMENTS) : [String(args.moment)];
  const report = { script: 'replay-stored-rebuild', offline: true, startedAt: new Date().toISOString(),
    dshPackages: DSH_ROOT, rows: [] };
  for (const name of names) {
    const spec = args.fixture !== null ? { fixture: args.fixture } : MOMENTS[name];
    if (spec === undefined) refuse('argument', `--moment must be one of ${Object.keys(MOMENTS).join(', ')}, all`);
    const row = await replay(name, spec, args);
    report.rows.push(row);
    process.stdout.write(`[${name}] ${row.ok ? 'ok' : 'not-ok'} ${JSON.stringify(row.table ?? row.refusals)}\n`);
  }
  mkdirSync(args.out, { recursive: true });
  const reportPath = join(args.out, 'replay-stored-rebuild.json');
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`report ${reportPath}\n`);
  return report.rows.every((row) => row.ok) ? 0 : 1;
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
  const code = await main(args);
  process.exitCode = code;
} catch (error) {
  process.stderr.write(`replay-stored-rebuild refused: ${errorText(error)}\n`);
  process.exitCode = 2;
}
