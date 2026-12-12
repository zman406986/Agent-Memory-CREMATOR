/**
 * ADR-0104: the host compaction point. The host's pressure rule compacts at
 * `floor(min(ratio × W, W − reserved − headroom))` (`dsh-compaction-basic`'s
 * `resolveCompactSpec`); the documented defaults are ratio 0.8 and headroom
 * 65,536 tokens. This is the one pure copy of that formula. The host probe
 * passes the host's own resolved ratio and headroom when it can read them; the
 * boundary and the policy route pass nothing and take the documented defaults.
 *
 * The reserved completion budget is the value the plugin already resolves:
 * the request header's configured `maxTokens`, else the model-info
 * `defaultMaxTokens`, else 0. A null window or reserved value is "the inputs
 * are unavailable", never a guessed number.
 */
import { t1FireTargetOf } from '@cremator/core';

export const HOST_COMPACTION_THRESHOLD_RATIO = 0.8;

/** The host's documented completion headroom, in tokens. */
export const HOST_COMPACTION_HEADROOM_TOKENS = 65_536;

export interface HostPointInput {
  /** The routed model's context window, in tokens; null when unresolved. */
  readonly windowTokens: number | null;
  /** The completion budget the host reserves; null when unresolved. */
  readonly reservedCompletionTokens: number | null;
  /** The host's configured threshold ratio; the documented 0.8 by default. */
  readonly ratio?: number;
  /** The host's configured headroom; the documented 65,536 by default. */
  readonly headroomTokens?: number;
}

/**
 * The token count at which the host's own pressure rule compacts, or null when
 * the inputs cannot form a positive budget. The caller journals the point; a
 * null means "no host compaction decision", not zero.
 */
export function hostPointOf(input: HostPointInput): number | null {
  const { windowTokens, reservedCompletionTokens } = input;
  const ratio = input.ratio ?? HOST_COMPACTION_THRESHOLD_RATIO;
  const headroomTokens = input.headroomTokens ?? HOST_COMPACTION_HEADROOM_TOKENS;
  if (windowTokens === null || !Number.isSafeInteger(windowTokens) || windowTokens <= 0) {
    return null;
  }
  if (reservedCompletionTokens === null
    || !Number.isSafeInteger(reservedCompletionTokens)
    || reservedCompletionTokens < 0) {
    return null;
  }
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return null;
  if (!Number.isSafeInteger(headroomTokens) || headroomTokens < 0) return null;
  const messageBudget = windowTokens - reservedCompletionTokens;
  const pressureBudget = messageBudget - headroomTokens;
  if (messageBudget <= 0 || pressureBudget <= 0) return null;
  const point = Math.floor(Math.min(windowTokens * ratio, pressureBudget));
  return point > 0 ? point : null;
}

export interface T1Target {
  /** The effective target: `min(baseline + threshold, stop)`, drawn as an integer. */
  readonly rearmAt: number;
  /** True when the stop line, not the baseline plus bar, wins. */
  readonly capped: boolean;
}

/**
 * ADR-0104 decision 3: the effective tier-1 target over a rebuild baseline. The
 * static bar stays the stored threshold; only this value is bounded. The two
 * terms are the baseline plus the bar (or the bar alone when the build has no
 * baseline) and the 70% stop line, `ceil(0.7 × window)` computed below. ADR-0112
 * names the tier line this target must clear, and ADR-0126 leaves the host
 * compaction point out of it too: the point triggers the ladder, it never moves
 * the fire. ISSUE-1431 excepts one case: when the growth point lands exactly on
 * the tier line, the target moves one token over it. A missing baseline is the
 * cold build, not a missing target. The
 * drawn target is rounded up once when the inputs are fractional (a half-window
 * bar on an odd window), so the line the latch draws is an integer; the stored
 * bar itself is unchanged. Null only when the bar or the window is unusable:
 * without a window there is no stop line and no target the dock can draw.
 */
export function t1TargetOf(baselineTokens: number | null, thresholdTokens: number | null,
  windowTokens: number | null, tierLineTokens: number | null = null): T1Target | null {
  if (windowTokens === null || !Number.isSafeInteger(windowTokens) || windowTokens <= 0) {
    return null;
  }
  // The drawn line and the trigger's own growth point are one computation
  // (`t1FireTargetOf`, packages/core), so the popover can never name a fire the
  // trigger would not make. Only the window-unusable case is the dock's own.
  const fire = t1FireTargetOf(baselineTokens, thresholdTokens, windowTokens, tierLineTokens);
  return fire === null ? null : { rearmAt: fire.at, capped: fire.capped };
}
