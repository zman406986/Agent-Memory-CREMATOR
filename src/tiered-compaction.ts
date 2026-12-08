/**
 * Tiered compaction orchestration (ADR-0095): evaluates the tier-1 trigger at
 * `agent/pre-step` and hands a fire to the pass site; the queued tier-2 fold
 * or tier-3 fork summary runs at the host-compaction hijack point. It syncs
 * mount state and persists trigger counters.
 */
import type {
  ContentEstimate, RequestPrefix, SessionSnapshot, TierDecision, TieredCompactionConfig,
} from '@cremator/core';
import type { MountJournal } from './journal-kinds.js';
import type { DshLlmService, DshMountSession, RacoonsSessionEntry } from './plugin.js';
import { addCrematedSums, withTriggerScale, writePruneRound } from './prune-round-store.js';
import type { T1KeptUnit } from './prune-round-store.js';
import type { ResolvedRacoonsStorage } from './storage.js';
import { foldTextOf } from './t2-fold.js';
import { buildT3ForkRequest, runT3Summary } from './t3-summary.js';
import type { T3SummarySession } from './t3-summary.js';
import { planTieredCut } from './tiered-cut.js';
import { quoteTieredSpan, spliceTieredSpan } from './tiered-splice.js';
import type { TieredSpliceByteFacts } from './tiered-splice.js';
import { t1TargetOf } from './host-point.js';

export type TieredApplyResult =
  | {
      readonly applied: true;
      readonly shadowedTokenCount: number;
      readonly replacementTokenCount: number;
      readonly racoonsBytes: TieredSpliceByteFacts;
    }
  | { readonly applied: false };

export interface ApplyT2FoldInput {
  readonly session: DshMountSession;
  readonly entry: RacoonsSessionEntry;
  readonly tiered: TieredCompactionConfig;
  readonly turn: number;
  readonly step: number;
  readonly journal: MountJournal;
  readonly estimateMessage?: (msg: unknown) => number;
  readonly flush?: (session: DshMountSession) => Promise<void>;
  readonly signal?: AbortSignal;
}

export interface ApplyT3SummaryInput extends ApplyT2FoldInput {
  readonly llm: DshLlmService | undefined;
  /**
   * The T3 stream's deadline in ms (ISSUE-895), the asks' own setting; absent
   * takes `DEFAULT_ASK_TIMEOUT_MS` and `0` disables the timer.
   */
  readonly timeoutMs?: number;
}

export interface RunTieredBoundaryInput {
  readonly entry: RacoonsSessionEntry;
  readonly turn: number;
  readonly step: number;
  /**
   * The reading the ladder observes, or null when a resumed latch is waiting
   * for this process's first host usage row (ISSUE-894). Null journals the
   * local reading the ladder declined to take and evaluates nothing.
   */
  readonly reading: number | null;
  readonly estimate: ContentEstimate;
  readonly prefix: RequestPrefix | null;
  readonly windowSource: 'config' | 'host-model-info' | null;
  /** ISSUE-894: the first host reading became the baseline on this boundary. */
  readonly firstHostReading?: boolean;
  /**
   * ADR-0104: the host compaction point on this boundary, recomputed from the
   * live window. Null when the window is unresolved; the target then stays the
   * stored bar and no host-point fire is owed.
   */
  readonly hostPointTokens?: number | null;
  /**
   * ADR-0108: the scale of the observation reading when the mount took it from
   * the host probe, or raised it with that probe's host-scale reading, instead
   * of reading the billed row alone. Absent keeps the pre-ADR-0108 derivation
   * from the billed row. A host-source probe reading is host scale even though
   * it is not a billed row; a fallback reading stays the mount's own (ISSUE-894).
   */
  readonly readingScale?: 'host' | 'local';
  /**
   * ADR-0108 / ISSUE-1181: which surface supplied the observation, named on the
   * audit row. A probe that raised the reading is named by its own source, not
   * by the billed row it displaced; absent keeps the pre-ADR-0108 derivation.
   */
  readonly readingSource?: 'local-estimate' | 'host-probe' | 'host-billed-prompt';
  readonly target: ResolvedRacoonsStorage | undefined;
  readonly journal: MountJournal;
}

export interface TieredBoundaryOutcome {
  readonly decision: TierDecision;
  readonly pendingT1: boolean;
  /**
   * ADR-0104/0106: `min(baseline + threshold, hostPoint, stop)`; the cold
   * build's missing baseline leaves the bar alone as the first term.
   */
  readonly rearmAt: number | null;
  /** True when the host point or the stop line, not the stored bar, wins. */
  readonly rearmCapped: boolean;
}

/**
 * ADR-0099: the host's own compaction point as the prepended pre-step predicts
 * it, plus the 40% line and the queued tier-2 fold's dry depth. The source says
 * which reading the prediction used: the host's own meter, or the mount's own
 * reading when the host seams could not be reached.
 */
export interface HijackPoint {
  readonly reading: number;
  readonly thresholdTokens: number;
  readonly windowTokens: number;
  readonly source: 'host' | 'fallback';
  /** Why the host path was not used; only on a fallback point. */
  readonly reason?: string;
  /**
   * ISSUE-1189: the host's own answer the gate decided on, when the step's
   * tier-1 pass changed the surface before the gate looked. `reading` above is
   * then that pass's post-pass surface, and this field is the pre-pass number
   * the host's decision describes. Absent when both read the same surface.
   */
  readonly gateReading?: number;
}

