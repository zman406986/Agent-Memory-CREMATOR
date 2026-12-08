// increment-chain-run.mjs — ISSUE-805 S1d-1: the chain driver, offline. S1d-2 adds the
// loop over the three cuts (`runChain`) and the baseline (`readBaseline`).
// The lane arm (`pruneAskScope: 'expanded'`), stand-in judge. S1e adds the `arm` option
// (`'lane' | 'shipped'`) and the named judge `stub-forgetall`.
// Plan: docs/plans/2026-11-29-dsh-stored-rebuild/increment-chain.md §3, §5, §6, §7.
//
// `runChainCut({ session, cut, state, judge, arm })` runs one cut of a chain on the chain state
// `createChainState()` made: one temporary home (never the real ~/.dsh), one product storage
// folder, one plugin instance, one journal. Per cut, in this order:
//   1. pin the cut (`pinChainCut`), copy the vanilla log through the cut into the home (the
//      first cut) or reuse the log already there, read the surface and the meter (reading 1:
//      before), mark it in the journal;
//   2. dispatch the host's `agent/pre-step` waterfall once through the product's own plugin
//      (the at-rest pass and the tool-result work run inside it); read the meter the moment it
//      returns (reading 2: middle), mark it in the journal; then dispatch `agent/request` so
//      the block lands; read again (reading 3: after), mark it.
// The journal order then proves reading 2 lands after `prune-apply` and before
// `rebuild-applied`. A fresh child process opens the same stored log and reads its meter; the
// chain's reading 3 must equal it.
//
// Alone, `runChainCut` is c1 only: c2 and c3 refuse `not-built-here`, since they need the
// suffix of the cut before them (`runChain` below). A product gate that refuses the block is
// not worked around: it comes back by name in `refusals`, with the gate's line in src/.
//
// Judges. `stand-in` (the default) hands the two-kind verdicts and asks nothing, so the
// tool-result pass journals `prune-off: no-llm-service` and never applies. `stub-forgetall` is
// the named, explicit choice that makes it apply: the host's model seam (`ctx.llm`, read at
// src/plugin.ts:7081 and streamed at src/llm-ask.ts:311 — the seam the live judge takes,
// stored-rebuild-judge.mjs:102) is `createStubJudge()`, which answers from memory every index
// the ask's table names with `forgetall`. The product's own table loop, reader and apply do
// the work. No socket is opened.
//
// Arms. `lane` (the default) asks the two kinds too and a block lands at `agent/request`.
// `shipped` asks tool results only (`pruneAskScope: 'results'`, the 0.1.3 behaviour), always
// with the stub judge: no verdict on the two kinds, so no block.
//
// ISSUE-805 S1d-2: the chain LOOP. `runChain({ session, arm, judge })` runs c1, c2, c3 in
// that order on ONE chain state (one temporary home, one product storage folder, one plugin
// instance, one journal). Between two cuts it splices the vanilla suffix — the rows after
// this cut and up to the next cut's `step/start` — into the open step: `planSplice`
// (dev/sim/increment-splice.mjs) plans the rows from the log alone, and each one goes through
// the host's own `session.append`, so the host's live checks run on every row. After each
// splice two checks: no node a removal took off the surface is on it again, and every tool
// call has its result in order. The lane arm then gets the stand-in's verdicts read off the
// chain's own surface (the rule of `standInHandoffOfSurface`), so the next cut has a batch.
// The chain stops before the session's second native compaction: the suffix never holds
// those rows. A product gate that refuses at c2 or c3 is a result: the cut comes back with
// the gate's name and its line in src/, and the loop goes on to the next cut. Only a splice
// the host refuses stops the chain, by name (`splice-shape`, `append-refused`).
//
// `readBaseline(session)` is the baseline of the table (plan §6): the vanilla log with no
// removal, its meter read on an untouched copy through each cut.
//
// ISSUE-813 (2026-11-30): the chain measures what a real reduced session does. Its spliced
// reply rows used to carry the vanilla `usage` (about 300,000 billed prompt tokens at c2 and
// c3), so the product's pass trigger — it reads the usage of the last reply row it saw
// (src/plugin.ts about :5732-5743; the rule in packages/core/src/prune/window-trigger.ts about
// :195-216) — never fired at or above its skip line and took the first reading after a pass
// as a baseline. Both rules are intended; the test was wrong, the product needs no change.
//   1. Each appended reply row carries a stand-in `usage` (`standInUsage`,
//      dev/sim/increment-splice.mjs): its vanilla billed prompt minus the surface tokens the
//      cuts so far removed. `runChain` reads the baseline (`baseline`, else `readBaseline`).
//   2. One step boundary runs right after each cut's own reply row lands (`stepBoundary`),
//      the way a real session's next step does. The product takes its post-pass baseline
//      there, and the next cut is an evaluation. The boundary asks nothing (`asked`).
//   3. A stand-down is named by its cause (`standDownCauseOf`, `STANDDOWN_LINES`): the first
//      reading after a pass, a reading under the bar, the stop line (70% of the window), the
//      reading the last pass left over 55% of it (owner ruling 2026-11-30), or no growth. The
//      cause is read off
//      the rule's own values — the reading, the bar, the stop line, the post-pass line, and
//      the latch's state before the observation, held by a mirror of the rule (`state.latch`)
//      that is checked against the product at every boundary (`ruleMirror.agrees`).
//   4. The chain runs under the bar of 1 token (`CHAIN_BAR`), and one run under the bar of
//      the examples file (`EXAMPLE_BAR`, 60,000, `examples/dsh-mount/patch.yml`):
//      `runChain({ bar })`.
//
// ISSUE-805 S2: the LIVE PATH rides the same loop on a wiring the caller passes
// (dev/sim/increment-chain-live.mjs): `runChain({ ..., judge: 'live', seam })`. The seam is
// `{ llm, enter(cut), sends(ctx), report(ctx) }`:
//   - `llm` is the ONE model seam object the mount holds (the product reads `ctx.llm` once, at
//     apply: src/plugin.ts:7084). It forwards each ask to the cut's own seam.
//   - `enter(cut)`, before the cut's `agent/pre-step`, makes that cut's seam active and returns
//     it (`{ llm, record }`, the shape `createLiveJudgeSeam` returns). One seam per cut, so one
//     judge send per cut; a re-ask, or an ask at a boundary, meets a seam that already sent.
//   - `sends(ctx)`, after reading 3, gets both surfaces of the cut and does the A and B sends
//     (or, dry, builds them and estimates). A `stop` it returns stops the chain by name.
//   - `judgeStop(ctx)`, optional, right before `sends` (ISSUE-827): `{ reason, detail }` when
//     the cut's judge failed (its send was refused, failed, or its reply was unreadable or
//     decided nothing), else null. `ctx` is `{ cut, lines, handoff }`: the cut's name, its
//     journal slice and the hand-off at the request. A cut it names sends no A and B (`sends`
//     null, `sendsSkipped` on the cut).
//   - `report(ctx)`, after the sends, reads the cut's own journal slice and its hand-off into
//     the judge report; the cut result keeps it as `judgeReport`.
// Under judge live nothing is handed from the stand-in: the product's own pass writes the
// hand-off. A judge send the seam REFUSED (nothing went out: `grant-exhausted`, ...) stops the
// chain (`stopped` names the cut and the send). With no `seam`, judge live refuses `argument`.
// The offline path (the stand-in and the stub judge) is as it was.
//
// ISSUE-827 (2026-11-30): the judge's stops are read before the sends. A cut whose judge send
// was refused, or whose judge failed its cut (`judgeStop`), sends no A and no B: the stop
// that ends the run is the wiring's segment check after the cut, as before. The cut result
// carries `sendsSkipped` (the judge stop that kept the sends in, or null).
//
// ISSUE-829 (2026-11-30): a refused SECOND ask is not a failed cut. The seam allows one ask a
// cut and refuses the next before any socket (stored-rebuild-judge.mjs:108-111). A row the
// first reply left out is carried to a second table by the product's own rule
// (src/judge-tables.ts:554-559), so the product asks a second time; the seam throws; the
// product writes that thrown ask as ONE skip line named `stream-error` (src/llm-ask.ts:344)
// and leaves the row undecided. The proof `noSkip` (`reaskSkipsOf`) passes a cut whose skip
// lines are only that: every one named `stream-error`, as many as the cut's seam refused
// second asks, and at least one. Any other skip line fails the cut as before. Nothing is
// hidden: `skips` keeps the line's name and `reask` carries the counts.
//
// `--measure <home> <session-id> <dsh-root>` (the fresh child): prints
// `CHAIN_METER_RESULT {...}`. No key, no socket, no provider; no cap, timer or limit.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  bootStore, bucketOf, copyLogInto, initChainSim, loadDsh, surfaceOf, utf8,
} from './stored-rebuild-send.mjs';
import { standInHandoffsOf, vanillaSpecOf } from './stored-rebuild-judge.mjs';
import { standInHandoffOfSurface } from './vanilla-moments.mjs';
import { billedPromptOf, planSplice, surfaceOf as spliceSurfaceOf } from './increment-splice.mjs';
import { CHAIN_CUTS, CHAIN_SESSIONS, chainRunFolderOf, pinChainCut, Refusal } from './increment-chain.mjs';

const HERE = import.meta.dirname;
const REPO_ROOT = resolve(HERE, '..', '..');
export const CHAIN_HOME_PREFIX = 'dsh-increment-chain-';
const CHILD_LINE = 'CHAIN_METER_RESULT ';
const refuse = (reason, detail) => { throw new Refusal(reason, detail); };

/**
 * The judges a cut can run. `stand-in` is the default; the stub is never assumed. `live`
 * (ISSUE-805 S2) is the product's own pass asking a model seam the caller wires in: it runs
 * through `runChain` only, on the `seam` option.
 */
export const CHAIN_JUDGES = Object.freeze(['stand-in', 'stub-forgetall', 'live']);
/** The arms of a cut. `lane` is the default. */
export const CHAIN_ARMS = Object.freeze(['lane', 'shipped']);
/**
 * The pass rule's bar (`pruneThresholdTokens`) a chain runs under. The chain's own is 1 token,
 * so the rule fires wherever it may and the chain shows what runs then. The examples file,
 * `examples/dsh-mount/patch.yml`, sets 60,000 (ISSUE-813, step 4): one run under it shows what
 * the rule does at the example's depth.
 */
