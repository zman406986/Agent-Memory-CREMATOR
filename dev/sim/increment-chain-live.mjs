// increment-chain-live.mjs — ISSUE-805 S2 (steps S2a and S2b of
// docs/plans/2026-11-29-dsh-stored-rebuild/increment-chain.md §7): the chain's LIVE PATH.
//
//   node --experimental-strip-types --no-warnings --import ./scripts/ts-resolve-hooks.mjs \
//     dev/sim/increment-chain-live.mjs --session v1|v2|v3|all --arm lane|shipped|both --bar <tokens> \
//     [--judge live --kill-ms <n> --token-grant <n> --evidence <dir> [--base-url <url>]]
//     [--cuts c1 | c1,c2 | c1,c2,c3] [--stop-on-failure | --continue-on-failure] [--check-only]
//
// The chain itself is dev/sim/increment-chain-run.mjs (`runChain`): one temporary home, one
// product storage folder, three cuts, two splices. This file is the wiring `runChain` takes
// under `judge: 'live'` (the header of that file names its four parts):
//   1. THE JUDGE, one seam per cut. `createLiveJudgeSeam` (dev/sim/stored-rebuild-judge.mjs),
//      the seam the one-moment sim uses: the product's own pass asks `ctx.llm`, the ask body is
//      built by the same builder as A and B, and ONE send goes out through `askJudgeLive`
//      (dev/sim/live-judge-seam.mjs): its guards and its grant check run before the key is read
//      and before a byte leaves. A re-ask, or an ask at a boundary, meets a seam that already
//      sent and is refused with no socket. The raw reply is saved redacted per cut, named
//      `<session>-<arm>-<cut>-judge-reply.txt`.
//   2. THE SENDS, per cut. A is the surface of reading 1 and B the surface of reading 3, built
//      the way the one-moment sim builds them (dev/sim/stored-rebuild-send.mjs:1090-1095: the
//      surface's messages, the final message, the header's tools, the sim's conversion, the
//      installed builder). Live, each goes out through the exported `sendOnce` to the base URL
//      the caller passes. Before each send its estimate is set against the grant's remainder; a
//      send that does not fit is refused `grant-exhausted` and the chain stops there, by name.
//      A is sent at every cut. B is sent only when it differs from A (a cut that removed
//      nothing: B is A, and the table says so).
//   3. THE REPORT. `judgeReportOf` reads the product's own lines of the cut: rows asked,
//      forget and keep by kind, rows refused, the redacted flag, the reply's shape (the word the
//      product's own reader writes on its answered ask line, src/judge-tables.ts:528), the
//      provider's prompt, cached, uncached and completion tokens and the http status. They land
//      in the chain table beside the three meter readings, with the same fields of A and B.
//
// ISSUE-829 (2026-11-30): a refused second ask is reported, not hidden. The script's seam
// allows one ask a cut, and a row the first reply left out makes the product ask a second time
// (its own rule). The cut record, the table and the stop block carry `reaskRefused` (the asks
// the script refused) and `undecidedRows` (rows handed minus rows with a verdict), and the
// segment analysis says it in words: "the product asked a second time for N row(s); the script
// refused it; those rows stay in the history". A cut whose only skip line is that refused ask
// is ok (dev/sim/increment-chain-run.mjs, `reaskSkipsOf`).
//
// ISSUE-827 (2026-11-30): a cut whose judge failed sends no A and no B. The judge's own stops
// (`judgeStopOf`: the send refused, failed, its reply unreadable or deciding nothing) are read
// BEFORE the cut's sends (`judgeStop`, which the driver calls first), so about 0.5M prompt
// tokens a cut are not spent on a cut the run is about to stop on. The cut's record says
// which stop skipped them (`sendsSkipped`); the stop itself is the segment check's, as before.
// A cut whose judge decided at least one row sends A and B as it always did.
//
// ISSUE-830 (2026-11-30): a reply that was read but gave NO row a verdict stops the run, on
// both arms, by name: `judge-reply-no-verdict` (`judgeStopOf`, which the segment check reads
// first). Zero is the only line: one row with a verdict is a decided cut, however many rows
// are left. The chain line on stdout carries each cut's undecided count and the count it
// asked, so the operator reads them without opening the table.
//
// THE DRY DEFAULT (no `--judge live`) is the rehearsal of that run and opens no socket. Its
// judge is the live judge's dry twin: the product's pass asks the twin once per cut, the twin
// builds the same ask body (so its estimate is the live grant check's own number,
// `billedEstimateOf`) and answers forgetall to every row from memory, the stub judge's rule. A
// and B are built with a stub key and a fetch stub that never opens a socket (the builder's
// dry capture). Nothing is sent and nothing is billed. It prints THE COST BLOCK: the judge, A
// and B sends, the estimated prompt tokens of each, the sum per arm, and the grant and the
// timer the live run needs (the larger of the sum times 1.5 and the plan's figures; the
// arithmetic is printed beside its result).
//
// THE LIVE MODE (`--judge live`) copies the one-moment sim's order (stored-rebuild-send.mjs,
// mainLive): (1) the kill timer, `--kill-ms`, required, armed once for the whole run before any
// input is read; (2) the token grant, `--token-grant`, required, written into the evidence
// folder before the first send; (3) the key, read in-process from the credentials file
// (`DSH_CREDENTIALS_FILE` lets a test point at a temporary one) and never printed. `--base-url`
// is the loopback mock's seam; with the default credentials path it is refused before the key
// file is opened. Every recorded string passes the one redaction step before it reaches the
// evidence, stdout or stderr. DSH_HOME is the fresh temporary home the chain makes, removed at
// the end; each chain's summary says so (`temporaryHomeRemoved`).
//
// Evidence, per chain: `<session>-<arm>-chain.json` (the summary), `<session>-<arm>-<cut>-send.json`
// (one per cut), the judge replies, `grant.json`, and `chain-table.json` / `chain-table.md`.
// Disposable, never committed.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { timerDelayRefusal } from '../shared/timer-ms.mjs';
import {
  armKillTimer, CALL_TIMEOUT_MS, credentialsPath, errorText, FINAL_TEXT, initChainSim, loadDsh, namedOf,
  readKey, redact, Refusal, refuse, ROUTE, sendOnce, utf8, wireBuilder, writeGrant,
} from './stored-rebuild-send.mjs';
import { createLiveJudgeSeam, judgeReportOf } from './stored-rebuild-judge.mjs';
import { billedEstimateOf } from './live-judge-seam.mjs';
import {
  CHAIN_BAR, closeChainState, createChainState, readBaseline, runChain,
} from './increment-chain-run.mjs';
import { CHAIN_SESSIONS } from './increment-chain.mjs';
import { defaultEvidenceDir } from './increment-chain-table.mjs';

/** The env var that points a test at a temporary credentials file (stored-rebuild-send.mjs). */
const CREDENTIALS_ENV = 'DSH_CREDENTIALS_FILE';
/** The arms `--arm` names; `both` runs them in the table's order. */
export const LIVE_ARMS = Object.freeze(['shipped', 'lane']);
/** What the dry twin says on every row it forgets. */
export const DRY_ANSWER = 'dry twin of the live judge: forget every row; row';
/**
 * The plan's figures for the paid run (increment-chain.md §7, S3): the grant and the kill
 * timer named there. The dry cost block never names less.
 */
export const PLAN_FIGURES = Object.freeze({ grant: 7_000_000, killMs: 6_300_000,
  source: 'docs/plans/2026-11-29-dsh-stored-rebuild/increment-chain.md section 7, S3' });
/** The dry estimate is the sum times this: completion tokens and a provider that counts high. */
export const COST_FACTOR = 1.5;
/** One send's ceiling (`CALL_TIMEOUT_MS`) and the one-moment sim's reload child's, for the timer. */
export const RELOAD_CHILD_CEILING_MS = 240_000;
/** The chain's cuts, in run order (dev/sim/increment-chain-run.mjs, `runChain`). */
export const CHAIN_ORDER = Object.freeze(['c1', 'c2', 'c3']);
/**
 * The gate `--cuts` stops a shorter chain on (S2c): the last named cut ended, so the sends
 * of the wiring answer this stop and the chain ends there, before the next splice. Nothing
 * is refused: the summary reads it as a chain that ran whole.
 */
export const CUTS_COMPLETE = 'cuts-complete';
/** The gate the driver's stop carries when the run halted after the cut before it (S2c). */
export const SEGMENT_STOP = 'segment-stop';
/**
 * The grant's used number is a floor (S2c): a send that timed out, or errored, after the
 * provider read it is not debited (`sendsOf` bills a send only when it came back without an
 * error). Printed beside the number wherever it is shown.
 */
export const GRANT_FLOOR_NOTE = 'grant used is a floor: a send that timed out after the provider read it is not debited';
/**
 * THE JUDGE'S STOPS of the segment check (ISSUE-827): the part of `segmentStopOf` that reads
 * the cut's judge alone, so the driver can read it BEFORE the cut's A and B are sent
 * (`judgeStopOf` is what the wiring's `judgeStop` answers). The first condition that holds
 * names the reason; null when the judge gives no stop. Every reason here is a judge failure:
 *   judge-send-refused      the judge send was refused (the grant, a guard); nothing went out
 *   judge-reply-unreadable  the judge's reply was read as unreadable, or read 0 rows while rows were handed
 *   judge-failed            the judge's send failed, or the ask failed
 *   judge-reply-no-verdict  the reply was read and rows were handed, but it gave no row a verdict (ISSUE-830)
 */
export function judgeStopOf(cut) {
  const judge = cut.judgeReport ?? {};
  const asked = (judge.asks ?? 0) > 0;
  const stop = (reason, detail) => ({ reason, detail });
  const liveStop = cut.liveStop ?? null;
  if (liveStop !== null && liveStop.gate !== CUTS_COMPLETE && liveStop.send === 'judge') {
    return stop('judge-send-refused', `${liveStop.send}: ${liveStop.gate}: ${liveStop.detail ?? ''}`);
  }
  // A reply that gave no verdict fails the cut by itself (the block gates that follow are its
  // consequence, and are not the reason named).
  if (asked && judge.state !== 'live') {
    const noRows = judge.state === 'unreadable' || (judge.rows?.all ?? 0) === 0;
    return stop(noRows ? 'judge-reply-unreadable' : 'judge-failed', String(judge.error ?? judge.state));
  }
  // ISSUE-830: a reply that was read but gave no row a verdict. Every row handed is undecided
  // (`undecidedRowsOf`); zero rows with a verdict is the line, on both arms.
  const undecided = undecidedRowsOf(judge);
  if (asked && (judge.rows?.all ?? 0) > 0 && undecided === judge.rows.all) {
    return stop('judge-reply-no-verdict', `${judge.rows.all} rows were handed and the reply gave no row a verdict`);
  }
  return null;
}

