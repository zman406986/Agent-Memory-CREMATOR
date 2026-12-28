import type {
  ContentEstimate, RequestPrefix, SessionSnapshot, TierDecision, TieredCompactionConfig,
} from '@cremator/core';
import { wrapSummary } from '@cremator/core';
import type { MountJournal } from './journal-kinds.js';
import type {
  DshLlmService, DshMountSession, HostCompactionPoint, RacoonsSessionEntry,
} from './plugin.js';
import { addCrematedSums, withTriggerScale, writePruneRound } from './prune-round-store.js';
import type { T1KeptUnit } from './prune-round-store.js';
import type { ResolvedRacoonsStorage } from './storage.js';
import { foldTextOf, protectedSummaryText, putTextOf, withPutTail } from './t2-fold.js';
import type { FoldCounts } from './t2-fold.js';
import { buildT3ForkRequest, runT3Summary } from './t3-summary.js';
import type { T3SummarySession } from './t3-summary.js';
import { planTieredCut } from './tiered-cut.js';
import { quoteTieredSpan, rowTokensOf, spliceTieredSpan } from './tiered-splice.js';
import type { TieredSpliceByteFacts } from './tiered-splice.js';
import { countFoldedChat } from './tiered-splice.js';
import type { FoldedChatCount } from './tiered-splice.js';
import { t1TargetOf } from './host-point.js';
import { countFoldedChat as countFoldedChatDensities, judgeFoldedChatCount } from './folded-chat-count.js';
import type {
  FoldedChatChars, FoldedChatCountRefusal, FoldedChatSession, FoldedChatVerdict,
} from './folded-chat-count.js';

export type TieredApplyResult =
  | {
      readonly applied: true;
      readonly shadowedTokenCount: number;
      readonly replacementTokenCount: number;
      readonly racoonsBytes: TieredSpliceByteFacts;
      readonly foldCount: FoldCountRow | null;
      readonly chatCount: FoldedChatCount | null;
    }
  | { readonly applied: false };

export interface ApplyT2FoldInput {
  readonly session: DshMountSession;
  readonly entry: RacoonsSessionEntry;
  readonly tiered: TieredCompactionConfig;
  /** The bar Tier 1 lists a tool result at; a kept body under it is not carried. */
  readonly barBytes?: number;
  readonly turn: number;
  readonly step: number;
  readonly journal: MountJournal;
  readonly estimateMessage?: (msg: unknown) => number;
  readonly flush?: (session: DshMountSession) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly tierLine?: number | null;
  readonly countDecidesTier3?: boolean;
  readonly probeHostCount?: (fallbackReading: number) => Promise<HostCompactionPoint>;
}

export interface ApplyT3SummaryInput extends ApplyT2FoldInput {
  readonly llm: DshLlmService | undefined;
  readonly timeoutMs?: number;
  readonly preserveHistory?: boolean;
  readonly minimumSavedTokens?: number;
}

export interface RunTieredBoundaryInput {
  readonly entry: RacoonsSessionEntry;
  readonly turn: number;
  readonly step: number;
  readonly reading: number | null;
  readonly estimate: ContentEstimate;
  readonly prefix: RequestPrefix | null;
  readonly windowSource: 'config' | 'host-model-info' | null;
  readonly firstHostReading?: boolean;
  readonly hostPointTokens?: number | null;
  readonly readingScale?: 'host' | 'local';
  readonly readingSource?: 'local-estimate' | 'host-probe';
  readonly target: ResolvedRacoonsStorage | undefined;
  readonly journal: MountJournal;
}

export interface TieredBoundaryOutcome {
  readonly decision: TierDecision;
  readonly pendingT1: boolean;
  readonly rearmAt: number | null;
  readonly rearmCapped: boolean;
}

export interface HijackPoint {
  readonly reading: number;
  readonly thresholdTokens: number;
  readonly windowTokens: number;
  readonly source: 'host' | 'fallback';
  readonly reason?: string;
  readonly gateReading?: number;
}

export interface RunHijackPointInput {
  readonly session: DshMountSession;
  readonly entry: RacoonsSessionEntry;
  readonly tiered: TieredCompactionConfig;
  readonly barBytes?: number;
  readonly turn: number;
  readonly step: number;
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
  readonly timeoutMs?: number;
  readonly hijack: HijackPoint;
  readonly t1PassFinished?: boolean;
  readonly preserveHistory?: boolean;
  readonly runForcedT1?: () => Promise<ForcedT1Outcome>;
  readonly manual?: { readonly label: string };
  readonly probeHostCount?: (fallbackReading: number) => Promise<HostCompactionPoint>;
}

export interface ManualT2Report {
  readonly queued: boolean;
  readonly postFoldTokens: number | null;
  readonly savedTokens: number;
  readonly wholeChatTokens: number;
  readonly wholeChatTokensSource: FoldedChatCount['source'];
  readonly softLine: number | null;
  readonly t3SoftLine: number | null;
  readonly written: boolean;
  readonly reason: string;
  readonly tier3: 'written' | 'refused' | null;
}

