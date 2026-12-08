import type { RacoonsConfig } from '../config.js';
import type { Guard } from '../guard/guard.js';
import type { ValidationResult, ValidatedApplication } from '../guard/types.js';
import type { ApplyReceipt, Ledger, PreparedIntent, ReceiptField } from '../ledger/types.js';
import type { Meter } from '../meter/meter.js';
import type { PrunePassApplication } from '../prune/pass-merge.js';
import type { RevertPlan } from '../revert/types.js';
import type { Rule } from '../rules/types.js';
import type { EventId, IntentId, LineRange, SessionId, UnitId } from '../types/identity.js';
import type { CapabilityFlags, Clock, SessionSnapshot, ToolResultNode } from '../types/transcript.js';
import type { TelemetrySink } from '../types/telemetry.js';

export type {
  ForcedLossObservation, HarnessObservation, TelemetryBase, TelemetryEvent, TelemetrySink,
} from '../types/telemetry.js';

/**
 * An at-rest decision point. `revisit` is the full pass: all live content goes
 * to the agent in one structured sweep (PRD §6.5), well before pressure.
 */
export type EngineInput =
  | {
      readonly kind: 'at-rest';
      readonly eventId: EventId;
      readonly reason: 'step' | 'turn-end' | 'resume' | 'idle-past-ttl' | 'model-switch' | 'revisit';
    }
  // The big prune's apply leg (ISSUE-022 chunk 4; ADR-0009): the merged pass is
  // one event, planned as one checkpoint-revert, so a pass costs exactly one
  // epoch break whatever its removal count. It arrives as its own event and
  // never as a rule.
  | {
      readonly kind: 'prune';
      readonly eventId: EventId;
      /** The pass's round ordinal, the one stamped on every assigned index. */
      readonly round: number;
      /**
       * The merged per-unit answers `applyPruneAnswers` produced: what to
       * remove with its judged claim, and what the pass keeps. Typed by
       * `PrunePassApplication`, so the engine reads the decision document the
       * pass already made rather than re-deriving one.
       */
      readonly verdicts: PrunePassApplication;
      /**
       * The context-window bound the pass was planned against, in tokens: the
       * denominator the one-half trigger is measured against (ADR-0009). The
       * removals are already decided, so nothing is re-planned from it; it is
       * carried so the event says what window the pass reviewed.
       *
       * `null` is the unknown-window pass (ADR-0130): a manual pass runs without
       * a reported window, and the removals it decided are re-derived from the
       * snapshot's bytes exactly as before.
       */
      readonly window: number | null;
    }
  // Manual forget (PRD §6.2; ISSUE-045 chunk C1): the human names a path and
  // line ranges, core resolves them to the one unit that holds them. It is its
  // own event, never a rule: a forget request is not a byte proof, and the guard
  // refuses an unresolved request rather than guessing a unit.
  | {
      readonly kind: 'forget';
      readonly eventId: EventId;
      readonly request: ForgetRequest;
    };

/**
 * A manual forget request as it arrives from a tool call: what the human wants
 * gone. `ranges` is empty for "the whole unit at this path". Resolution to a
 * unit is `units/lookup.ts`' work in chunk C1, and an ambiguous or absent unit
 * is a refusal, never a nearest guess.
 */
export interface ForgetRequest {
  /**
   * The source path the request names, spelled as the transcript's path
   * evidence spells it. A path string, never a `SourceRef`: the guard resolves
   * the bytes from the snapshot's own node.
   */
  readonly source: string;
  readonly ranges: readonly LineRange[];
  /** An optional short description in the tombstone; null ships the floor line. */
  readonly label: string | null;
}

/** A registered host listener; the adapter owns what disposal actually does. */
export interface Disposable {
  dispose(): void;
}

/**
 * One additively registered tool. Parameters are a JSON Schema object; no
 * native read is ever replaced (ADR-0007).
 */