/**
 * The segment check (S2c, `--stop-on-failure`): read off ONE cut that just ended. The first
 * condition that holds names the reason; null when the cut is clean. Live only: the run
 * looks at it after a cut and, before any paid send of the next cut, stops. The judge's own
 * stops come first (`judgeStopOf`, which the wiring also reads before the cut's sends, so a
 * cut with one of them sends no A and B: ISSUE-827).
 *   send-refused-by-grant   A or B was refused by the grant; nothing went out
 *   send-http-status        A or B answered an HTTP status other than 200, or an error
 *   refusal-recorded        a refusal name was recorded for the cut (the product's block gates)
 *   lane-removed-nothing    the lane arm removed nothing although rows were handed
 *   cut-not-ok              the cut's result is not ok (a proof failed)
 */
export function segmentStopOf(cut, { mode = 'live', arm = 'lane' } = {}) {
  const judgeStop = judgeStopOf(cut);
  if (judgeStop !== null) return judgeStop;
  const stop = (reason, detail) => ({ reason, detail });
  // The judge's own refusal of a send is named above; what is left is A or B refused by the grant.
  if (cut.liveStop !== null && cut.liveStop !== undefined && cut.liveStop.gate !== CUTS_COMPLETE) {
    return stop('send-refused-by-grant',
      `${cut.liveStop.send}: ${cut.liveStop.gate}: ${cut.liveStop.detail ?? ''}`);
  }
  if (mode === 'live') {
    for (const side of ['A', 'B']) {
      const record = cut.sends?.[side] ?? null;
      if (record === null) continue;
      if (record.error !== null || record.httpStatus !== 200) {
        return stop('send-http-status', `${side}: http ${String(record.httpStatus)}${record.error === null ? '' : `: ${record.error}`}`);
      }
    }
  }
  if (Array.isArray(cut.refusals) && cut.refusals.length > 0) {
    return stop('refusal-recorded', cut.refusals.map((refusal) => refusal.gate).join(', '));
  }
  if (arm === 'lane' && (cut.handedAtRequest ?? 0) > 0 && cut.applied === 0) {
    return stop('lane-removed-nothing', `${cut.handedAtRequest} rows were handed and the block removed nothing`);
  }
  if (cut.ok !== true) {
    return stop('cut-not-ok', Object.entries(cut.proofs ?? {}).filter(([, flag]) => flag !== true).map(([name]) => name).join(', '));
  }
  return null;
}

const textOf = (error) => (error instanceof Error ? error.message : String(error));
/** Every string of a written record passes the one redaction step; structure is kept. */
const redactDeep = (value) => {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, redactDeep(inner)]));
  }
  return value;
};

// ---------------------------------------------------------------- the wiring
/**
 * The live judge's dry twin (the default run): the seam's shape, answered from memory.
 * `stream` builds the ask body with the same `capture` the live seam uses and keeps its
 * estimate, then answers the ask: every row the ask's table names (`<n>. [`, the stub judge's
 * own reading of it) gets `forgetall`, one JSON object a line, the plan's S2a shape. The
 * one-ask rule is the live seam's: a second call is refused, no socket.
 * `record` is a live seam's record after a send, shaped so `judgeReportOf` reads both alike:
 * `sends` 0 (nothing went out), `asks` 1, a reply with the estimate and no usage.
 *
 * The record is complete before the first chunk is yielded: the product's ask loop leaves the
 * stream on its `finish` chunk (src/llm-ask.ts:328-331), which closes the generator, so
 * nothing after a yield is guaranteed to run. One usage chunk of zeros precedes the finish,
 * as the live seam yields the provider's usage: nothing was billed, and the chunk is what
 * makes the product write its answered ask line (src/judge-tables.ts:526-528), the line the
 * report and the reply's shape are read off.
 */
function createDryJudgeSeam({ capture }) {
  const record = { sends: 0, asks: 0, reaskRefused: 0, body: null, reply: null, refusal: null, failure: null };
  return { record, llm: {
    stream(request) {
      return (async function* dryAsk() {
        if (record.asks > 0) {
          record.reaskRefused += 1;
          throw new Error('the sim sends one judge ask; the re-ask is refused');
        }
        record.asks += 1;
        let body;
        try {
          body = await capture(request.messages, request.tools ?? [], { degraded: [] });
        } catch (error) {
          record.failure = `the ask body could not be built: ${textOf(error)}`;
          throw error;
        }
        record.body = { bytes: Buffer.byteLength(JSON.stringify(body), 'utf8'),
          messages: body.messages?.length ?? null, tools: body.tools?.length ?? null };
        const estimate = billedEstimateOf(body);
        const content = request.messages[request.messages.length - 1]?.content;
        const ask = Array.isArray(content)
          ? content.map((block) => (block?.type === 'text' ? String(block.text) : '')).join('') : '';
        const indices = [...ask.matchAll(/^(\d+)\. \[/gmu)].map((match) => Number(match[1]));
        record.reply = { ok: true, usage: null, redacted: null, file: null, estimate, billedTokens: 0 };
        const answer = `${indices.map((index) => JSON.stringify({ [index]: { forgetall: true,
          forgotten: `${DRY_ANSWER} ${index}` } })).join('\n')}\n`;
        yield { type: 'text-delta', index: 0, text: answer };
        yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } };
        yield { type: 'finish', reason: 'stop' };
      })();
    },
  } };
}

/**
 * The wiring of ONE chain: what `runChain({ judge: 'live', seam })` calls. `mode` is `'live'`
 * or `'dry'`. Live needs the send's inputs: `grant` (`{ granted, used, remaining }`),
 * `killMs` (the value the caller armed the process timer with), `credentialsFile`,
 * `evidenceDir` (an existing folder), `baseURL` (the one URL a send may go to) and `key`
 * (in-process only). `capture` is the one-moment sim's builder (`wireBuilder`), dry or live.
 *
 * `llm` is the ONE seam object the mount holds (the product reads `ctx.llm` once, at apply);
 * it forwards each ask to the cut's own seam. `cuts` keeps each cut's entry: its seam and the
 * grant's remainder when the cut was entered.
 */
export function createChainWiring({ mode, session, arm, capture, grant = null, killMs = null,
  credentialsFile = null, evidenceDir = null, baseURL = null, key = null, estimateToolsTokens = null,
  cuts = CHAIN_ORDER, stopOnFailure = false }) {
  if (mode !== 'live' && mode !== 'dry') refuse('argument', `mode must be live or dry; got ${String(mode)}`);
  const lastCut = cuts.at(-1);
  const shorter = cuts.length < CHAIN_ORDER.length;
  // The segment check's verdict on the last cut that ended (`{ cut, reason, detail }`), or null.
  let halt = null;
  const cutEntries = new Map();
  let active = null;
  const liveSeam = (cut) => createLiveJudgeSeam({ capture, route: { ...ROUTE, baseURL }, grant, killMs,
    credentialsFile, evidenceDir, moment: `${session}-${arm}-${cut}`, allowedBaseUrl: baseURL,
    writeGrant: () => writeGrant(grant, null) });
  const wiring = {
    mode, session, arm, cuts: cutEntries, lastCut, shorter, grant, baseURL, key, capture, estimateToolsTokens,
    llm: {
      stream(request) {
        if (active === null) {
          throw new Error(`the ${mode} wiring of ${session} ${arm} was asked before its first cut was entered`);
        }
        return active.llm.stream(request);
      },
    },
    /** Called before a cut's `agent/pre-step`: the cut's own seam becomes the active one. */
    enter(cut) {
      // The cut before this one failed the segment check: no seam that can send stands here.
      // The driver reads the refusal off the seam's record and stops the chain after this
      // cut; the seam's ask is refused, so no socket opens.
      const seam = halt === null ? (mode === 'live' ? liveSeam(cut) : createDryJudgeSeam({ capture }))
        : { record: { sends: 0, asks: 0, reaskRefused: 0, body: null, reply: null, failure: null,
          refusal: { reason: SEGMENT_STOP, detail: `the run stopped after the cut before: ${halt.reason}: ${halt.detail}` } },
        llm: { stream() { throw new Error(`the run stopped before this cut: ${halt.reason}`); } } };
      const entry = { seam, grantBefore: grant === null ? null : grant.remaining, wire: null, halt: null };
      cutEntries.set(cut, entry);
      active = seam;
      return seam;
    },
    /**
     * The judge's own stop of the cut that just ended, read BEFORE the cut's sends (ISSUE-827):
     * the driver calls it first and calls `sends` only when it answers null. `{ reason, detail }`
     * is the judge part of `segmentStopOf`, on the journal slice and the seam record the report
     * reads after the cut. Always null dry: nothing is sent there, and the cost block needs A
     * and B built.
     */
    judgeStop: ({ cut, lines, handoff }) => (mode === 'live'
      ? judgeStopOf({ cut, judgeReport: reportOf(wiring, { cut: { cut, sends: null, bytes: { removed: { twoKinds: null } },
        pass: null }, lines, handoff }) })
      : null),
    sends: (ctx) => sendsOf(wiring, ctx),
    report: (ctx) => {
      const section = reportOf(wiring, ctx);
      // The segment check, on the cut that just ended (live, with `--stop-on-failure`). The
      // driver hangs the section on the cut after this call returns, so it is passed in here.
      const verdict = stopOnFailure && mode === 'live'
        ? segmentStopOf({ ...ctx.cut, judgeReport: section }, { mode, arm }) : null;
      cutEntries.get(ctx.cut.cut).halt = verdict;
      // The first cut that fails is the one named; a later cut's own refusal is its consequence.
      if (verdict !== null && halt === null) halt = { cut: ctx.cut.cut, ...verdict };
      return section;
    },
  };
  wiring.halt = () => halt;
  return wiring;
}

/**
 * The sends of one cut. A is `[...before.messages, finalMessage]` with the header's tools, B
 * the same on the after surface (the one-moment sim's build, stored-rebuild-send.mjs:1090-1095).
 * The estimate of each is the probe's grant measure without max_tokens
 * (stored-rebuild-send.mjs:1165-1168): `max(measure().surfaceTokens, measure().totalTokens)`
 * of that reading, plus the tools' tokens.
 *
 * Dry: the bodies are built and measured, nothing is sent. Live, in order A then B: the grant
 * check, `sendOnce`, the billed prompt and completion taken off the grant, the grant file
 * rewritten. B goes out only when its body differs from A's. A failed A ends the sends of the
 * cut, as in the one-moment sim. A `stop` is a send the grant refused: nothing went out, and
 * the chain stops after this cut.
 */
