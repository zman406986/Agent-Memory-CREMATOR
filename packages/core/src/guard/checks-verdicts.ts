import type { RulePlan } from "../rules/types.js";
import { isProofRuleId } from "../rules/types.js";
import type { EngineInput } from "../engine/types.js";
import type { PruneL1Removal, PruneL2Removal } from "../prune/pass-merge.js";
import type { LineRange, RemovalId, UnitId } from "../types/identity.js";
import type { TranscriptNode } from "../types/transcript.js";
import { UnitTracker } from "../units/tracker.js";
import type { ProcessingUnit } from "../units/types.js";
import {
  deriveVerdictRemoval, keepsEveryLine, normalizeKeptSpans, receiptLabelFor, VERDICT_RULE_ID,
} from "../verdicts/plan.js";
import type { KeptLineSpan, Verdict, VerdictBatch } from "../verdicts/types.js";
import type { CheckContext } from "./context.js";
import { reporter } from "./context.js";

/**
 * The prune pass's guard checks (design-protocol §3, §5 Slice 2; the
 * three-action format is ISSUE-017's).
 *
 * The guard re-derives every claim in a verdict plan from the snapshot and the
 * pass document. It never trusts the planner's arithmetic: a `keeplines`
 * removal must be the complement of the kept spans inside the unit, computed
 * here from the node's own line offsets. Perturbing one span therefore breaks
 * the plan.
 *
 * This check never looks at a descriptor's length: the owner ruled on
 * 2026-12-08 that the product accepts any length (ADR-0124). What it does check
 * is the answer's shape, and a shape it cannot read rejects the whole pass.
 *
 * A verdict plan applies on a prune pass and only there; it is the application
 * of one merged pass document, not a rule pass. The document is read as one
 * batch by `pruneVerdicts`, and its membership window is every unit the
 * document names (`pruneWindow`), because the event's own `window` is the token
 * bound it was planned against.
 */