export interface HijackOutcome {
  readonly tier: 't2' | 't3' | null;
  readonly spliced: boolean;
  readonly estimate: ContentEstimate;
  readonly t1Failed?: boolean;
  readonly manual?: ManualT2Report;
}

export interface ForcedT1Outcome {
  readonly ok: boolean;
  readonly reading: number | null;
  readonly source: 'host' | 'fallback' | null;
}

export type T2FoldQuote =
  | {
      readonly ok: true;
      readonly text: string;
      readonly counts: FoldCounts;
      readonly startSeq: number;
      readonly endSeq: number;
      readonly shadowedNodes: number;
      readonly shadowedTokenCount: number;
      readonly replacementTokenCount: number;
      readonly chatCount: FoldedChatCount;
      readonly afterCardTokens: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly shadowedTokenCount?: number;
      readonly replacementTokenCount?: number;
    };

export function quoteT2Fold(input: {
  readonly session: DshMountSession;
  readonly tiered: TieredCompactionConfig;
  readonly barBytes?: number;
  readonly turn: number;
  readonly step: number;
  readonly copyOriginBySeq?: ReadonlyMap<number, number>;
  readonly keptNodeIds?: ReadonlySet<string>;
  readonly estimateMessage?: (msg: unknown) => number;
  readonly signal?: AbortSignal;
}): T2FoldQuote {
  const { session, tiered, turn, step, copyOriginBySeq, keptNodeIds, estimateMessage, signal }
    = input;
  const capturedSurface = [...(session.surface?.nodes ?? [])];
  const cut = planTieredCut(session, tiered.keepReasoningTurns, copyOriginBySeq);
  if (!cut.ok) return { ok: false, reason: cut.reason };

  const { text: foldText, counts } = foldTextOf(session, cut.foldedSeqs, copyOriginBySeq, keptNodeIds,
    tiered.carryCheckpoints, input.barBytes);
  const text = withPutTail(foldText, putTextOf(session, cut.putSeqs));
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
  const chatCount = countFoldedChat({ session, estimateMessage,
    foldTokens: quote.replacementTokenCount });
  const afterCardTokens = tokensBefore(session, cut.startSeq, estimateMessage) + quote.replacementTokenCount;
  return {
    ok: true,
    text,
    counts,
    startSeq: cut.startSeq,
    endSeq: cut.endSeq,
    shadowedNodes: cut.shadowedSeqs.length,
    shadowedTokenCount: quote.shadowedTokenCount,
    replacementTokenCount: quote.replacementTokenCount,
    chatCount,
    afterCardTokens,
  };
}

function tokensBefore(
  session: DshMountSession, startSeq: number,
  estimateMessage: ((msg: unknown) => number) | undefined,
): number {
  let total = 0;
  for (const seq of session.surface?.nodes ?? []) {
    if (seq >= startSeq) break;
    const event = session.eventAt?.(seq);
    if (event !== undefined && event !== null) total += rowTokensOf(session, estimateMessage, event);
  }
  return total;
}

function storedTriggerOf(entry: RacoonsSessionEntry): ReturnType<typeof withTriggerScale> {
  const state = entry.pruneTrigger.snapshot();
  const scale = state.lastFireUsage === null && !state.baselinePending
    ? null : entry.latchBaselineScale;
  return withTriggerScale(state, scale,
    { windowTokens: entry.windowTokens, model: entry.windowModel });
}

function keptNodeIdsOf(kept: ReadonlyMap<string, T1KeptUnit>): ReadonlySet<string> {
  return new Set([...kept.values()].map(unit => unit.nodeId));
}

interface HostCountRow {
  readonly hostCount: number | null;
  readonly hostCountSource: 'host' | 'fallback' | 'not-found' | 'threw' | 'not-asked';
  readonly hostCountReason?: string;
}

export interface FoldCountRow extends HostCountRow {
  readonly foldCount: number | null;
  readonly foldCountSource: 'kept-rows' | 'none';
  readonly foldCountChars?: FoldedChatChars;
  readonly foldCountReason?: FoldedChatCountRefusal;
  readonly foldCountDetail?: string;
  readonly foldCountLine: number | null;
  readonly foldCountBand: number | null;
  readonly foldCountVerdict: FoldedChatVerdict | 'unavailable' | 'no-line';
  readonly tier3Decision: 'post-fold-harness-reading' | 'awaiting-post-fold-reading' | 'manual-no-tier3';
  readonly postFoldReading?: number | null;
  readonly postFoldScale?: 'host' | 'local' | null;
}

function validReading(reading: number): boolean {
  return Number.isFinite(reading) && reading > 0;
}

async function hostCountRowOf(
  probeHostCount: ApplyT2FoldInput['probeHostCount'],
  fallbackReading: number,
): Promise<HostCountRow> {
  if (probeHostCount === undefined) return { hostCount: null, hostCountSource: 'not-asked' };
  try {
    const point = await probeHostCount(fallbackReading);
    if (point.found && point.source === 'host') {
      return validReading(point.reading)
        ? { hostCount: point.reading, hostCountSource: 'host' }
        : { hostCount: null, hostCountSource: 'not-found', hostCountReason: 'invalid-host-reading' };
    }
    return {
      hostCount: null,
      hostCountSource: point.found ? 'fallback' : 'not-found',
      ...(point.reason === undefined ? {} : { hostCountReason: point.reason }),
    };
  } catch (error) {
    return { hostCount: null, hostCountSource: 'threw',
      hostCountReason: error instanceof Error ? error.message : String(error) };
  }
}