async function sendsOf(wiring, { cut, before, after, header }) {
  const entry = wiring.cuts.get(cut);
  const tools = header?.tools ?? [];
  const finalMessage = { role: 'user', content: [{ type: 'text', text: FINAL_TEXT }] };
  const noteA = { degraded: [] };
  const noteB = { degraded: [] };
  const wireA = await wiring.capture([...before.messages, finalMessage], tools, noteA);
  const wireB = await wiring.capture([...after.messages, finalMessage], tools, noteB);
  const toolsTokens = wiring.estimateToolsTokens === null ? 0 : wiring.estimateToolsTokens(header);
  const estimateOf = (reading) => Math.max(reading.surfaceTokens, reading.totalTokens) + toolsTokens;
  const sends = {
    A: null, B: null, stop: null, note: null,
    bytes: { A: utf8(JSON.stringify(wireA)), B: utf8(JSON.stringify(wireB)) },
    estimatedPromptTokens: { A: estimateOf(before), B: estimateOf(after) },
    toolsTokens, degraded: { A: noteA.degraded.length, B: noteB.degraded.length },
    // A cut that removed nothing leaves B equal to A: B is not sent, and the table says so.
    bIsA: JSON.stringify(wireA) === JSON.stringify(wireB),
  };
  if (wiring.shorter && cut === wiring.lastCut) {
    sends.stop = { gate: CUTS_COMPLETE, send: null, cut,
      line: 'dev/sim/increment-chain-live.mjs sendsOf (the last cut --cuts named ended)',
      detail: `${cut} is the last cut named; the chain ends here` };
  }
  entry.wire = { A: wireA, B: wireB };
  if (wiring.mode !== 'live') return sends;

  const { grant } = wiring;
  for (const side of ['A', 'B']) {
    if (side === 'B' && sends.bIsA) { sends.note = 'B is A: not sent, the cut removed nothing'; break; }
    const estimate = sends.estimatedPromptTokens[side];
    if (estimate > grant.remaining) {
      sends.stop = { gate: 'grant-exhausted', send: side, cut,
        line: 'dev/sim/increment-chain-live.mjs sendsOf (the estimate against the grant\'s remainder, before sendOnce)',
        detail: `${side} estimates ${estimate} prompt tokens; the grant has ${grant.remaining} of ${grant.granted} left` };
      break;
    }
    const record = await sendOnce({ side, body: side === 'A' ? wireA : wireB,
      baseURL: wiring.baseURL, key: wiring.key, timeoutMs: CALL_TIMEOUT_MS });
    record.estimate = estimate;
    record.grantBefore = grant.remaining;
    sends[side] = record;
    if (record.error === null) {
      record.billed = (record.usage.prompt ?? 0) + (record.completionTokens ?? 0);
      grant.used += record.billed;
      grant.remaining = grant.granted - grant.used;
      writeGrant(grant, null);
    }
    if (record.error !== null) {
      // As in the one-moment sim: no B after a failed A. The cut keeps what went out.
      if (side === 'A') sends.note = 'B is not sent: A failed';
      break;
    }
  }
  return sends;
}

/**
 * The judge report's `rows` with the two kinds' rows named when the one-moment reader left
 * them unnamed (ISSUE-829).
 *
 * The reader (`judgeReportOf`, dev/sim/stored-rebuild-judge.mjs:208-219) names a kind's rows
 * only when EVERY row of the cut was decided: the two kinds' split is read off the verdict
 * lines (`prune-withheld` names the unit's kind), and an undecided row names no kind in the
 * journal. So one undecided row made both kinds print `-`, though their verdicts were known.
 *
 * The verdicts are known per kind all the same. The plan's own two-kind count (`rows.twoKinds`)
 * is known too. When the two kinds' verdicts add up to it, every two-kind row was decided: the
 * undecided rows are all tool results, and the verdicts ARE the two kinds' rows. When they do
 * not, a two-kind row is among the undecided ones, and the journal does not say of which of
 * the two kinds: the reader's `-` stays rather than a guess.
 */
function withDecidedTwoKinds(rows, verdicts) {
  if (rows === null || rows === undefined || rows.reasoning !== null) return rows;
  const decided = (kind) => Object.values(verdicts?.[kind] ?? {}).reduce((sum, count) => sum + (count ?? 0), 0);
  const reasoning = decided('reasoning');
  const args = decided('arguments');
  return reasoning + args === rows.twoKinds ? { ...rows, reasoning, arguments: args } : rows;
}

/**
 * The judge report of one cut, read off the product's own lines of the cut (`judgeReportOf`,
 * the one-moment sim's reader) and the cut's seam: rows asked, forget and keep by kind, rows
 * refused and deferred, the raw reply's file and its redacted flag, the ask's size and
 * estimate, the provider's usage. Added here: the reply's shape, the word the product's own
 * reader writes on its answered ask line (src/judge-tables.ts:528, `replyShapeOf`); the asks
 * the seam took (a send when live, an answer from memory when dry); the grant's remainder
 * when the cut was entered, which is what its judge send was checked against.
 */
function reportOf(wiring, { cut, lines, handoff }) {
  const entry = wiring.cuts.get(cut.cut);
  const section = judgeReportOf({ mode: 'live', journal: lines, handoff, seam: entry.seam,
    bytesA: cut.sends?.bytes.A ?? null, twoKindBytes: cut.bytes.removed.twoKinds });
  const answered = lines.filter((record) => record.kind === 'prune-ask' && record.status === 'answered').at(-1) ?? null;
  section.mode = wiring.mode;
  // `asks` counts the times the product asked this cut's seam; `sends` what reached the wire.
  // The live seam counts an ask when its `stream` is called, before its own guards: an ask the
  // seam refused (`refusal`) went out to nothing, so it sends 0.
  section.asks = entry.seam.record.asks ?? entry.seam.record.sends;
  if (entry.seam.record.refusal !== null) section.sends = 0;
  // A cut whose pass stood down by the rule never asked the seam. The one-moment reader has no
  // word for that (its pass always runs) and says `failed`; here it is named what it is.
  section.passOutcome = cut.pass === null ? null : cut.pass.outcome;
  if (section.state === 'failed' && section.asks === 0 && section.passOutcome !== null && section.passOutcome !== 'fired') {
    section.state = 'not-asked';
    section.error = null;
  }
  section.rows = withDecidedTwoKinds(section.rows, section.verdicts);
  section.replyShape = answered?.replyShape ?? null;
  section.replyLines = answered?.replyLines ?? null;
  section.replyChars = answered?.replyChars ?? null;
  section.grantBefore = entry.grantBefore;
  // ISSUE-829: the rows the refused second asks named, read off the skip lines the product
  // wrote for them (their own `indices`, dev/sim/increment-chain-run.mjs `reaskSkipsOf`). Null
  // when the seam refused no second ask.
  section.reaskRows = (entry.seam.record.reaskRefused ?? 0) > 0 ? cut.reask?.rows ?? null : null;
  // The judge send's time (S2c), beside its tokens: the one-moment seam records it.
  if (section.usage !== null) section.usage.latencyMs = entry.seam.record.reply?.latencyMs ?? null;
  return section;
}

// ---------------------------------------------------------------- the records
/** One send as the evidence keeps it: the provider's numbers, never the body. */
const sendRecord = (record) => (record === null || record === undefined ? null : {
  httpStatus: record.httpStatus, usage: record.usage, completionTokens: record.completionTokens,
  finish: record.finish, replyHead: record.replyHead, latencyMs: record.latencyMs, sentAt: record.sentAt,
  error: record.error, estimate: record.estimate ?? null, grantBefore: record.grantBefore ?? null,
  billed: record.billed ?? null });

/**
 * One side's provider row (S2c): what the provider reported on that send. Null when the
 * side was not sent; each field null when the provider did not report it.
 */
const providerRow = (record) => (record === null || record === undefined ? null : {
  http: record.httpStatus ?? null, prompt: record.usage?.prompt ?? null, cached: record.usage?.cached ?? null,
  uncached: record.usage?.uncached ?? null, completion: record.completionTokens ?? null,
  billed: record.billed ?? null, latencyMs: record.latencyMs ?? null, error: record.error ?? null });

/**
 * The segment analysis of ONE cut (S2c): the drop of B against A twice, and their ratio.
 *   providerDropPercent  (A's prompt tokens - B's prompt tokens) / A's, as the provider
 *                        counted them; null when B was not sent.
 *   meterDropPercent     the same on the host meter, on the tokens A and B were estimated
 *                        from: max(surface, total) at reading 1 against reading 3.
 *   dropRatio            provider drop / meter drop; null when the meter drop is 0 or B was
 *                        not sent. Far from 1, the provider and the meter disagree.
 */
export function segmentAnalysisOf(cut) {
  const a = cut.sends?.A ?? null;
  const b = cut.sends?.B ?? null;
  const readings = cut.readings ?? {};
  const meterOf = (reading) => Math.max(reading?.surfaceTokens ?? 0, reading?.totalTokens ?? 0);
  const aMeter = meterOf(readings.before);
  const bMeter = meterOf(readings.after);
  const providerDrop = a?.usage?.prompt > 0 && b?.usage?.prompt !== null && b?.usage?.prompt !== undefined
    ? ((a.usage.prompt - b.usage.prompt) / a.usage.prompt) * 100 : null;
  const meterDrop = aMeter > 0 ? ((aMeter - bMeter) / aMeter) * 100 : null;
  return { providerDropPercent: providerDrop, meterDropPercent: meterDrop,
    dropRatio: providerDrop !== null && meterDrop !== null && meterDrop !== 0 ? providerDrop / meterDrop : null,
    aPromptTokens: a?.usage?.prompt ?? null, bPromptTokens: b?.usage?.prompt ?? null, aMeterTokens: aMeter, bMeterTokens: bMeter };
}

/**
 * The rows a cut's judge left undecided (ISSUE-829): the rows the pass handed it (the judge
 * report's `rows.all`) minus the rows that got a verdict (its `verdicts`, summed over the three
 * kinds) — the refused rows and the deferred ones. Null when the pass was handed no rows (the
 * report's `rows` is null: nothing was asked there).
 */