export function checkVerdicts(c: CheckContext, plans: readonly RulePlan[]): void {
  const verdictPlans = plans.filter(plan => plan.ruleId === VERDICT_RULE_ID);
  const input = c.value.input;
  if (input.kind !== "prune") {
    // A verdict plan outside a prune event is a rule trying to cast a vote.
    for (const plan of verdictPlans) {
      reporter(c, plan.ruleId, null)("invalid-plan",
        "A decision plan applies only on a cremation pass");
    }
    return;
  }
  const batch: unknown = pruneVerdicts(input);
  if (!isBatch(batch)) {
    reporter(c, VERDICT_RULE_ID, null)("invalid-plan",
      "A cremation event must have a round and a list of decisions");
    return;
  }
  if (input.window !== null && (!Number.isSafeInteger(input.window) || input.window <= 0)) {
    // A named window must be a real bound. `null` is the unknown-window pass and
    // is accepted (ADR-0130): the removals are already decided, and the guard
    // re-derives them from the snapshot's bytes, not from the window.
    reporter(c, VERDICT_RULE_ID, null)("invalid-plan",
      "A cremation event names a positive context window or none at all");
  }
  for (const plan of plans) {
    // A proof plan on a prune pass is the superseded-read dedupe's (ADR-0037): its
    // removals are byte facts the proof lane re-derives, not votes. Every other
    // foreign rule id is still a rule trying to cast one.
    if (plan.ruleId !== VERDICT_RULE_ID && !isProofRuleId(plan.ruleId)) {
      reporter(c, plan.ruleId, null)("wrong-rule",
        "A cremation event holds decision plans and the proofs it re-derives only");
    }
  }
  const units = windowUnits(c, pruneWindow(input));
  // A prune pass numbers its own indices from one, so its first pass is round 1.
  const pointed = batch.round >= 1;
  if (!pointed) {
    reporter(c, VERDICT_RULE_ID, null)("invalid-plan",
      "A decision batch must name the pass round it settles");
  }

  const answered = new Map<UnitId, Verdict>();
  for (const raw of batch.verdicts) {
    const verdict = readVerdict(raw);
    if (verdict === null) {
      reporter(c, VERDICT_RULE_ID, null)("invalid-plan",
        "A decision needs a unit id, one of keepall/keeplines/forgetall, its payload and an integral round");
      continue;
    }
    const unit = units.get(verdict.unitId);
    if (answered.has(verdict.unitId)) {
      reporter(c, VERDICT_RULE_ID, null)("conflicting-operations",
        "One unit has more than one decision", unit?.nodeId ?? null);
      continue;
    }
    answered.set(verdict.unitId, verdict);
    if (unit === undefined) {
      reporter(c, VERDICT_RULE_ID, null)("unknown-unit", "A decision names a unit outside the window");
    }
    if (pointed && (verdict.answeredInRound < 1 || verdict.answeredInRound > batch.round)) {
      reporter(c, VERDICT_RULE_ID, null)("unknown-unit",
        `The decision answers round ${String(verdict.answeredInRound)}, which this pass never assigned`,
        unit?.nodeId ?? null);
    }
    checkAnswerShape(c, verdict, unit);
  }

  const forgotten = new Set<UnitId>();
  for (const plan of verdictPlans) {
    plan.operations.forEach((op, index) => {
      // A non-verdict operation under this rule id is `wrong-rule`, already
      // reported by `checkOperations`; this check speaks for verdict removals.
      if (op.kind !== "verdict") return;
      const report = reporter(c, plan.ruleId, index);
      const unit = units.get(op.unitId);
      if (unit === undefined) {
        report("unknown-unit", "A decision removal names a unit outside the window");
        return;
      }
      if (forgotten.has(op.unitId)) {
        report("conflicting-operations", "A unit is forgotten more than once", unit.nodeId);
        return;
      }
      forgotten.add(op.unitId);
      const verdict = answered.get(op.unitId);
      if (verdict === undefined) {
        report("incomplete-verdicts", "A forgotten unit has no decision in this batch", unit.nodeId);
        return;
      }
      if (verdict.action === "keepall") {
        report("invalid-plan", "A keepall decision cannot produce a removal", unit.nodeId);
        return;
      }
      const expected = deriveVerdictRemoval(unit, verdict, nodeBytesOf(c, unit));
      if (expected === null || !declaresExactly(plan, op.removalId, unit, expected.byteRanges)) {
        report("invalid-plan",
          "A decision removal must archive exactly the ranges its answer gives up", unit.nodeId);
        return;
      }
      // The receipt is the only model-facing artifact a verdict produces. Its
      // label is the clamped descriptor for forgetall and null for keeplines;
      // its ranges name what was removed, never what was kept.
      const receipt = plan.notes.find(note => note.id === op.noteId);
      if (receipt === undefined || receipt.kind !== "receipt") return; // `checkOperations` speaks.
      if (receipt.path !== (unit.path ?? unit.nodeId)) {
        report("invalid-note", "A tombstone names a path other than its unit's", unit.nodeId);
      }
      if (receipt.label !== receiptLabelFor(verdict)) {
        report("invalid-note", "The tombstone differs from the one the decision gave", unit.nodeId);
      }
      if (!sameLines(receipt.ranges, expected.receiptRanges)) {
        report("invalid-note", "A tombstone names ranges other than the ones the answer gives up", unit.nodeId);
      }
    });
  }
  for (const [unitId, verdict] of answered) {
    if (verdict.action === "keepall" || forgotten.has(unitId)) continue;
    const unit = units.get(unitId);
    if (unit === undefined) continue; // Already reported as `unknown-unit`.
    // ADR-0131: a decision this pass turned into no removal is ignored, never a
    // refused pass. Nothing is removed for the row, the rest of the answer
    // applies as it stands, and the mount writes one journal row naming it. A
    // `keeplines` that keeps every line is the answer's own keep and is named
    // as a keep, not as an ignored row.
    c.unapplied.push({ unitId, action: verdict.action,
      keepsWhole: keepsEveryLine(verdict, unit) });
  }
}