async function foldCountRowOf(
  session: FoldedChatSession,
  tierLine: number | null,
  automaticFold: boolean,
  probeHostCount: ApplyT2FoldInput['probeHostCount'],
  finished: SpliceFinishOutcome | null,
): Promise<FoldCountRow> {
  const count = countFoldedChatDensities(session);
  const foldCount = count.ok ? count.tokens : null;
  const hostCount = finished?.hostCount ?? await hostCountRowOf(probeHostCount, foldCount ?? 0);
  const judged = count.ok && tierLine !== null ? judgeFoldedChatCount(count.tokens, tierLine) : null;
  const foldCountVerdict: FoldCountRow['foldCountVerdict'] = !count.ok ? 'unavailable'
    : judged === null ? 'no-line' : judged.verdict;
  return {
    foldCount,
    foldCountSource: count.ok ? 'kept-rows' : 'none',
    ...(count.ok ? { foldCountChars: count.chars } : { foldCountReason: count.reason }),
    ...(!count.ok && count.detail !== undefined ? { foldCountDetail: count.detail } : {}),
    foldCountLine: tierLine,
    foldCountBand: judged?.band ?? null,
    foldCountVerdict,
    tier3Decision: !automaticFold ? 'manual-no-tier3'
      : finished?.measurement === null ? 'awaiting-post-fold-reading' : 'post-fold-harness-reading',
    ...(finished === null ? {} : {
      postFoldReading: finished.measurement?.reading ?? null,
      postFoldScale: finished.measurement?.scale ?? null,
    }),
    ...hostCount,
  };
}

export async function applyT2Fold(input: ApplyT2FoldInput): Promise<TieredApplyResult> {
  return applyFold(input);
}

async function applyFold(input: ApplyT2FoldInput, finishInput?: SpliceFinishInput):
  Promise<TieredApplyResult & { readonly finished?: SpliceFinishOutcome }> {
  const {
    session, entry, tiered, turn, step, journal, estimateMessage, flush, signal,
    tierLine, countDecidesTier3: automaticFold = false, probeHostCount,
  } = input;
  const sessionId = entry.sessionId;
  const capturedSurface = [...(session.surface?.nodes ?? [])];

  const cut = planTieredCut(session, tiered.keepReasoningTurns, entry.copyOriginBySeq);
  if (!cut.ok) {
    journal('t2-fold-skipped', { sessionId, turn, step, tier: 't2', reason: cut.reason });
    return { applied: false };
  }

  const { text: foldText, counts } = foldTextOf(session, cut.foldedSeqs, entry.copyOriginBySeq,
    keptNodeIdsOf(entry.keptUnits), tiered.carryCheckpoints, input.barBytes);
  const text = withPutTail(foldText, putTextOf(session, cut.putSeqs));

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
      ...(splice.priceSeq === undefined ? {} : { priceSeq: splice.priceSeq }),
      ...(splice.startSeq === undefined ? {} : { startSeq: splice.startSeq }),
      ...(splice.summarySeq === undefined ? {} : { summarySeq: splice.summarySeq }),
      ...(splice.detail === undefined ? {} : { detail: splice.detail }),
    });
    return { applied: false };
  }

  const tierState = entry.pruneTrigger.tierState;
  const finished = finishInput === undefined ? null : await finishHijackSplice(
    finishInput, splice.racoonsBytes, 't2', automaticFold,
  );
  const foldCount = tierLine === undefined ? null
    : await foldCountRowOf(session, tierLine, automaticFold, probeHostCount, finished);

  journal('t2-folded', {
    sessionId,
    turn,
    step,
    tier: 't2',
    ...(foldCount === null ? {} : foldCount),
    priceSeq: splice.priceSeq,
    ...(splice.compactionId === undefined ? {} : { compactionId: splice.compactionId }),
    ...(splice.startSeq === undefined ? {} : { startSeq: splice.startSeq }),
    ...(splice.summarySeq === undefined ? {} : { summarySeq: splice.summarySeq }),
    ...(splice.endSeq === undefined ? {} : { endSeq: splice.endSeq }),
    ...(splice.closeError === undefined ? {} : { closeError: splice.closeError }),
    replacementSeq: splice.replacementSeq,
    lastSeqBeforeBlock: splice.lastSeqBeforeBlock,
    shadowedRange: { start: cut.startSeq, end: cut.endSeq },
    shadowedNodes: cut.shadowedSeqs.length,
    putNodes: cut.putSeqs.length,
    shadowedTokenCount: splice.shadowedTokenCount,
    replacementTokenCount: splice.replacementTokenCount,
    startIdx: cut.startIdx,
    cutIdx: cut.cutIdx,
    cutBasis: cut.cutBasis,
    keptTurns: cut.keptTurns,
    reasoningItems: counts.reasoning,
    assistantItems: counts.assistant,
    userItems: counts.user,
    skillItems: counts.skill,
    checkpointItems: counts.checkpoint,
    actionItems: counts.action,
    removedWithoutRecall: cut.shadowedSeqs.length,
    ...tierState,
  });

  return {
    applied: true,
    shadowedTokenCount: splice.shadowedTokenCount,
    replacementTokenCount: splice.replacementTokenCount,
    racoonsBytes: splice.racoonsBytes,
    foldCount,
    chatCount: null,
    ...(finished === null ? {} : { finished }),
  };
}

