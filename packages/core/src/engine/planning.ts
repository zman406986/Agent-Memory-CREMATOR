import { EpisodeTracker } from '../episodes/tracker.js';
import type { Episode } from '../episodes/types.js';
import { pruneVerdicts, pruneWindow } from '../guard/checks-verdicts.js';
import { computeFreshZone } from '../guard/fresh-zone.js';
import type { PruneRemoval } from '../prune/pass-merge.js';
import { isProofRuleId } from '../rules/types.js';
import type { Note, Operation, ProofKind, Removal, RulePlan } from '../rules/types.js';
import type { LineRange } from '../types/identity.js';
import type { SessionSnapshot } from '../types/transcript.js';
import type { ProcessingUnit } from '../units/types.js';
import { planVerdictApplication } from '../verdicts/plan.js';
import type { VerdictBatch } from '../verdicts/types.js';
import { estimatedContentTokens, judgeWindow, unitsFromWindow } from './protocol.js';
import { planForget } from './forget.js';
import type { EngineInput, EngineOptions } from './types.js';

export function detectEpisodes(options: EngineOptions, snapshot: SessionSnapshot): readonly Episode[] {
  return new EpisodeTracker({ noNewPathSteps: options.config.thresholds.episodeNoNewPathSteps }).detect({
    sessionId: snapshot.sessionId,
    results: snapshot.nodes.filter(node => node.kind === 'tool-result'),
    currentStepOrdinal: snapshot.currentStepOrdinal,
    completedThroughTurnOrdinal: snapshot.completedThroughTurnOrdinal,
  });
}

/**
 * Verdict state to operations. There is no rule pass: a prune event is the
 * application of one merged pass document, so `options.rules` never see it and
 * `RuleContext` carries no protocol state (design-protocol §3).
 */
export function planVerdicts(
  snapshot: SessionSnapshot, units: readonly ProcessingUnit[], batch: VerdictBatch,
): RulePlan[] {
  // ADR-0079: a scope unit is judged by the pass's merge and withheld there; it
  // must never reach the planner. Its node is not a tool result, so the guard's
  // candidate builder would refuse the WHOLE plan and lose every tool-result
  // removal in the same pass. `judgeWindow` applies the same lock again.
  const removable = units.filter(unit => unit.apply !== "withheld");
  // `nodes` is what makes a `keeplines` verdict plannable: the planner resolves
  // line spans to byte ranges from the authoritative node bytes, never from the
  // answer's own arithmetic.
  const plan = planVerdictApplication({
    state: judgeWindow(removable, batch), baseRevision: snapshot.revision, nodes: snapshot.nodes,
  });
  return plan === null ? [] : [plan];
}

/**
 * A prune pass's merged document to operations (ISSUE-022 chunk 4; ADR-0009).
 * The pass has already asked the model; the engine never does. Its removals are
 * read as one verdict batch over exactly the units the document names, so every
 * removal in the pass lands in one plan and therefore in one checkpoint-revert.
 * A stale document (a unit whose bytes changed) plans the units still present;
 * the guard refuses the event rather than this helper inventing one.
 *
 * The document also carries the superseded-read dedupe's removals (ADR-0037). They
 * are byte facts, not judged answers, so they plan as `proof` operations beside
 * the verdict plan and reach the same `guardAndApply`: one `applyApplication`,
 * one `revert-applied`, one intent — the single checkpoint-revert the record
 * depends on.
 */
export function planPrune(
  options: EngineOptions, snapshot: SessionSnapshot,
  event: Extract<EngineInput, { readonly kind: 'prune' }>,
): RulePlan[] {
  const units = unitsFromWindow(
    snapshot, options.sessionId, options.config.protocol.barBytes, pruneWindow(event),
  );
  return [
    ...planVerdicts(snapshot, units, pruneVerdicts(event)),
    ...planDedupeProofs(snapshot, units, event.verdicts.removals),
  ];
}

/**
 * The dedupe's removals, both classes, as one proof plan per rule (ADR-0037 §4).
 * Each removal becomes exactly the shape `planProofs` emits: one removal over
 * the unit's own span, one `proof-receipt` note naming path, ranges and — after
 * the archive is minted — a recall id, and one `proof` operation. Nothing is
 * described and nothing is narrowed, because a dedupe removal is a byte fact the
 * guard re-derives and never a judgment.
 *
 * A removal whose unit the snapshot no longer holds is dropped, exactly as a
 * stale verdict is: the guard refuses the removals it can see, and this helper
 * never invents a unit. A rule that is not a proof kind is dropped too: the
 * document's class names are declared for later phases, and only a class whose
 * guard exists may plan a burn. One plan per rule id, because the guard's
 * operation check allows one plan per rule.
 */