export function undecidedRowsOf(judge) {
  const rows = judge?.rows ?? null;
  if (rows === null || rows.all === null || rows.all === undefined) return null;
  const withVerdict = Object.values(judge.verdicts ?? {}).reduce((sum, kind) => sum
    + Object.values(kind ?? {}).reduce((count, action) => count + (action ?? 0), 0), 0);
  return Math.max(0, rows.all - withVerdict);
}

/**
 * The segment analysis's line for a refused second ask (ISSUE-829): what happened, in words.
 * `reaskRows` is the rows the refused asks named; null when the line was not there to read it.
 * Null when the seam refused no second ask.
 */
export function reaskLineOf(reaskRefused, reaskRows) {
  if (!(reaskRefused > 0)) return null;
  const rows = reaskRows === null || reaskRows === undefined ? 'an unknown number of' : String(reaskRows);
  return `the product asked a second time for ${rows} row(s); the script refused it; those rows stay in the history`;
}

/** One cut as the evidence keeps it: numbers and names, no log rows, no request bodies. */
export function cutReportOf(cut) {
  const { readings, sends } = cut;
  const analysis = segmentAnalysisOf(cut);
  // ISSUE-829: the cut's refused second asks and its undecided rows, and the segment
  // analysis's line for them. Reported, never hidden: a cut that carries them can be ok.
  const reaskRefused = cut.judgeReport?.reaskRefused ?? 0;
  const undecidedRows = undecidedRowsOf(cut.judgeReport);
  analysis.reaskLine = reaskLineOf(reaskRefused, cut.judgeReport?.reaskRows ?? null);
  return {
    cut: cut.cut, ok: cut.ok, proofs: cut.proofs,
    reaskRefused, undecidedRows,
    // The cut's `reask.excused` (dev/sim/increment-chain-run.mjs, `reaskSkipsOf`): true when
    // its skip lines are only the seam's refused second asks. It says why a skip line is on a
    // cut that is ok.
    excused: cut.reask?.excused === true,
    readings: { before: readings.before, middle: readings.middle, after: readings.after },
    judge: cut.judgeReport,
    // The provider rows (S2c): the judge's send, A and B, each with the http status and latency.
    provider: { judge: { http: cut.judgeReport?.usage?.http ?? null, prompt: cut.judgeReport?.usage?.prompt ?? null,
      cached: cut.judgeReport?.usage?.cached ?? null, uncached: cut.judgeReport?.usage?.uncached ?? null,
      completion: cut.judgeReport?.usage?.completion ?? null, billed: cut.judgeReport?.usage?.billed ?? null,
      latencyMs: cut.judgeReport?.usage?.latencyMs ?? null },
    A: providerRow(sends?.A), B: providerRow(sends?.B) },
    segmentAnalysis: analysis,
    // ISSUE-827: the judge stop that kept A and B from going out (`sends` is then null); null
    // when nothing skipped them.
    sendsSkipped: cut.sendsSkipped ?? null,
    sends: sends === null ? null : { A: sendRecord(sends.A), B: sendRecord(sends.B), bytes: sends.bytes,
      estimatedPromptTokens: sends.estimatedPromptTokens, toolsTokens: sends.toolsTokens,
      degraded: sends.degraded, bIsA: sends.bIsA, note: sends.note, stop: sends.stop },
    seam: cut.live,
    // The stop of a shorter chain (`--cuts`) is not a refusal: the cut ran whole.
    stop: cut.liveStop?.gate === CUTS_COMPLETE ? null : cut.liveStop,
    pass: cut.pass === null ? null : { outcome: cut.pass.outcome, reading: cut.pass.reading,
      bar: cut.pass.bar, baseline: cut.pass.baseline, skipAt: cut.pass.skipAt,
      postPassStopAt: cut.pass.postPassStopAt ?? null },
    applied: cut.applied, removed: cut.removed, toolResults: cut.toolResults, rebuilds: cut.rebuilds,
    bytes: { removed: cut.bytes.removed, added: cut.bytes.added },
    freshChild: { ok: cut.freshChild.ok, equal: cut.freshChild.equal, error: cut.freshChild.error },
    hookAlarms: cut.hookAlarms, askedAgainFromCopies: cut.askedAgainFromCopies,
    refusals: cut.refusals, standdowns: cut.standdowns, skips: cut.skips, withheld: cut.withheld,
  };
}

/**
 * What a chain will cost, read off its cut records (`cutReportOf`): the judge, A and B sends,
 * and the estimated prompt tokens of each. A judge send is a cut whose judge was asked and
 * answered: dry, the twin's ask (it is what the live run will send); live, a send that went
 * out (an ask the seam refused is not one). Its tokens are the ask's estimate. A is sent at
 * every cut; B where it differs from A.
 */
export function costOf(cuts) {
  const cost = { judgeSends: 0, aSends: 0, bSends: 0, judgeTokens: 0, aTokens: 0, bTokens: 0 };
  for (const cut of cuts) {
    const judge = cut.judge;
    if (judge !== null && judge !== undefined && (judge.mode === 'dry' ? judge.asks > 0 : judge.sends > 0)) {
      cost.judgeSends += 1;
      cost.judgeTokens += judge.ask?.estimate ?? 0;
    }
    if (cut.sends !== null && cut.sends !== undefined) {
      cost.aSends += 1;
      cost.aTokens += cut.sends.estimatedPromptTokens.A;
      if (cut.sends.bIsA === false) { cost.bSends += 1; cost.bTokens += cut.sends.estimatedPromptTokens.B; }
    }
  }
  cost.tokens = cost.judgeTokens + cost.aTokens + cost.bTokens;
  return cost;
}

const EMPTY_COST = Object.freeze({ judgeSends: 0, aSends: 0, bSends: 0, judgeTokens: 0, aTokens: 0, bTokens: 0, tokens: 0 });
const addCost = (left, right) => Object.fromEntries(Object.keys(EMPTY_COST).map((key) => [key, left[key] + right[key]]));

/**
 * THE COST BLOCK (S2b), from chains that ran dry: `{ text, arms, total, grant, killMs }`.
 * `arms` is one `{ session, arm, ...cost }` per chain; `total` sums them. The grant is the
 * larger of the tokens times `factor` and the plan's; the timer is the larger of the sends'
 * ceilings (every send `CALL_TIMEOUT_MS`, every cut's fresh child `RELOAD_CHILD_CEILING_MS`,
 * the sum times `factor`) and the plan's. Each line names its arithmetic.
 */
export function costBlockOf(results, { factor = COST_FACTOR, plan = PLAN_FIGURES } = {}) {
  const arms = results.map(({ summary }) => ({ session: summary.session, arm: summary.arm,
    ...costOf(summary.cuts) }));
  const total = arms.reduce(addCost, { ...EMPTY_COST });
  const sends = total.judgeSends + total.aSends + total.bSends;
  const children = results.reduce((sum, { summary }) => sum + summary.cuts.length, 0);
  const seconds = (sends * CALL_TIMEOUT_MS + children * RELOAD_CHILD_CEILING_MS) / 1000;
  const grant = Math.max(Math.ceil(total.tokens * factor), plan.grant);
  const killMs = Math.max(Math.ceil(seconds * factor) * 1000, plan.killMs);
  const n = (value) => value.toLocaleString('en-US');
  const line = (arm) => `  ${arm.session} ${arm.arm.padEnd(7)} judge sends ${arm.judgeSends}   A sends ${arm.aSends}   B sends ${arm.bSends}`
    + `   | prompt tokens: judge ${n(arm.judgeTokens)} + A ${n(arm.aTokens)} + B ${n(arm.bTokens)} = ${n(arm.tokens)}`;
  const text = [
    'COST BLOCK (dry run: nothing was sent, nothing was billed; a stub key built A and B and no socket was opened)',
    ...arms.map(line),
    `  all arms: judge sends ${total.judgeSends}, A sends ${total.aSends}, B sends ${total.bSends}; prompt tokens ${n(total.tokens)}`,
    `  grant needed = max( sum ${n(total.tokens)} x ${factor} = ${n(Math.ceil(total.tokens * factor))} ; plan ${n(plan.grant)} )`
      + ` = ${n(grant)} tokens`,
    `  timer needed = max( ( sends ${sends} x ${CALL_TIMEOUT_MS / 1000} s + fresh children ${children} x ${RELOAD_CHILD_CEILING_MS / 1000} s`
      + ` = ${n(seconds)} s ) x ${factor} = ${n(Math.ceil(seconds * factor))} s ; plan ${n(plan.killMs / 1000)} s ) = ${n(killMs)} ms`,
    '  how: A is max(surface, total) meter tokens at reading 1 plus the tools\' tokens; B the same at reading 3; the judge is the'
      + ' ask body at 4 characters a token billed 1.2 times (the live grant check\'s own number). A is sent at every cut;'
      + ' B only where it differs from A. Completion tokens are not estimated: the factor covers them.',
    `  plan figures: ${plan.source}`,
    'END COST BLOCK',
  ].join('\n');
  return { text, arms, total, grant, killMs, seconds, sends, children };
}

// ---------------------------------------------------------------- the table
/**
 * The columns of a live-table row, in order. `judge` is `live` or `dry` (what answered).
 * `judgeReaskRefused`, `judgeReaskRows` and `undecidedRows` are the refused second ask's
 * (ISSUE-829): the asks the script refused, the rows they named, and the rows the judge left
 * without a verdict.
 */
export const LIVE_COLUMNS = Object.freeze([
  'session', 'arm', 'cut', 'judge', 'judgeState',
  'beforeSurfaceTokens', 'beforeTotalTokens', 'middleSurfaceTokens', 'middleTotalTokens',
  'afterSurfaceTokens', 'afterTotalTokens',
  'judgeSends', 'judgeAsks', 'judgeReaskRefused', 'judgeReaskRows',
  'rowsToolResults', 'rowsReasoning', 'rowsArguments', 'rowsAll',
  'forgetToolResults', 'forgetReasoning', 'forgetArguments',
  'keeplinesToolResults', 'keeplinesReasoning', 'keeplinesArguments',
  'keepToolResults', 'keepReasoning', 'keepArguments',
  'rowsRefused', 'rowsDeferred', 'undecidedRows', 'redacted', 'replyShape', 'replyLines', 'replyChars', 'rawReply',
  'judgeEstimate', 'judgeHttp', 'judgePrompt', 'judgeCached', 'judgeUncached', 'judgeCompletion',
  'bytesA', 'bytesB', 'estA', 'estB', 'aGrantBefore', 'bIsA',
  'aHttp', 'aPrompt', 'aCached', 'aUncached', 'aCompletion', 'aFinish',
  'bHttp', 'bPrompt', 'bCached', 'bUncached', 'bCompletion', 'bFinish',
  'passOutcome', 'gate', 'standdown', 'stop',
  'judgeBilled', 'judgeLatencyMs', 'aLatencyMs', 'bLatencyMs',
  'providerDropPercent', 'meterDropPercent', 'dropRatio', 'aMeterTokens', 'bMeterTokens',
]);

