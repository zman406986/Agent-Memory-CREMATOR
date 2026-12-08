// increment-chain.mjs — ISSUE-805 S1b: the chain table (three cuts c1, c2, c3
// per vanilla session, with seq, step, billed prompt and prefix hash) and its
// pin checks. Plan: docs/plans/2026-11-29-dsh-stored-rebuild/increment-chain.md
// §2 and §7 (step S1b). Offline: no key, no socket, no provider; the stored
// logs are read and never written, nothing is copied into the repo.
//
// A chain is one vanilla session that gets three cuts. c1 is the session's
// frozen moment (VANILLA_MOMENTS in dev/sim/vanilla-moments.mjs). c2 is the
// `step/start` nearest the middle of the stretch the plan names (the frozen cut
// to the second native `compaction/start`). c3 is the last `step/start` before
// that compaction. The v1 figures are the plan's §2 chain table. The plan names
// only v1's chain, so the v2 and v3 c2/c3 figures below were read off the logs
// by the same rule; the pin check re-reads them off the logs on every run.
//
// The pin check is `pinMoment` reused: this module only adds the table, the
// chain look-ups and the cut-after-compaction refusal. Every check refuses by
// name before any work.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pinMoment } from './vanilla-moments.mjs';

const HERE = import.meta.dirname;
const REPO_ROOT = resolve(HERE, '..', '..');

/**
 * The run folders the pins are read from: the evidence root the sim already
 * reads (MOMENTS_ROOT, dev/sim/stored-rebuild-send.mjs:69 — exported at
 * dev/sim/vanilla-moments.mjs:40), else the main checkout's root beside this
 * worktree. Read only, nothing copied into the repo; the runs are disposable
 * evidence and a folder absent on this machine refuses by name.
 */
const LAUNCH_ROOTS = [
  join(REPO_ROOT, 'scratchpad', 'launch', '2026-11-18-leak-safe-110'),
  join(resolve(REPO_ROOT, '..', '..', '..'), 'scratchpad', 'launch', '2026-11-18-leak-safe-110'),
];

export const CHAIN_SESSIONS = Object.freeze(['v1', 'v2', 'v3']);

/**
 * The chain table (plan §2). `compactionSeq` is the second native compaction's
 * `compaction/start` — the chain stops before it, so a cut at or past it
 * refuses by name. `suffixRows` counts the vanilla rows between the previous
 * cut and this one (the plan's "rows after the last cut"; 0 at c1). c1's
 * billed prompt and hash are the frozen pins; the stretch facts the plan states
 * for v1 hold as pinned here (73 steps between c1 and the compaction, no host
 * trim in the c1–c2 suffix, 19 in the c2–c3 suffix).
 */
export const CHAIN_CUTS = Object.freeze({
  v1: Object.freeze({
    id: 'v1', run: 'vanilla', sessionId: 'session-00000000-0000-4000-8000-0000000000e1',
    compactionSeq: 2954,
    cuts: Object.freeze([
      Object.freeze({ cut: 'c1', cutSeq: 2428, turn: 3, step: 14, billedPrompt: 259_182, prefixSha256: '2a79580c9dfce369', suffixRows: 0 }),
      Object.freeze({ cut: 'c2', cutSeq: 2691, turn: 3, step: 54, billedPrompt: 310_837, prefixSha256: '6673866579437ee6', suffixRows: 263 }),
      Object.freeze({ cut: 'c3', cutSeq: 2947, turn: 3, step: 87, billedPrompt: 319_504, prefixSha256: '26bf714e8f1267ce', suffixRows: 256 }),
    ]),
  }),
  v2: Object.freeze({
    id: 'v2', run: 'vanilla-n2-clean-guard', sessionId: 'session-00000000-0000-4000-8000-0000000000e2',
    compactionSeq: 3433,
    cuts: Object.freeze([
      Object.freeze({ cut: 'c1', cutSeq: 2850, turn: 3, step: 24, billedPrompt: 259_657, prefixSha256: 'c0fb3ec813283017', suffixRows: 0 }),
      Object.freeze({ cut: 'c2', cutSeq: 3143, turn: 3, step: 70, billedPrompt: 296_983, prefixSha256: '4dea4b36b934a88d', suffixRows: 293 }),
      Object.freeze({ cut: 'c3', cutSeq: 3426, turn: 3, step: 108, billedPrompt: 319_288, prefixSha256: 'd22495b2fda8c14c', suffixRows: 283 }),
    ]),
  }),
  v3: Object.freeze({
    id: 'v3', run: 'vanilla-n3-clean-guard2', sessionId: 'session-00000000-0000-4000-8000-0000000000e3',
    compactionSeq: 3626,
    cuts: Object.freeze([
      Object.freeze({ cut: 'c1', cutSeq: 3129, turn: 3, step: 76, billedPrompt: 259_630, prefixSha256: 'a9f76ab942abf8bf', suffixRows: 0 }),
      Object.freeze({ cut: 'c2', cutSeq: 3375, turn: 3, step: 118, billedPrompt: 301_805, prefixSha256: '009bcdea492ce08c', suffixRows: 246 }),
      Object.freeze({ cut: 'c3', cutSeq: 3619, turn: 3, step: 155, billedPrompt: 318_202, prefixSha256: '104666f98ed94754', suffixRows: 244 }),
    ]),
  }),
});

