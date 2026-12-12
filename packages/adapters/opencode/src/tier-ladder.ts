/**
 * The opencode tiered ladder's request orchestrator (ADR-0095; design §1, §4):
 * replay is the caller's (`replayTierState`), this module measures, observes the
 * trigger once, and applies request-time tier 1 only. A crossing returns
 * `fired: true, tier: 't1'` for the mount's prune site; the `prune-threshold`
 * line reports the queued tier 2 in its `tierState` fields, and the trigger
 * snapshot is persisted only on a baseline, a crossing, or a below-bar
 * excursion's false->true transition.
 *
 * T2 folds are not request-time decisions. ADR-0099 queues tier 2 in the
 * stored trigger state and moves it to the host-compaction hijack point;
 * ADR-0103 answers the OpenCode `compaction` hook with the fold or the summary.
 * Those seams live in `plugin.ts`; core's `observeTier` fires `tier: 't1'` or
 * nothing, so no path in this module can reach a T2 or T3 arm.
 *
 * The one T3 this module names is the summary a written fold owes (ISSUE-1355):
 * core keeps it in `tierThreePending` on the reading that consumes the fold's
 * post-splice baseline, and the outcome carries it as `owedSummary` for the
 * mount to buy at this request, before the fire answer below.
 *
 * ADR-0129 decision 3 retired ADR-0105 decision 1's at-line arm: only a tier-1
 * pass result over the line arms the hold, so a bare reading arms nothing. The
 * decision type keeps `t2Armed?: 'tier-line'` only so a row written before
 * ADR-0129 still reads; no decision this build answers carries it. The below-bar
 * excursion still releases the post-pass stand-down, and the trigger snapshot is
 * persisted on the boundary that observed the baseline or the excursion's
 * false->true transition — the consumed baseline and the excursion mark are
 * durable before the host's compaction hook can answer for them, so a crash
 * between a pass result and `consumeT2Queue` restores the queue (ISSUE-1171).
 *
 * The ladder is inert without a window: the stop lines need one, and no
 * default may stand in for it. Every raw message must carry an id, or the
 * ladder refuses the whole pass (`prune-threshold` with
 * `skippedReason: 'message-ids-absent'`) and ships raw — an array the tier
 * records cannot anchor is never observed.
 *
 * Pure except for the seams the caller owns: the trigger, the persistence
 * callback and the journal.
 */
import { CharHeuristicTokenMeter, toBytes } from '@cremator/core';
import type { PruneWindowTrigger, Tier } from '@cremator/core';
import type { OpencodeMessage } from './host.js';
import type { DurableTierState } from './mount-state.js';
import { allMessagesHaveIds } from './tier-state.js';

export interface TierReadingInput {
  readonly wireTokens: number | null;
  /**
   * The host row is present but describes an earlier request: its tokens are
   * not this request's reading and must not teach `wirePerLocal`. Absent means
   * whatever the row says is usable under the revision gate.
   */
  readonly wireRowStale?: boolean;
  readonly currentRevision: string | null;
  readonly tiers: DurableTierState;
  readonly localEstimate: number;
  /**
   * The local estimate of exactly the array the wire meter measured: the
   * denominator a `wirePerLocal` ratio must divide by. A host-side meter can
   * count a different array than `localEstimate` (the raw array before a
   * replay, an estimate taken after a settle). Absent keeps `localEstimate`,
   * so an existing caller's ratio is unchanged.
   */
  readonly wireLocalEstimate?: number | null;
}

export interface TierReading {
  readonly reading: number;
  readonly scale: 'wire' | 'local';
  readonly localEstimate: number;
  /**
   * The ratio the caller should store: `wireTokens / localEstimate` on a usable
   * wire reading with a positive local estimate, else the prior value unchanged.
   */
  readonly wirePerLocal: number | null;
}