function planDedupeProofs(
  snapshot: SessionSnapshot, units: readonly ProcessingUnit[],
  removals: readonly PruneRemoval[],
): RulePlan[] {
  const byUnit = new Map(units.map(unit => [unit.id, unit] as const));
  const order: ProofKind[] = [];
  const planned = new Map<ProofKind, {
    readonly removals: Removal[]; readonly notes: Note[]; readonly operations: Operation[];
  }>();
  for (const removal of removals) {
    if (removal.origin !== 'dedupe') continue;
    if (!isProofRuleId(removal.rule)) continue;
    const unit = byUnit.get(removal.unitId);
    if (unit === undefined) continue;
    const proofKind: ProofKind = removal.rule;
    let plan = planned.get(proofKind);
    if (plan === undefined) {
      plan = { removals: [], notes: [], operations: [] };
      planned.set(proofKind, plan);
      order.push(proofKind);
    }
    const removalId = `dedupe:${unit.id}`;
    const noteId = `dedupe-receipt:${unit.id}`;
    const title = proofKind === "call-echo"
      ? `call echo ${unit.path ?? unit.nodeId}`
      : `superseded snapshot ${unit.path ?? unit.nodeId}`;
    plan.removals.push({ id: removalId, title,
      sources: [{ source: { ...unit.source }, ranges: [{ ...unit.span.byteRange }] }] });
    plan.notes.push({ id: noteId, kind: 'proof-receipt', proofKind, removalId,
      unitId: unit.id, path: unit.path ?? unit.nodeId, ranges: dedupeReceiptRanges(unit) });
    plan.operations.push({ kind: 'proof', proofKind, removalId, unitId: unit.id, noteId });
  }
  return order.map(proofKind => {
    const plan = planned.get(proofKind);
    return { ruleId: proofKind, baseRevision: snapshot.revision,
      removals: plan?.removals ?? [], notes: plan?.notes ?? [],
      operations: plan?.operations ?? [] };
  });
}

/**
 * The lines a dedupe receipt names: the burned span, and nothing when the whole
 * node left. The guard re-derives the same set (`guard/checks-proofs.ts`), so a
 * receipt that named another range is refused there.
 */
function dedupeReceiptRanges(unit: ProcessingUnit): readonly LineRange[] {
  const { byteRange } = unit.span;
  const wholeNode = byteRange.startByte === 0 && byteRange.endByteExclusive === unit.source.byteLength;
  return wholeNode || unit.span.lineRange === null ? [] : [unit.span.lineRange];
}

export function planApplication(
  options: EngineOptions, input: EngineInput, snapshot: SessionSnapshot,
  episodes: readonly Episode[], sealedEpisodeIds: readonly string[], nowMs: number,
): RulePlan[] {
  // Prune and forget inputs route to their own planners, never to
  // `options.rules`: a pass document and a human request are applications, not
  // byte proofs (design-protocol §3; ISSUE-045 chunk C1).
  if (input.kind === 'prune') return planPrune(options, snapshot, input);
  if (input.kind === 'forget') return planForget(options, snapshot, input.request);
  const freshZone = computeFreshZone(snapshot, options.config);
  // The same arithmetic `estimatedContentTokens` exports, which the mount's
  // half-window trigger also uses: one definition (CRITIC-022 P3 #15). Core
  // holds no wire capture, so this reading is transcript content only; the
  // mount's trigger adds the captured system+tools prefix (ADR-0009 §Amendment
  // 2026-10-24).
  const estimated = estimatedContentTokens(options.meter, snapshot, null, null);
  const reserved = new Set<string>();
  const plans: RulePlan[] = [];
  for (const rule of options.rules) {
    try {
      const plan = rule.plan(structuredClone({
        input, snapshot, capabilities: options.capabilities, config: options.config,
        freshZone, episodes, sealedEpisodeIds, reservedNodeIds: [...reserved],
        estimatedContentTokens: estimated, latestUsage: options.meter.latest(), nowMs,
      }));
      if (plan === null) continue;
      const copy = structuredClone(plan);
      for (const removal of copy.removals) {
        for (const source of removal.sources) reserved.add(source.source.nodeId);
      }
      // Guard qualifies removal/note IDs by ruleId while building the candidate.
      plans.push(copy.ruleId === rule.id ? copy
        : { ...copy, baseRevision: `${snapshot.revision}:invalid-rule` });
    } catch {
      // A throwing/malformed rule rejects every plan through the ordinary guard path.
      plans.push({ ruleId: rule.id, baseRevision: `${snapshot.revision}:invalid`,
        removals: [], notes: [], operations: [] });
    }
  }
  return plans;
}