export interface RunHijackPointInput {
  readonly session: DshMountSession;
  readonly entry: RacoonsSessionEntry;
  readonly tiered: TieredCompactionConfig;
  readonly turn: number;
  readonly step: number;
  /** The hit depth the host predicted; its scale sets the next baseline. */
  readonly reading: number;
  readonly estimate: ContentEstimate;
  readonly prefix: RequestPrefix | null;
  readonly llm: DshLlmService | undefined;
  readonly target: ResolvedRacoonsStorage | undefined;
  readonly journal: MountJournal;
  readonly syncPass: (entry: RacoonsSessionEntry, session: DshMountSession) => void;
  readonly measureRequest: (
    entry: RacoonsSessionEntry,
    snapshot: SessionSnapshot,
    prefix: RequestPrefix | null,
  ) => ContentEstimate;
  readonly estimateMessage?: (msg: unknown) => number;
  readonly flush?: (session: DshMountSession) => Promise<void>;
  readonly signal?: AbortSignal;
  /** The T3 stream's deadline in ms (ISSUE-895); absent takes the asks' default. */
  readonly timeoutMs?: number;
  readonly hijack: HijackPoint;
  /**
   * ADR-0100: true when a finished tier-1 pass already ran at this boundary, so
   * the hijack's own reading is that pass's post-pass reading (decision 2, and
   * decision 6's comparison). The mount sets it from the pass's own result.
   */
  readonly t1PassFinished?: boolean;
  /**
   * ADR-0100: run the step's one tier-1 pass before the dry fold. The mount
   * supplies it only when no tier-1 pass already ran at this boundary; it
   * returns the pass's own outcome and the post-pass reading.
   */
  readonly runForcedT1?: () => Promise<ForcedT1Outcome>;
  /**
   * ADR-0122: a person pressed the popover's `T2 cremate now` item. It runs the
   * automatic tier 2 entire (ISSUE-1301, the owner's 2026-12-08 ruling): the
   * forced tier-1 pass with its ask, the fold priced on the post-pass reading,
   * the same write, the same baseline reset, and tier 3 when the fold misses.
   * Two things differ, and neither is about the reset: no queued tier 2 is
   * required (the item folds whatever the tier state is), and the item's own
   * `cremate-command` row stands where the host point's `tier-hijack`
   * prediction row would. `label` is the item's own words.
   */
  readonly manual?: { readonly label: string };
}

/**
 * ADR-0122: what one press of the popover's `T2 cremate now` item leaves
 * behind. The item's answer is built from it, and the `cremate-command`
 * journal row carries the same numbers.
 */
export interface ManualT2Report {
  /** Whether a queued tier 2 stood when the item was pressed, and was spent. */
  readonly queued: boolean;
  /** The dry depth the fold leaves; null when no fold could be priced. */
  readonly postFoldTokens: number | null;
  /** The tier-2 share the fold must reach; null when the window is unknown. */
  readonly softLine: number | null;
  /** The tier-3 share the fold must stay under; null when there is none. */
  readonly t3SoftLine: number | null;
  /** True when the fold was written. */
  readonly written: boolean;
  /** The word for why nothing was written; empty when the fold was written. */
  readonly reason: string;
  /** The depth the fold was priced on: the post-pass reading when one ran. */
  readonly depth: number;
  /**
   * ADR-0122 / ISSUE-1301: what tier 3 did after a fold that missed, exactly as
   * the automatic ladder's miss runs it. `null` means no tier-3 attempt: the
   * fold was written, or the chat had no line to price one against.
   */
  readonly tier3: 'written' | 'refused' | null;
}

export interface HijackOutcome {
  readonly tier: 't2' | 't3' | null;
  readonly spliced: boolean;
  readonly estimate: ContentEstimate;
  /** Set only on a manual press: the numbers the item's answer names. */
  readonly manual?: ManualT2Report;
}

/**
 * ADR-0100: the forced tier-1 pass's outcome at the hijack point. `ok` is the
 * ordinary pass's own success bit (a finished pass); `reading` is the fresh
 * host reading a finished pass leaves for the dry fold, or null when no
 * post-pass reading could be taken (the pre-pass reading then stands).
 */
export interface ForcedT1Outcome {
  readonly ok: boolean;
  readonly reading: number | null;
  /**
   * ISSUE-1073: the source of the probe that answered `reading` — `'host'`
   * when the host's own meter answered, `'fallback'` when the mount's local
   * estimate stood in, null when no post-pass reading was taken.
   */
  readonly source: 'host' | 'fallback' | null;
}

/** A dry T2 fold: every price the write path runs, with nothing appended. */
export type T2FoldQuote =
  | {
      readonly ok: true;
      readonly text: string;
      readonly counts: { readonly reasoning: number; readonly user: number;
        readonly skill: number; readonly action: number };
      readonly startSeq: number;
      readonly endSeq: number;
      readonly shadowedNodes: number;
      readonly shadowedTokenCount: number;
      readonly replacementTokenCount: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly shadowedTokenCount?: number;
      readonly replacementTokenCount?: number;
    };

/**
 * Price a T2 fold without writing (ADR-0099). One path plans the cut, renders
 * the fold text and quotes the splice, so the hijack's dry depth and the row a
 * write would append are the same numbers.
 */
