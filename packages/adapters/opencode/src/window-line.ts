/**
 * The landed record's per-unit line fields (ISSUE-755).
 *
 * The `units` array a `window-applied` or `window-unchanged` line carries —
 * the bench reader's contract (`dev/bench/opencode-run.mjs`,
 * `windowLaneRecordOf`). Its own module with no imports at runtime, so the
 * bench reader's test — plain node, no tsconfig paths, no built core — can
 * feed a journal written by the adapter's own line writer instead of a
 * hand-written fixture of the line. `plugin.ts` composes it into the landed
 * journal call; `window.ts`'s build owns where each receipt byte length comes
 * from.
 */

import type { PendingWindowUnit } from './window-state.js';

/** One landed unit's fields on the landed record's journal line (ISSUE-755). */
export interface WindowLandedUnit {
  readonly unitId: string;
  readonly kind: PendingWindowUnit['kind'];
  readonly byteLength: number;
  /**
   * The byte length of the receipt line the unit left in the record's window.
   * Absent when the unit was banked after that window was built, so no receipt
   * of its own stands anywhere: the bench reader counts it unmeasured, never
   * zero (`dev/bench/opencode-run.mjs` `windowLaneRecordOf`).
   */
  readonly receiptBytes?: number;
  readonly recallId: string;
}

/**
 * The `units` array the landed record's line carries (ISSUE-755). The receipt
 * byte lengths are keyed by unit id from the window build that placed the
 * receipts; a unit missing from the map states no number.
 */
export function windowLandedUnits(
  units: readonly PendingWindowUnit[],
  receiptBytes: ReadonlyMap<string, number>,
): readonly WindowLandedUnit[] {
  return units.map((unit) => {
    const receipt = receiptBytes.get(unit.unitId);
    return {
      unitId: unit.unitId, kind: unit.kind, byteLength: unit.byteLength,
      ...(receipt === undefined ? {} : { receiptBytes: receipt }),
      recallId: unit.recallId,
    };
  });
}

/**
 * The fallback lines' per-unit fields (ISSUE-767): the ids, recall ids and byte
 * lengths one `window-unavailable` or `window-not-replayed` line carries. They
 * project the same per-unit shape `windowLandedUnits` builds — one shape, no
 * second — with no receipt byte lengths, because no receipt stands on a request
 * the fallback ran on. The arrays run in the line's unit order, so the bench
 * reader (`fallbackAppliedOf`) can take them as named.
 */
export function windowFallbackUnitFields(
  units: readonly PendingWindowUnit[],
): {
  readonly unitIds: readonly string[];
  readonly recallIds: readonly string[];
  readonly byteLengths: readonly number[];
} {
  const landed = windowLandedUnits(units, new Map<string, number>());
  return {
    unitIds: landed.map(unit => unit.unitId),
    recallIds: landed.map(unit => unit.recallId),
    byteLengths: landed.map(unit => unit.byteLength),
  };
}