export class Refusal extends Error {
  constructor(reason, detail) {
    super(`${reason}: ${detail}`); this.reason = reason; this.detail = detail;
  }
}
const refuse = (reason, detail) => { throw new Refusal(reason, detail); };

/** The first root that holds the run folder, or null when both are absent. */
export function chainRunFolderOf(run) {
  for (const root of LAUNCH_ROOTS) {
    const folder = join(root, run);
    if (existsSync(join(folder, 'evidence', 'sessions'))) return folder;
  }
  return null;
}

/**
 * The pin check of one table row, `pinMoment` reused. A cut at or past its
 * chain's second native compaction refuses `cut-after-compaction` before any
 * log is read; every other difference refuses with `pinMoment`'s own names
 * (`session-pin`, `cut-seq-pin`, `step-pin`, `billed-prompt-pin`, `prefix-pin`).
 * Returns the pins as read off the log.
 */
export function pinChainRow(row, runFolder) {
  if (row.cutSeq >= row.compactionSeq) {
    refuse('cut-after-compaction', `the chain stops before the second native compaction at seq ${row.compactionSeq}; the cut sits at seq ${row.cutSeq}`);
  }
  try {
    return pinMoment({
      id: row.id, run: row.run, sessionId: row.sessionId, cutSeq: row.cutSeq,
      turn: row.turn, step: row.step, billedPrompt: row.billedPrompt,
      prefixSha256: row.prefixSha256,
    }, runFolder);
  } catch (error) {
    // vanilla-moments.mjs keeps its Refusal class private; a named refusal of
    // its shape rides through as this module's Refusal, so callers check one
    // type.
    if (error instanceof Refusal) throw error;
    if (typeof error?.reason === 'string' && typeof error?.detail === 'string') {
      refuse(error.reason, error.detail);
    }
    throw error;
  }
}

/**
 * The pin check of one chain cut: `pinChainCut('v1', 'c2')` pins the v1 chain's
 * c2 against its stored log. An unknown session or cut refuses `argument`,
 * naming the valid ones, before the log is touched. Without `runFolder` the
 * run folder is looked up under the launch roots; none found refuses
 * `moment-input`.
 */
export function pinChainCut(session, cutName, runFolder) {
  const chain = CHAIN_CUTS[session];
  if (chain === undefined) {
    refuse('argument', `session must be one of ${CHAIN_SESSIONS.join(', ')}; got ${String(session)}`);
  }
  const row = chain.cuts.find((entry) => entry.cut === cutName);
  if (row === undefined) {
    refuse('argument', `cut must be one of ${chain.cuts.map((entry) => entry.cut).join(', ')}; got ${String(cutName)}`);
  }
  const folder = runFolder ?? chainRunFolderOf(chain.run);
  if (folder === null) {
    refuse('moment-input', `no run folder for ${chain.run} under ${LAUNCH_ROOTS.join(' or ')}`);
  }
  const pins = pinChainRow({
    id: `${session}-${cutName}`, run: chain.run, sessionId: chain.sessionId,
    compactionSeq: chain.compactionSeq,
    cutSeq: row.cutSeq, turn: row.turn, step: row.step,
    billedPrompt: row.billedPrompt, prefixSha256: row.prefixSha256,
  }, folder);
  return { ...pins, cut: cutName, suffixRows: row.suffixRows, compactionSeq: chain.compactionSeq };
}