export interface PreparedT3Summary {
  readonly cut: Extract<ReturnType<typeof planTieredCut>, { readonly ok: true }>;
  readonly capturedSurface: readonly number[];
  readonly generation: number;
  readonly replaceGeneration: number | undefined;
  readonly text: string;
  readonly protectedText: string;
}

export async function prepareT3Summary(input: ApplyT3SummaryInput,
  minimumSavedTokens?: number): Promise<PreparedT3Summary | null> {
  const { session, entry, tiered, turn, step, llm, journal, signal } = input;
  const sessionId = entry.sessionId;
  const capturedSurface = [...(session.surface?.nodes ?? [])];
  const generation = entry.compactionGeneration;
  const replaceGeneration = session.surface?.replaceGeneration;

  const plan = planTieredCut(session, tiered.keepReasoningTurns, entry.copyOriginBySeq,
    input.preserveHistory);
  if (!plan.ok) {
    journal('t3-summary-skipped', { sessionId, turn, step, tier: 't3', reason: plan.reason });
    return null;
  }
  const cut = input.preserveHistory ? { ...plan, endSeq: plan.foldedSeqs.at(-1)!,
    shadowedSeqs: plan.foldedSeqs, putSeqs: [] } : plan;

  const part = cut.priorSummaryCount + 1;
  let protectedText = '';
  let summaryBudget: number | undefined;
  if (input.preserveHistory) {
    const text = protectedSummaryText(session, cut.foldedSeqs, entry.copyOriginBySeq,
      keptNodeIdsOf(entry.keptUnits), input.barBytes);
    if (text === null) {
      journal('t3-summary-skipped', { sessionId, turn, step, tier: 't3', part,
        reason: 'protected-history-unavailable' });
      return null;
    }
    protectedText = text;
    const fixedText = withPutTail(wrapSummary(part, '.'), text);
    const quote = quoteTieredSpan({ session, turn, step, tier: 't3', part,
      startSeq: cut.startSeq, endSeq: cut.endSeq, shadowedSeqs: cut.shadowedSeqs, capturedSurface,
      replacementText: fixedText,
      ...(input.estimateMessage === undefined ? {} : { estimateMessage: input.estimateMessage }),
      ...(signal === undefined ? {} : { signal }),
    });
    summaryBudget = quote.ok ? quote.shadowedTokenCount - quote.replacementTokenCount
      - (minimumSavedTokens ?? 1) : 0;
    if (summaryBudget < 256) {
      journal('t3-summary-skipped', { sessionId, turn, step, tier: 't3', part,
        reason: 'insufficient-summary-budget', summaryBudget, minimumSavedTokens,
        ...(quote.ok ? { shadowedTokenCount: quote.shadowedTokenCount,
          replacementTokenCount: quote.replacementTokenCount } : {}),
      });
      return null;
    }
  } else if (minimumSavedTokens !== undefined) {
    let shadowedTokenCount = 0;
    for (const seq of cut.shadowedSeqs) {
      const event = session.eventAt?.(seq);
      if (event !== undefined) shadowedTokenCount += rowTokensOf(session, input.estimateMessage, event);
    }
    if (shadowedTokenCount <= minimumSavedTokens) {
      journal('t3-summary-skipped', { sessionId, turn, step, tier: 't3', part,
        reason: 'insufficient-prefix', shadowedTokenCount, minimumSavedTokens });
      return null;
    }
  }
  if (llm === undefined) {
    journal('t3-summary-skipped', {
      sessionId,
      turn,
      step,
      tier: 't3',
      part,
      reason: 'no-llm-service',
    });
    return null;
  }

  const built = buildT3ForkRequest(session as T3SummarySession, cut.prefixSeqs, part, signal, summaryBudget);
  if (!built.ok) {
    journal('t3-summary-skipped', {
      sessionId,
      turn,
      step,
      tier: 't3',
      part,
      reason: built.reason === 'no-header' ? 'no-fork-request' : built.reason,
      ...(built.reason === 'incomplete-projection'
        ? { missingSeqs: built.missingSeqs }
        : {}),
    });
    return null;
  }

  const result = await runT3Summary(llm, built.request, part, input.timeoutMs);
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
      ...(result.code === undefined ? {} : { code: result.code }),
    });
    return null;
  }
  return { cut, capturedSurface, generation, replaceGeneration, text: result.text, protectedText };
}