/** What each number is, in plain words; printed under the table and kept in the JSON. */
export const LIVE_NOTES = Object.freeze([
  'Readings are the host meter\'s tokens: 1 before the cut\'s step boundary, 2 after it (the at-rest pass and the tool-result work), 3 after the request (the block lands on the lane arm). Surface / total.',
  'judge says what answered the product\'s own pass: live (one send per cut through askJudgeLive) or dry (the live judge\'s twin, from memory: nothing was sent). judgeState is the one-moment sim\'s word: live (read), unreadable, failed; not-asked is this table\'s own: the pass rule stood down at that cut, so the judge was never asked (passOutcome names the cause).',
  'rows are the rows the pass asked, by kind; forget, keeplines and keep are its verdicts by kind (the product\'s own prune-withheld and prune-verdict lines). refused and deferred are rows the reply left undecided. A cut that was not asked has no rows.',
  're-ask refused (ISSUE-829) is how many times in a cut the product asked its judge a SECOND time and the script refused the ask before any socket (the script allows one ask a cut). The product carries a row its first reply left out to a second table; that is its own rule. The product writes each refused ask as one skip line named stream-error, and such a line alone does not fail the cut. judgeReaskRows is the rows those asks named. undecided rows is the rows the pass asked minus the rows with a verdict (refused plus deferred): those rows keep their units and stay in the history. The segment analysis says it in words, one line a cut it happened in.',
  'redacted: the saved raw reply file had something replaced by [redacted]. replyShape is the product\'s own word for the reply\'s shape (jsonl, json-document, fenced, prose-mixed, empty, unparsable), read off its answered ask line.',
  'Provider columns are what the provider reported on each send: http status, prompt tokens, cached and uncached prompt, completion tokens, finish. A is the request on reading 1\'s surface, B on reading 3\'s. A is sent at every cut; B only where it differs from A (bIsA in the summary says when it was not).',
  'estA and estB are the estimates the grant was checked against: max(surface, total) meter tokens of that reading plus the tools\' tokens. judgeEstimate is the ask body at 4 characters a token, billed 1.2 times. aGrantBefore is the grant\'s remainder when A was checked.',
  'judgeBilled is the judge send\'s prompt and completion tokens as the provider counted them; the latency columns are each send\'s time in ms.',
  'The drop columns are the segment analysis: providerDropPercent is (A\'s prompt tokens - B\'s) / A\'s as the provider counted them; meterDropPercent is the same on the host meter, on the tokens A and B were estimated from (max of surface and total at reading 1 against reading 3); dropRatio is the first over the second. Far from 1, the provider and the meter disagree: a wrong configuration shows as a wide gap.',
  'A standdown is the product\'s own decision that kept work from running at the cut, by name; a gate is a block the product refused. stop names a send the grant refused (nothing went out) and the cut it stopped at.',
]);

const names = (records) => (records.length === 0 ? null : records.map((record) => record.gate).join(', '));
const provider = (record) => (record === null ? { http: null, prompt: null, cached: null, uncached: null, completion: null, finish: null }
  : { http: record.httpStatus, prompt: record.usage.prompt, cached: record.usage.cached,
    uncached: record.usage.uncached, completion: record.completionTokens, finish: record.finish });

/** One chain's rows, one per cut, keyed by `LIVE_COLUMNS`. */
function rowsOfChain(summary) {
  return summary.cuts.map((cut) => {
    const judge = cut.judge ?? {};
    const verdict = (kind, action) => judge.verdicts?.[kind]?.[action] ?? null;
    const sends = cut.sends;
    const a = provider(sends?.A ?? null);
    // B's provider columns are empty when B was not sent (it was A: the cut removed nothing).
    const b = provider(sends?.B ?? null);
    const { readings } = cut;
    return {
      session: summary.session, arm: summary.arm, cut: cut.cut, judge: judge.mode ?? null, judgeState: judge.state ?? null,
      beforeSurfaceTokens: readings.before.surfaceTokens, beforeTotalTokens: readings.before.totalTokens,
      middleSurfaceTokens: readings.middle.surfaceTokens, middleTotalTokens: readings.middle.totalTokens,
      afterSurfaceTokens: readings.after.surfaceTokens, afterTotalTokens: readings.after.totalTokens,
      judgeSends: judge.sends ?? null, judgeAsks: judge.asks ?? null, judgeReaskRefused: judge.reaskRefused ?? null,
      judgeReaskRows: judge.reaskRows ?? null,
      rowsToolResults: judge.rows?.toolResults ?? null, rowsReasoning: judge.rows?.reasoning ?? null,
      rowsArguments: judge.rows?.arguments ?? null, rowsAll: judge.rows?.all ?? null,
      forgetToolResults: verdict('toolResults', 'forgetall'), forgetReasoning: verdict('reasoning', 'forgetall'),
      forgetArguments: verdict('arguments', 'forgetall'),
      keeplinesToolResults: verdict('toolResults', 'keeplines'), keeplinesReasoning: verdict('reasoning', 'keeplines'),
      keeplinesArguments: verdict('arguments', 'keeplines'),
      keepToolResults: verdict('toolResults', 'keep'), keepReasoning: verdict('reasoning', 'keep'),
      keepArguments: verdict('arguments', 'keep'),
      rowsRefused: judge.refused ?? null, rowsDeferred: judge.deferred ?? null,
      undecidedRows: cut.undecidedRows ?? null,
      redacted: judge.redacted ?? null, replyShape: judge.replyShape ?? null,
      replyLines: judge.replyLines ?? null, replyChars: judge.replyChars ?? null, rawReply: judge.rawReply ?? null,
      judgeEstimate: judge.ask?.estimate ?? null, judgeHttp: judge.usage?.http ?? null,
      judgePrompt: judge.usage?.prompt ?? null, judgeCached: judge.usage?.cached ?? null,
      judgeUncached: judge.usage?.uncached ?? null, judgeCompletion: judge.usage?.completion ?? null,
      bytesA: sends?.bytes.A ?? null, bytesB: sends?.bytes.B ?? null,
      estA: sends?.estimatedPromptTokens.A ?? null, estB: sends?.estimatedPromptTokens.B ?? null,
      aGrantBefore: sends?.A?.grantBefore ?? null, bIsA: sends?.bIsA ?? null,
      aHttp: a.http, aPrompt: a.prompt, aCached: a.cached, aUncached: a.uncached, aCompletion: a.completion, aFinish: a.finish,
      bHttp: b.http, bPrompt: b.prompt, bCached: b.cached, bUncached: b.uncached, bCompletion: b.completion, bFinish: b.finish,
      passOutcome: cut.pass?.outcome ?? null, gate: names(cut.refusals ?? []), standdown: names(cut.standdowns ?? []),
      stop: cut.stop === null ? null : `${cut.stop.send}: ${cut.stop.gate}`,
      judgeBilled: judge.usage?.billed ?? null, judgeLatencyMs: judge.usage?.latencyMs ?? null,
      aLatencyMs: sends?.A?.latencyMs ?? null, bLatencyMs: sends?.B?.latencyMs ?? null,
      providerDropPercent: cut.segmentAnalysis?.providerDropPercent ?? null,
      meterDropPercent: cut.segmentAnalysis?.meterDropPercent ?? null,
      dropRatio: cut.segmentAnalysis?.dropRatio ?? null,
      aMeterTokens: cut.segmentAnalysis?.aMeterTokens ?? null, bMeterTokens: cut.segmentAnalysis?.bMeterTokens ?? null,
    };
  });
}

/**
 * The chain table of chains that ran (dry or live): `{ mode, sessions, judge, rows, columns,
 * notes, costs }`. `rows` is one row per cut in run order, keyed by `LIVE_COLUMNS`; the judge
 * report's fields and the provider's sit beside the three meter readings.
 */
export function chainTableOf(results, { mode }) {
  const summaries = results.map(({ summary }) => summary);
  return {
    mode, sessions: [...new Set(summaries.map((summary) => summary.session))], judge: 'live',
    rows: summaries.flatMap((summary) => (summary.cuts.length === 0 ? [] : rowsOfChain(summary))),
    columns: [...LIVE_COLUMNS], notes: [...LIVE_NOTES],
    costs: costBlockOf(results).arms,
    // The grant of each live chain, for the segment analysis (dry chains have none).
    grants: summaries.filter((summary) => summary.grant !== null && summary.grant !== undefined)
      .map((summary) => ({ session: summary.session, arm: summary.arm, used: summary.grant.used, granted: summary.grant.granted })),
  };
}