export interface TierBoundaryInput {
  readonly sessionId: string;
  /** The caller's mutable array, ALREADY replayed by `replayTierState`. */
  readonly messages: OpencodeMessage[];
  readonly tiers: DurableTierState;
  readonly windowTokens: number | null;
  readonly pruneTrigger: PruneWindowTrigger;
  readonly wireTokens: number | null;
  /** See `TierReadingInput.wireRowStale`; absent means the row is usable. */
  readonly wireRowStale?: boolean;
  /** See `TierReadingInput.wireLocalEstimate`; absent falls back to the pass estimate. */
  readonly wireLocalEstimate?: number | null;
  readonly currentRevision: string | null;
  readonly persistTiers: (next: DurableTierState) => void;
  readonly journal: (kind: string, fields: Record<string, unknown>) => void;
}

export interface TierBoundaryOutcome {
  readonly fired: boolean;
  readonly tier: Tier | null;
  /** True only for a T1 decision; a T2/T3 fire is never a T1 crossing. */
  readonly t1Crossed: boolean;
  readonly spliced: boolean;
  readonly tiers: DurableTierState;
  /**
   * ISSUE-1355: the summary a written fold's own reading owes. Core keeps that
   * fact (`tierThreePending`) on the boundary that consumes the fold's
   * post-splice baseline, and this outcome names it so the mount buys the
   * summary at this request, before any fire is answered. Null when no fold's
   * reading says the rung is due.
   */
  readonly owedSummary: TierSummaryReading | null;
}

/** The measured reading a written fold's owed summary is bought on. */
export interface TierSummaryReading {
  readonly reading: number;
  readonly scale: 'host' | 'local';
}

/** Sorted-key JSON, so two spellings of the same array digest the same. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key: string, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    const record = item as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = record[key];
    return sorted;
  }) ?? '';
}

/**
 * The deterministic local token estimate of one request array: core's
 * `CharHeuristicTokenMeter` over the canonical JSON bytes. Fast, pure and
 * stable across a rebuilt array, so a post-rewrite estimate never drifts.
 */
export function estimateMessagesTokens(messages: readonly OpencodeMessage[]): number {
  return new CharHeuristicTokenMeter().estimate(toBytes(canonicalJson(messages)));
}

/**
 * The ladder's one reading (design §4.3). A wire reading is usable only when
 * the stored `liveRevision` names the request the host meter measured
 * (`currentRevision === tiers.liveRevision`); then the reading is the host's own
 * input count and the ratio it implies is stored. Otherwise the reading is the
 * local estimate scaled by the last known ratio (a missing ratio is used as 1
 * and stays unknown, never stored as a guessed 1).
 *
 * The stored ratio divides by the local estimate of the array the meter
 * measured (`wireLocalEstimate`, falling back to `localEstimate`). A zero or
 * absent numerator/denominator keeps the prior ratio: a host row that reported
 * no input tokens says nothing about the scale, and writing `0` into
 * `wirePerLocal` would make every later local reading zero.
 */
export function resolveTierReading(input: TierReadingInput): TierReading {
  const { wireTokens, currentRevision, tiers, localEstimate } = input;
  // A stale row is not a wire reading even when its revision matches: the meter
  // read another request's array, so using its count would judge this request
  // on the wrong numbers and overwrite the stored ratio with a meaningless one.
  // Fall through to the scaled local estimate and keep the raw count only for
  // the journal.
  if (input.wireRowStale !== true && wireTokens !== null && tiers.liveRevision !== null
    && currentRevision === tiers.liveRevision) {
    const ratioLocal = input.wireLocalEstimate !== undefined
      ? input.wireLocalEstimate
      : localEstimate;
    const wirePerLocal = wireTokens > 0 && ratioLocal !== null && ratioLocal > 0
      ? wireTokens / ratioLocal
      : tiers.wirePerLocal;
    return { reading: wireTokens, scale: 'wire', localEstimate, wirePerLocal };
  }
  const reading = Math.round(localEstimate * (tiers.wirePerLocal ?? 1));
  return { reading, scale: 'local', localEstimate, wirePerLocal: tiers.wirePerLocal };
}

function inert(tiers: DurableTierState): TierBoundaryOutcome {
  return {
    fired: false, tier: null, t1Crossed: false, spliced: false, owedSummary: null, tiers,
  };
}