/**
 * The answer's own shape, independent of any plan. A `keeplines` or
 * `forgetlines` answer must name legal spans: naming none is a `forgetall`
 * without a descriptor, and a `forgetlines` naming every line is one too, and
 * both are refused rather than reinterpreted (ISSUE-017 §3; ADR-0026 §5). A
 * `keeplines` naming every line is the third side of that rule and is NOT a
 * refusal: it is a keep, and ADR-0131 reads it as one, so the row is listed in
 * the context's `unapplied` and nothing is removed for it. An out-of-bounds
 * span is refused, never clamped. Which side a named span falls on depends on
 * the action; the validation of the NAMED spans is the same arithmetic either
 * way. A `forgetall` descriptor has no length rule: any length is accepted
 * (ADR-0124).
 *
 * ADR-0127: a `keeplines` whose span ends past the unit's last line is the
 * answer gate's whole-row case and is answered before a plan exists; a plan that
 * still carries one is a plan defect, and refusing it leaves the row whole,
 * which is the outcome that record names. Its sentence says so instead of
 * claiming a clamp that never happens. `forgetlines` is a removal and keeps the
 * arithmetic refusal by its own wording.
 */
function checkAnswerShape(c: CheckContext, verdict: Verdict, unit: ProcessingUnit | undefined): void {
  if (verdict.action !== "keeplines" && verdict.action !== "forgetlines") return;
  const named = normalizeKeptSpans(verdict.ranges);
  const name = verdict.action;
  if (named === null) {
    reporter(c, VERDICT_RULE_ID, null)("invalid-line-span",
      `A ${name} decision needs spans of at least one line, each within its own bounds`,
      unit?.nodeId ?? null);
    return;
  }
  if (named.length === 0) {
    // `keeplines`' wording is pinned by its own tests; the mirror names its own
    // degenerate case in its own words.
    reporter(c, VERDICT_RULE_ID, null)("invalid-line-span",
      name === "keeplines"
        ? "A keeplines decision that keeps no line is a forgetall without a descriptor; it must name spans"
        : "A forgetlines decision that names no line gives up nothing; it must name spans",
      unit?.nodeId ?? null);
    return;
  }
  if (unit === undefined) return; // Already reported as `unknown-unit`.
  const lines = unit.span.lineRange;
  if (lines === null) {
    reporter(c, VERDICT_RULE_ID, null)("invalid-line-span",
      `A ${name} decision needs a line-addressable unit`, unit.nodeId);
    return;
  }
  const count = lines.endLineInclusive - lines.startLine + 1;
  const last = named[named.length - 1];
  if (last !== undefined && last.to > count) {
    reporter(c, VERDICT_RULE_ID, null)("invalid-line-span",
      name === "keeplines"
        ? `A keeplines span ends past the unit's ${String(count)} lines, so the row is kept whole`
        : `A forgetlines span runs past the unit's ${String(count)} lines; spans are never clamped`,
      unit.nodeId);
    return;
  }
  // Both-ends rule, one side each (ISSUE-017 §3; ADR-0026 §5; ADR-0131).
  // `keeplines` names what stays, so naming every line gives up nothing: that
  // row is a keep, it is no refusal, and the caller names it once instead.
  // `forgetlines` names what leaves, so naming every line gives up the whole
  // unit — a `forgetall` without a descriptor — and that is still refused.
  const namesEverything = named.length === 1 && named[0]?.from === 1 && named[0]?.to === count;
  if (verdict.action === "forgetlines" && namesEverything) {
    reporter(c, VERDICT_RULE_ID, null)("invalid-line-span",
      "A forgetlines decision that names every line is a forgetall without a descriptor",
      unit.nodeId);
  }
}


/**
 * The removal a verdict must declare. The declared ranges must be exactly the
 * re-derived ones: same count, same start byte, same end. A span dropped,
 * duplicated, widened or shifted anywhere in the plan surfaces as a mismatch.
 */