export function quoteT2Fold(input: {
  readonly session: DshMountSession;
  readonly tiered: TieredCompactionConfig;
  readonly turn: number;
  readonly step: number;
  readonly copyOriginBySeq?: ReadonlyMap<number, number>;
  /**
   * The node ids a T1 pass kept whole (ADR-0101). Carried content enters
   * `replacementText`, so this dry quote prices it exactly as the write will.
   */
  readonly keptNodeIds?: ReadonlySet<string>;
  readonly estimateMessage?: (msg: unknown) => number;
  readonly signal?: AbortSignal;
}): T2FoldQuote {
  const { session, tiered, turn, step, copyOriginBySeq, keptNodeIds, estimateMessage, signal }
    = input;
  const capturedSurface = [...(session.surface?.nodes ?? [])];
  const cut = planTieredCut(session, tiered.keepReasoningTurns, copyOriginBySeq);
  if (!cut.ok) return { ok: false, reason: cut.reason };

  const { text, counts } = foldTextOf(session, cut.shadowedSeqs, copyOriginBySeq, keptNodeIds);
  const quote = quoteTieredSpan({
    session,
    turn,
    step,
    tier: 't2',
    startSeq: cut.startSeq,
    endSeq: cut.endSeq,
    shadowedSeqs: cut.shadowedSeqs,
    capturedSurface,
    replacementText: text,
    ...(estimateMessage === undefined ? {} : { estimateMessage }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (!quote.ok) return quote;
  return {
    ok: true,
    text,
    counts,
    startSeq: cut.startSeq,
    endSeq: cut.endSeq,
    shadowedNodes: cut.shadowedSeqs.length,
    shadowedTokenCount: quote.shadowedTokenCount,
    replacementTokenCount: quote.replacementTokenCount,
  };
}

/**
 * ISSUE-894: the latch snapshot a round write publishes, tagged with the scale
 * its baseline was set from (set just above, from this boundary's reading). A
 * state with no baseline states no scale unless it carries a deferred baseline
 * (ADR-0104): then the tag says which scale the first reading must have.
 */
function storedTriggerOf(entry: RacoonsSessionEntry): ReturnType<typeof withTriggerScale> {
  const state = entry.pruneTrigger.snapshot();
  const scale = state.lastFireUsage === null && !state.baselinePending
    ? null : entry.latchBaselineScale;
  return withTriggerScale(state, scale);
}

/**
 * The node ids a T1 keep names (ADR-0101), the fold builder's lookup. It is
 * rebuilt from the entry's live map on every fold, so a keep a pass added or a
 * removal deleted is reflected without another store read.
 */
function keptNodeIdsOf(kept: ReadonlyMap<string, T1KeptUnit>): ReadonlySet<string> {
  return new Set([...kept.values()].map(unit => unit.nodeId));
}

/**
 * Plan, fold, and atomically splice early session history for Tier-2 (T2).
 * Fails closed on insufficient turns or splice refusal.
 */
export async function applyT2Fold(input: ApplyT2FoldInput): Promise<TieredApplyResult> {
  const { session, entry, tiered, turn, step, journal, estimateMessage, flush, signal } = input;
  const sessionId = entry.sessionId;
  const capturedSurface = [...(session.surface?.nodes ?? [])];

  const cut = planTieredCut(session, tiered.keepReasoningTurns, entry.copyOriginBySeq);
  if (!cut.ok) {
    journal('t2-fold-skipped', { sessionId, turn, step, tier: 't2', reason: cut.reason });
    return { applied: false };
  }

  const { text, counts } = foldTextOf(session, cut.shadowedSeqs, entry.copyOriginBySeq,
    keptNodeIdsOf(entry.keptUnits));

  const splice = await spliceTieredSpan({
    session,
    turn,
    step,
    tier: 't2',
    startSeq: cut.startSeq,
    endSeq: cut.endSeq,
    shadowedSeqs: cut.shadowedSeqs,
    capturedSurface,
    replacementText: text,
    ...(estimateMessage === undefined ? {} : { estimateMessage }),
    ...(flush === undefined ? {} : { flush: async () => { await flush(session); } }),
    ...(signal === undefined ? {} : { signal }),
  });

  if (!splice.ok) {
    journal('t2-fold-skipped', {
      sessionId,
      turn,
      step,
      tier: 't2',
      reason: splice.reason,
      ...(splice.shadowedTokenCount === undefined ? {} : { shadowedTokenCount: splice.shadowedTokenCount }),
      ...(splice.replacementTokenCount === undefined ? {} : { replacementTokenCount: splice.replacementTokenCount }),
      // ISSUE-997: a price row that landed before the refusal is named here.
      ...(splice.priceSeq === undefined ? {} : { priceSeq: splice.priceSeq }),
      ...(splice.detail === undefined ? {} : { detail: splice.detail }),
    });
    return { applied: false };
  }

  journal('t2-folded', {
    sessionId,
    turn,
    step,
    tier: 't2',
    priceSeq: splice.priceSeq,
    replacementSeq: splice.replacementSeq,
    lastSeqBeforeBlock: splice.lastSeqBeforeBlock,
    shadowedRange: { start: cut.startSeq, end: cut.endSeq },
    shadowedNodes: cut.shadowedSeqs.length,
    shadowedTokenCount: splice.shadowedTokenCount,
    replacementTokenCount: splice.replacementTokenCount,
    startIdx: cut.startIdx,
    cutIdx: cut.cutIdx,
    cutBasis: cut.cutBasis,
    keptTurns: cut.keptTurns,
    reasoningItems: counts.reasoning,
    userItems: counts.user,
    skillItems: counts.skill,
    actionItems: counts.action,
    removedWithoutRecall: cut.shadowedSeqs.length,
    ...entry.pruneTrigger.tierState,
  });

  return {
    applied: true,
    shadowedTokenCount: splice.shadowedTokenCount,
    replacementTokenCount: splice.replacementTokenCount,
    racoonsBytes: splice.racoonsBytes,
  };
}

/**
 * Plan, fork-summarize, and atomically splice early session history for Tier-3 (T3).
 * Always journals `t3-compact-ask` whenever an LLM stream was attempted so spend
 * tracking accounts for every call, and fails closed without mutating the surface.
 */
export async function applyT3Summary(input: ApplyT3SummaryInput): Promise<TieredApplyResult> {
  const { session, entry, tiered, turn, step, llm, journal, estimateMessage, flush, signal } = input;
  const sessionId = entry.sessionId;
  const capturedSurface = [...(session.surface?.nodes ?? [])];
  const capturedCompactionGen = entry.compactionGeneration;

  const cut = planTieredCut(session, tiered.keepReasoningTurns, entry.copyOriginBySeq);
  if (!cut.ok) {
    journal('t3-summary-skipped', { sessionId, turn, step, tier: 't3', reason: cut.reason });
    return { applied: false };
  }

  const part = cut.priorSummaryCount + 1;
  if (llm === undefined) {
    journal('t3-summary-skipped', {
      sessionId,
      turn,
      step,
      tier: 't3',
      part,
      reason: 'no-llm-service',
    });
    return { applied: false };
  }

  const request = buildT3ForkRequest(session as T3SummarySession, cut.prefixSeqs, part, signal);
  if (request === null) {
    journal('t3-summary-skipped', {
      sessionId,
      turn,
      step,
      tier: 't3',
      part,
      reason: 'no-fork-request',
    });
    return { applied: false };
  }

  const result = await runT3Summary(llm, request, part, input.timeoutMs);
  journal('t3-compact-ask', {
    sessionId,
    turn,
    step,
    part,
    t3Seq: cut.endSeq,
    ...(result.usage === undefined ? {} : { usage: result.usage }),
  });

  if (!result.ok) {
    journal('t3-summary-skipped', {
      sessionId,
      turn,
      step,
      tier: 't3',
      part,
      reason: result.reason,
      message: result.message,
      // ISSUE-891: the provider's own code, when the finish chunk named one.
      ...(result.code === undefined ? {} : { code: result.code }),
    });
    return { applied: false };
  }

  if (entry.compactionGeneration !== capturedCompactionGen) {
    journal('t3-summary-skipped', {
      sessionId,
      turn,
      step,
      tier: 't3',
      part,
      reason: 'compaction-changed',
    });
    return { applied: false };
  }

  const splice = await spliceTieredSpan({
    session,
    turn,
    step,
    tier: 't3',
    part,
    startSeq: cut.startSeq,
    endSeq: cut.endSeq,
    shadowedSeqs: cut.shadowedSeqs,
    capturedSurface,
    replacementText: result.text,
    ...(estimateMessage === undefined ? {} : { estimateMessage }),
    ...(flush === undefined ? {} : { flush: async () => { await flush(session); } }),
    ...(signal === undefined ? {} : { signal }),
  });

  if (!splice.ok) {
    journal('t3-summary-skipped', {
      sessionId,
      turn,
      step,
      tier: 't3',
      part,
      reason: splice.reason,
      ...(splice.shadowedTokenCount === undefined ? {} : { shadowedTokenCount: splice.shadowedTokenCount }),
      ...(splice.replacementTokenCount === undefined ? {} : { replacementTokenCount: splice.replacementTokenCount }),
      // ISSUE-997: a price row that landed before the refusal is named here.
      ...(splice.priceSeq === undefined ? {} : { priceSeq: splice.priceSeq }),
      ...(splice.detail === undefined ? {} : { detail: splice.detail }),
    });
    return { applied: false };
  }

  journal('t3-summarized', {
    sessionId,
    turn,
    step,
    tier: 't3',
    part,
    priceSeq: splice.priceSeq,
    replacementSeq: splice.replacementSeq,
    lastSeqBeforeBlock: splice.lastSeqBeforeBlock,
    shadowedRange: { start: cut.startSeq, end: cut.endSeq },
    shadowedNodes: cut.shadowedSeqs.length,
    shadowedTokenCount: splice.shadowedTokenCount,
    replacementTokenCount: splice.replacementTokenCount,
    startIdx: cut.startIdx,
    cutIdx: cut.cutIdx,
    keptTurns: cut.keptTurns,
    removedWithoutRecall: cut.shadowedSeqs.length,
    ...entry.pruneTrigger.tierState,
  });

  return {
    applied: true,
    shadowedTokenCount: splice.shadowedTokenCount,
    replacementTokenCount: splice.replacementTokenCount,
    racoonsBytes: splice.racoonsBytes,
  };
}

/**
 * Evaluate the tiered trigger once at a step boundary, journal `prune-threshold`,
 * and hand a tier-1 fire down to the mount's prune pass site. ADR-0099 decision
 * 6 leaves the boundary no other fire: tiers 2 and 3 run only at the host
 * compaction hijack point (`runHijackPoint`).
 */
export async function runTieredBoundary(input: RunTieredBoundaryInput): Promise<TieredBoundaryOutcome> {
  const {
    entry, turn, step, reading, estimate, prefix, windowSource, target, journal,
  } = input;

  const latch = entry.pruneTrigger.snapshot();
  // ISSUE-894: null is a resumed latch waiting for this process's first host
  // reading. The ladder records the local number it declined to observe and
  // leaves every counter and baseline untouched; the first host reading later
  // becomes the baseline (`takeFirstHostBaseline` in the mount).
  // ADR-0108: the scale this boundary's reading carries. The mount passes it
  // when the host probe supplied the observation or raised it at host scale;
  // otherwise the billed row (or the local estimate when no row stands) is the
  // source, exactly as before.
  const readingScale: 'host' | 'local' = input.readingScale
    ?? (entry.billedPromptTokens === null ? 'local' : 'host');
  // ADR-0121: a reading under the baseline lowers it, but only a host-billed
  // reading may: a local estimate is not the host's low point (ISSUE-1285).
  const decision: TierDecision = reading === null
    ? { fired: false, tier: null, reason: 'stood-down' }
    : entry.pruneTrigger.observeTier(reading, { billed: readingScale === 'host' });
  const tierState = entry.pruneTrigger.tierState;
  // ISSUE-894: a fire and the baseline step a pass leaves both set the baseline
  // at the reading's own scale. A below-bar or no-growth observation leaves the
  // baseline (and its scale) untouched. Recorded before this function's round
  // writes, so the persisted marker describes the state it rides with.
  //
  // ADR-0105 decision 1: the at-line stand-down consumes the reading as its
  // baseline, so the arm sets the baseline's scale too. Without the tag the arm
  // a local estimate made would be compared to the first host-billed reading
  // (test/tiered-compaction.test.ts:448 observed exactly that), which ISSUE-894
  // forbids: the first host reading re-bases the consumed local baseline
  // (`forceBaselineForFirstHostReading`) instead of being judged by it.
  // ADR-0108: a probe-supplied reading keeps its own scale here.
  if (reading !== null) {
    if (readingScale === 'host') entry.hostReadingSeen = true;
    if (decision.fired || decision.reason === 'baseline'
      || decision.t2Armed === 'tier-line') entry.latchBaselineScale = readingScale;
  }

  // ADR-0104 decision 3: the effective target is the rebuild baseline plus the
  // stored bar, bounded by the unchanged 70% stop line. ADR-0126 takes the host
  // point out of it: the point triggers the ladder, it decides no fire, so the
  // row below reports it beside the target and the target does not read it.
  const hostPointTokens = input.hostPointTokens ?? null;
  const effectiveTarget = t1TargetOf(latch.lastFireUsage, entry.pruneTrigger.threshold,
    entry.windowTokens);
  journal('prune-threshold', {
    sessionId: entry.sessionId,
    estimatedTokens: reading ?? estimate.totalTokens,
    billedPromptTokens: entry.billedPromptTokens,
    contentTokens: estimate.contentTokens,
    prefixTokens: estimate.prefixTokens,
    estimate: prefix === null ? 'content' : 'content+prefix',
    // ADR-0108: the row names which surface the reading came from. A probe that
    // supplied the observation is named by its own source, not by the row it
    // raised or displaced (ISSUE-1181 minor4).
    barReading: input.readingSource ?? (readingScale === 'local' ? 'local-estimate'
      : entry.billedPromptTokens === null ? 'host-probe' : 'host-billed-prompt'),
    threshold: entry.pruneTrigger.threshold,
    window: entry.windowTokens,
    windowSource,
    skipAt: entry.pruneTrigger.skipThreshold,
    // The tiered stand-down stops at the adjustable post-pass line
    // (`t2PostPassRatio`, default 40%), so the audit field names that line, not
    // the single-tier 55% line the plugin's single-tier rows keep.
    postPassStopAt: entry.pruneTrigger.postPassStopLine,
    latch,
    crossed: decision.fired,
    tier: decision.tier,
    tierReason: decision.reason,
    // ADR-0104 decision 5: the effective target rides the row that carries the
    // baseline it derives from; the stored `threshold` above stays the bar.
    rearmAt: effectiveTarget === null ? null : effectiveTarget.rearmAt,
    hostPoint: hostPointTokens,
    ...(effectiveTarget === null || !effectiveTarget.capped ? {} : { rearmCapped: true }),
    t1Count: tierState.t1Count,
    t2Count: tierState.t2Count,
    t1Failed45: tierState.t1Failed45,
    t2Queued: tierState.t2Queued,
    // ADR-0105 decision 3: the arm is named on the row that carries it; every
    // other decision leaves the key absent, not false.
    ...(decision.t2Armed === undefined ? {} : { t2Armed: decision.t2Armed }),
    ...(reading === null ? { deferred: 'awaiting-host-reading' } : {}),
    ...(input.firstHostReading === true ? { firstHostReading: true } : {}),
  });

  if (reading === null) {
    return { decision, pendingT1: false, rearmAt: effectiveTarget?.rearmAt ?? null,
      rearmCapped: effectiveTarget?.capped ?? false };
  }

  if (!decision.fired) {
    // ISSUE-1136: an observation that sets the excursion mark is durable on
    // the same boundary, as the baseline step and a fire already are. Without
    // the write a restart restores the pre-excursion snapshot and the next
    // above-bar reading is judged as no-growth instead of a crossing.
    const setsExcursion = decision.reason === 'below-bar' && !latch.belowSinceFire;
    // ADR-0105 decision 3: the arm is durable before the hijack gate in the
    // same step. A crash between this write and `consumeT2Queue` restores the
    // queue; the stored trigger carries the consumed `lastFireUsage`,
    // `belowSinceFire`, the queue flag and the baseline's scale.
    const armed = decision.t2Armed === 'tier-line';
    if ((decision.reason === 'baseline' || setsExcursion || armed) && target !== undefined) {
      writePruneRound(
        target,
        entry.pruneRounds,
        journal,
        entry.sessionId,
        storedTriggerOf(entry),
      );
    }
    return { decision, pendingT1: false, rearmAt: effectiveTarget?.rearmAt ?? null,
      rearmCapped: effectiveTarget?.capped ?? false };
  }

  if (decision.tier === 't1') {
    // ISSUE-898: the fire is on disk before the paid pass starts. Without this
    // write a stop between the decision and the pass's `finally` leaves the
    // pre-fire snapshot on disk, and the restart's first reading fires the same
    // T1 pass again. The interrupted pass is NOT replayed: one crossing may bill
    // one ask, and a replay would be the duplicate the issue removes. The next
    // crossing (a re-arm bar of growth, or a below-bar excursion) fires the next
    // T1, and the ladder's counters already count this one.
    if (target !== undefined) {
      writePruneRound(
        target,
        entry.pruneRounds,
        journal,
        entry.sessionId,
        storedTriggerOf(entry),
      );
    }
    return { decision, pendingT1: true, rearmAt: effectiveTarget?.rearmAt ?? null,
      rearmCapped: effectiveTarget?.capped ?? false };
  }

  // ADR-0099 decision 6: `observeTier` answers only `'t1'` on a fire, so this
  // boundary runs no tier-2 or tier-3 splice. Both apply functions stay for the
  // hijack point, where the queued tier 2 and its tier-3 fallback run.
  return { decision, pendingT1: false, rearmAt: effectiveTarget?.rearmAt ?? null,
    rearmCapped: effectiveTarget?.capped ?? false };
}

/**
 * Finish one written T2 or T3 splice at the hijack point: clear the stale host
 * reading, count the generation, refresh the local estimate, set the trigger's
 * post-splice baseline at the reading the fold used and its own scale, and
 * publish the trigger state. The same steps `runTieredBoundary` takes after a
 * splice. ADR-0100: `reading` is the post-tier-1 reading when a forced pass
 * ran, so the baseline is derived from the surface the fold left; `readingScale`
 * names that reading's source (ISSUE-1038).
 */
async function finishHijackSplice(input: RunHijackPointInput,
  applied: Extract<TieredApplyResult, { readonly applied: true }>,
  tier: 't2' | 't3',
  noteBaseline: (postSpliceTokens: number) => boolean,
  reading: number, readingScale: 'host' | 'local'): Promise<ContentEstimate> {
  const { session, entry, prefix, target, journal, syncPass, measureRequest } = input;
  entry.billedPromptTokens = null;
  entry.compactionGeneration += 1;
  // ISSUE-1170: the landed replacement row is the only source of these sums. Its
  // own `racoonsBytes` facts are added raw to the session's carrier; a refused
  // splice never reaches this function, so it adds nothing. The carrier lives in
  // the same file as the trigger, which carries it forward below.
  if (target !== undefined) {
    addCrematedSums(target, entry.sessionId, tier, {
      shadowed: applied.racoonsBytes.shadowedByteCount,
      replacement: applied.racoonsBytes.replacementByteCount,
      superseded: applied.racoonsBytes.supersededReplacementBytes,
      removals: applied.racoonsBytes.removalCount,
    }, journal);
  }
  let postEstimate = input.estimate;
  try {
    syncPass(entry, session);
    postEstimate = measureRequest(entry, await entry.port.snapshot(), prefix);
  } catch {
    // The splice already landed its rows; the baseline is derived from the
    // reading the fold used, so a failed estimate refresh cannot lose the
    // completion.
  }
  const saved = applied.shadowedTokenCount - applied.replacementTokenCount;
  const postTokens = Math.max(0, Math.round(reading - saved));
  // ISSUE-1038: the post-splice baseline is the reading the fold used, so its
  // scale tag is that reading's own — never the scale the pre-splice baseline
  // was saved with. Written in the same step as the baseline (ISSUE-894's
  // pattern), so a restart's scale guard reads a matching number.
  const stored = noteBaseline(postTokens);
  if (readingScale === 'host') entry.hostReadingSeen = true;
  if (stored) entry.latchBaselineScale = readingScale;
  /*
   * ADR-0126 decision 3 (owner, 2026-12-08: "T3 over N% = native compaction next
   * trigger (and reset everything)"): a tier-3 result over N — the tier-3 share
   * that escalated step 2 to step 3, `t3SoftLine`, not the host point — makes the
   * host's own compaction the next trigger. The arm is ADR-0109's, unchanged: one
   * `compaction/start` row at most may carry `t3-retained-prefix-above-point`, and
   * `observe` consumes the arm on the first native row. The rest is this record's:
   * the ladder resets here (baseline, arm marks, tier-2 queue, ladder state) and
   * the hijack stands down while the arm stands, so no fold and no second summary
   * pay for the same cycle.
   */
  if (tier === 't3') {
    const t3SoftLine = entry.pruneTrigger.t3SoftLine;
    if (t3SoftLine !== null && postTokens >= t3SoftLine) {
      entry.t3RetainedPrefixAboveHostPoint = true;
      entry.pruneTrigger.noteT3ResultOverShare(postTokens);
    }
  }
  if (target !== undefined) {
    writePruneRound(
      target,
      entry.pruneRounds,
      journal,
      entry.sessionId,
      storedTriggerOf(entry),
    );
  }
  return postEstimate;
}

/**
 * ADR-0099 decision 3: whether a dry fold reaches the 40% line. The latch's
 * soft line is the first reading strictly over 40% — `floor(0.4 × W) + 1` —
 * so the fold is written when its post-fold depth is at or below
 * `floor(0.4 × W)`, and a depth at the soft line itself is a dry miss.
 */
export function foldReachesLine(postFoldTokens: number, softLine: number): boolean {
  return postFoldTokens < softLine;
}

/**
 * ADR-0099: run the queued tier 2 at the host-compaction hijack point. The
 * dry fold decides: at or below the 40% soft line it is written, and a miss
 * abandons it without a row and runs tier 3 at once on the pre-fold surface —
 * the tier-1-pruned surface when a tier-1 pass ran, the unpruned one when it
 * failed. Tier 2 makes no model call either way; a T2 whose write is refused
 * is abandoned the same way, because the refused write left the surface it
 * priced untouched.
 *
 * ADR-0099 decision 10 (owner's model, 2026-12-07) adds one escalation reason
 * beside the dry miss: a post-fold total at or above the tier line drawn from
 * the tier-3 share (the total after tier 2 is over the tier-3 share). It
 * abandons the fold exactly as a dry miss does.
 *
 * The queue is consumed here whether the fold is written or abandoned. A
 * written T2 records the pass and sets its post-splice baseline; an abandoned
 * fold consumes every tier counter and the T3 result sets its own baseline.
 *
 * ADR-0100: before the dry fold the hijack runs the step's one tier-1 pass
 * (when the mount reports none ran earlier) and uses the post-pass reading it
 * leaves; a finished pass at or below the 40% line ends the hijack with no fold
 * and no summary, at the host point too (ADR-0099 decision 10). A failed pass leaves the
 * pre-pass reading in charge, so the fold runs on the unpruned surface exactly
 * as this record states.
 */
export async function runHijackPoint(input: RunHijackPointInput): Promise<HijackOutcome> {
  const {
    session, entry, tiered, turn, step, reading: prePassReading, estimate, prefix, llm, target,
    journal, syncPass, measureRequest, estimateMessage, flush, signal, timeoutMs,
  } = input;
  const { windowTokens, thresholdTokens, source, reason, gateReading } = input.hijack;
  const sessionId = entry.sessionId;
  const manual = input.manual;

  // ADR-0122: a manual press folds whatever the tier state is, so the queue is
  // spent when it stands and the press proceeds without one. The host point's
  // own pass still needs the queue: no queue, no hijack.
  const queued = entry.pruneTrigger.consumeT2Queue();
  if (!queued && manual === undefined) {
    return { tier: null, spliced: false, estimate };
  }
  // ADR-0099 R-A: spend the queue in the STORED trigger state before the
  // forced pass, the dry quote or any tier-3 ask. A restart after a crash in
  // any of those finds nothing queued and the host compacts at its next
  // predicted point (decision 4). A failed write journals itself; the
  // in-memory queue is spent and the hijack never blocks on its own durability.
  if (target !== undefined) {
    writePruneRound(target, entry.pruneRounds, journal, sessionId, storedTriggerOf(entry));
  }

  const softLine = entry.pruneTrigger.t2SoftLine;
  if (softLine === null) {
    journal(manual === undefined ? 'tier-hijack' : 'cremate-command',
      { sessionId, turn, step, tier: 't2', source, reading: prePassReading,
      threshold: thresholdTokens, window: windowTokens,
      ...(gateReading === undefined ? {} : { gateReading }),
      decision: 'none',
      reason: 'no-soft-line',
      ...(manual === undefined ? {} : { item: manual.label, queued }) });
    if (manual !== undefined) {
      return { tier: 't2', spliced: false, estimate,
        manual: { queued, postFoldTokens: null, softLine: null, t3SoftLine: null,
          written: false, reason: 'no-soft-line', depth: prePassReading, tier3: null } };
    }
    return { tier: null, spliced: false, estimate };
  }
  /*
   * ADR-0099 decision 10: `HijackPoint.thresholdTokens` is the host's own
   * compaction threshold for this step — the point the prepended pre-step
   * predicted the host would compact at — and it says where this hijack runs,
   * not which rung runs. `t3SoftLine` is the latch's own derivation of the
   * tier-3 share, so no mount recomputes the share here.
   */
  const t3SoftLine = entry.pruneTrigger.t3SoftLine;

  // ISSUE-1038: whether a billed host row stands behind this hijack's fallback
  // reading. Captured before the tier-1 pass below ends, because a pass end
  // drops the pre-pass row (ISSUE-816) and the splice then cannot tell a
  // host-scale fallback reading from a local one.
  const billedRowBeforePass = entry.billedPromptTokens !== null;
  // ADR-0100: one tier-1 pass before any tier-2 or tier-3 work. The mount
  // supplies the callback only when no tier-1 pass already ran at this step;
  // a failed pass answers `ok: false` and the pre-pass reading stands below.
  const forced = input.runForcedT1 === undefined ? null : await input.runForcedT1();
  const postPassReading = forced !== null && forced.ok && forced.reading !== null
    ? forced.reading : null;
  const reading = postPassReading ?? prePassReading;
  // ISSUE-1038: the scale of the reading the splice's new baseline derives
  // from. A host-probe answer is host tokens. A fallback post-pass answer is
  // the forced pass's own local estimate input; a pre-pass fallback is the
  // billed host row when one stood before the pass cleared it, the local
  // estimate otherwise. ISSUE-1073: the post-pass branch takes the post-pass
  // probe's own source, never the hijack probe's.
  const readingScale: 'host' | 'local' = postPassReading !== null
    ? (forced?.source === 'host' ? 'host' : 'local')
    : (input.hijack.source === 'host' || billedRowBeforePass ? 'host' : 'local');

    // ADR-0100 decision 6: a finished tier-1 pass that reaches the 40% line ends
  // the hijack here. The queue is already spent; no fold or summary row is
  // written and no model call is made. A forced pass counts only when its
  // post-pass reading was actually taken; an ordinary pass at this step counts
  // through `t1PassFinished`, with its probe reading above.
  const t1Finished = forced !== null
    ? forced.ok && postPassReading !== null
    : input.t1PassFinished === true;
  // ADR-0099 decision 10: the share decides the rung, so a pass that brings the
  // depth under the tier-2 share ends the ladder at the host point too; the host
  // then compacts on the surface the pass left, or declines under its own point.
  if (t1Finished && reading < softLine) {
    // ADR-0122 decision 2: a press has no host prediction to make, so its own
    // row stands in the `tier-hijack` row's place and carries the same fields.
    journal(manual === undefined ? 'tier-hijack' : 'cremate-command', {
      sessionId, turn, step, source, reading, threshold: thresholdTokens, window: windowTokens,
      softLine, decision: 't1-sufficient', forcedT1: forced !== null,
      ...(manual === undefined ? {} : { item: manual.label, queued }),
      ...(gateReading === undefined ? {} : { gateReading }),
      ...(reason === undefined ? {} : { fallbackReason: reason }),
    });
    if (manual !== undefined) {
      return { tier: 't2', spliced: false, estimate, manual: {
        queued, postFoldTokens: null, softLine, t3SoftLine, written: false,
        reason: 't1-sufficient', depth: reading, tier3: null } };
    }
    return { tier: null, spliced: false, estimate };
  }

  const quote = quoteT2Fold({
    session,
    tiered,
    turn,
    step,
    copyOriginBySeq: entry.copyOriginBySeq,
    keptNodeIds: keptNodeIdsOf(entry.keptUnits),
    ...(estimateMessage === undefined ? {} : { estimateMessage }),
    ...(signal === undefined ? {} : { signal }),
  });
  const postFoldTokens = quote.ok
    ? Math.max(0, Math.round(reading - (quote.shadowedTokenCount - quote.replacementTokenCount)))
    : null;
  const foldReachesT2 = postFoldTokens !== null && foldReachesLine(postFoldTokens, softLine);
  /*
   * ADR-0099 decision 10: the total the fold leaves decides the rung, and only
   * the shares are read. A fold that reaches the tier-2 share is still abandoned
   * for tier 3 when the total it leaves is over the tier-3 share — the fold would
   * only put its text inside the span the summary replaces, and abandoning it
   * leaves the tier-3 request on the prefix the surface already carries (the
   * cache-hit claim of ADR-0099 R3). The host point decides nothing here: it is
   * where this hijack runs, not a reason to escalate.
   */
  const escalation: 't3-line' | null = postFoldTokens === null
    ? null
    : foldReachesLine(postFoldTokens, softLine)
      ? (t3SoftLine !== null && postFoldTokens >= t3SoftLine ? 't3-line' : null)
      : null;
  const writeT2 = foldReachesT2 && escalation === null;

  /**
   * ADR-0122: the item's own numbers, built once and carried out on every
   * exit a manual press can take. Null on the host point's own pass.
   */
  let report: ManualT2Report | null = manual === undefined ? null : {
    queued,
    postFoldTokens,
    softLine,
    t3SoftLine,
    written: writeT2,
    reason: writeT2 ? '' : (quote.ok ? escalation ?? 'dry-miss-45' : quote.reason),
    depth: reading,
    tier3: null,
  };
  journal(manual === undefined ? 'tier-hijack' : 'cremate-command', {
    sessionId, turn, step,
    source, reading, threshold: thresholdTokens, window: windowTokens,
    softLine,
    t3SoftLine,
    postFoldTokens,
    // ISSUE-1189: the host's own pre-pass answer the gate decided on, when the
    // step's tier-1 pass changed the surface the quote above prices.
    ...(gateReading === undefined ? {} : { gateReading }),
    ...(manual === undefined ? {} : { item: manual.label, queued }),
    // ISSUE-1301: the press journals the automatic decision word, because it
    // takes the automatic step: a fold the line refuses runs tier 3 here too.
    decision: writeT2 ? 'write-t2' : 'run-t3',
    ...(escalation === null ? {} : { escalation }),
    // ADR-0100: whether this hijack ran the forced tier-1 pass itself; the
    // `tier-hijack-t1` line beside it names the pass and its post reading.
    forcedT1: forced !== null,
    ...(quote.ok ? {} : { reason: quote.reason }),
    ...(reason === undefined ? {} : { fallbackReason: reason }),
  });
  if (!writeT2) {
    // The skip R3 names, or decision 10's escalation: no tier-2 row is written
    // and tier 3 runs at once on the pre-fold surface — tier-1-pruned when a
    // pass ran, unpruned when it failed.
    journal('t2-fold-skipped', {
      sessionId, turn, step, tier: 't2',
      reason: quote.ok ? escalation ?? 'dry-miss-45' : quote.reason,
      postFoldTokens, softLine,
      ...(t3SoftLine === null ? {} : { t3SoftLine }),
      ...(quote.ok ? { shadowedTokenCount: quote.shadowedTokenCount,
        replacementTokenCount: quote.replacementTokenCount } : {}),
    });
  } else {
    const applied = await applyT2Fold({
      session,
      entry,
      tiered,
      turn,
      step,
      journal,
      ...(estimateMessage === undefined ? {} : { estimateMessage }),
      ...(flush === undefined ? {} : { flush }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (applied.applied) {
      // `applyT2Fold` ran the same plan and quote this function just ran, so
      // the two prices are the same numbers.
      const postEstimate = await finishHijackSplice(input, applied, 't2',
        tokens => entry.pruneTrigger.noteT2FoldCompleted(tokens), reading, readingScale);
      return { tier: 't2', spliced: true, estimate: postEstimate,
        ...(report === null ? {} : { manual: report }) };
    }
    // The write was refused or threw; the surface is untouched, so the fold is
    // abandoned exactly like a dry miss and tier 3 runs at once.
    if (report !== null) {
      report = { ...report, written: false, reason: 'write-refused' };
    }
  }

  entry.pruneTrigger.noteT3HijackAttempted();
  const applied = await applyT3Summary({
    session,
    entry,
    tiered,
    turn,
    step,
    llm,
    journal,
    ...(estimateMessage === undefined ? {} : { estimateMessage }),
    ...(flush === undefined ? {} : { flush }),
    ...(signal === undefined ? {} : { signal }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  if (applied.applied) {
    const postEstimate = await finishHijackSplice(input, applied, 't3',
      tokens => entry.pruneTrigger.noteTierSpliceCompleted(tokens), reading, readingScale);
    return { tier: 't3', spliced: true, estimate: postEstimate,
      ...(report === null ? {} : { manual: { ...report, tier3: 'written' as const } }) };
  }

  if (target !== undefined) {
    writePruneRound(
      target,
      entry.pruneRounds,
      journal,
      entry.sessionId,
      storedTriggerOf(entry),
    );
  }
  return { tier: 't3', spliced: false, estimate,
    ...(report === null ? {} : { manual: { ...report, tier3: 'refused' as const } }) };
}