export const CHAIN_BAR = 1;
export const EXAMPLE_BAR = 60_000;
/** The scope each arm asks: the lane both kinds, the shipped arm tool results only. */
const SCOPE_OF_ARM = Object.freeze({ lane: 'expanded', shipped: 'results' });

/**
 * The stub judge (S1e): the host's model seam shape, answered from memory. Every index the
 * ask's own table lines name (`<n>. [`) gets `forgetall`; a table that names no index gets
 * `{}`. `record` counts the sends and the rows answered. The wire shape is core's reader's
 * own: `{"<index>":{"forgetall":true,"summary":"..."}}`.
 */
export function createStubJudge() {
  const record = { sends: 0, rows: 0, asks: [] };
  const textOf = (messages) => {
    const content = messages[messages.length - 1]?.content;
    return Array.isArray(content)
      ? content.map((block) => (block?.type === 'text' ? String(block.text) : '')).join('') : '';
  };
  return { record, llm: {
    stream(request) {
      const text = textOf(request.messages ?? []);
      const indices = [...text.matchAll(/^(\d+)\. \[/gmu)].map((match) => Number(match[1]));
      record.sends += 1; record.rows += indices.length; record.asks.push({ rows: indices.length });
      const payload = JSON.stringify(Object.fromEntries(indices.map((index) => [String(index),
        { forgetall: true, summary: 'stub judge: forget every row' }])));
      return (async function* answer() {
        yield { type: 'text-delta', index: 0, text: payload };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  } };
}

/** Where each gate of plan §5 names itself, for the report. */
export const GATE_LINES = Object.freeze({
  'rebuild-open': 'src/plugin.ts:7591-7592 (pre-step), src/plugin.ts:7765-7766 (request)',
  'write refused': 'src/mount-state.ts:818 (an open rebuild row stands)',
  'same-step': 'src/plugin.ts:7776-7777',
  aborted: 'src/plugin.ts:6964',
  'native-compaction-open': 'src/rebuild-plan.ts:264',
  'tail-moved': 'src/rebuild-commit.ts:290',
  'no-longer-visible': 'src/rebuild-plan.ts:72, :315-320',
  'unit-changed': 'src/rebuild-plan.ts:73',
  'no handoff': 'src/plugin.ts:7780-7781 (nothing written)',
  'rebuild-not-applied': 'no rebuild-applied line and no gate named itself',
  // The splice's own (plan §4): the chain driver names them, not the product.
  'splice-shape': 'dev/sim/increment-chain-run.mjs spliceSuffix (the suffix holds a row the plan never appends)',
  'append-refused': 'dev/sim/increment-chain-run.mjs spliceSuffix (the host\'s session.append refused a row)',
  'splice-check': 'dev/sim/increment-chain-run.mjs spliceSuffix (a hidden node is on the surface again, or a call has no result in order)',
  'stand-in-usage': 'dev/sim/increment-chain-run.mjs spliceSuffix (the stand-in usage of a reply row would not be a token count)',
  // The boundary between cuts (ISSUE-813, step 2): the chain driver names it, not the product.
  'boundary-asked': 'dev/sim/increment-chain-run.mjs stepBoundary (a pass ran at the boundary after a cut\'s own reply row)',
});

/**
 * The product's own decisions at a boundary that kept its work from running, each with its
 * line. Not block gates (`gatesOf` reads those, and the block may land all the same): a
 * prune pass that stood down, an engine that answers `recovery-pending` to every pass (first
 * read on the real v1 chain, S1d-2), and an engine apply the port abandons (ISSUE-821: the
 * journal shows it only as `prune-apply [unchanged]`; the ledger's `abandoned` row names the
 * reason). All are reported, never worked around.
 *
 * The pass's stand-down is named by its CAUSE (ISSUE-813, step 3), one name per path of the
 * rule that answers false (`observe`, packages/core/src/prune/window-trigger.ts:249-270), in
 * the rule's own order. `standDownCauseOf` reads the cause off the rule's own values.
 */
export const STANDDOWN_LINES = Object.freeze({
  'pass-stood-down-first-reading-after-pass': 'packages/core/src/prune/window-trigger.ts:252-257 (the first observation after a pass is its baseline, it never fires; ADR-0050 as amended 2026-11-18); the line is written at src/plugin.ts:5868-5879',
  'pass-stood-down-below-bar': 'packages/core/src/prune/window-trigger.ts:258-261 (a reading under the bar only marks the excursion); the line is written at src/plugin.ts:5868-5879',
  'pass-stood-down-at-skip-line': 'packages/core/src/prune/window-trigger.ts:227-228 and :262 (at or above 70% of the window nothing fires; owner ruling 2026-11-30); the line is written at src/plugin.ts:5868-5879',
  'pass-stood-down-baseline-over-line': 'packages/core/src/prune/window-trigger.ts:229-231 and :262 (while the reading the last pass left is over 55% of the window nothing fires, until a reading under the bar or a compaction re-arms it; owner ruling 2026-11-30); the line is written at src/plugin.ts:5868-5879',
  'pass-stood-down-no-growth': 'packages/core/src/prune/window-trigger.ts:263-267 (at or above the bar with no excursion, a fire needs one re-arm delta of growth since the baseline); the line is written at src/plugin.ts:5868-5879',
  'engine-recovery-pending': 'packages/core/src/engine/committed.ts:83-87 (an applied intent without event/seal metadata blocks every later pass) and packages/core/src/engine/engine.ts:422-423; the block writes its ledger rows at src/rebuild-state.ts:93 (prepare), :106 (the engine\'s own prepared row, ISSUE-812) and :122 (applied)',
  'engine-apply-abandoned': 'packages/core/src/engine/application.ts:112-120 (a not-applied port answer abandons the intent; the ledger row carries the reason) and src/port.ts:932 (the stale-revision refusal); the journal shows it only as prune-apply [unchanged] (src/prune-apply.ts:123)',
});
/** The five names a pass's stand-down takes, in the rule's own order. */
export const PASS_STANDDOWNS = Object.freeze([
  'pass-stood-down-first-reading-after-pass', 'pass-stood-down-below-bar', 'pass-stood-down-at-skip-line',
  'pass-stood-down-baseline-over-line', 'pass-stood-down-no-growth',
]);

/**
 * Why the rule did not fire at a boundary (ISSUE-813, step 3), read off the rule's own
 * values: `bar` is the rule's `prune-threshold` line (the reading, the bar, the stop line,
 * the post-pass line, whether it fired) and `ruleBefore` is the latch's state right before
 * that observation — `baselinePending`, `lastFireUsage` (the baseline), `belowSinceFire`.
 * The order is the rule's own: a pending baseline is taken and never fires; a reading under
 * the bar only marks the excursion; at or above the stop line (70% of the window) nothing
 * fires; nothing fires while the reading the last pass left is over the post-pass line (55%
 * of the window, owner ruling 2026-11-30) and no reading went under the bar since; what is
 * left stood still. Null when the rule fired. A line written before the post-pass line was
 * journalled names none: nothing is read into it.
 */
export function standDownCauseOf(bar, ruleBefore) {
  if (bar.crossed) return null;
  if (ruleBefore.baselinePending) return 'pass-stood-down-first-reading-after-pass';
  if (bar.reading < bar.threshold) return 'pass-stood-down-below-bar';
  if (bar.skipAt !== null && bar.reading >= bar.skipAt) return 'pass-stood-down-at-skip-line';
  if (bar.postPassStopAt != null && ruleBefore.lastFireUsage !== null
    && ruleBefore.belowSinceFire === false && ruleBefore.lastFireUsage >= bar.postPassStopAt) {
    return 'pass-stood-down-baseline-over-line';
  }
  return 'pass-stood-down-no-growth';
}

/** The rule's values of one boundary, as the report prints them. */
const ruleValues = (bar, ruleBefore) => `reading ${bar.reading.toLocaleString('en-US')}, bar ${bar.threshold.toLocaleString('en-US')},`
  + ` skip line ${bar.skipAt === null ? 'none' : bar.skipAt.toLocaleString('en-US')} of a ${bar.window === null ? 'unknown' : bar.window.toLocaleString('en-US')} window,`
  + ` post-pass line ${bar.postPassStopAt == null ? 'none' : bar.postPassStopAt.toLocaleString('en-US')},`
  + ` baseline ${ruleBefore.lastFireUsage === null ? 'none' : ruleBefore.lastFireUsage.toLocaleString('en-US')}`;

const STANDDOWN_WORDS = Object.freeze({
  'pass-stood-down-first-reading-after-pass': 'the first reading after a pass is its baseline, it never fires',
  'pass-stood-down-at-skip-line': 'at or above the skip line nothing fires',
  'pass-stood-down-baseline-over-line': 'the reading the last pass left is over 55% of the window: nothing fires until a reading under the bar or a compaction',
  'pass-stood-down-below-bar': 'a reading under the bar only marks the excursion',
  'pass-stood-down-no-growth': 'at or above the bar with no excursion, a fire needs one bar of growth since the baseline',
});

/**
 * What the pass did at one boundary: `{ outcome, reading, bar, window, skipAt, postPassStopAt,
 * baseline, baselinePending, belowSinceFire, mirrorAgrees, standdown }`. `outcome` is
 * `fired`, or the stand-down's name (`standDownCauseOf`); `standdown` is the record the
 * report lists (its gate, its line, its detail with the five values beside it) or null.
 * `bar` null (the boundary did not evaluate the bar) answers null.
 */
function passOf(bar, ruleBefore, mirror) {
  if (bar === null) return null;
  const cause = standDownCauseOf(bar, ruleBefore);
  return {
    outcome: cause ?? 'fired', reading: bar.reading, bar: bar.threshold, window: bar.window,
    skipAt: bar.skipAt, postPassStopAt: bar.postPassStopAt, baseline: ruleBefore.lastFireUsage,
    baselinePending: ruleBefore.baselinePending, belowSinceFire: ruleBefore.belowSinceFire,
    mirrorAgrees: mirror.agrees,
    standdown: cause === null ? null : { gate: cause, stage: 'pre-step', line: STANDDOWN_LINES[cause],
      detail: `${STANDDOWN_WORDS[cause]}: ${ruleValues(bar, ruleBefore)}`
        + (cause === 'pass-stood-down-first-reading-after-pass' ? '; this reading becomes the baseline' : '') },
  };
}

/**
 * Feed the rule's mirror one boundary (ISSUE-813, step 3). The mirror is the product's own
 * class (`PruneWindowTrigger`), built with the product's own window and bar, and it takes
 * what the product's latch took: the window the line names, the reading, and — when the
 * rule fired — the re-arm an ended pass makes (`runPrunePass`'s finally, src/plugin.ts:5249).
 * Its answer is compared with the product's own (`crossed`): `agrees` says whether the two
 * rule objects answered alike, so the cause read off the mirror is the product's.
 */
function mirrorTakes(state, ruleBefore, bar) {
  if (bar === null) return { before: ruleBefore, agrees: null };
  state.latch.setWindowTokens(bar.window);
  const fired = state.latch.observe(bar.reading);
  if (bar.crossed) state.latch.notePassCompleted();
  return { before: ruleBefore, agrees: fired === bar.crossed };
}

/**
 * The stand-downs of one cut's journal slice: the rule's own (`pass.standdown`), the engine
 * that answers `recovery-pending` to every pass, and — ISSUE-821 — an engine apply the port
 * abandons. The abandoned ones come in as `abandoned`: the cut's NEW ledger rows with kind
 * `abandoned` and reason `stale-revision` (`ledgerRowsOf` reads them; the journal shows the
 * refusal only as `prune-apply [unchanged]`), so a cut whose tool-result work was refused
 * reports ok false with that name instead of green.
 */
export function standdownsOf(lines, pass, abandoned = []) {
  const out = [];
  if (pass?.standdown !== null && pass?.standdown !== undefined) out.push(pass.standdown);
  const atRest = lines.find((record) => record.kind === 'at-rest') ?? null;
  if (atRest !== null && atRest.status === 'recovery-pending') {
    const pending = lines.filter((record) => record.kind === 'entry' && record.status === 'recovery-pending').length;
    out.push({ gate: 'engine-recovery-pending', stage: 'pre-step', line: STANDDOWN_LINES['engine-recovery-pending'],
      detail: `the at-rest pass answered recovery-pending and removed nothing; ${pending} entry pass(es) of this boundary answered the same` });
  }
  for (const row of abandoned) {
    out.push({ gate: 'engine-apply-abandoned', stage: 'pre-step', line: STANDDOWN_LINES['engine-apply-abandoned'],
      detail: `the apply leg's engine apply was abandoned and replaced nothing; the ledger row names ${row.reason} (${row.intentId})` });
  }
  return out;
}

/**
 * The name the product gives a refused stream (ISSUE-829): `askRequest` answers a thrown
 * stream as `stream-error` (src/llm-ask.ts:344), and the table loop journals a refused reply
 * as a `prune-skip` line under that name, with the indices of the rows the ask named
 * (src/judge-tables.ts:505; the correction turn's own line at src/prune-retry.ts:145).
 */
export const REFUSED_ASK_SKIP = 'stream-error';

/**
 * A cut's skip lines against its seam's own count of refused second asks (ISSUE-829). Under
 * judge live the seam allows ONE ask a cut: a second is refused before any socket
 * (stored-rebuild-judge.mjs:108-111). A row the first reply left out is carried to a second
 * table by the product's own rule, so the product asks a second time, the seam throws, and the
 * product writes that ask as one skip line named `stream-error` and leaves the row undecided.
 * That line is the script's own refusal, not a failure of the cut.
 *
 * `ok` is true when the cut has no skip line, or when ALL of these hold:
 *   (a) every skip line is named `stream-error`;
 *   (b) the seam refused at least one second ask (`reaskRefused` above 0);
 *   (c) the cut holds exactly as many skip lines as the seam refused second asks.
 * Any other skip line fails the cut, as before. ((c) with a line to excuse already says (b);
 * it is written apart because it is the condition itself: the line is excused by a refused
 * second ask, never by its name alone.) `lines` is the cut's journal slice and
 * `reaskRefused` the cut's seam record (0 offline: nothing refused a second ask there, so
 * every skip line fails the cut). `rows` is the rows the `stream-error` lines named, read off
 * their own `indices`: what the product asked a second time.
 */
export function reaskSkipsOf(lines, reaskRefused) {
  const skips = lines.filter((record) => record.kind === 'prune-skip');
  const refusedLines = skips.filter((record) => record.reason === REFUSED_ASK_SKIP);
  const refusedAsks = reaskRefused ?? 0;
  const excused = skips.length > 0 && skips.length === refusedLines.length
    && refusedAsks > 0 && skips.length === refusedAsks;
  return { ok: skips.length === 0 || excused, excused, skipLines: skips.length,
    streamErrorLines: refusedLines.length, refusedAsks,
    rows: refusedLines.reduce((sum, record) => sum + (Array.isArray(record.indices) ? record.indices.length : 0), 0) };
}

/**
 * The product's ledger rows for one session (ISSUE-821), read off its own `SqliteLedger` on
 * a second read connection — the file the mount holds is the ledger of record (ADR-0015),
 * and a port refusal's reason rides only its `abandoned` row. Every event row as
 * `{ sequence, kind, intentId, reason }`; `intentId` and `reason` only on an `abandoned`
 * row. No file yet (nothing was ever prepared on this state) answers no rows.
 */
async function ledgerRowsOf(state, sessionId) {
  const { product } = state.runtime;
  const target = product.storage.resolveSessionStorage(state.storageRoot, sessionId);
  if (!existsSync(target.databasePath)) return [];
  const ledger = await product.core.SqliteLedger.open({
    databasePath: target.databasePath,
    blobStore: new product.core.FileBlobStore(target.blobRoot),
    clock: { nowMs: () => Date.now() },
  });
  try {
    const rows = [];
    for await (const entry of ledger.events(sessionId)) {
      rows.push({ sequence: entry.sequence, kind: entry.event.kind,
        ...(entry.event.kind === 'abandoned'
          ? { intentId: entry.event.intentId, reason: entry.event.reason } : {}) });
    }
    return rows;
  } finally {
    await ledger.close().catch(() => {});
  }
}

/** A fresh temporary home, refused when it would land inside the real ~/.dsh. */
function freshHome() {
  const home = mkdtempSync(join(tmpdir(), CHAIN_HOME_PREFIX));
  const realDsh = join(homedir(), '.dsh');
  if (home === realDsh || home.startsWith(realDsh)) {
    throw new Error('the temporary DSH_HOME lands inside the real ~/.dsh');
  }
  return home;
}

/**
 * A chain state: the temporary home, the product storage folder, the log rows so far
 * (`logRows`, null until the first cut ran), the shift so far, the hand-off map, the
 * journal, the seqs the removals took off the surface so far (`hidden`), the cuts made
 * (`bounds`), and the runtime (booted store, session, plugin) once a cut ran, with the
 * rule's mirror (`latch`, ISSUE-813) beside it.
 */
export function createChainState({ dshRoot = null, bar = CHAIN_BAR } = {}) {
  const home = freshHome();
  if (!Number.isSafeInteger(bar) || bar < 1) {
    rmSync(home, { recursive: true, force: true });
    refuse('argument', `bar must be a positive safe integer; got ${String(bar)}`);
  }
  return {
    home, storageRoot: join(home, 'storages', 'cremator'), dshRoot: initChainSim({ dshRoot }), bar,
    logRows: null, shift: 0, handoffs: new Map(), journal: [], cuts: [], hidden: new Set(),
    // One `{ cutSeq, shift }` per cut made: the steps of the vanilla-seq-to-chain-seq map.
    bounds: [], runtime: null, latch: null,
  };
}

/** End the chain: dispose the plugin, stop the store, delete the temporary home. */
export async function closeChainState(state) {
  const { runtime } = state;
  state.runtime = null;
  try { await runtime?.handle?.close(); } catch { /* the home goes below */ }
  for (const dispose of [...(runtime?.disposes ?? [])].reverse()) {
    try { await dispose(); } catch { /* best effort */ }
  }
  try { runtime?.detach?.(); } catch { /* best effort */ }
  try { await runtime?.ctx?.stop?.(); } catch { /* same */ }
  delete process.env.DSH_HOME;
  rmSync(state.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

const countBy = (rows, keyOf) => rows.reduce((out, row) => {
  const key = keyOf(row); out[key] = (out[key] ?? 0) + 1; return out;
}, {});
const meterOf = (ctx, session) => {
  const { surfaceTokens, totalTokens } = ctx.tokenMeter.measure(session);
  return { seq: session.seq, surfaceTokens, totalTokens };
};
const mark = (state, name, reading) => {
  state.journal.push({ kind: 'reading', name, atMs: Date.now(), ...reading });
  return reading;
};
const logPathOf = (state, sessionId) => join(state.home, 'sessions',
  bucketOf(join(state.home, 'work')), sessionId, 'session.v4.jsonl');

/**
 * The rule's own line of one boundary (`prune-threshold`, src/plugin.ts:5758-5767): the
 * reading it took there and what it was measured against. Null when the boundary did not
 * evaluate the bar (no line).
 */
function barOf(lines) {
  const line = lines.find((record) => record.kind === 'prune-threshold') ?? null;
  return line === null ? null : {
    reading: line.estimatedTokens, billedPromptTokens: line.billedPromptTokens,
    barReading: line.barReading, threshold: line.threshold, window: line.window,
    skipAt: line.skipAt, crossed: line.crossed,
    // Absent on a line written before the post-pass line was journalled: none, then.
    postPassStopAt: line.postPassStopAt ?? null,
  };
}

/**
 * The host's `agent/pre-step` waterfall: the ONE path every boundary of a chain takes, the
 * cut's own and the one between cuts. The product's listener runs inside it.
 */
function dispatchPreStep(state, payload) {
  const { ctx, agent, scopeTarget } = state.runtime;
  return ctx.waterfall(scopeTarget(agent, agent), 'agent/pre-step', { ...payload, messages: [] },
    () => Promise.resolve({ kind: 'enter', messages: [] }));
}

/** Boot the store on the state's home, copy the vanilla prefix in, load it, mount the plugin. */
async function openRuntime(state, sessionId, rawEvents, headerRow, { arm, stub, seam }) {
  process.env.DSH_HOME = state.home;
  const { ctx, sessionMod } = await bootStore();
  copyLogInto(state.home, sessionId, headerRow, rawEvents);
  const handle = await ctx.sessionPersistence.open(sessionId, 'write');
  const slice = await handle.read(0);
  const session = ctx.sessions.prepare(sessionId, {
    seed: [...slice.events], meta: structuredClone(handle.header),
    inheritedEventCount: handle.inheritedEventCount, eventState: slice.eventState,
  });
  const unstored = session.snapshotEvents(slice.events.length);
  if (unstored.length > 0) await handle.append(unstored);
  const detach = ctx.sessions.enter(session);
  ctx.sessions.announce(session);

  const product = { plugin: await import('../../src/plugin.js'),
    mountState: await import('../../src/mount-state.js'),
    storage: await import('../../src/storage.js'),
    // The stand-in's own inputs on the chain's surface (S1d-2, the c2 and c3 hand-off).
    core: await import('@cremator/core'), dsh: await import('../../src/index.js'),
    // The round file's withheld set, read after a block (plan section 5's last proof).
    pruneRoundStore: await import('../../src/prune-round-store.js') };
  const ctxLike = Object.create(ctx);
  const disposes = [];
  ctxLike.effect = (register) => {
    const result = register();
    if (typeof result === 'function') disposes.push(result);
    return result;
  };
  // The host's model seam (the one the live judge seam takes, stored-rebuild-send.mjs:962):
  // the stub judge only, when it was named.
  if (stub !== null) ctxLike.llm = stub.llm;
  // ISSUE-805 S2: under judge live the mount holds the caller's one seam object; it forwards
  // each ask to the cut's own seam (`enter`, below).
  if (seam !== null) ctxLike.llm = seam.llm;
  // The product's config. Its window and bar are also the rule's mirror's (ISSUE-813).
  const config = { contextWindowTokens: 400_000, pruneThresholdTokens: state.bar,
    entryAskTrigger: { mode: 'off' }, episodeNoNewPathSteps: null, pruneAskScope: SCOPE_OF_ARM[arm] };
  await product.plugin.createRacoonsPlugin({
    storage: { root: state.storageRoot },
    journal: (record) => { state.journal.push(record); },
    rebuildHostBase: state.dshRoot,
    rebuildHandoffs: state.handoffs,
    // The judge route, read the way the sim reads it (stored-rebuild-send.mjs:940-941, :969).
    judgeRoute: { provider: String(session.requestHeader?.()?.config?.provider ?? ''),
      model: String(session.requestHeader?.()?.config?.model ?? '') },
    config,
  }).apply(ctxLike, {});
  // The rule's mirror (ISSUE-813, step 3): the product's own class, built the way the
  // product builds its latch (src/plugin.ts:3385-3386), fed every boundary's reading
  // (`mirrorTakes`). Its state before an observation is what names a stand-down's cause.
  state.latch = new product.core.PruneWindowTrigger(config.contextWindowTokens, config.pruneThresholdTokens);
  const { scopeTarget } = await loadDsh('dsh-scope/lib/index.js');
  state.runtime = { ctx, session, handle, detach, disposes, product, stub,
    agent: { session, options: {} }, scopeTarget };
}

/**
 * The gates of one cut's journal slice, by name. `rebuild-refused` carries the plan's
 * reason; `prune-off` with `rebuild-open`, `rebuild-skipped`, and the write refusal name
 * themselves. A withheld verdict is listed beside, not as a gate.
 */
function gatesOf(lines) {
  const refusals = [];
  const linesOf = (kind) => lines.filter((record) => record.kind === kind);
  for (const record of linesOf('rebuild-refused')) {
    refusals.push({ gate: record.reason, line: GATE_LINES[record.reason] ?? 'unlisted',
      stage: record.stage ?? null });
  }
  for (const record of linesOf('prune-off')) {
    if (record.reason === 'rebuild-open') {
      refusals.push({ gate: 'rebuild-open', line: GATE_LINES['rebuild-open'], stage: 'pre-step' });
    }
  }
  for (const record of linesOf('rebuild-skipped')) {
    refusals.push({ gate: record.reason, line: GATE_LINES[record.reason] ?? 'unlisted', stage: null });
  }
  if (lines.some((record) => JSON.stringify(record).includes('an open rebuild row stands'))) {
    refusals.push({ gate: 'write refused', line: GATE_LINES['write refused'], stage: null });
  }
  return refusals;
}

/** The arm and the judge of a cut, refused by name before any work. */
function nameArmAndJudge(arm, judge, seam = null) {
  if (!CHAIN_ARMS.includes(arm)) {
    refuse('argument', `arm must be one of ${CHAIN_ARMS.join(', ')}; got ${String(arm)}`);
  }
  // The shipped arm asks no row of the two kinds, so the stand-in has nothing to hand it.
  const judgeName = judge ?? (arm === 'shipped' ? 'stub-forgetall' : 'stand-in');
  if (!CHAIN_JUDGES.includes(judgeName)) {
    refuse('argument', `judge must be one of ${CHAIN_JUDGES.join(', ')}; got ${String(judgeName)}`);
  }
  // ISSUE-805 S2: judge live is the live path's wiring (dev/sim/increment-chain-live.mjs). It
  // asks tool results only on the shipped arm and both kinds on the lane arm, the same seam.
  if (judgeName === 'live' && seam === null) {
    refuse('argument', 'judge live needs the live wiring: pass seam (dev/sim/increment-chain-live.mjs), through runChain');
  }
  if (judgeName !== 'live' && seam !== null) {
    refuse('argument', `the live wiring was passed with judge ${String(judgeName)}; it serves judge live only`);
  }
  if (arm === 'shipped' && judgeName !== 'stub-forgetall' && judgeName !== 'live') {
    refuse('argument', 'the shipped arm runs the stub judge: it asks no row of the two kinds, so the stand-in has nothing to hand');
  }
  return { arm, judgeName, stub: judgeName === 'stub-forgetall' ? createStubJudge() : null, seam };
}

/**
 * Run one cut. Returns `{ ok, proofs, session, cut, arm, readings: { before, middle, after }, journalOrder,
 * toolResults, blockRows, preStepRows, rowsAdded, shift, rebuildRows, freshChild, applied,
 * withheld, skips, reask, refusals, standdowns, bar, pass, ruleMirror, judge, stub }`. The state gains the log rows so far and the new
 * shift. `ok` is every flag in `proofs` true: on the lane arm, one block landed and reading 2 sits
 * between the apply leg and the block; on the shipped arm, no block landed and reading 2 equals
 * reading 3; on both, no refusal, no skip (the refused second ask alone excepted, ISSUE-829),
 * no open row, a fresh child that agrees, and no standdown (`standdowns`, `STANDDOWN_LINES`).
 * `refusals` are the block's own gates. `skips` names every skip line of the cut, the excused
 * one too; `reask` sets them against the cut's seam's refused second asks (`reaskSkipsOf`).
 * `bar` is
 * the rule's own line at this cut: the reading, the bar, the skip line, whether it fired;
 * `pass` the same as an outcome (`fired` or the stand-down's name); `ruleMirror` whether the
 * mirror of the rule answered as the product did (`agrees`) and, after a pass, whether the
 * round file says what the mirror holds (`fileAgrees`).
 * Setup refusals (the pin, an unknown cut, a judge or an arm not named here, a stand-in on the
 * shipped arm) throw `Refusal` before any work.
 *
 * Alone, this runs c1 only: c2 and c3 need the suffix of the cut before them, so they refuse
 * `not-built-here`. `runChain` is their way in.
 */
export async function runChainCut({ session, cut, state, judge, arm = 'lane' }) {
  const named = nameArmAndJudge(arm, judge);
  if (cut !== 'c1') {
    refuse('not-built-here', `cut ${String(cut)} of ${String(session)}: the loop over three cuts is S1d-2, runChain`);
  }
  return cutOnRuntime({ session, cut, state, ...named });
}

/**
 * One cut on the chain state. c1 opens the runtime (the vanilla prefix copied into the
 * chain's home); c2 and c3 run on the runtime the cut before left open, with the suffix
 * already spliced in. `runChain` is the only caller for c2 and c3.
 */
async function cutOnRuntime({ session, cut, state, judgeName, arm, stub, seam }) {
  const blockDue = arm === 'lane';
  // The seam's record at entry: one stub serves the whole chain, and a cut reports its own share.
  const stubBefore = stub === null ? null : { ...stub.record, asks: stub.record.asks.length };
  const pins = pinChainCut(session, cut);
  const chain = CHAIN_CUTS[session];
  const runFolder = chainRunFolderOf(chain.run);
  const sessionId = pins.sessionId;

  // ---- reading 1: before. The first cut copies the vanilla prefix into the chain's home.
  const journalStart = state.journal.length;
  if (state.runtime === null) {
    if (state.logRows !== null) {
      refuse('not-built-here', 'a reused log needs the chain runtime of the cut before it');
    }
    const lines = readFileSync(pins.log, 'utf8').split(/\r?\n/u).filter((line) => line !== '');
    // The stand-in's handed verdicts, lane arm only: the shipped arm asks no row of the two
    // kinds, so nothing is handed to it and no block can come. Under judge live nothing is
    // handed: the product's own pass writes the hand-off (ISSUE-805 S2).
    if (arm === 'lane' && seam === null) {
      for (const [id, handoff] of await standInHandoffsOf(vanillaSpecOf(session),
        dirname(runFolder), state.dshRoot)) state.handoffs.set(id, handoff);
    }
    await openRuntime(state, sessionId, lines.slice(1, pins.cutSeq + 2), JSON.parse(lines[0]),
      { arm, stub, seam });
  }
  const { ctx, session: live, agent, scopeTarget, product } = state.runtime;
  // The request's own header: `next()` gives the commit the route it reads,
  // the way the sim's `agent/request` dispatch does. Its tools are
  // what the live path's A and B are built with (ISSUE-805 S2).
  const header = live.requestHeader?.() ?? null;
  const config = { ...(header?.config ?? {}) };
  const rebuildRows = () => product.mountState.readRebuildRows(
    product.storage.resolveSessionStorage(state.storageRoot, sessionId), live.seq, undefined, sessionId);
  const rowsBefore = rebuildRows();
  // The ledger's rows so far (ISSUE-821): what this cut adds to it is read beside the proofs,
  // scoped by sequence, so an earlier cut's abandoned apply is never this cut's stand-down.
  const ledgerSeqBefore = (await ledgerRowsOf(state, sessionId))
    .reduce((max, row) => Math.max(max, row.sequence), -1);
  const beforeSurface = surfaceOf(live);
  const before = mark(state, 'before', { ...meterOf(ctx, live), surfaceBytes: beforeSurface.bytes });
  // The handed verdicts, counted before the request: an applied block spends the batch.
  const handed = state.handoffs.get(sessionId)?.verdicts.length ?? 0;
  const payload = { agent, turn: pins.step.turn, step: pins.step.step, signal: new AbortController().signal };

  // ---- the step boundary: the product's listener runs the at-rest pass and the tool-result work
  // ISSUE-805 S2: the cut's own judge seam is active from here, so the pass's ask meets it.
  const cutSeam = seam === null ? null : seam.enter(cut);
  // The rule's state right before its observation (ISSUE-813, step 3): what names a stand-down.
  const ruleBefore = state.latch.snapshot();
  await dispatchPreStep(state, payload);
  // A judge send the seam refused went out to nothing (`grant-exhausted`, ...). It is read
  // here, the cut runs on with no verdict, and the chain stops after it, by name.
  const judgeRefusal = cutSeam === null ? null : cutSeam.record.refusal;
  // ---- reading 2: middle, exactly here — the first waterfall returned, the second is not sent
  const middle = mark(state, 'middle', { ...meterOf(ctx, live),
    surfaceBytes: surfaceOf(live).bytes });

  // ---- the request: the block lands through the product's listener
  // The batch as it stands at the request (the pass may have merged its own verdicts over the
  // handed ones): an applied block spends it and the listener drops it from the map, so the
  // cut's byte counts read this reference.
  const handoffAtRequest = state.handoffs.get(sessionId) ?? null;
  const handedAtRequest = handoffAtRequest?.verdicts.length ?? 0;
  await ctx.waterfall(scopeTarget(agent, agent), 'agent/request', payload,
    () => Promise.resolve(config));
  await ctx.sessions?.flush?.(live);
  // ---- reading 3: after
  const afterSurface = surfaceOf(live);
  const after = mark(state, 'after', { ...meterOf(ctx, live), surfaceBytes: afterSurface.bytes });

  // ---- the live path's sends (ISSUE-805 S2). A is the surface of reading 1 and B the surface
  // of reading 3, the two request objects the one-moment sim builds; the wiring builds them and
  // sends them, or estimates them dry. Not reached when the judge send was refused. A `stop`
  // the wiring returns (a send the grant refused: nothing went out) stops the chain by name.
  // The cut's journal slice, read once here: the judge's stop before the sends reads the same
  // lines the proofs and the judge report read below.
  const lines = state.journal.slice(journalStart);
  let sends = null;
  // ISSUE-827: the judge's own stop is read BEFORE the sends. A cut whose judge send was
  // refused (above), failed, or whose reply was unreadable or decided nothing sends no A and
  // no B: `sendsSkipped` says which stop kept them in, and the wiring's segment check ends the
  // run on that fact after the cut.
  let sendsSkipped = null;
  if (seam !== null && judgeRefusal === null) {
    sendsSkipped = seam.judgeStop?.({ cut, lines, handoff: handoffAtRequest }) ?? null;
    if (sendsSkipped === null) {
      sends = await seam.sends({ session, arm, cut, header,
        before: { messages: beforeSurface.messages, ...before },
        after: { messages: afterSurface.messages, ...after } });
    }
  }
  const liveStop = judgeRefusal !== null
    ? { gate: judgeRefusal.reason, send: 'judge', cut,
      line: 'dev/sim/live-judge-seam.mjs askJudgeLive (the guards and the grant check, before the key is read)',
      detail: judgeRefusal.detail }
    : (sends?.stop ?? null);

  // ---- the proofs, on the journal slice and the stored log
  // The rule's line at this boundary: the reading it took and what it measured it against.
  const bar = barOf(lines);
  // The mirror takes the same reading; the pass's outcome and its cause are read off the two.
  const mirror = mirrorTakes(state, ruleBefore, bar);
  const pass = passOf(bar, ruleBefore, mirror);
  // After a pass the product writes its latch into the round file (src/plugin.ts:5264): the
  // mirror must then be what the file says.
  const persisted = pass?.outcome === 'fired' ? product.pruneRoundStore.readPruneTriggerState(
    product.storage.resolveSessionStorage(state.storageRoot, sessionId), undefined, sessionId) : null;
  const ruleMirror = { agrees: mirror.agrees, after: state.latch.snapshot(), file: persisted,
    fileAgrees: persisted === null ? null : JSON.stringify(persisted) === JSON.stringify(state.latch.snapshot()) };
  // The apply leg's last line: `prune-apply` when it applied, else its own skip line. Under
  // the stand-in no model service stands, so the pass asks nothing (`prune-off no-llm-service`)
  // and the leg journals `prune-apply-skipped`; the at-rest pass above it is what applied.
  // Under the stub judge the leg is the product's own `prune-apply` with status `applied`.
  const APPLY_KINDS = ['prune-apply', 'prune-apply-skipped'];
  const lastIndex = (accept) => state.journal.reduce((last, record, index) => (index >= journalStart
    && accept(record) ? index : last), -1);
  const applyIndex = lastIndex((record) => APPLY_KINDS.includes(record.kind));
  const applyRecord = applyIndex === -1 ? null : state.journal[applyIndex];
  // The tool-result apply, when it applied: the product's own rows and bytes.
  const toolApply = lines.filter((record) => record.kind === 'prune-apply' && record.status === 'applied');
  const journalOrder = {
    before: lastIndex((record) => record.kind === 'reading' && record.name === 'before'),
    applyIndex, applyKind: applyRecord?.kind ?? null,
    applyStatus: applyRecord?.status ?? applyRecord?.reason ?? null,
    middle: lastIndex((record) => record.kind === 'reading' && record.name === 'middle'),
    rebuildApplied: lastIndex((record) => record.kind === 'rebuild-applied'),
    after: lastIndex((record) => record.kind === 'reading' && record.name === 'after'),
  };
  journalOrder.middleAfterApply = applyIndex !== -1 && applyIndex < journalOrder.middle;
  journalOrder.middleBeforeRebuildApplied = journalOrder.rebuildApplied !== -1
    && journalOrder.middle < journalOrder.rebuildApplied;
  const applied = lines.filter((record) => record.kind === 'rebuild-applied');
  const rowOf = (seq) => { const row = live.eventAt(seq); return row === undefined || row === null ? null : row; };
  const blockRows = applied.length === 1
    ? Array.from({ length: applied[0].lastSeq - applied[0].lastSeqBeforeBlock },
      (_, index) => rowOf(applied[0].lastSeqBeforeBlock + 1 + index))
    : [];
  const preStepRows = middle.seq - before.seq;
  const rowsAdded = after.seq - before.seq;
  // The shift is one number read off the log (plan §4): every chain row that sits past the
  // vanilla rows through the cut. `extraRows` are the ones the load itself wrote before this
  // cut's work (the host's interrupted-turn closers, stored on prepare) — not the block's.
  const shift = after.seq - (pins.cutSeq + 1);
  const extraRows = before.seq - (pins.cutSeq + 1) - state.shift;
  const rowsAfter = rebuildRows();
  const rebuilds = {
    before: rowsBefore.length, closedBefore: rowsBefore.filter((row) => !row.open).length,
    after: rowsAfter.length, closedAfter: rowsAfter.filter((row) => !row.open).length,
    openAfter: rowsAfter.filter((row) => row.open).length,
  };
  const refusals = gatesOf(lines);
  if (blockDue && applied.length !== 1 && refusals.length === 0) {
    const gate = handed === 0 ? 'no handoff' : 'rebuild-not-applied';
    refusals.push({ gate, line: GATE_LINES[gate], detail: `${applied.length} rebuild-applied line(s)` });
  }
  const skips = lines.filter((record) => record.kind === 'prune-skip')
    .map((record) => record.reason);
  // ISSUE-829: the skip lines against the cut's own seam. Offline there is no seam: nothing
  // refused a second ask, so every skip line fails the cut, as before.
  const reask = reaskSkipsOf(lines, cutSeam?.record.reaskRefused ?? 0);

  // ---- the fresh child on the same stored log
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings',
    '--import', './scripts/ts-resolve-hooks.mjs', fileURLToPath(import.meta.url),
    '--measure', state.home, sessionId, state.dshRoot],
  { cwd: REPO_ROOT, env: { ...process.env, DSH_HOME: state.home }, encoding: 'utf8' });
  const text = String(child.stdout ?? '');
  const childLine = text.split(/\r?\n/u).find((line) => line.startsWith(CHILD_LINE));
  const fresh = childLine === undefined ? null : JSON.parse(childLine.slice(CHILD_LINE.length));
  const freshChild = { ok: fresh !== null, meter: fresh,
    equal: fresh !== null && fresh.surfaceTokens === after.surfaceTokens
      && fresh.totalTokens === after.totalTokens,
    error: fresh === null ? `child exit ${String(child.status)}: ${String(child.stderr ?? '').slice(-600)}` : null };

  state.logRows = Array.from({ length: live.seq }, (_, seq) => rowOf(seq));
  state.shift = shift;
  state.bounds.push({ cutSeq: pins.cutSeq, shift });
  const withheld = lines.filter((record) => record.kind === 'rebuild-withheld');
  // ---- the bytes of the cut, read off what the product wrote (plan §6)
  const bytes = measureCutBytes({ state, beforeSeq: before.seq, handoff: handoffAtRequest,
    withheld, lines, applied: applied.length === 1, afterMessages: surfaceOf(live).messages });
  // The round file's withheld set after the cut (plan §5, the last proof): it holds no id the
  // block applied. An applied verdict leaves the set when the block lands.
  const withheldHeld = product.pruneRoundStore.readWithheldUnitIds(
    product.storage.resolveSessionStorage(state.storageRoot, sessionId), undefined, sessionId);
  bytes.withheldHeld = withheldHeld.length;
  bytes.withheldHeldApplied = bytes.appliedIds.filter((unitId) => withheldHeld.includes(unitId));

  // The cut's own abandoned applies (ISSUE-821): the port's refusal rides the ledger's
  // `abandoned` row (`stale-revision`), while the journal only shows `prune-apply [unchanged]`.
  const abandoned = (await ledgerRowsOf(state, sessionId))
    .filter((row) => row.kind === 'abandoned' && row.reason === 'stale-revision'
      && row.sequence > ledgerSeqBefore);
  const standdowns = standdownsOf(lines, pass, abandoned);
  // ---- the proofs, one flag each: plan section 5's list, the journal order, the fresh child,
  // and that no product decision stood work down at this cut.
  const proofs = {
    block: blockDue
      ? applied.length === 1 && rebuilds.after === rebuilds.before + 1
        && rebuilds.closedAfter === rebuilds.closedBefore + 1
      // The shipped arm: no block line, no rebuild row, and nothing more removed after reading 2.
      : applied.length === 0 && rebuilds.after === 0 && rebuilds.before === 0
        && middle.surfaceTokens === after.surfaceTokens && middle.totalTokens === after.totalTokens,
    noRefusal: refusals.length === 0,
    // A skip line fails the cut unless it is only the seam's refused second ask (ISSUE-829).
    noSkip: reask.ok,
    noOpenRow: rebuilds.openAfter === 0,
    withheldSetClean: bytes.withheldHeldApplied.length === 0,
    middleAfterApply: journalOrder.middleAfterApply,
    middleBeforeRebuildApplied: !blockDue || journalOrder.middleBeforeRebuildApplied,
    freshChildEqual: freshChild.equal,
    noStanddown: standdowns.length === 0,
  };
  const ok = Object.values(proofs).every((flag) => flag === true);
  const result = { ok, proofs, session, cut, arm, judge: judgeName, pins,
    readings: { before, middle, after }, journalOrder,
    toolResults: { applied: toolApply.length, removals: toolApply[0]?.removals ?? 0,
      removedBytes: toolApply[0]?.removedBytes ?? 0 },
    // This cut's own share of the seam's record: one seam serves the whole chain.
    stub: stub === null ? null : { sends: stub.record.sends - stubBefore.sends,
      rows: stub.record.rows - stubBefore.rows, asks: stub.record.asks.length - stubBefore.asks },
    blockRows, blockRowTypes: countBy(blockRows, (row) => row.type), preStepRows, extraRows, rowsAdded,
    shift, removed: applied[0]?.removed ?? null, handed, handedAtRequest,
    // The nodes the batch named at the request: plan section 5's "asked again" reads these.
    verdictNodes: [...new Set((handoffAtRequest?.verdicts ?? []).map((verdict) => verdict.nodeSeq))]
      .filter((seq) => Number.isSafeInteger(seq)),
    rebuilds, freshChild,
    applied: applied.length, withheld: withheld
      .map((record) => ({ unitKind: record.unitKind, reason: record.reason })),
    skips, reask, refusals, standdowns, journalKinds: lines.map((record) => record.kind),
    // The pass at this cut: fired, or its stand-down's name with the rule's four values.
    pass, ruleMirror,
    // The hook watch's alarm (ISSUE-694): the boundary before this cut sent no request.
    hookAlarms: lines.filter((record) => record.kind === 'rebuild-hook-missing').length,
    bar, bytes, log: logPathOf(state, sessionId),
    // ISSUE-805 S2: the live path's own record (null offline): the cut's A and B (`sends`), what
    // its judge seam did (`live`), and the stop a refused send names. The chain stops after a
    // cut that carries one. `sendsSkipped` (ISSUE-827) is the judge stop that kept A and B from
    // going out; `sends` is null then.
    sends,
    sendsSkipped,
    live: cutSeam === null ? null : { sends: cutSeam.record.sends, reaskRefused: cutSeam.record.reaskRefused,
      refusal: judgeRefusal, failure: cutSeam.record.failure },
    liveStop, judgeReport: null };
  // The judge report is read off the cut's own journal slice and the batch its block read, so
  // it is made here, where both are at hand, by the wiring's reader.
  if (seam !== null) {
    result.judgeReport = seam.report({ cut: result, lines, handoff: handoffAtRequest });
  }
  state.cuts.push(result);
  return result;
}

/**
 * The bytes of one cut (plan §6, "bytes removed at this step" and "bytes added back"), read
 * off the product's own lines and rows. Removed by kind: the at-rest pass (its application
 * event's `removedBytes`), the tool-result apply (the `prune-apply` line's `removedBytes`),
 * and the block's two kinds (the bytes of the units the block applied, by kind, the way the
 * one-moment sim counts them: a verdict not withheld). Added back: the block's receipt text,
 * the marker on each copied call whose arguments the block removed, and the text of every
 * tool result the cut replaced. Text is counted as UTF-8 bytes, the sim's own measure.
 */
function measureCutBytes({ state, beforeSeq, handoff, withheld, lines, applied, afterMessages }) {
  const addedRows = state.logRows.slice(beforeSeq);
  const textBytes = (message) => utf8((message?.content ?? [])
    .map((block) => (block === null || typeof block !== 'object' ? '' : String(block.text ?? ''))).join(''));
  // Removed.
  const atRest = lines.find((record) => record.kind === 'at-rest') ?? null;
  const restApplication = atRest === null ? undefined : lines.find((record) => record.kind === 'telemetry'
    && record.event?.kind === 'application' && record.event.intentId === atRest.intentId);
  const toolApply = lines.find((record) => record.kind === 'prune-apply' && record.status === 'applied') ?? null;
  const withheldIds = new Set(withheld.map((line) => line.unitId));
  const appliedIds = new Set((applied ? handoff?.verdicts ?? [] : [])
    .filter((verdict) => !withheldIds.has(verdict.unitId)).map((verdict) => verdict.unitId));
  const unitBytesOf = (kind) => [...appliedIds]
    .map((unitId) => handoff?.removedUnits?.get(unitId))
    .filter((unit) => unit !== undefined && unit.kind === kind)
    .reduce((sum, unit) => sum + unit.bytes.length, 0);
  const removed = {
    atRest: restApplication?.event.removedBytes ?? 0,
    toolResults: toolApply?.removedBytes ?? 0,
    arguments: unitBytesOf('tool-call-arguments'), reasoning: unitBytesOf('assistant-reasoning'),
  };
  removed.twoKinds = removed.arguments + removed.reasoning;
  removed.total = removed.atRest + removed.toolResults + removed.twoKinds;
  // Added back.
  const receiptRow = addedRows.find((row) => row.type === 'user/message'
    && (row.data.message ?? row.data)?.source?.kind === 'cremator-receipt') ?? null;
  const markerOf = (unit) => {
    for (const message of afterMessages) {
      if (message.role !== 'assistant') continue;
      for (const block of message.content ?? []) {
        if (block.type === 'tool-call' && block.id === unit.callId) return utf8(String(block.arguments ?? ''));
      }
    }
    return null;
  };
  let markers = 0;
  let markersMissing = 0;
  for (const unitId of appliedIds) {
    const unit = handoff?.removedUnits?.get(unitId);
    if (unit === undefined || unit.kind !== 'tool-call-arguments') continue;
    const size = markerOf(unit);
    if (size === null) markersMissing++;
    else markers += size;
  }
  const toolReceiptRows = addedRows.filter((row) => row.type === 'tool/result'
    && row.surfaceOp !== null && typeof row.surfaceOp === 'object');
  const toolReceipts = toolReceiptRows.reduce((sum, row) => sum + textBytes(row.data.message), 0);
  const receipt = receiptRow === null ? 0 : textBytes(receiptRow.data.message ?? receiptRow.data);
  const added = { receipt, markers, toolReceipts, toolReceiptRows: toolReceiptRows.length, markersMissing };
  added.total = receipt + markers + toolReceipts;
  return { removed, added, appliedUnits: appliedIds.size, appliedIds: [...appliedIds] };
}

// ---------------------------------------------------------------- the chain loop (S1d-2)
const isReplaceRow = row => row.surfaceOp !== null && typeof row.surfaceOp === 'object';
const errorTextOf = (error) => (error instanceof Error ? error.message : String(error));

/** The vanilla rows after `fromSeq` and through `toSeq`, in the log's own seqs. */
function vanillaRowsOf(log, fromSeq, toSeq) {
  const lines = readFileSync(log, 'utf8').split(/\r?\n/u).filter((line) => line !== '');
  // Event seq k sits on line k+1 (vanilla-moments.mjs:100-102).
  return lines.slice(fromSeq + 2, toSeq + 2).map((line) => JSON.parse(line));
}

/**
 * Every tool call has its result, in order, on the surface the model is sent: a call joins a
 * queue as its assistant message comes, and a result must answer the call at the head.
 */
export function callResultOrderOf(session) {
  const pending = [];
  const counts = { calls: 0, results: 0, outOfOrder: 0 };
  for (const message of session.deriveMessages()) {
    if (message.role === 'assistant') {
      for (const block of message.content ?? []) {
        if (block.type === 'tool-call') { pending.push(block.id); counts.calls++; }
      }
    } else if (message.role === 'tool') {
      counts.results++;
      if (pending[0] === message.toolCallId) pending.shift(); else counts.outOfOrder++;
    }
  }
  return { ...counts, unanswered: pending.length,
    ok: counts.outOfOrder === 0 && pending.length === 0 };
}

/**
 * Splice the vanilla suffix after the cut `from` and up to the `step/start` of `nextCut` into
 * the open step: `planSplice` plans the rows off the log alone, then each row goes through the
 * host's `session.append`, so the host's live checks run on every one. The suffix ends on the
 * next cut's own `step/start`, so the next cut's removal lands inside its open step.
 *
 * What the plan is given. `shift` is read off the log: the session length minus the vanilla
 * rows through this cut — on the lane arm the block's rows, on the shipped arm zero plus the
 * rows its own tool-result replacements added. `earlier` is every cut before this one with
 * its own shift, so a seq of an earlier suffix maps by that cut's shift. The hiding rows are
 * every row this cut added that took a node off the surface: the block's price row and
 * receipt, and each tool result the cut replaced. A host trim that names one of those nodes
 * is dropped and counted.
 *
 * The stand-in usage (ISSUE-813). `baselineSurfaceTokens` is the baseline's surface at the
 * cut `from` (the vanilla log through that cut, no removal). The surface tokens the cuts so
 * far took off the chain are that minus the chain's surface at the same cut, read after its
 * request (reading 3: the surface the cut's own request was sent on). Every appended reply
 * row gets its vanilla billed prompt minus that number (`standInUsage`,
 * dev/sim/increment-splice.mjs). `splice.standIn` carries the three numbers, how many reply
 * rows took the stand-in, and the cut's own reply row's (`firstReply`: its vanilla billed
 * prompt and its stand-in — the reading the rule takes at the boundary below).
 *
 * One step boundary between the cuts (ISSUE-813, step 2). Right after the cut's own reply row
 * lands — the suffix's first reply row, the answer to the cut's request — one `agent/pre-step`
 * goes through the cut's own path (`stepBoundary`), named as the step after the cut: the
 * boundary a real session runs there. The product takes its post-pass baseline at it, so the
 * next cut is an evaluation and not the first reading after a pass. `splice.boundary` holds
 * its readings, the rule's line and whether it asked (it must not).
 *
 * Two checks follow the appends: no node a removal took off the surface is on it again, and
 * every call has its result in order. The state gains the log rows and the new shift. A
 * refusal names itself in `refused` (`splice-shape` before any append, `stand-in-usage` when
 * a stand-in would not be a count, `append-refused` with the row the host refused); the
 * caller stops the chain on it.
 */
async function spliceSuffix(state, from, nextCut, baselineSurfaceTokens) {
  const { ctx, session: live } = state.runtime;
  const next = CHAIN_CUTS[from.session].cuts.find((row) => row.cut === nextCut);
  const splice = { after: from.cut, before: nextCut, fromSeq: from.pins.cutSeq + 1, toSeq: next.cutSeq,
    ok: false, refused: null, checks: null, boundary: null };
  const refuseSplice = (gate, detail) => {
    splice.refused = { gate, line: GATE_LINES[gate], detail };
    return splice;
  };
  // The surface the plan reads must be the host's own, or its drop-and-keep calls are guesses.
  const planned = spliceSurfaceOf(state.logRows);
  const hostSurface = [...live.surface.nodes];
  if (planned.length !== hostSurface.length || planned.some((seq, index) => seq !== hostSurface[index])) {
    return refuseSplice('splice-shape', `the planned surface differs from the host's before the splice (${planned.length} against ${hostSurface.length} nodes)`);
  }
  const suffixRows = vanillaRowsOf(from.pins.log, from.pins.cutSeq, next.cutSeq);
  const hidingRows = state.logRows.slice(from.readings.before.seq)
    .filter((row) => row.type === 'compaction/prune' || isReplaceRow(row));
  // ISSUE-813: what the cuts so far took off the chain, in the host meter's own tokens.
  const chainSurfaceTokens = from.readings.after.surfaceTokens;
  const removedSurfaceTokens = baselineSurfaceTokens - chainSurfaceTokens;
  let plan;
  try {
    plan = planSplice({ logRows: state.logRows, blockRows: hidingRows,
      shift: state.shift, suffixRows, earlier: state.bounds.slice(0, -1), removedSurfaceTokens });
  } catch (error) {
    return refuseSplice('stand-in-usage', errorTextOf(error));
  }
  const { rows, report } = plan;
  splice.suffixRows = suffixRows.length;
  splice.hidingRows = hidingRows.length;
  splice.plan = report;
  // The cut's own reply row: the suffix's first reply row, as recorded and as it lands.
  const firstReply = rows.find((row) => row.type === 'assistant/message') ?? null;
  const firstVanillaReply = suffixRows.find((row) => row.type === 'assistant/message') ?? null;
  splice.standIn = { baselineSurfaceTokens, chainSurfaceTokens, removedSurfaceTokens,
    replyRows: report.usageStandIns,
    firstReply: firstReply === null ? null : { vanillaBilled: billedPromptOf(firstVanillaReply?.data?.usage),
      billed: billedPromptOf(firstReply.data?.usage) } };
  const trimsInSuffix = suffixRows.filter((row) => row.type === 'compaction/prune').length;
  splice.trimsInSuffix = trimsInSuffix;
  if (report.nativeCompactionRows > 0) {
    return refuseSplice('splice-shape', `the suffix after ${from.cut} holds ${report.nativeCompactionRows} native compaction row(s); the chain stops before them`);
  }
  if (report.replacesDropped > 0) {
    return refuseSplice('splice-shape', `${report.replacesDropped} replace row(s) of the suffix name a hidden node and are not host trims`);
  }
  if (report.trimsAppended + report.trimsDropped !== trimsInSuffix) {
    return refuseSplice('splice-shape', `trims appended ${report.trimsAppended} plus dropped ${report.trimsDropped} do not add to the suffix's ${trimsInSuffix}`);
  }

  // ---- the appends, one row at a time through the host
  let landed = 0;
  for (const row of rows) {
    try {
      live.append(row.type, row.data, { sourceEventSeqs: row.sourceEventSeqs, surfaceOp: row.surfaceOp });
      landed++;
    } catch (error) {
      splice.refused = { gate: 'append-refused', line: GATE_LINES['append-refused'], row: landed,
        type: row.type, detail: errorTextOf(error) };
      break;
    }
    // ISSUE-813, step 2: one step boundary right after the cut's own reply row lands.
    if (splice.boundary === null && row.type === 'assistant/message') {
      splice.boundary = await stepBoundary(state, from);
    }
  }
  splice.rowsAppended = landed;
  // A suffix with no reply row still gets its boundary, after its last row.
  if (splice.refused === null && splice.boundary === null) splice.boundary = await stepBoundary(state, from);
  await ctx.sessions?.flush?.(live);
  state.logRows = Array.from({ length: live.seq }, (_, seq) => live.eventAt(seq));
  state.shift = live.seq - (next.cutSeq + 1);

  // ---- the checks
  const nodes = [...live.surface.nodes];
  const hiddenAgain = [...state.hidden].filter((seq) => nodes.includes(seq));
  const callResults = callResultOrderOf(live);
  splice.checks = { hiddenTracked: state.hidden.size, hiddenAgain, callResults };
  splice.ok = splice.refused === null && splice.boundary !== null
    && hiddenAgain.length === 0 && callResults.ok;
  return splice;
}

/**
 * One step boundary between two cuts (ISSUE-813, step 2): the host's `agent/pre-step` through
 * the cut's own path (`dispatchPreStep`), named as the step after the cut — the boundary a
 * real session runs once the cut's reply has landed. There the product takes its post-pass
 * baseline: the first reading after a pass never fires (packages/core/src/prune/window-trigger.ts:198-203,
 * ADR-0050 as amended 2026-11-18), and the reading is the stand-in usage of the reply row
 * that just landed. Without this boundary the next cut WAS that first reading, so c2 and c3
 * could never be evaluated.
 *
 * Returns `{ after, turn, step, readings: { before, after }, bar, pass, standdown, ruleMirror,
 * asked, judgeSends, atRest, journalKinds }`. `asked` is true when a pass ran at this
 * boundary: it must not — that would be a second fire on the cut's own request — and when it
 * is, the caller reports it by name. `pass` is the rule's outcome there (`fired` or the
 * stand-down's name with its four values; `standdown` its record). `judgeSends` is the stub
 * judge's sends there (null under the stand-in, which asks nothing).
 *
 * One side effect, named. The boundary has no request after it (the cut's own request is the
 * one that was answered), and the product's hook watch (ISSUE-694) expects every step that
 * opened to send one: at the next cut, on the lane arm, it journals `rebuild-hook-missing`
 * once (`cut.hookAlarms`). That line is a diagnostic only; it removes nothing and changes
 * nothing. It is the test's shape, not a real step's.
 */
async function stepBoundary(state, from) {
  const { ctx, session: live, agent, stub } = state.runtime;
  const journalStart = state.journal.length;
  const sendsBefore = stub === null ? null : stub.record.sends;
  const before = mark(state, `boundary:${from.cut}`, { ...meterOf(ctx, live), surfaceBytes: surfaceOf(live).bytes });
  const payload = { agent, turn: from.pins.step.turn, step: from.pins.step.step + 1, signal: new AbortController().signal };
  const ruleBefore = state.latch.snapshot();
  await dispatchPreStep(state, payload);
  const after = mark(state, `boundary:${from.cut}:done`, { ...meterOf(ctx, live), surfaceBytes: surfaceOf(live).bytes });
  // What the boundary's own work took off the surface is hidden, the way a cut's rows are.
  for (let seq = before.seq + 1; seq <= after.seq; seq++) noteHiddenRow(state, live.eventAt(seq));
  const lines = state.journal.slice(journalStart);
  const bar = barOf(lines);
  const mirror = mirrorTakes(state, ruleBefore, bar);
  const pass = passOf(bar, ruleBefore, mirror);
  const atRest = lines.find((record) => record.kind === 'at-rest') ?? null;
  return { after: from.cut, turn: payload.turn, step: payload.step, readings: { before, after }, bar,
    // The pass at this boundary: fired, or its stand-down's name (`standdown` is its record).
    pass, standdown: pass?.standdown ?? null, ruleMirror: { agrees: mirror.agrees, after: state.latch.snapshot() },
    asked: bar?.crossed === true, judgeSends: sendsBefore === null ? null : stub.record.sends - sendsBefore,
    atRest: atRest === null ? null : atRest.status, journalKinds: lines.map((record) => record.kind) };
}

/**
 * The seqs a cut's own rows took off the surface, kept for the splice's first check. A prune
 * row names them (`shadowedSeqs`, the host's own list); a tool-result replacement takes one
 * node. A receipt's two seqs name only the edges of a POSITIONAL span, so it adds nothing
 * here: its prune row, right before it, named the members.
 */
function noteHiddenRow(state, row) {
  if (row === null || row === undefined) return;
  if (row.type === 'compaction/prune' && row.data !== null && typeof row.data === 'object') {
    for (const seq of Array.isArray(row.data.shadowedSeqs) ? row.data.shadowedSeqs : []) state.hidden.add(seq);
  } else if (isReplaceRow(row) && row.surfaceOp.startSeq === row.surfaceOp.endSeq) {
    state.hidden.add(row.surfaceOp.startSeq);
  }
}
function noteHidden(state, cut) {
  for (const row of state.logRows.slice(cut.readings.before.seq)) noteHiddenRow(state, row);
}

/**
 * Arm the lane arm's next cut with the stand-in's verdicts on the chain's own surface: every
 * two-kind unit at or over the bar that is on the surface now. A node an earlier block hid is
 * not on the surface, so it yields nothing. `verdict-none` (no such unit) hands nothing, and
 * the cut then reports `no handoff`; any other refusal of the rule is thrown.
 */
function armTheHandoff(state, sessionId) {
  const { session: live, product } = state.runtime;
  let handoff;
  try {
    handoff = standInHandoffOfSurface({ sessionId, seq: live.seq, eventAt: (seq) => live.eventAt(seq),
      surfaceNodes: live.surface.nodes, plugin: product.plugin, core: product.core, dsh: product.dsh });
  } catch (error) {
    if (error?.reason === 'verdict-none') return { handed: 0, refused: 'verdict-none' };
    throw error;
  }
  state.handoffs.set(sessionId, handoff);
  return { handed: handoff.verdicts.length, refused: null };
}

/**
 * The baseline rows a chain reads its stand-in usage against (ISSUE-813): the caller's, or
 * `readBaseline(session)`. That boots the host store on a home of its own per cut, so on an
 * OPEN chain state (a runtime already booted in this process) the rows must be passed in:
 * anything else refuses `argument` by name before any work.
 */
async function baselineRowsOf(chain, session, baseline) {
  if (baseline !== null) {
    for (const { cut } of CHAIN_CUTS[session].cuts) {
      const row = baseline.find((entry) => entry.cut === cut);
      if (row === undefined || !Number.isSafeInteger(row.surfaceTokens)) {
        refuse('argument', `the baseline rows need ${session} ${cut}'s surfaceTokens; pass readBaseline(${session})'s rows`);
      }
    }
    return baseline;
  }
  if (chain.runtime !== null) {
    refuse('argument', `an open chain state cannot run readBaseline(${session}) beside its own store: pass the rows as baseline`);
  }
  return readBaseline(session, { dshRoot: chain.dshRoot });
}

/**
 * Run one chain: c1, c2 and c3 in that order on ONE chain state. With no `state` the chain
 * makes its own and closes it; with one, the caller's state stays open and the caller closes it.
 *
 * Per cut: `cutOnRuntime` (the three readings, the proofs, the fresh child). Between cuts:
 * `spliceSuffix`, then on the lane arm `armTheHandoff`. A product gate at c2 or c3 is a
 * result, not a stop: the cut returns `ok: false` with the gate's name and line in
 * `refusals`, and the loop goes on. A standdown (`standdowns`) is a result the same way.
 * Only the splice stops the chain (`stopped`).
 *
 * `baseline` (optional) is `readBaseline(session)`'s rows: the stand-in usage of a spliced
 * reply row is the vanilla billed prompt minus the surface tokens the cuts removed, read
 * against the baseline's surface at the last cut (ISSUE-813). Not passed, the chain reads
 * the baseline itself before it opens its runtime.
 *
 * `bar` (optional) is the pass rule's bar the chain runs under (`pruneThresholdTokens`):
 * `CHAIN_BAR` (1) by default, `EXAMPLE_BAR` (60,000, `examples/dsh-mount/patch.yml`) for the
 * example's depth (ISSUE-813, step 4). It names the bar of the chain's own state; a state
 * passed in keeps the bar it was made with, and a `bar` that disagrees with it refuses
 * `argument`.
 *
 * `seam` (optional, ISSUE-805 S2) is the live path's wiring, with `judge: 'live'`: the model
 * seam the mount holds, and per cut `enter`, `sends` and `report` (the header of this file).
 * Under it nothing is handed from the stand-in and the lane arm is never armed by the rule
 * of the stand-in: the product's own pass writes the hand-off at every cut. A judge send the
 * seam refused stops the chain after that cut (`stopped` names the cut and the send).
 *
 * Returns `{ ok, session, arm, judge, bar, cuts, splices, armed, standdowns, stopped, baseline,
 * boundaries, boundaryAsks }`. `ok` is: three cuts and two splices, every one of them `ok`.
 * `standdowns` lists every cut's, each with its cut's name. `boundaries` holds the one step
 * boundary each splice ran after the cut's own reply row (ISSUE-813, step 2), and
 * `boundaryAsks` names those that asked — a pass at such a boundary, which must not happen.
 */
export async function runChain({ session, arm = 'lane', judge = null, state = null, baseline = null, bar = null,
  seam = null }) {
  const named = nameArmAndJudge(arm, judge, seam);
  if (!CHAIN_SESSIONS.includes(session)) {
    refuse('argument', `session must be one of ${CHAIN_SESSIONS.join(', ')}; got ${String(session)}`);
  }
  const own = state === null;
  if (bar !== null && !(Number.isSafeInteger(bar) && bar >= 1)) {
    refuse('argument', `bar must be a positive safe integer; got ${String(bar)}`);
  }
  if (!own && bar !== null && bar !== state.bar) {
    refuse('argument', `the chain state was made with bar ${String(state.bar)}; runChain was given ${String(bar)}`);
  }
  const chain = own ? createChainState({ bar: bar ?? CHAIN_BAR }) : state;
  const result = { ok: false, session, arm: named.arm, judge: named.judgeName, bar: chain.bar, cuts: [], splices: [],
    armed: [], standdowns: [], stopped: null, baseline: null, boundaries: [], boundaryAsks: [] };
  try {
    // Inside the try: a refusal here must still delete an own state's temporary home.
    const baselineRows = await baselineRowsOf(chain, session, baseline);
    result.baseline = baselineRows;
    for (const [index, cut] of ['c1', 'c2', 'c3'].entries()) {
      const previous = result.cuts.at(-1) ?? null;
      if (previous !== null) {
        const base = baselineRows.find((row) => row.cut === previous.cut);
        const splice = await spliceSuffix(chain, previous, cut, base.surfaceTokens);
        result.splices.push(splice);
        result.boundaries.push(splice.boundary);
        // ISSUE-813, step 2: a boundary that asked is a result, named with its reading.
        if (splice.boundary?.asked) {
          result.boundaryAsks.push({ after: splice.after, turn: splice.boundary.turn, step: splice.boundary.step,
            gate: 'boundary-asked', line: GATE_LINES['boundary-asked'], bar: splice.boundary.bar });
        }
        if (!splice.ok) {
          result.stopped = splice.refused ?? { gate: 'splice-check', line: GATE_LINES['splice-check'],
            cut, detail: JSON.stringify(splice.checks) };
          break;
        }
        // ISSUE-805 S2: under judge live the pass writes the hand-off itself; the stand-in's
        // rule arms nothing.
        if (named.arm === 'lane' && named.seam === null) {
          result.armed.push({ cut, ...armTheHandoff(chain, previous.pins.sessionId) });
        }
      }
      const cutResult = await cutOnRuntime({ session, cut, state: chain, ...named });
      // Plan section 5: a verdict at this cut whose node is a row an earlier block copied.
      const copied = result.cuts.filter((earlier) => earlier.blockRows.length > 0)
        .map((earlier) => [earlier.blockRows[0].seq, earlier.blockRows.at(-1).seq]);
      cutResult.askedAgainFromCopies = cutResult.verdictNodes
        .filter((seq) => copied.some(([first, last]) => seq >= first && seq <= last)).length;
      noteHidden(chain, cutResult);
      result.cuts.push(cutResult);
      // ISSUE-805 S2: a live send the wiring refused went out to nothing. The chain stops
      // here, and `stopped` names the gate, the cut and the send.
      if (cutResult.liveStop !== null) {
        result.stopped = cutResult.liveStop;
        break;
      }
    }
    result.ok = result.stopped === null && result.cuts.length === 3 && result.splices.length === 2
      && result.boundaryAsks.length === 0
      && result.cuts.every((cut) => cut.ok) && result.splices.every((splice) => splice.ok);
    result.standdowns = result.cuts.flatMap((cut) => cut.standdowns.map((standdown) => ({ cut: cut.cut, ...standdown })));
    return result;
  } finally {
    if (own) await closeChainState(chain);
  }
}

/** The baseline's meter of one untouched copy of a vanilla log through a cut. */
async function measureUntouched(pins) {
  const home = freshHome();
  const outer = process.env.DSH_HOME;
  let ctx = null;
  let handle = null;
  try {
    process.env.DSH_HOME = home;
    ({ ctx } = await bootStore());
    const lines = readFileSync(pins.log, 'utf8').split(/\r?\n/u).filter((line) => line !== '');
    copyLogInto(home, pins.sessionId, JSON.parse(lines[0]), lines.slice(1, pins.cutSeq + 2));
    handle = await ctx.sessionPersistence.open(pins.sessionId, 'read');
    const slice = await handle.read(0);
    const session = ctx.sessions.prepare(pins.sessionId, {
      seed: [...slice.events], meta: structuredClone(handle.header),
      inheritedEventCount: handle.inheritedEventCount, eventState: slice.eventState,
    });
    // The load itself can append closers after the vanilla rows (the host's `session/end-seed`
    // on prepare): they are counted, so the meter's `seq` is not mistaken for the cut.
    return { ...meterOf(ctx, session), closers: session.seq - (pins.cutSeq + 1),
      surfaceBytes: surfaceOf(session).bytes,
      surfaceNodes: session.surface.nodes.length, callResults: callResultOrderOf(session) };
  } finally {
    try { await handle?.close(); } catch { /* the home goes below */ }
    try { await ctx?.stop?.(); } catch { /* same */ }
    if (outer === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = outer;
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

/**
 * The baseline of one session (plan §6): the vanilla log with no removal. Each cut's meter is
 * read on an untouched copy of the log through that cut — the file's own rows, no product, a
 * fresh temporary home per cut, deleted after. Not to run while a chain state is open in this
 * process: every copy boots the host store on its own home. Returns one row per cut, in the
 * table's order: `{ session, cut, vanillaRows, billedPrompt, seq, surfaceTokens, totalTokens,
 * surfaceBytes, surfaceNodes, closers, callResults }`. `vanillaRows` is the count of the
 * vanilla rows the copy holds (the cut seq plus one).
 */
export async function readBaseline(session, { dshRoot = null } = {}) {
  if (!CHAIN_SESSIONS.includes(session)) {
    refuse('argument', `session must be one of ${CHAIN_SESSIONS.join(', ')}; got ${String(session)}`);
  }
  initChainSim({ dshRoot });
  const rows = [];
  for (const { cut } of CHAIN_CUTS[session].cuts) {
    const pins = pinChainCut(session, cut);
    rows.push({ session, cut, vanillaRows: pins.cutSeq + 1, billedPrompt: pins.billedPrompt,
      ...(await measureUntouched(pins)) });
  }
  return rows;
}

/** The fresh child: open the stored log of a chain home and read its meter. */
async function measureChild([home, sessionId, dshRoot]) {
  if (typeof home !== 'string' || !home.split(/[\\/]/u).at(-1).startsWith(CHAIN_HOME_PREFIX)) {
    throw new Error(`the measure child refuses DSH_HOME ${String(home)}`);
  }
  process.env.DSH_HOME = home;
  initChainSim({ dshRoot });
  const { ctx } = await bootStore();
  let reading;
  try {
    const reader = await ctx.sessionPersistence.open(sessionId, 'read');
    const slice = await reader.read(0);
    const session = ctx.sessions.prepare(sessionId, {
      seed: [...slice.events], meta: structuredClone(reader.header),
      inheritedEventCount: reader.inheritedEventCount, eventState: slice.eventState,
    });
    reading = { ...meterOf(ctx, session), surfaceBytes: surfaceOf(session).bytes };
    await reader.close();
  } finally {
    await ctx.stop?.();
  }
  process.stdout.write(`${CHILD_LINE}${JSON.stringify(reading)}\n`);
}

if (process.argv[1] !== undefined && process.argv[2] === '--measure'
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  measureChild(process.argv.slice(3)).catch((error) => {
    process.stderr.write(`measure child failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  });
}