/**
 * One request's tier boundary (design §4.3–§4.6). Steps, in order: the window
 * gate, the message-id gate, measure + `observeTier` (the ladder is the only
 * caller), then the request-time tier-1 crossing. The trigger snapshot is
 * written before this function returns; the array is never edited here.
 */
export async function evaluateAndApplyTierBoundary(
  input: TierBoundaryInput,
): Promise<TierBoundaryOutcome> {
  const {
    sessionId, messages, windowTokens, pruneTrigger, wireTokens,
    wireRowStale, wireLocalEstimate, currentRevision, persistTiers, journal,
  } = input;
  let tiers = input.tiers;

  // Step 1: no window, no ladder. The stop lines and the sizing need one.
  if (windowTokens === null) return inert(tiers);

  // Step 2: an array the records cannot anchor is refused whole, before any
  // observation, so a shipped raw request carries no tier state from this pass.
  if (!allMessagesHaveIds(messages)) {
    journal('prune-threshold', {
      sessionId, skippedReason: 'message-ids-absent', window: windowTokens,
    });
    return inert(tiers);
  }

  // Step 3: measure, store the implied ratio, observe exactly once.
  const localEstimate = estimateMessagesTokens(messages);
  const resolved = resolveTierReading({
    wireTokens, currentRevision, tiers, localEstimate,
    ...(wireRowStale === undefined ? {} : { wireRowStale }),
    ...(wireLocalEstimate === undefined ? {} : { wireLocalEstimate }),
  });
  if (resolved.wirePerLocal !== tiers.wirePerLocal) {
    tiers = { ...tiers, wirePerLocal: resolved.wirePerLocal };
  }
  /**
   * ADR-0104 decision 2: a locally scaled baseline is not comparable with a
   * host-billed reading. When the first host reading of the process arrives
   * while the stored tag is `local`, it becomes the baseline instead of being
   * judged against a locally estimated `lastFireUsage` (which would read as
   * growth and fire). The re-base is a pending baseline, so the same
   * `observeTier` call consumes it and keeps the counters and reason. A local
   * reading is still observed: only a usable wire row re-bases.
   */
  const readingScale: 'host' | 'local' = resolved.scale === 'wire' ? 'host' : 'local';
  const snapshotBefore = pruneTrigger.snapshot();
  const rebased = resolved.scale === 'wire'
    && (tiers.baselineScale ?? 'host') === 'local'
    && !snapshotBefore.baselinePending;
  /**
   * ISSUE-1407 finding 7: the re-base pends a baseline, and `restore` is the
   * wrong call for it — it is the rehydration API, so it re-derives the
   * verdict from `t1Failed45` and treats an absent compaction mark as false
   * (`window-trigger.ts:1601`); a re-base after a fold must keep every stored
   * fact, and ISSUE-1424 retired the release that also dropped a carried hold
   * whose baseline sat under the line. `notePassCompleted` is the one public
   * call that pends a baseline without naming a fold, a summary or a cold
   * cycle, so the counters, the queue and the verdict the latch already carries
   * survive it; its `t1FiresPending` zeroing is a no-op here, because every
   * fire's pass resolves that counter before the next request (`plugin.ts:5815`,
   * `:6029`, `:6773`, `:8714`).
   */
  if (rebased) pruneTrigger.notePassCompleted();
  const belowSinceFireBefore = pruneTrigger.snapshot().belowSinceFire;
  // ADR-0121: only a host-billed reading may lower the baseline. `wire` is the
  // host's own request total; `local` is this adapter's estimate.
  // ISSUE-1426: the host rebuilds the array every step, so a local reading
  // prices an array that still carries the bytes the transform cut from the
  // shipped request -- the row that follows a pass showed 105,313 where the
  // host billed 74,643. Only a billed row describes the request this mount
  // sent, so only a billed row may arm the post-pass hold.
  const decision = pruneTrigger.observeTier(resolved.reading, {
    billed: readingScale === 'host',
    armFromEstimate: readingScale === 'host',
  });
  const t1Crossed = decision.fired && decision.tier === 't1';
  /**
   * The tag names the scale of the baseline the trigger now holds, so it moves
   * only when this observation sets one: a fire or the consumed pending
   * baseline. A below-bar or no-growth reading leaves the baseline
   * where it was and must leave its tag alone (a local excursion after a host
   * baseline does not make that baseline local). The decision rides the same
   * `tiers` object every persist path below writes, not only the fire path.
   */
  if (decision.fired || decision.reason === 'baseline') {
    tiers = { ...tiers, baselineScale: readingScale };
  }
  journal('prune-threshold', {
    sessionId,
    estimatedTokens: resolved.reading,
    scale: resolved.scale,
    baselineScale: tiers.baselineScale ?? null,
    rebased,
    localEstimate: resolved.localEstimate,
    wireTokens,
    ...(wireRowStale === true ? { wireRowStale: true } : {}),
    currentRevision,
    window: windowTokens,
    threshold: pruneTrigger.threshold,
    skipAt: pruneTrigger.skipThreshold,
    // ADR-0099/ADR-0105: the tiered decision's post-pass soft line is the
  // adjustable T2 ratio (40% by default), not the single-tier 55% stop threshold. The row
    // names the line the decision actually used (90,001 on a 200k window).
    postPassStopAt: pruneTrigger.postPassStopLine,
    tier: decision.tier,
    tierReason: decision.reason,
    crossed: t1Crossed,
    ...pruneTrigger.tierState,
  });

  const persistTrigger = (): DurableTierState => {
    const next: DurableTierState = { ...tiers, trigger: pruneTrigger.snapshot() };
    persistTiers(next);
    return next;
  };

  /**
   * ISSUE-1355: a written fold owes the paid summary at the reading that
   * consumed its post-splice baseline. Core stores that fact in
   * `tierThreePending` and spends the fold's own queue into it; until this
   * boundary read it, nothing ever asked for the summary the fold promised, and
   * the next host compaction could run it a whole surface late (or never). The
   * rung is answered here, before the fire answer below: the reading that set
   * it is the measured one, and a summary whose surface is about to be cut must
   * not wait behind a tier-1 fire.
   */
  if (pruneTrigger.tierThreePending) {
    return {
      fired: false,
      tier: 't3',
      t1Crossed: false,
      spliced: false,
      owedSummary: { reading: resolved.reading, scale: readingScale },
      tiers: persistTrigger(),
    };
  }

  // Step 4: the decision's tier.
  if (!decision.fired) {
    /**
     * A consumed post-pass baseline is durable state too (ISSUE-336), so a
     * restart does not re-open the pass it describes. Its snapshot carries
     * `t2Queued`, the consumed `lastFireUsage`, `belowSinceFire` and the ratio
     * the baseline was scaled by (`wirePerLocal`), and it is written HERE — on
     * the boundary that observed the baseline — so the host's compaction hook
     * finds a queued tier 2 after a crash or a restart, not only in memory.
     * The baseline's own scale rides the `prune-threshold` row above, unchanged.
     *
     * ISSUE-1171: the below-bar excursion is durable too, so a restart still
     * fires the next crossing. The excursion is not a decision field — core sets
     * `belowSinceFire` on the below-bar observation itself — so this boundary
     * compares the snapshot taken just before `observeTier` with the trigger
     * after it and writes only on the false->true transition. A repeated
     * below-bar reading leaves the stored mark alone, and a rebuild-baseline
     * reading keeps the mark clear (ADR-0104), so neither writes. Any other
     * non-fire leaves the trigger untouched.
     */
    const durableNonFire = decision.reason === 'baseline'
      || (decision.reason === 'below-bar'
        && !belowSinceFireBefore
        && pruneTrigger.snapshot().belowSinceFire);
    return durableNonFire ? inert(persistTrigger()) : inert(tiers);
  }

  // ADR-0099 decision 6: `observeTier` fires tier 1 or nothing; T2 folds and T3
  // summaries answer the host compaction hook (ADR-0103), never this boundary.
  if (decision.tier === 't1') {
    return {
      fired: true, tier: 't1', t1Crossed: true, spliced: false, owedSummary: null,
      tiers: persistTrigger(),
    };
  }

  return inert(tiers);
}