const cell = (value) => (value === null || value === undefined ? '-' : String(value));
const thousands = (value) => (typeof value === 'number' ? value.toLocaleString('en-US') : cell(value));
/** A percentage or a ratio, three decimals; `-` when there is none. */
const decimals = (value) => (typeof value === 'number' ? (Math.round(value * 1000) / 1000).toLocaleString('en-US', { maximumFractionDigits: 3 }) : cell(value));
const pair = (row, name) => `${thousands(row[`${name}SurfaceTokens`])} / ${thousands(row[`${name}TotalTokens`])}`;
const triple = (row, kind) => `${cell(row[`forget${kind}`])} / ${cell(row[`keeplines${kind}`])} / ${cell(row[`keep${kind}`])}`;
const markdown = (headers, rows) => [
  `| ${headers.join(' | ')} |`,
  `| ${headers.map(() => '---').join(' | ')} |`,
  ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`),
].join('\n');
/** One side's five provider cells on a row: the http status, then prompt, cached, uncached, completion. */
const sideCells = (row, side) => [cell(row[`${side}Http`]),
  ...['Prompt', 'Cached', 'Uncached', 'Completion'].map((name) => thousands(row[`${side}${name}`]))];

/** The table as markdown: the readings with the judge, then the provider's numbers, then the notes. */
export function chainTableMarkdown(table) {
  const rows = table.rows.map((row) => Object.fromEntries(LIVE_COLUMNS.map((column) => [column, row[column] ?? null])));
  const readings = markdown(
    ['session', 'arm', 'cut', 'judge', 'state', '1 before', '2 middle', '3 after', 'rows all (tools / reas / args)',
      'forget tools', 'forget reas', 'forget args', 'keep tools', 'keep reas', 'keep args', 'refused', 'deferred',
      're-ask refused', 'undecided rows', 'redacted', 'reply shape', 'reply lines'],
    rows.map((row) => [row.session, row.arm, row.cut, row.judge, row.judgeState, pair(row, 'before'), pair(row, 'middle'),
      pair(row, 'after'), `${cell(row.rowsAll)} (${cell(row.rowsToolResults)} / ${cell(row.rowsReasoning)} / ${cell(row.rowsArguments)})`,
      triple(row, 'ToolResults'), triple(row, 'Reasoning'), triple(row, 'Arguments'),
      cell(row.keepToolResults), cell(row.keepReasoning), cell(row.keepArguments),
      thousands(row.rowsRefused), thousands(row.rowsDeferred), cell(row.judgeReaskRefused), cell(row.undecidedRows),
      cell(row.redacted), cell(row.replyShape), thousands(row.replyLines)]));
  const providerTable = markdown(
    ['session', 'arm', 'cut', 'judge http', 'judge prompt', 'judge cached', 'judge uncached', 'judge completion',
      'A http', 'A prompt', 'A cached', 'A uncached', 'A completion', 'A finish',
      'B http', 'B prompt', 'B cached', 'B uncached', 'B completion', 'B finish', 'B is A',
      'est judge', 'est A', 'est B', 'stop'],
    rows.map((row) => [row.session, row.arm, row.cut, ...sideCells(row, 'judge'),
      ...sideCells(row, 'a'), cell(row.aFinish), ...sideCells(row, 'b'), cell(row.bFinish), cell(row.bIsA),
      thousands(row.judgeEstimate), thousands(row.estA), thousands(row.estB), cell(row.stop)]));
  return [
    `# Increment chain table, ${table.mode} (ISSUE-805 S2)`,
    '',
    `Sessions: ${table.sessions.join(', ')}. Judge: the product's own pass, answered ${table.mode}. Readings are meter tokens, surface / total.`,
    '',
    '## Readings and the judge',
    readings,
    '',
    '## What the provider reported',
    providerTable,
    '',
    // The segment analysis (S2c): the provider's drop of B against A beside the meter's.
    '## Segment analysis (B against A: the provider\'s drop, the meter\'s drop, their ratio)',
    markdown(['session', 'arm', 'cut', 'A prompt', 'B prompt', 'provider drop %', 'A meter tokens', 'B meter tokens',
      'meter drop %', 'ratio provider / meter', 'judge ms', 'A ms', 'B ms'],
    rows.map((row) => [row.session, row.arm, row.cut, thousands(row.aPrompt), thousands(row.bPrompt),
      decimals(row.providerDropPercent), thousands(row.aMeterTokens), thousands(row.bMeterTokens),
      decimals(row.meterDropPercent), decimals(row.dropRatio), cell(row.judgeLatencyMs), cell(row.aLatencyMs), cell(row.bLatencyMs)])),
    // ISSUE-829: a cut whose judge was asked a second time says so here, once, in words.
    ...rows.filter((row) => (row.judgeReaskRefused ?? 0) > 0)
      .map((row) => `- ${row.session} ${row.arm} ${row.cut}: ${reaskLineOf(row.judgeReaskRefused, row.judgeReaskRows)}`),
    ...table.grants.map((grant) => `- ${grant.session} ${grant.arm}: grant used ${thousands(grant.used)} of ${thousands(grant.granted)} (${GRANT_FLOOR_NOTE})`),
    '',
    '## Notes',
    ...table.notes.map((note) => `- ${note}`),
    '',
  ].join('\n');
}

// ---------------------------------------------------------------- one chain, and the run
/**
 * A chain is ok when its proofs hold and its judge was read at every cut. Live, its sends
 * answered too: A without an error, and B where it was sent.
 */
const chainOkOf = (chain, mode) => chain.ok && chain.cuts.every((cut) => cut.judgeReport?.state === 'live'
  && (mode === 'dry' || (cut.sends !== null && cut.sends.A?.error === null
    && (cut.sends.bIsA || cut.sends.B?.error === null))));

/** The summary of one chain: the record the evidence keeps. */
function chainSummaryOf({ mode, session, arm, bar, startedAt, stops, grant, chain, failure, temporaryHomeRemoved,
  cuts = CHAIN_ORDER, halt = null, continueOnFailure = false }) {
  const base = { tool: 'dev/sim/increment-chain-live.mjs', mode, session, arm, bar, judge: 'live',
    startedAt, finishedAt: new Date().toISOString(), ...stops, continueOnFailure,
    grant: grant === null ? null : { granted: grant.granted, used: grant.used, remaining: grant.remaining,
      note: GRANT_FLOOR_NOTE },
    temporaryHomeRemoved, ...failure };
  if (chain === null) return { ...base, ok: false, stopped: null, stoppedAfter: null, stopReason: null, cuts: [] };
  // A chain is whole when it ran the cuts asked for: `ok` is read off them, not off the
  // driver's own three (a shorter chain stops on `CUTS_COMPLETE`, which is not a failure).
  const complete = chain.stopped?.gate === CUTS_COMPLETE;
  // The segment check halted the chain after a cut: the driver's stop sits on the cut after
  // it (its judge seam was refused before a byte left); the summary names the cut that failed.
  const halted = halt !== null && chain.stopped?.gate === SEGMENT_STOP;
  const stopped = halted
    ? { ...chain.stopped, gate: SEGMENT_STOP, send: null, cut: halt.cut, reason: halt.reason, detail: halt.detail,
      line: 'dev/sim/increment-chain-live.mjs segmentStopOf (the check after a cut, before the next cut\'s first send)' }
    : complete ? null : chain.stopped;
  const proofsOk = chain.cuts.length === cuts.length && chain.splices.length === cuts.length - 1
    && chain.boundaryAsks.length === 0 && chain.cuts.every((cut) => cut.ok) && chain.splices.every((splice) => splice.ok);
  return { ...base, ok: stopped === null && proofsOk && chainOkOf({ ...chain, ok: true, stopped: null }, mode),
    proofsOk, cutsAsked: [...cuts], stopped,
    stoppedAfter: stopped?.cut ?? null,
    stopReason: halted ? halt.reason : stopped === null ? null : `${stopped.send}: ${stopped.gate}`,
    baseline: chain.baseline, cuts: chain.cuts.map((cut) => (halted && cut === chain.cuts.at(-1)
      // The cut after the stop did not run: nothing of it was decided, so it has no undecided
      // rows to count (null, and `-` in the table), though its pass planned rows before its
      // ask was refused.
      ? { ...cutReportOf(cut), stop: stopped, notRun: true, undecidedRows: null } : cutReportOf(cut))),
    splices: chain.splices.map((splice) => ({ after: splice.after, before: splice.before, ok: splice.ok,
      refused: splice.refused, suffixRows: splice.suffixRows, rowsAppended: splice.rowsAppended,
      trimsInSuffix: splice.trimsInSuffix, trimsAppended: splice.plan.trimsAppended,
      trimsDropped: splice.plan.trimsDropped, standIn: splice.standIn })),
    armed: chain.armed, standdowns: chain.standdowns,
    boundaries: chain.boundaries.filter((boundary) => boundary !== null).map((boundary) => ({
      after: boundary.after, turn: boundary.turn, step: boundary.step, asked: boundary.asked,
      outcome: boundary.pass?.outcome ?? null, reading: boundary.bar?.reading ?? null })),
    boundaryAsks: chain.boundaryAsks, cost: costOf(chain.cuts.map(cutReportOf)) };
}

/**
 * Run every chain asked for, one after the other: for each session its baseline (read once,
 * handed to each arm), then each arm on a chain state of its own. `makeWiring({ session, arm })`
 * returns the wiring (`createChainWiring`). `stops` is `{ killMs, tokenGrant }` as launched.
 * `grant` is the live grant state, null dry. With `evidenceDir` each chain's summary and its
 * per-cut records are written there, redacted. Returns `[{ summary, chain }]` in run order.
 * A chain that throws records the error and the run goes on to the next chain.
 */
async function runChains({ sessions, arms, bar, mode, makeWiring, stops, grant, evidenceDir, cuts = CHAIN_ORDER,
  continueOnFailure = false }) {
  const results = [];
  let halted = false;
  for (const session of sessions) {
    if (halted) break;
    const baseline = await readBaseline(session);
    for (const arm of arms) {
      if (halted) break;
      const startedAt = new Date().toISOString();
      const state = createChainState({ bar });
      const wiring = makeWiring({ session, arm });
      let chain = null;
      let failure = null;
      try {
        chain = await runChain({ session, arm, judge: 'live', seam: wiring, baseline, state });
      } catch (error) {
        const cause = namedOf(error);
        failure = cause instanceof Refusal
          ? { refusals: [{ reason: cause.reason, detail: cause.detail }] } : { error: errorText(cause) };
      } finally {
        await closeChainState(state);
      }
      const summary = chainSummaryOf({ mode, session, arm, bar, startedAt, stops, grant, chain, failure,
        temporaryHomeRemoved: !existsSync(state.home), cuts, halt: wiring.halt(), continueOnFailure });
      if (evidenceDir !== null) {
        writeFileSync(join(evidenceDir, `${session}-${arm}-chain.json`), `${JSON.stringify(redactDeep(summary), null, 2)}\n`);
        for (const cut of summary.cuts) {
          writeFileSync(join(evidenceDir, `${session}-${arm}-${cut.cut}-send.json`),
            `${JSON.stringify(redactDeep({ ...cut, session, arm, mode }), null, 2)}\n`);
        }
      }
      results.push({ summary, chain });
      // `--stop-on-failure` (the live default): a chain that is not ok ends the run; no later
      // chain makes a paid send.
      if (!continueOnFailure && mode === 'live' && !summary.ok) halted = true;
    }
  }
  return results;
}

/**
 * THE STOP BLOCK (S2c): printed when the run stopped after a cut. The reason by name, the
 * cuts that ran and what each cost (the estimates the sends were checked against), and the
 * grant's used number beside the dry estimate for the same cuts. A cut that ran and carries a
 * refused second ask or an undecided row says its two numbers (ISSUE-829), and the segment
 * analysis's words when a second ask was refused.
 */
