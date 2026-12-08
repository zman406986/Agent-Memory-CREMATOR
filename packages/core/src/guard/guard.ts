import { EpisodeTracker } from "../episodes/tracker.js";
import type { Ledger } from "../ledger/types.js";
import { LedgerError } from "../ledger/types.js";
import type { TranscriptNode } from "../types/transcript.js";
import { buildCandidate } from "./candidate.js";
import { checkSources, checkTranscript } from "./checks-sources.js";
import { checkInput } from "./checks-input.js";
import { checkOperations } from "./checks-operations.js";
import { checkForget } from "./checks-forget.js";
import { checkInvalidation } from "./checks-invalidation.js";
import { checkProofs } from "./checks-proofs.js";
import { isPlan, privateCopy } from "./checks-shape.js";
import { checkVerdicts } from "./checks-verdicts.js";
import type { CheckContext } from "./context.js";
import { reporter } from "./context.js";
import { finalizeCandidate } from "./finalize.js";
import { computeFreshZone } from "./fresh-zone.js";
import { checkEvidenceRecalls } from "./recall.js";
import type {
  GuardOptions, UnappliedDecision, ValidationInput, ValidationIssue, ValidationResult,
} from "./types.js";

/**
 * A pass's cancellation token as the engine reads it (ISSUE-914). The engine owns
 * the mutable object: `cancelled` flips when the deadline or the signal fires,
 * and the engine's fenced ledger and port refuse every write after it.
 */
export interface ValidationFence {
  readonly cancelled: boolean;
}

export class Guard {
  readonly #ledger: Ledger;
  #sessionId: string | null = null;
  #queue: Promise<void> = Promise.resolve();
  constructor(options: GuardOptions) {
    this.#ledger = options.ledger;
  }
  validate(input: ValidationInput): Promise<ValidationResult> {
    // Capture now, not when a queued validation starts. Never expose this copy to rules.
    let value: ValidationInput | null = null;
    let copyError: unknown = null;
    try { value = privateCopy(input); }
    catch (error) { copyError = error; }
    return this.#enqueue(() => value === null
      ? this.#reject([this.#issue("invalid-plan",
        copyError instanceof Error ? copyError.message : "Uncopyable validation input")])
      : this.#validate(value));
  }
  #enqueue(work: () => ValidationResult | Promise<ValidationResult>): Promise<ValidationResult> {
    const result = this.#queue.then(work);
    this.#queue = result.then(() => undefined, () => undefined);
    return result;
  }
  #issue(code: ValidationIssue["code"], detail: string): ValidationIssue {
    return { code, detail, ruleId: null, operationIndex: null, nodeId: null };
  }
  #reject(issues: readonly ValidationIssue[]): ValidationResult {
    return { ok: false, issues };
  }
  async #validate(value: ValidationInput): Promise<ValidationResult> {
    const issues: ValidationIssue[] = [];
    const report = (code: ValidationIssue["code"], detail: string): void => { issues.push(this.#issue(code, detail)); };
    try {
      checkInput(value, report);
      if (this.#sessionId !== null && this.#sessionId !== value.snapshot.sessionId) report("wrong-session", "Guard instance is bound to another session");
      if (!Array.isArray(value.plans) || !value.plans.every(isPlan)) {
        report("invalid-plan", "Plans must contain only declared fields, sources, ranges, notes and operations");
      }
      if (issues.length > 0) return this.#reject(issues);
      // Bind only from an input that passed the gate above: a rejected
      // malformed first input must never latch the instance (ISSUE-305).
      if (this.#sessionId === null) this.#sessionId = value.snapshot.sessionId;
      const nodes = new Map<string, TranscriptNode>(value.snapshot.nodes.map(node => [node.id, node]));
      const episodes = new EpisodeTracker({ noNewPathSteps: value.config.thresholds.episodeNoNewPathSteps }).detect({
        sessionId: value.snapshot.sessionId,
        results: value.snapshot.nodes.filter(node => node.kind === "tool-result"),
        currentStepOrdinal: value.snapshot.currentStepOrdinal,
        completedThroughTurnOrdinal: value.snapshot.completedThroughTurnOrdinal,
      });
      // ADR-0020: no component pre-decides which content is kept. The guard
      // validates the agent's own plan; candidate scope is the tracker's rule
      // and nothing here filters a removal by content class.
      // ADR-0131: a decision row the pass applies nothing for is named in
      // `unapplied` and still applies the rest of its answer; it is never an
      // issue, so it never fails the pass.
      const unapplied: UnappliedDecision[] = [];
      const c: CheckContext = { value, nodes, episodes,
        freshStart: computeFreshZone(value.snapshot, value.config).startNodeIndex, issues, unapplied };
      checkTranscript(c);
      checkVerdicts(c, value.plans);
      checkSources(c, value.plans);
      checkOperations(c, value.plans);
      // The proof, forget and write-invalidation lanes (ISSUE-045 chunks C4, C1,
      // C6). Each is silent until its own chunk fills it; the seam is here so a
      // later chunk adds behaviour, not a wiring change.
      checkProofs(c, value.plans);
      checkForget(c);
      checkInvalidation(c, value.plans);
      if (issues.length > 0) return this.#reject(issues);
      await checkEvidenceRecalls(c, this.#ledger, reporter(c, null, null));
      if (issues.length > 0) return this.#reject(issues);
      const candidate = await buildCandidate(c);
      const finalized = finalizeCandidate(c, candidate);
      if (!finalized.ok) return this.#reject(finalized.issues);
      return { ok: true, application: finalized.application,
        ...(unapplied.length === 0 ? {} : { unapplied }) };
    } catch (error) {
      // A ledger I/O fault is transient storage trouble, not a plan defect: it
      // is classified distinctly so a storage blip is never read as a malformed
      // plan (ISSUE-313). The caller may retry once storage recovers.
      if (error instanceof LedgerError) {
        return { ok: false, issues: [this.#issue("ledger-io", error.message)] };
      }
      report("invalid-plan", error instanceof Error ? error.message : "Validation failed on malformed input");
      return this.#reject(issues);
    }
  }
}