async function commitT3Summary(input: ApplyT2FoldInput, prepared: PreparedT3Summary,
  minimumSavedTokens?: number): Promise<TieredApplyResult> {
  const { session, entry, turn, step, journal, estimateMessage, flush, signal } = input;
  const { cut, capturedSurface, generation, replaceGeneration, text, protectedText } = prepared;
  const sessionId = entry.sessionId;
  const part = cut.priorSummaryCount + 1;
  if (entry.compactionGeneration !== generation
    || (minimumSavedTokens !== undefined && replaceGeneration !== session.surface?.replaceGeneration)) {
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
    replacementText: withPutTail(withPutTail(text, protectedText), putTextOf(session, cut.putSeqs)),
    ...(minimumSavedTokens === undefined ? {} : { minimumSavedTokens }),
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
      ...(minimumSavedTokens === undefined ? {} : { minimumSavedTokens }),
      ...(splice.priceSeq === undefined ? {} : { priceSeq: splice.priceSeq }),
      ...(splice.detail === undefined ? {} : { detail: splice.detail }),
    });
    return { applied: false };
  }

  const chatCount = countFoldedChat({
    session,
    estimateMessage,
    foldTokens: splice.replacementTokenCount,
  });

  journal('t3-summarized', {
    sessionId,
    turn,
    step,
    tier: 't3',
    part,
    wholeChatTokens: chatCount.tokens,
    wholeChatTokensSource: chatCount.source,
    priceSeq: splice.priceSeq,
    replacementSeq: splice.replacementSeq,
    lastSeqBeforeBlock: splice.lastSeqBeforeBlock,
    shadowedRange: { start: cut.startSeq, end: cut.endSeq },
    shadowedNodes: cut.shadowedSeqs.length,
    putNodes: cut.putSeqs.length,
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
    foldCount: null,
    chatCount,
  };
}

export async function applyT3Summary(input: ApplyT3SummaryInput): Promise<TieredApplyResult> {
  const minimumSavedTokens = input.preserveHistory ? input.minimumSavedTokens ?? 1 : undefined;
  const prepared = await prepareT3Summary(input, minimumSavedTokens);
  return prepared === null ? { applied: false } : commitT3Summary(input, prepared, minimumSavedTokens);
}