export interface ToolSpec {
  readonly name: 'forget' | 'necromancy';
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

/**
 * The adapter contract from PRD §9. Every optional seam is optional exactly
 * where the matching capability flag can be false; `applyRevert` receives the
 * whole plan because ADR-0004 requires the host to apply what the ledger
 * prepared, not a bare cut.
 *
 * Optional members are declared `prop?: T` and are absent, never `undefined`
 * (`exactOptionalPropertyTypes`).
 */
export interface HarnessAdapter {
  readonly capabilities: CapabilityFlags;
  onResult?(cb: (r: ToolResultNode) => Promise<ToolResultNode | void>): Disposable;
  applyRevert?(plan: RevertPlan): Promise<ApplyResult>;
  onAtRest(cb: (s: SessionSnapshot) => Promise<void>): Disposable;
  registerTools?(tools: readonly ToolSpec[]): Disposable;
  estimateTokens(text: string): number;
}

export interface ApplyRequest {
  readonly intent: PreparedIntent;
  readonly application: ValidatedApplication;
}

export type ApplyResult =
  | { readonly status: 'applied'; readonly receipt: ApplyReceipt }
  | {
      readonly status: 'not-applied';
      readonly reason: 'stale-revision' | 'unsupported' | 'host-error';
    }
  // A host may report uncertainty explicitly; thrown apply calls have the same meaning.
  | { readonly status: 'unknown' };

export type ReceiptLookup =
  /** The host holds this intent's receipt. */
  | { readonly status: 'applied'; readonly receipt: ApplyReceipt }
  /** The host holds a positive record that this intent did NOT apply. Absence is never this arm. */
  | { readonly status: 'not-applied' }
  /** Neither confirmed nor denied: absent from an in-process map, or the host cannot say. */
  | { readonly status: 'unknown' };

/**
 * A host answer that contradicts the ledger's `applied` receipt (ADR-0015). The
 * engine journals it and emits one `receipt-conflict` telemetry event; the
 * durable record is never downgraded (ISSUE-030 R4).
 */
export interface ReceiptConflict {
  readonly intentId: IntentId;
  /** The host answer that contradicts the ledger's `applied` receipt (R4). */
  readonly host: 'applied' | 'not-applied';
  /**
   * The receipt field that failed the shape check, when the row names one
   * (ISSUE-913). Absent on the ledger-vs-host comparison rows, whose two
   * receipts may differ in any field.
   */
  readonly field?: ReceiptField;
}

export interface ApplicationPort {
  snapshot(): Promise<SessionSnapshot>;
  apply(request: ApplyRequest): Promise<ApplyResult>;
  /**
   * A port that stages `apply()` instead of performing the host write declares
   * this. The engine calls it once after an `applied` answer and records the
   * durable receipt only when it answers `true`: a staged derivation is not a
   * host record until the splice lands (ADR-0015). A port whose `apply` IS the
   * host write omits it, and the receipt follows that call.
   */
  commit?(): boolean;
  lookupReceipt(intentId: IntentId): Promise<ReceiptLookup>;
  /**
   * The refusal the last `apply` answered, when the port keeps one. The engine
   * writes its `code` and `detail` into the `abandoned` event, so a refusal a
   * port calls `node-missing` is not collapsed to the core's three `reason`
   * words in the durable record. Additive: a port without this method keeps the
   * reason-only event.
   */
  refusal?(): { readonly code: string; readonly detail: string } | null;
}

/**
 * A host receipt read that threw for an intent the ledger records as applied.
 * The fault blocks the pass and is named, never swallowed (ADR-0065; ISSUE-556).
 */
export interface ReceiptReadFailure {
  readonly intentId: IntentId;
  readonly message: string;
}

/** The committed seal state rebuilt from the durable ledger (ADR-0015). */
export interface CommittedState {
  readonly sealedEpisodeIds: readonly string[];
  readonly events: Map<string, ApplyReceipt | null>;
  readonly blocked: boolean;
  readonly conflicts: readonly ReceiptConflict[]; // R4 journal input
  readonly unread: readonly ReceiptReadFailure[]; // a throw is not a conflict
}

/**
 * What one pass found a write had invalidated (PRD §6.7; ISSUE-045 chunk C6).
 * The engine computes it from the snapshot before planning and reports it on
 * the result, so a caller never has to re-derive the same byte facts:
 *
 * - `unitIds` are the units whose bytes a later write replaced, in transcript
 *   order. Their lines are not current file state, so a partial (`keeplines`)
 *   removal anchored on them is refused (`edit-outside-coverage`);
 * - `stalePathKeys` are the path spellings whose per-path view the write
 *   replaced — the stale maps the pass dropped. A coverage row for such a
 *   spelling measured the pre-write file.
 */
export interface PassInvalidation {
  readonly unitIds: readonly UnitId[];
  readonly stalePathKeys: readonly string[];
}

export interface EngineResult {
  readonly status: 'unchanged' | 'applied' | 'rejected' | 'recovery-pending';
  readonly intentId: IntentId | null;
  readonly receipt: ApplyReceipt | null;
  /**
   * Whether this pass's wire write landed: `true` when `apply` is the host
   * write, or when the port's `commit()` spliced the staged array; `false`
   * when nothing landed. A mount journals an `applied` at-rest row only for a
   * result that carries `true`. Absent on a result the engine reached no
   * application for.
   */
  readonly committed?: boolean;
  /**
   * Bytes the application removed, from the same `applicationMeasurements`
   * reading the `application` telemetry row carries. Present only on an
   * applied result; absent on every other status, never a zero claim.
   */
  readonly removedBytes?: number;
  /**
   * Why the port did not apply the application it was handed (ISSUE-824): the
   * same word the ledger's `abandoned` row names, on an `unchanged` result only.
   * Present only when the port positively refused (`not-applied`). An
   * `unchanged` with nothing to remove carries no reason, and neither does an
   * `unknown` outcome, which proves nothing.
   */
  readonly reason?: Extract<ApplyResult, { status: 'not-applied' }>['reason'];
  readonly validation: ValidationResult | null;
  /**
   * The write invalidation the pass planned against; `null` when the pass
   * planned nothing or the snapshot held no write, and absent on a result that
   * a caller built itself (the engine always reports it). Never a judgement: an
   * empty list is "no write invalidated anything", not "nothing is stale".
   */
  readonly invalidation?: PassInvalidation | null;
}

export interface EngineOptions {
  readonly sessionId: SessionId;
  readonly capabilities: CapabilityFlags;
  readonly config: RacoonsConfig;
  readonly clock: Clock;
  readonly meter: Meter;
  readonly ledger: Ledger;
  readonly guard?: Guard;
  readonly rules: readonly Rule[];
  readonly port: ApplicationPort;
  readonly onTelemetry?: TelemetrySink;
}