function declaresExactly(
  plan: RulePlan, removalId: RemovalId, unit: ProcessingUnit,
  expected: readonly { readonly startByte: number; readonly endByteExclusive: number }[],
): boolean {
  const removal = plan.removals.find(candidate => candidate.id === removalId);
  if (removal === undefined || removal.sources.length !== 1) return false;
  const only = removal.sources[0];
  if (only === undefined) return false;
  if (only.source.nodeId !== unit.nodeId
    || only.source.sha256 !== unit.source.sha256
    || only.source.byteLength !== unit.source.byteLength) return false;
  const declared = only.ranges;
  return declared.length === expected.length && declared.every((range, index) => {
    const want = expected[index];
    return want !== undefined && range.startByte === want.startByte
      && range.endByteExclusive === want.endByteExclusive;
  });
}

/** The authoritative bytes of a unit's node; a `keeplines` derivation needs them. */
function nodeBytesOf(c: CheckContext, unit: ProcessingUnit): Uint8Array | null {
  const node: TranscriptNode | undefined = c.nodes.get(unit.nodeId);
  return node !== undefined && node.kind === "tool-result" ? node.bytes : null;
}

type PruneInput = Extract<EngineInput, { readonly kind: "prune" }>;

/**
 * A prune event's merged document read as one verdict batch (ADR-0009: one
 * decision set, one epoch break). A removal IS the unit's answer, so the batch
 * carries exactly the removals: L1 proved whole-unit forgets with no descriptor
 * and the pass's own round, L2 the agent's action with the round it answered in.
 * Units the pass kept claim nothing and are not in the batch; they are in the
 * window so a plan naming one is refused rather than silently applied.
 *
 * The superseded-read dedupe's removals are not verdicts at all (ADR-0037): each is
 * a byte fact the snapshot proves, so it travels the proof lane
 * (`engine/planning.ts` → `planDedupeProofs`) and `checkProofs` re-derives it.
 * Reading one as a forgotten unit would ask for an answer the agent never gave.
 */
export function pruneVerdicts(input: PruneInput): VerdictBatch {
  const verdicts: Verdict[] = [];
  for (const removal of input.verdicts.removals) {
    if (removal.origin === "dedupe") continue;
    verdicts.push(toVerdict(removal, input.round));
  }
  return { round: input.round, verdicts };
}

function toVerdict(removal: PruneL1Removal | PruneL2Removal, round: number): Verdict {
  if (removal.action === "keeplines" || removal.action === "forgetlines") {
    return {
      unitId: removal.unitId, action: removal.action,
      ranges: removal.ranges, answeredInRound: removal.answeredInRound,
    };
  }
  return removal.origin === "l2"
    ? { unitId: removal.unitId, action: "forgetall", summary: removal.summary,
        answeredInRound: removal.answeredInRound }
    : { unitId: removal.unitId, action: "forgetall", summary: null, answeredInRound: round };
}

/**
 * Every unit the merged document names — its removals and its keeps — in
 * first-seen order. A prune event's `window` is a token bound, not a unit list,
 * so membership comes from the document itself: a removal the pass never
 * decided is outside the window.
 */
export function pruneWindow(input: PruneInput): readonly UnitId[] {
  const seen = new Set<UnitId>();
  const window: UnitId[] = [];
  for (const removal of input.verdicts.removals) add(removal.unitId);
  for (const unitId of input.verdicts.kept) add(unitId);
  return window;

  function add(unitId: UnitId): void {
    if (seen.has(unitId)) return;
    seen.add(unitId);
    window.push(unitId);
  }
}

/** The units the pass's document names, in snapshot order. */
function windowUnits(
  c: CheckContext, window: readonly UnitId[],
): ReadonlyMap<UnitId, ProcessingUnit> {
  const tracker = new UnitTracker({
    sessionId: c.value.snapshot.sessionId,
    barBytes: c.value.config.protocol.barBytes,
  });
  const units = new Map<UnitId, ProcessingUnit>();
  const named = new Set(window);
  for (const unit of tracker.units(c.value.snapshot)) {
    if (!named.has(unit.id)) continue;
    units.set(unit.id, unit);
  }
  return units;
}