export async function runTieredBoundary(input: RunTieredBoundaryInput): Promise<TieredBoundaryOutcome> {
  const {
    entry, turn, step, reading, estimate, prefix, windowSource, target, journal,
  } = input;

  const latch = entry.pruneTrigger.snapshot();
  const readingScale: 'host' | 'local' = input.readingScale
    ?? 'local';
  const decision: TierDecision = reading === null
    ? { fired: false, tier: null, reason: 'stood-down' }
    : entry.pruneTrigger.observeTier(reading, { billed: readingScale === 'host' });
  const tierState = entry.pruneTrigger.tierState;
  if (reading !== null) {
    if (readingScale === 'host') entry.hostReadingSeen = true;
    if (decision.fired || decision.reason === 'baseline') entry.latchBaselineScale = readingScale;
  }

  const hostPointTokens = input.hostPointTokens ?? null;
  const effectiveTarget = t1TargetOf(latch.lastFireUsage, entry.pruneTrigger.barTokens,
    entry.windowTokens, entry.pruneTrigger.tierLineTokens);
  journal('prune-threshold', {
    sessionId: entry.sessionId,
    estimatedTokens: reading ?? estimate.totalTokens,
    billedPromptTokens: entry.billedPromptTokens,
    contentTokens: estimate.contentTokens,
    prefixTokens: estimate.prefixTokens,
    estimate: prefix === null ? 'content' : 'content+prefix',
    barReading: input.readingSource ?? (readingScale === 'local' ? 'local-estimate' : 'host-probe'),
    threshold: entry.pruneTrigger.threshold,
    window: entry.windowTokens,
    windowSource,
    skipAt: entry.pruneTrigger.skipThreshold,
    postPassStopAt: entry.pruneTrigger.postPassStopLine,
    latch,
    crossed: decision.fired,
    tier: decision.tier,
    tierReason: decision.reason,
    rearmAt: effectiveTarget === null ? null : effectiveTarget.rearmAt,
    hostPoint: hostPointTokens,
    ...(effectiveTarget === null || !effectiveTarget.capped ? {} : { rearmCapped: true }),
    t1Count: tierState.t1Count,
    t2Count: tierState.t2Count,
    t1Failed45: tierState.t1Failed45,
    t2Queued: tierState.t2Queued,
    ...(reading === null ? { deferred: 'awaiting-host-reading' } : {}),
    ...(input.firstHostReading === true ? { firstHostReading: true } : {}),
  });

  if (reading === null) {
    return { decision, pendingT1: false, rearmAt: effectiveTarget?.rearmAt ?? null,
      rearmCapped: effectiveTarget?.capped ?? false };
  }

  if (!decision.fired) {
    const setsExcursion = decision.reason === 'below-bar' && !latch.belowSinceFire;
    if ((decision.reason === 'baseline' || setsExcursion) && target !== undefined) {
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

  return { decision, pendingT1: false, rearmAt: effectiveTarget?.rearmAt ?? null,
    rearmCapped: effectiveTarget?.capped ?? false };
}

interface SpliceFinishInput {
  readonly session: DshMountSession;
  readonly entry: RacoonsSessionEntry;
  readonly estimate: ContentEstimate;
  readonly prefix: RequestPrefix | null;
  readonly target: ResolvedRacoonsStorage | undefined;
  readonly journal: MountJournal;
  readonly syncPass: RunHijackPointInput['syncPass'];
  readonly measureRequest: RunHijackPointInput['measureRequest'];
  readonly probeHostCount?: RunHijackPointInput['probeHostCount'];
}

interface SpliceFinishOutcome {
  readonly estimate: ContentEstimate;
  readonly measurement: { readonly reading: number; readonly scale: 'host' | 'local' } | null;
  readonly hostCount: HostCountRow;
}

async function finishHijackSplice(input: SpliceFinishInput,
  racoonsBytes: TieredSpliceByteFacts, tier: 't2' | 't3',
  automaticFold = false, retainedLine?: number): Promise<SpliceFinishOutcome> {
  const { session, entry, prefix, target, journal, syncPass, measureRequest } = input;
  entry.billedPromptTokens = null;

  entry.lastAssistantOutputTokens = null;
  entry.compactionGeneration += 1;
  if (target !== undefined) {
    addCrematedSums(target, entry.sessionId, tier, {
      shadowed: racoonsBytes.shadowedByteCount,
      replacement: racoonsBytes.replacementByteCount,
      superseded: racoonsBytes.supersededReplacementBytes,
      removals: racoonsBytes.removalCount,
    }, journal);
  }
  let postEstimate: ContentEstimate | null = null;
  try {
    syncPass(entry, session);
    const measured = measureRequest(entry, await entry.port.snapshot(), prefix);
    if (validReading(measured.totalTokens)) postEstimate = measured;
  } catch {
  }
  const localReading = postEstimate?.totalTokens ?? null;
  const hostCount = await hostCountRowOf(input.probeHostCount, localReading ?? 0);
  const postReading = hostCount.hostCount ?? localReading;
  const postScale = hostCount.hostCount === null ? 'local' : 'host';
  if (postScale === 'host') entry.hostReadingSeen = true;
  if (tier === 't2') {
    entry.pruneTrigger.noteT2FoldCompleted();
    if (automaticFold && postReading !== null) {
      const decision = entry.pruneTrigger.observeTier(postReading, {
        billed: postScale === 'host', armFromEstimate: true,
      });
      if (decision.reason === 'baseline') entry.latchBaselineScale = postScale;
    }
  } else {
    const postTokens = postReading ?? input.estimate.totalTokens;
    const stored = entry.pruneTrigger.noteTierSpliceCompleted(postTokens, postScale === 'host');
    if (stored) entry.latchBaselineScale = postScale;
    const t3SoftLine = retainedLine ?? entry.pruneTrigger.t3SoftLine;
    if (t3SoftLine !== null && postTokens >= t3SoftLine) {
      entry.t3RetainedPrefixAboveHostPoint = true;
      entry.t3ArmWindowTokens = entry.windowTokens;
      entry.pruneTrigger.noteT3ResultOverShare(postTokens, postScale === 'host');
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
  return {
    estimate: postEstimate ?? input.estimate,
    hostCount,
    measurement: postReading === null ? null : { reading: postReading, scale: postScale },
  };
}

export function retainedPrefixArmApplies(
  entry: Pick<RacoonsSessionEntry,
    't3RetainedPrefixAboveHostPoint' | 't3ArmWindowTokens' | 'windowTokens'>,
): boolean {
  if (!entry.t3RetainedPrefixAboveHostPoint) return false;
  if (entry.t3ArmWindowTokens === null || entry.windowTokens === null) return true;
  return entry.t3ArmWindowTokens === entry.windowTokens;
}

export function lowerRetainedPrefixArm(
  entry: Pick<RacoonsSessionEntry, 't3RetainedPrefixAboveHostPoint' | 't3ArmWindowTokens'>,
): void {
  entry.t3RetainedPrefixAboveHostPoint = false;
  entry.t3ArmWindowTokens = null;
}
export function foldReachesLine(postFoldTokens: number, softLine: number): boolean {
  return postFoldTokens < softLine;
}

export async function runHijackPoint(input: RunHijackPointInput): Promise<HijackOutcome> {
  const {
    session, entry, tiered, turn, step, reading: prePassReading, estimate, prefix, llm, target,
    journal, syncPass, measureRequest, estimateMessage, flush, signal, timeoutMs,
  } = input;
  const { windowTokens, thresholdTokens, source, reason, gateReading } = input.hijack;
  const sessionId = entry.sessionId;
  const manual = input.manual;

  const queued = entry.pruneTrigger.consumeT2Queue();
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
        manual: { queued, postFoldTokens: null, savedTokens: 0, wholeChatTokens: 0,
          wholeChatTokensSource: 'chars-over-four',
          softLine: null, t3SoftLine: null,
          written: false, reason: 'no-soft-line', tier3: null } };
    }
    return { tier: null, spliced: false, estimate, t1Failed: true };
  }
  const t3SoftLine = entry.pruneTrigger.t3SoftLine;

  const forced = input.runForcedT1 === undefined ? null : await input.runForcedT1();
  const forcedFailed = forced !== null && !forced.ok;
  const priorT1Unfinished = forced === null && input.t1PassFinished === false;
  if (forcedFailed || priorT1Unfinished) {
    entry.pruneTrigger.noteForcedT1Failed();
    if (target !== undefined) {
      writePruneRound(target, entry.pruneRounds, journal, sessionId,
        storedTriggerOf(entry));
    }
    journal(manual === undefined ? 'tier-hijack' : 'cremate-command', {
      sessionId, turn, step, tier: 't1', source,
      reading: prePassReading, threshold: thresholdTokens, window: windowTokens,
      ...(gateReading === undefined ? {} : { gateReading }),
      decision: 't1-failed',
      reason: forcedFailed ? 'the forced tier-1 pass did not finish'
        : 'the tier-1 pass did not finish',
      forcedT1: forcedFailed,
      ...(manual === undefined ? {} : { item: manual.label, queued }),
    });
    return { tier: null, spliced: false, estimate, t1Failed: true };
  }
  const postPassReading = forced !== null && forced.ok && forced.reading !== null
    ? forced.reading : null;
  const reading = postPassReading ?? prePassReading;
  const readingScale: 'host' | 'local' = postPassReading !== null
    ? (forced?.source === 'host' ? 'host' : 'local')
    : input.hijack.source === 'host' ? 'host' : 'local';

  const t1Finished = forced !== null
    ? forced.ok && postPassReading !== null
    : input.t1PassFinished === true;
  const tierOneSufficed = t1Finished && reading < softLine;
  if (tierOneSufficed && manual === undefined) {
    journal('tier-hijack', {
      sessionId, turn, step, source, reading, threshold: thresholdTokens, window: windowTokens,
      softLine, decision: 't1-sufficient', forcedT1: forced !== null,
      ...(gateReading === undefined ? {} : { gateReading }),
      ...(reason === undefined ? {} : { fallbackReason: reason }),
    });
    return { tier: null, spliced: false, estimate };
  }

  const quote = quoteT2Fold({
    session,
    tiered,
    ...(input.barBytes === undefined ? {} : { barBytes: input.barBytes }),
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
  const escalation: 't3-line' | null = postFoldTokens === null
    ? null
    : foldReachesLine(postFoldTokens, softLine)
      ? (t3SoftLine !== null && postFoldTokens >= t3SoftLine ? 't3-line' : null)
      : null;
  const automatic = manual === undefined;
  // Over the tier-3 line no card is written; tier 3 runs directly.
  const afterCardTokens = quote.ok ? quote.afterCardTokens : null;
  const cardOverT3Line = afterCardTokens !== null && t3SoftLine !== null
    && afterCardTokens >= t3SoftLine;
  const writeT2 = quote.ok && !(automatic && cardOverT3Line);

  let report: ManualT2Report | null = manual === undefined ? null : {
    queued,
    postFoldTokens,
    savedTokens: quote.ok
      ? quote.shadowedTokenCount - quote.replacementTokenCount : 0,
    wholeChatTokens: quote.ok
      ? quote.chatCount.tokens : 0,
    wholeChatTokensSource: quote.ok ? quote.chatCount.source : 'chars-over-four',
    softLine,
    t3SoftLine,
    written: writeT2,
    reason: quote.ok ? '' : quote.reason,
    tier3: null,
  };
  journal(manual === undefined ? 'tier-hijack' : 'cremate-command', {
    sessionId, turn, step,
    source, reading, threshold: thresholdTokens, window: windowTokens,
    softLine,
    t3SoftLine,
    postFoldTokens,
    afterCardTokens,
    ...(quote.ok ? { wholeChatTokens: quote.chatCount.tokens,
      wholeChatTokensSource: quote.chatCount.source } : {}),
    ...(gateReading === undefined ? {} : { gateReading }),
    ...(manual === undefined ? {} : { item: manual.label, queued }),
    decision: writeT2 ? 'write-t2' : 'run-t3',
    ...(cardOverT3Line ? { reason: 't2-card-over-t3-line' } : quote.ok ? {} : { reason: quote.reason }),
    ...(escalation === null ? {} : { escalation }),
    ...(!automatic && writeT2 && postFoldTokens !== null
      && t3SoftLine !== null && postFoldTokens >= t3SoftLine
      ? { nextDecision: 'measured-reading' } : {}),
    forcedT1: forced !== null,
    ...(tierOneSufficed ? { t1Sufficient: true } : {}),
    ...(reason === undefined ? {} : { fallbackReason: reason }),
  });
  const runTierThree = async (
    t3Reading: number,
    t3Scale: 'host' | 'local',
    written: ManualT2Report | null,
    refused: ManualT2Report | null,
    refusedEstimate: ContentEstimate,
  ): Promise<HijackOutcome> => {
    entry.pruneTrigger.noteT3HijackAttempted();
    if (target !== undefined) {
      writePruneRound(target, entry.pruneRounds, journal, sessionId, storedTriggerOf(entry));
    }
    const applied = await applyT3Summary({
      session,
      entry,
      tiered,
      ...(automatic && input.preserveHistory ? {
        preserveHistory: true, barBytes: input.barBytes,
        ...(readingScale === 'host' ? { minimumSavedTokens: Math.max(
          Math.ceil(thresholdTokens * 0.05), reading - Math.floor(thresholdTokens * 0.90)),
        } : {}),
      } : {}),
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
      const finished = await finishHijackSplice(input, applied.racoonsBytes, 't3');
      const summary = written === null || applied.chatCount === null ? written
        : { ...written,
            wholeChatTokens: applied.chatCount.tokens,
            wholeChatTokensSource: applied.chatCount.source,
            savedTokens: applied.shadowedTokenCount - applied.replacementTokenCount };
      return { tier: 't3', spliced: true, estimate: finished.estimate,
        ...(summary === null ? {} : { manual: summary }) };
    }
    return { tier: 't3', spliced: false, estimate: refusedEstimate,
      ...(refused === null ? {} : { manual: refused }) };
  };

  if (!writeT2) {
    if (automatic && quote.ok) {
      return runTierThree(reading, readingScale, null, null, estimate);
    }
    journal('t2-fold-skipped', {
      sessionId, turn, step, tier: 't2',
      ...(quote.ok ? {} : { reason: quote.reason }),
      postFoldTokens, softLine,
      ...(t3SoftLine === null ? {} : { t3SoftLine }),
    });
    if (automatic) {
      if (target !== undefined) {
        writePruneRound(target, entry.pruneRounds, journal, entry.sessionId,
          storedTriggerOf(entry));
      }
      return { tier: 't2', spliced: false, estimate };
    }
  } else {
    const applied = await applyFold({
      session,
      entry,
      tiered,
      ...(input.barBytes === undefined ? {} : { barBytes: input.barBytes }),
      turn,
      step,
      journal,
      ...(estimateMessage === undefined ? {} : { estimateMessage }),
      ...(flush === undefined ? {} : { flush }),
      ...(signal === undefined ? {} : { signal }),
      tierLine: t3SoftLine,
      countDecidesTier3: automatic,
    }, input);
    if (applied.applied) {
      const foldedEstimate = applied.finished?.estimate ?? estimate;
      return { tier: 't2', spliced: true, estimate: foldedEstimate,
        ...(report === null ? {} : { manual: report }) };
    }
    if (report !== null) {
      report = { ...report, written: false, reason: 'write-refused' };
    }
  }

  return runTierThree(reading, readingScale,
    report === null ? null : { ...report, tier3: 'written' as const },
    report === null ? null : { ...report, tier3: 'refused' as const },
    estimate);
}

export interface RunTierThreeInput {
  readonly session: DshMountSession;
  readonly entry: RacoonsSessionEntry;
  readonly tiered: TieredCompactionConfig;
  readonly preserveHistory?: boolean;
  readonly barBytes?: number;
  readonly turn: number;
  readonly step: number;
  readonly reading: number;
  readonly readingScale: 'host' | 'local';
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
  readonly timeoutMs?: number;
}

export async function applyPrefetchedTierThree(input: RunTierThreeInput,
  prepared: PreparedT3Summary, thresholdTokens: number, minimumSavedTokens: number,
  probeHostCount: NonNullable<SpliceFinishInput['probeHostCount']>): Promise<SpliceFinishOutcome | null> {
  const applied = await commitT3Summary(input, prepared, minimumSavedTokens);
  if (!applied.applied) return null;
  input.entry.pruneTrigger.noteT3HijackAttempted();
  return finishHijackSplice({ ...input, probeHostCount }, applied.racoonsBytes, 't3', false, thresholdTokens);
}

export async function runQueuedTierThree(input: RunTierThreeInput): Promise<HijackOutcome> {
  const {
    session, entry, tiered, turn, step, reading, readingScale, estimate, prefix, llm, target,
    journal, syncPass, measureRequest, signal, timeoutMs,
  } = input;
  if (!entry.pruneTrigger.tierThreePending) {
    return { tier: null, spliced: false, estimate };
  }
  const sessionId = entry.sessionId;
  const softLine = entry.pruneTrigger.t2SoftLine;
  entry.pruneTrigger.noteT3HijackAttempted();
  if (target !== undefined) {
    writePruneRound(target, entry.pruneRounds, journal, sessionId, storedTriggerOf(entry));
  }
  journal('tier-hijack', {
    sessionId, turn, step, tier: 't3', source: readingScale, reading,
    softLine,
    t3SoftLine: entry.pruneTrigger.t3SoftLine,
    decision: 'run-t3',
    reason: 'post-fold-line',
  });
  const applied = await applyT3Summary({
    session,
    entry,
    tiered,
    ...(input.preserveHistory ? { preserveHistory: true, barBytes: input.barBytes } : {}),
    turn,
    step,
    llm,
    journal,
    ...(input.estimateMessage === undefined ? {} : { estimateMessage: input.estimateMessage }),
    ...(input.flush === undefined ? {} : { flush: input.flush }),
    ...(signal === undefined ? {} : { signal }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  if (applied.applied) {
    const finished = await finishHijackSplice(input, applied.racoonsBytes, 't3');
    return { tier: 't3', spliced: true, estimate: finished.estimate };
  }
  if (target !== undefined) {
    writePruneRound(target, entry.pruneRounds, journal, sessionId, storedTriggerOf(entry));
  }
  return { tier: 't3', spliced: false, estimate };
}
