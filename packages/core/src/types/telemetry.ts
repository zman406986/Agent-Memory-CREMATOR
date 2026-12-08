import type { ValidationIssue } from "../guard/types.js";
import type { ReceiptField } from "../ledger/types.js";
import type { PruneRecordedFields } from "../prune/record.js";
import type {
  EpisodeId,
  EventId,
  IntentId,
  NodeId,
  RecallId,
  Revision,
  RuleId,
  SessionId,
} from "./identity.js";

export interface ApiUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number | null;
}

export interface UsageObservation {
  readonly kind: "usage";
  readonly requestId: string;
  readonly revision: Revision;
  readonly estimatedInputTokens: number;
  readonly usage: ApiUsage;
}

export interface MeterReading {
  readonly requestId: string;
  readonly revision: Revision;
  readonly estimatedInputTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens: number | null;
  readonly estimateErrorTokens: number;
  readonly cachedInputShare: number | null;
}

export interface ForcedLossObservation {
  readonly kind: "forced-loss";
  readonly nativeEventId: string;
  readonly turnOrdinal: number;
  readonly inputTokensBefore: number | null;
  readonly inputTokensAfter: number | null;
}

export type HarnessObservation =
  | UsageObservation
  | ForcedLossObservation;

export interface TelemetryBase {
  readonly sessionId: SessionId;
  readonly atMs: number;
}

export type TelemetryEvent = TelemetryBase & (
  | {
      readonly kind: "usage-reconciled";
      readonly reading: MeterReading;
    }
  | {
      readonly kind: "validation";
      readonly eventId: EventId;
      readonly ok: boolean;
      readonly issues: readonly ValidationIssue[];
    }
  | {
      readonly kind: "application";
      readonly intentId: IntentId;
      readonly outcome: "applied" | "not-applied" | "unknown";
      readonly removedBytes: number;
      readonly generatedBytes: number;
      readonly recallIds: readonly RecallId[];
      readonly sealedEpisodeIds: readonly EpisodeId[];
    }
  | {
      /**
       * A host answer contradicts the ledger's `applied` receipt (ADR-0015,
       * ISSUE-030 R4). One event per intent and host per engine instance.
       */
      readonly kind: "receipt-conflict";
      readonly intentId: IntentId;
      readonly host: "applied" | "not-applied";
      /**
       * The receipt field whose value failed the shape check, when the row
       * names one (ISSUE-913). Absent on a ledger-vs-host disagreement, where
       * either receipt may differ in many fields.
       */
      readonly field?: ReceiptField;
    }
  | {
      readonly kind: "recall";
      readonly recallId: RecallId;
      readonly restoredBytes: number;
    }
  | {
      readonly kind: "forced-loss";
      readonly observation: ForcedLossObservation;
    }
  | {
      readonly kind: "skip";
      readonly eventId: EventId;
      readonly ruleId: RuleId | null;
      readonly reason:
        | "no-plan"
        | "configuration-required"
        | "unsupported-capability"
        | "seal-latency"
        | "recovery-pending";
    }
  | {
      readonly kind: "revert-applied";
      readonly cutIndex: number;
      readonly freedBytes: number;
      readonly keptBytes: number;
      readonly receiptBytes: number;
      readonly netFreedBytes: number;
      /**
       * Salvage share for one revisit (PRD §6.9, §13): the kept bytes over every
       * suffix byte the cut measured, `keptBytes / (keptBytes + freedBytes)`.
       * `null` when no suffix bytes were measured, the convention
       * `MeterReading.cachedInputShare` uses for an undefined ratio.
       */
      readonly salvageShare: number | null;
      readonly survivorCount: number;
      /**
       * The node ids the revert re-emitted, in transcript order: the same list
       * the plan carries, so a record can assert every survivor kept its own
       * `nodeId` (ISSUE-124). Empty when the cut forgot the whole suffix.
       */
      readonly survivors: readonly NodeId[];
    }
  | ({
      /**
       * One record-only big-prune pass (ISSUE-022 chunk 5; ADR-0009). The pass
       * is telemetry only until the apply rollout: nothing moved, so the record
       * is counts, never a receipt, recall id or ledger kind (ADR-0008). The
       * fields and their counting rules are `../prune/record.ts`.
       */
      readonly kind: "prune-recorded";
    } & PruneRecordedFields)
  | {
      readonly kind: "error";
      readonly eventId: EventId | null;
      readonly stage: "rule" | "ledger" | "apply" | "recovery";
      readonly message: string;
    }
);

export type TelemetrySink = (event: TelemetryEvent) => void;