export function stopBlockOf(results) {
  const stopped = results.filter(({ summary }) => summary.stoppedAfter !== null);
  const first = stopped[0]?.summary ?? null;
  if (first === null) return null;
  const n = (value) => Number(value).toLocaleString('en-US');
  const lines = ['STOP BLOCK (the run stopped after a cut; no send went out after it)'];
  for (const { summary } of stopped) {
    lines.push(`  ${summary.session} ${summary.arm}: stopped after ${summary.stoppedAfter}, reason ${summary.stopReason}`);
    if (summary.stopped?.detail !== undefined && summary.stopped.detail !== null) lines.push(`    detail: ${summary.stopped.detail}`);
    for (const cut of summary.cuts) {
      const cost = costOf([cut]);
      lines.push(`    ${cut.cut}${cut.notRun === true ? ' (not run: the seam was refused before a send)' : ''}`
        + `: judge ${cost.judgeSends} send, ${n(cost.judgeTokens)} est tokens; A ${cost.aSends} send, ${n(cost.aTokens)};`
        + ` B ${cost.bSends} sends, ${n(cost.bTokens)}`);
      if (cut.notRun !== true && ((cut.reaskRefused ?? 0) > 0 || (cut.undecidedRows ?? 0) > 0)) {
        const words = cut.segmentAnalysis?.reaskLine ?? null;
        lines.push(`    ${cut.cut}: reaskRefused ${n(cut.reaskRefused ?? 0)}, undecidedRows ${n(cut.undecidedRows ?? 0)}${words === null ? '' : `: ${words}`}`);
      }
    }
    lines.push(`  cost so far, dry estimate for these cuts: judge ${n(summary.cost.judgeTokens)} + A ${n(summary.cost.aTokens)}`
      + ` + B ${n(summary.cost.bTokens)} = ${n(summary.cost.tokens)} prompt tokens`);
    if (summary.grant !== null) {
      lines.push(`  grant used ${n(summary.grant.used)} of ${n(summary.grant.granted)} against that estimate (billed prompt and completion tokens; ${GRANT_FLOOR_NOTE})`);
    }
  }
  lines.push(`  chains that ran: ${results.map(({ summary }) => `${summary.session} ${summary.arm}`).join(', ')}`
    + '; a chain after a stopped one did not run');
  lines.push('END STOP BLOCK');
  return lines.join('\n');
}

/**
 * One line per chain on stdout: the outcome, per cut the judge's asks and the sends' statuses
 * (the http status live, `built` dry), each cut's undecided rows beside the rows it asked
 * (ISSUE-830; `-` when a cut has no count: it was not asked, or it did not run), the grant.
 */
const chainLine = (summary) => {
  const live = summary.mode === 'live';
  const perCut = (read) => (summary.cuts.map(read).join('/') || '-');
  const status = (side) => (cut) => {
    if (!live) return cut.sends === null ? '-' : 'built';
    if (side === 'B' && cut.sends?.bIsA === true) return 'isA';
    return cut.sends?.[side] === null || cut.sends?.[side] === undefined ? '-' : String(cut.sends[side].httpStatus ?? 'x');
  };
  return `[${summary.session} ${summary.arm}] ${summary.ok ? 'ok' : 'not-ok'}`
    + `${summary.stopped === null ? '' : ` stopped after ${summary.stoppedAfter} (${summary.stopReason})`}`
    + `${summary.error !== undefined ? ` error ${summary.error}` : ''}`
    + `${summary.refusals !== undefined && summary.refusals.length > 0 ? ` ${JSON.stringify(summary.refusals)}` : ''}`
    + ` judge ${live ? 'sends' : 'asks'} ${perCut((cut) => String((live ? cut.judge?.sends : cut.judge?.asks) ?? '-'))}`
    + ` A ${perCut(status('A'))} B ${perCut(status('B'))}`
    + ` undecided ${perCut((cut) => String(cut.undecidedRows ?? '-'))}`
    + ` of asked ${perCut((cut) => String(cut.judge?.rows?.all ?? '-'))}`
    + ` grant used ${summary.grant === null ? '-' : summary.grant.used} of ${summary.grant === null ? '-' : summary.grant.granted}`
    + `${summary.grant === null ? '' : ` (${GRANT_FLOOR_NOTE})`}`
    + ` home removed ${summary.temporaryHomeRemoved}`;
};

/** The builder and the tools' estimator: the two pieces the wiring takes from the installed tree. */
async function builderOf() {
  const { capture } = await wireBuilder();
  const { estimateToolsTokens } = await loadDsh('dsh-token-meter/lib/types/estimate.js');
  return { capture, estimateToolsTokens };
}

// ---------------------------------------------------------------- arguments
/** The arguments, refused by name before any work. `sessions` and `arms` are lists. */
function parseArgs(argv) {
  const out = { session: 'v1', arm: 'lane', bar: CHAIN_BAR, judge: null, killMs: null, tokenGrant: null,
    evidence: null, baseURL: null, cuts: null, onFailure: null, checkOnly: false, testSeam: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) refuse('argument', `${flag} needs a value`);
      return argv[++i];
    };
    if (flag === '--session') out.session = String(value());
    else if (flag === '--arm') out.arm = String(value());
    else if (flag === '--judge') out.judge = String(value());
    else if (flag === '--base-url') out.baseURL = String(value());
    else if (flag === '--bar') out.bar = Number(value());
    else if (flag === '--kill-ms') out.killMs = Number(value());
    else if (flag === '--token-grant') out.tokenGrant = Number(value());
    else if (flag === '--evidence') out.evidence = resolve(String(value()));
    else if (flag === '--cuts') out.cuts = String(value());
    else if (flag === '--stop-on-failure') out.onFailure = 'stop';
    else if (flag === '--continue-on-failure') out.onFailure = 'continue';
    else if (flag === '--check-only') out.checkOnly = true;
    else if (flag === '--test-seam') out.testSeam = true;
    else refuse('argument', `unknown argument ${flag}`);
  }
  const sessions = out.session === 'all' ? [...CHAIN_SESSIONS] : out.session.split(',').map((name) => name.trim());
  for (const session of sessions) {
    if (!CHAIN_SESSIONS.includes(session)) {
      refuse('argument', `--session must be one of ${CHAIN_SESSIONS.join(', ')} or all; got ${String(out.session)}`);
    }
  }
  if (!['lane', 'shipped', 'both'].includes(out.arm)) {
    refuse('argument', `--arm must be one of lane, shipped, both; got ${String(out.arm)}`);
  }
  if (!Number.isSafeInteger(out.bar) || out.bar < 1) {
    refuse('argument', `--bar must be a positive safe integer of tokens; got ${String(out.bar)}`);
  }
  // The live run stops after a cut that failed the segment check, unless told to go on.
  if (out.onFailure === null) out.onFailure = 'stop';
  if (out.checkOnly && out.judge !== 'live') {
    refuse('argument', '--check-only belongs to the live run (--judge live)');
  }
  if (out.judge !== null && out.judge !== 'live') {
    refuse('argument', `--judge must be live, or absent for the dry run; got ${String(out.judge)}`);
  }
  // `--cuts` names a prefix of the chain, in order: c2 needs c1's rows, so the chain always
  // starts at c1 and ends at the last cut named. The default is the whole chain.
  const cuts = out.cuts === null ? [...CHAIN_ORDER] : out.cuts.split(',').map((name) => name.trim());
  if (cuts.length === 0 || cuts.some((cut, index) => cut !== CHAIN_ORDER[index])) {
    refuse('argument', `--cuts must be the chain's cuts from c1, in order (${CHAIN_ORDER.join(',')}); got ${String(out.cuts)}`);
  }
  return { ...out, sessions, arms: out.arm === 'both' ? [...LIVE_ARMS] : [out.arm], cuts };
}

// ---------------------------------------------------------------- main, live and dry
/**
 * The live path, the one-moment sim's order (stored-rebuild-send.mjs, mainLive): the kill
 * timer first, armed once for the whole run before any input is read; the token grant second,
 * written before the first send; the key third, never printed. A missing `--kill-ms` or
 * `--token-grant` refuses by name before the key file is opened.
 */
