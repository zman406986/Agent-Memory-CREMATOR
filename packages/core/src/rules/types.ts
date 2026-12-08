import type { RacoonsConfig } from "../config.js";
import type { EngineInput } from "../engine/types.js";
import type { Episode } from "../episodes/types.js";
import type { MeterReading } from "../meter/token-meter.js";
import type {
  ByteRange,
  EpisodeId,
  LineRange,
  NodeId,
  NoteId,
  RemovalId,
  Revision,
  RuleId,
  SourceRef,
  UnitId,
} from "../types/identity.js";
import type {
  CapabilityFlags,
  FreshZone,
  SessionSnapshot,
} from "../types/transcript.js";

export interface RemovedSource {
  readonly source: SourceRef;
  readonly ranges: readonly ByteRange[];
}

export interface Removal {
  readonly id: RemovalId;
  readonly title: string;
  readonly sources: readonly RemovedSource[];
}

/**
 * The byte fact a proof removal rests on (PRD §6.6; ISSUE-045 chunk C3):
 * `stale-read` — the file was written after the read, so the read is wrong
 * bytes; `superseded-read` — an exact later re-read makes this copy redundant;
 * `superseded-by-reread` — a later whole-file read of the same path makes this
 * copy an older snapshot of the same object (ADR-0037 decision 2, class 2);
 * `call-echo` — the result's payload is an exact restatement of the argument
 * payload its own call declared, so it adds nothing the request did not say
 * (ADR-0037 decision 2, class 1; ISSUE-151). A proof is deterministic code's
 * claim about witnessed bytes, never a judgment (ADR-0006, ADR-0018).
 */
export type ProofKind =
  | "stale-read"
  | "superseded-read"
  | "superseded-by-reread"
  | "call-echo";

/**
 * The rule id each proof kind registers under. The id is the proof kind's own
 * name, so a proof plan's rule says which byte fact it claims (chunk C3); the
 * guard's rule vocabulary admits all of them before C3 registers them.
 */
export const PROOF_RULE_IDS = [
  "stale-read", "superseded-read", "superseded-by-reread", "call-echo",
] as const;
export type ProofRuleId = (typeof PROOF_RULE_IDS)[number];

/** True when a rule id names a byte fact rather than a planning lane. */
export function isProofRuleId(ruleId: string): ruleId is ProofRuleId {
  return (PROOF_RULE_IDS as readonly string[]).includes(ruleId);
}

export type Note =
  | {
      readonly id: NoteId;
      readonly kind: "cap-marker";
      readonly removalId: RemovalId;
    }
  | {
      readonly id: NoteId;
      readonly kind: "negative-fact";
      readonly episodeId: EpisodeId;
    }
  | {
      readonly id: NoteId;
      readonly kind: "receipt";
      readonly removalId: RemovalId;
      readonly unitId: UnitId;
      /** The first hit path the receipt names; never empty. */
      readonly path: string;
      /** Line ranges of the forgotten span; empty when the whole node went. */
      readonly ranges: readonly LineRange[];
      /** Null ships the floor line without the model's description. */
      readonly label: string | null;
    }
  /**
   * The receipt a proof burn leaves in place of the removed unit. It carries
   * `proofKind` — the byte fact that justified the burn — and no descriptor:
   * a proven removal has nothing to describe (ADR-0018; PRD §6.6). The renderer
   * still emits the ordinary receipt line (path, ranges, recall id).
   */
  | {
      readonly id: NoteId;
      readonly kind: "proof-receipt";
      readonly proofKind: ProofKind;
      readonly removalId: RemovalId;
      readonly unitId: UnitId;
      /** The first hit path the receipt names; never empty. */
      readonly path: string;
      /** Line ranges of the burned span; empty when the whole node went. */
      readonly ranges: readonly LineRange[];
    };

export interface CapOp {
  readonly kind: "cap";
  readonly removalId: RemovalId;
  readonly keepHeadEndByte: number;
  readonly noteId: NoteId;
}

export interface SealOp {
  readonly kind: "seal";
  readonly mode: "append" | "replace";
  readonly episodeId: EpisodeId;
  readonly removalId: RemovalId | null;
  readonly noteId: NoteId;
}

/**
 * One forgotten unit: archive exactly the unit's span and append its receipt.
 * The cut is the unit's own node index ("revert to just before the read"), so
 * the operation names the unit rather than a placement.
 */
export interface VerdictOp {
  readonly kind: "verdict";
  readonly removalId: RemovalId;
  readonly unitId: UnitId;
  readonly noteId: NoteId;
}

/**
 * One proven removal (ADR-0018; PRD §6.6): archive exactly the removed ranges
 * and append one receipt. It applies by the same checkpoint-revert primitive as
 * a verdict removal — the node index *is* the cut — and reads exactly one gate,
 * `capabilities.revertHistory`. Unlike a verdict it answers no batch: the agent
 * never emits one and the guard re-derives it from bytes.
 */
export interface ProofOp {
  readonly kind: "proof";
  readonly proofKind: ProofKind;
  readonly removalId: RemovalId;
  readonly unitId: UnitId;
  readonly noteId: NoteId;
}

export type Operation = CapOp | SealOp | VerdictOp | ProofOp;

export interface RulePlan {
  readonly ruleId: RuleId;
  readonly baseRevision: Revision;
  readonly removals: readonly Removal[];
  readonly notes: readonly Note[];
  readonly operations: readonly Operation[];
}

export interface RuleContext {
  readonly input: EngineInput;
  readonly snapshot: SessionSnapshot;
  readonly capabilities: CapabilityFlags;
  readonly config: RacoonsConfig;
  readonly freshZone: FreshZone;
  readonly episodes: readonly Episode[];
  readonly sealedEpisodeIds: readonly EpisodeId[];
  readonly reservedNodeIds: readonly NodeId[];
  readonly estimatedContentTokens: number;
  readonly latestUsage: MeterReading | null;
  readonly nowMs: number;
}

export interface Rule {
  readonly id: RuleId;
  plan(context: RuleContext): RulePlan | null;
}