function sameLines(a: readonly LineRange[], b: readonly LineRange[]): boolean {
  return a.length === b.length && a.every((range, index) => {
    const other = b[index];
    return other !== undefined && range.startLine === other.startLine
      && range.endLineInclusive === other.endLineInclusive;
  });
}

/** The event shape is runtime data; the declared type is the contract it must meet. */
function isBatch(value: unknown): value is VerdictBatch {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const batch = value as { readonly round?: unknown; readonly verdicts?: unknown };
  return Number.isSafeInteger(batch.round) && Array.isArray(batch.verdicts);
}

/**
 * The exact field set each action may carry. A verdict is a closed shape: any
 * other field — notably the retired free-text `reason` of the old format — is
 * an unknown field and the whole answer is refused, never silently dropped.
 * `summary` is optional for `forgetall` (absent means the floor receipt line).
 */
const VERDICT_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["keepall", ["unitId", "action", "answeredInRound"]],
  ["keeplines", ["unitId", "action", "answeredInRound", "ranges"]],
  ["forgetlines", ["unitId", "action", "answeredInRound", "ranges"]],
  ["forgetall", ["unitId", "action", "answeredInRound", "summary"]],
]);

/** True when every own key of `value` is one the action may carry. */
function closedShape(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key));
}

/**
 * Reads one answer in the four-action format, or `null` when the shape is not
 * a verdict at all: a missing unit id, an unknown action, a field the action
 * does not carry, a fractional round, a partial-class range list that is empty
 * or holds a non-integral span, or a `forgetall` whose summary slot is neither
 * a string nor null. The caller reports `invalid-plan`; this function never
 * repairs an answer. Ordering, overlap and bounds are `normalizeKeptSpans`' and
 * `checkAnswerShape`'s work.
 *
 * The field set is closed (owner ruling 2026-10-23). `keepall`, `keeplines` and
 * `forgetlines` carry no free text at all; `forgetall` carries `summary` and
 * nothing else.
 */
export function readVerdict(value: unknown): Verdict | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const verdict = value as Record<string, unknown>;
  const unitId = verdict["unitId"];
  if (typeof unitId !== "string" || unitId.length === 0) return null;
  if (!Number.isSafeInteger(verdict["answeredInRound"])) return null;
  const answeredInRound = verdict["answeredInRound"] as number;
  const action = verdict["action"];
  if (typeof action !== "string") return null;
  const allowed = VERDICT_FIELDS.get(action);
  if (allowed === undefined || !closedShape(verdict, allowed)) return null;
  if (action === "keepall") return { unitId, action, answeredInRound };
  if (action === "keeplines" || action === "forgetlines") {
    const ranges = readSpans(verdict["ranges"]);
    if (ranges === null) return null;
    return { unitId, action, answeredInRound, ranges };
  }
  const summary = verdict["summary"];
  if (summary !== undefined && summary !== null && typeof summary !== "string") return null;
  return { unitId, action: "forgetall", answeredInRound, summary: summary ?? null };
}

/**
 * The kept spans as the answer wrote them, in whatever order and with whatever
 * overlap. `null` only when the slot is not a list of integral `from`/`to`
 * pairs — a shape failure. Whether a span is ordered, overlapping, in bounds or
 * even non-empty is `normalizeKeptSpans`' and `checkAnswerShape`'s judgement,
 * so an empty list gets the precise `invalid-line-span` name, not `invalid-plan`.
 */
function readSpans(value: unknown): readonly KeptLineSpan[] | null {
  if (!Array.isArray(value)) return null;
  const spans: KeptLineSpan[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return null;
    const from: unknown = (item as { readonly from?: unknown }).from;
    const to: unknown = (item as { readonly to?: unknown }).to;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return null;
    spans.push({ from: from as number, to: to as number });
  }
  return spans;
}