async function mainLive(args) {
  // 1. the kill timer, before any input is read
  if (args.killMs === null) {
    refuse('kill-ms-missing', '--kill-ms <n> is required for live; it is armed before any input');
  }
  if (!Number.isSafeInteger(args.killMs) || args.killMs <= 0) {
    refuse('kill-ms-invalid', `--kill-ms must be a positive integer of ms; got ${String(args.killMs)}`);
  }
  const killRefusal = timerDelayRefusal(args.killMs, '--kill-ms');
  if (killRefusal !== null) refuse('kill-ms-invalid', killRefusal);
  const timer = armKillTimer(args.killMs);
  try {
    // 2. the token grant, written before the first send
    if (args.tokenGrant === null) {
      refuse('token-grant-missing', '--token-grant <n> is required for live; its value lands in the evidence before the first send');
    }
    if (!Number.isSafeInteger(args.tokenGrant) || args.tokenGrant <= 0) {
      refuse('token-grant-invalid', `--token-grant must be a positive integer of tokens; got ${String(args.tokenGrant)}`);
    }
    const evidenceDir = args.evidence ?? defaultEvidenceDir();

    // The test seam never carries the home key: `--base-url` with the default credentials
    // path (no DSH_CREDENTIALS_FILE) is refused before the key file is opened.
    const credentialsOverride = process.env[CREDENTIALS_ENV];
    if (args.baseURL !== null && (credentialsOverride === undefined || credentialsOverride === '')) {
      refuse('base-url-with-real-key', '--base-url is a test seam; point DSH_CREDENTIALS_FILE at a temporary credentials file');
    }
    // S2c, the paid run's own guards, each refused by name before the key file is opened. The
    // paid run reads the home key file and the provider's own route; the two test seams are
    // allowed only by `--test-seam`, and only on a loopback mock.
    if (args.testSeam && (args.baseURL === null || !LOOPBACK_HOSTS.includes(new URL(args.baseURL).hostname))) {
      refuse('test-seam-loopback', '--test-seam is for the loopback mock only: it needs --base-url on 127.0.0.1, localhost or ::1');
    }
    if (!args.testSeam && credentialsOverride !== undefined && credentialsOverride !== '') {
      refuse('credentials-file-set', `${CREDENTIALS_ENV} is set; the paid run reads the home credentials file. Unset it (it is the tests' seam)`);
    }
    // (A passed `--base-url` was refused above, `base-url-with-real-key`, whenever the
    // credentials file is not overridden; with the override the line above refused first.)
    // A fresh evidence folder: nothing of an earlier run is beside this run's records.
    if (existsSync(evidenceDir) && readdirSync(evidenceDir).length > 0) {
      refuse('evidence-not-new', `the evidence folder is not new (it holds ${readdirSync(evidenceDir).length} entries): ${evidenceDir}`);
    }

    // 3. the key, in-process, never printed
    const { key } = readKey();
    if (key === null) refuse('key-missing', 'no DEEPSEEK_API_KEY in the credentials file');
    const dshRoot = initChainSim({ dshRoot: null, key });
    const { capture, estimateToolsTokens } = await builderOf();
    const baseURL = args.baseURL ?? ROUTE.baseURL;

    // 4. the rehearsal: the same chains dry (nothing sent, nothing billed), so the pre-flight
    // block names the estimate and the meter readings of exactly these cuts and arms.
    const rehearsal = await runChains({ sessions: args.sessions, arms: args.arms, bar: args.bar, mode: 'dry',
      makeWiring: ({ session, arm }) => createChainWiring({ mode: 'dry', session, arm, capture, estimateToolsTokens,
        cuts: args.cuts }),
      stops: { killMs: null, tokenGrant: null }, grant: null, evidenceDir: null, cuts: args.cuts, continueOnFailure: true });
    const preflight = preFlightOf({ args, dshRoot, evidenceDir, keyFound: key !== null,
      credentialsOverride: credentialsOverride !== undefined && credentialsOverride !== '', rehearsal });
    process.stdout.write(`${preflight}\n`);
    if (args.checkOnly) {
      // Nothing was sent and nothing written: the evidence folder is still new for the paid run.
      process.stdout.write(`${chainTableMarkdown(chainTableOf(rehearsal, { mode: 'dry' }))}\n`);
      process.stdout.write(`--check-only: nothing was sent; the evidence folder ${evidenceDir} was not written\n`);
      return 0;
    }

    // 5. the token grant, written before the first send
    mkdirSync(evidenceDir, { recursive: true });
    const grant = { granted: args.tokenGrant, used: 0, remaining: args.tokenGrant,
      path: join(evidenceDir, 'grant.json'), keyState: undefined };
    writeGrant(grant, 'found');
    writeFileSync(join(evidenceDir, 'preflight.txt'), `${preflight}\n`);
    const results = await runChains({ sessions: args.sessions, arms: args.arms, bar: args.bar, mode: 'live',
      makeWiring: ({ session, arm }) => createChainWiring({ mode: 'live', session, arm, capture, grant,
        killMs: args.killMs, credentialsFile: credentialsPath(), evidenceDir, baseURL, key, estimateToolsTokens,
        cuts: args.cuts, stopOnFailure: args.onFailure === 'stop' }),
      stops: { killMs: args.killMs, tokenGrant: args.tokenGrant }, grant, evidenceDir, cuts: args.cuts,
      continueOnFailure: args.onFailure === 'continue' });
    const table = chainTableOf(results, { mode: 'live' });
    writeFileSync(join(evidenceDir, 'chain-table.json'), `${JSON.stringify(redactDeep(table), null, 2)}\n`);
    writeFileSync(join(evidenceDir, 'chain-table.md'), redact(chainTableMarkdown(table)));
    const stopBlock = stopBlockOf(results);
    if (stopBlock !== null) writeFileSync(join(evidenceDir, 'stop-block.txt'), `${redact(stopBlock)}\n`);
    for (const { summary } of results) process.stdout.write(`${chainLine(summary)}\n`);
    process.stdout.write(`${chainTableMarkdown(table)}\n`);
    if (stopBlock !== null) process.stdout.write(`${redact(stopBlock)}\n`);
    process.stdout.write(`evidence ${evidenceDir}\n`);
    return results.every(({ summary }) => summary.ok) ? 0 : 1;
  } finally {
    clearTimeout(timer);
  }
}

/** The host names a loopback mock may have (`--test-seam`). */
const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '[::1]', '::1']);
/** The ask scope each arm runs with (dev/sim/increment-chain-run.mjs, `SCOPE_OF_ARM`). */
const SCOPE_OF_ARM = Object.freeze({ lane: 'expanded', shipped: 'results' });
const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
/** The dsh version the earlier live round ran on; printed beside the installed one. */
export const EXPECTED_DSH_VERSION = '0.2.2-rc.1';

/** The head commit of this checkout, read from git; `unknown` when git did not answer. */
function headCommitOf() {
  const git = spawnSync('git', ['rev-parse', '--short=10', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' });
  return git.status === 0 ? git.stdout.trim() : 'unknown';
}

/** The installed dsh's version: the `@deepseek-ai/dsh` package the root sits inside, read only. */
function dshVersionOf(dshRoot) {
  try {
    return JSON.parse(readFileSync(join(dshRoot, '..', '..', 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

/**
 * THE PRE-FLIGHT BLOCK (S2c): everything the operator checks before the first paid send, read
 * off the arguments, the environment and the dry rehearsal of exactly these cuts and arms.
 * `rehearsal` is `runChains`' result of the dry run. The key never appears: only found/missing.
 */
export function preFlightOf({ args, dshRoot, evidenceDir, keyFound, credentialsOverride, rehearsal,
  expectedDshVersion = EXPECTED_DSH_VERSION, headCommit = headCommitOf() }) {
  const dshVersion = dshVersionOf(dshRoot);
  const cost = costBlockOf(rehearsal);
  const pair = (reading) => `${reading.surfaceTokens} / ${reading.totalTokens}`;
  const readings = rehearsal.flatMap(({ summary }) => summary.cuts.map((cut) => `    ${summary.session} ${summary.arm} ${cut.cut}:`
    + ` 1 before ${pair(cut.readings.before)}; 2 middle ${pair(cut.readings.middle)}; 3 after ${pair(cut.readings.after)}`));
  const yes = (flag) => (flag ? 'yes' : 'no');
  const lines = [
    'PRE-FLIGHT (printed before the first paid send; nothing was sent for it)',
    `  head commit: ${headCommit}`,
    `  dsh: version ${dshVersion ?? 'not read'} at ${dshRoot}; the earlier live round ran on ${expectedDshVersion}: `
      + `${dshVersion === expectedDshVersion ? 'they match' : 'THEY DIFFER'}`,
    `  sessions: ${args.sessions.join(', ')}; arms: ${args.arms.join(', ')}; cuts: ${args.cuts.join(',')}; bar: ${String(args.bar)}`,
    ...Object.entries(SCOPE_OF_ARM).map(([arm, scope]) => `  scope the ${arm} arm will use: ${scope}`
      + `${scope === 'expanded' ? ' (tool results, reasoning, tool-call arguments)' : ' (tool results only)'}`),
    `  route for the judge, A and B: provider ${ROUTE.provider}, model ${ROUTE.model}, reasoning ${ROUTE.reasoningEffort},`
      + ` base URL ${args.baseURL ?? ROUTE.baseURL}`,
    `  kill timer: ${String(args.killMs)} ms; token grant: ${String(args.tokenGrant)} tokens`,
    `  key: ${keyFound ? 'found' : 'missing'} (read in process, never printed)`,
    `  ${CREDENTIALS_ENV}: ${credentialsOverride ? 'set' : 'not set'} (set is refused)`
      + `${args.testSeam ? ' — allowed by --test-seam, the loopback mock only' : ''}`,
    `  --base-url: ${args.baseURL === null ? 'not passed' : 'passed'} (passed is refused)`
      + `${args.testSeam ? ' — allowed by --test-seam' : ''}`,
    `  evidence folder: ${evidenceDir} (new; ${args.checkOnly ? '--check-only writes nothing into it' : 'written from the grant file on'})`,
    `  --check-only: ${yes(args.checkOnly)}; on a failed cut: ${args.onFailure === 'stop' ? 'stop (default)' : 'continue'}`,
    '  dry estimate for exactly these cuts and arms:',
    ...cost.text.split('\n')
      .filter((line) => !line.startsWith('COST BLOCK') && !line.startsWith('END COST BLOCK'))
      .map((line) => `  ${line}`),
    '  meter readings of the dry path (host meter tokens, surface / total), one line a cut:',
    ...readings,
    'END PRE-FLIGHT',
  ];
  return lines.join('\n');
}

/**
 * The dry default: the rehearsal. No key, no socket, no timer. Every chain asked for runs on
 * the live judge's dry twin; the cost block is printed. `--base-url` belongs to the live run
 * and refuses here, by name. With `--evidence` the summaries and the table are written there.
 * Exit 0 when every chain ran its three cuts without a stop or an error.
 */
async function mainDry(args) {
  if (args.baseURL !== null) {
    refuse('argument', '--base-url is the live run\'s test seam (--judge live); the dry run sends nothing');
  }
  initChainSim({ dshRoot: null });
  const { capture, estimateToolsTokens } = await builderOf();
  const evidenceDir = args.evidence;
  if (evidenceDir !== null) mkdirSync(evidenceDir, { recursive: true });
  const results = await runChains({ sessions: args.sessions, arms: args.arms, bar: args.bar, mode: 'dry',
    makeWiring: ({ session, arm }) => createChainWiring({ mode: 'dry', session, arm, capture, estimateToolsTokens,
      cuts: args.cuts }),
    stops: { killMs: null, tokenGrant: null }, grant: null, evidenceDir, cuts: args.cuts, continueOnFailure: true });
  const cost = costBlockOf(results);
  const table = chainTableOf(results, { mode: 'dry' });
  if (evidenceDir !== null) {
    writeFileSync(join(evidenceDir, 'chain-table.json'), `${JSON.stringify(redactDeep(table), null, 2)}\n`);
    writeFileSync(join(evidenceDir, 'chain-table.md'), redact(chainTableMarkdown(table)));
  }
  for (const { summary } of results) process.stdout.write(`${chainLine(summary)}\n`);
  process.stdout.write(`${cost.text}\n`);
  process.stdout.write(`${chainTableMarkdown(table)}\n`);
  if (evidenceDir !== null) process.stdout.write(`evidence ${evidenceDir}\n`);
  const ran = results.every(({ summary }) => summary.stopped === null && summary.error === undefined
    && summary.refusals === undefined && summary.cuts.length === args.cuts.length);
  return ran ? 0 : 1;
}

async function main(argv) {
  const args = parseArgs(argv);
  return args.judge === 'live' ? mainLive(args) : mainDry(args);
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`increment-chain-live refused: ${errorText(namedOf(error))}\n`);
    process.exitCode = 2;
  });
}
