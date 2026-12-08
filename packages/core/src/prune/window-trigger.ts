/**
 * The depth trigger (ISSUE-022 chunk 6; ADR-0050 decisions 1–3). Harness-
 * agnostic and pure: the mount owns the reading and what a fire schedules;
 * this module owns WHEN an automatic prune ask fires.
 *
 * The bar is an absolute token count when the mount configures one
 * (`pruneThresholdTokens`; the product's test value is 60 000). An explicit bar
 * wins over the host window, and it arms the latch on its own: the latch needs
 * no window to arm at a depth the mount owns.
 *
 * If only a window is configured, the trigger falls back to one-half of it
 * (ADR-0009 §Amendment 2026-10-24). That is the deprecated compatibility path
 * ADR-0050 decision 2 keeps for old launch rows, never the product rule.
 *
 * WHICH reading the mount feeds is the mount's decision (ISSUE-092): dsh feeds
 * the host's billed prompt for the last accounted request, one step stale, and
 * falls back to the local whole-request estimate only before the first usage
 * row. The local estimate counted message text only, so on live runs it read
 * ~0.56 of the host meter and a 200 000 bar never armed. The opencode adapter
 * feeds the same kind of reading from its reconciliation meter.
 *
 * The re-arm policy (CRITIC-022 P1-1, provisional 2026-10-24, PM-ruled;
 * restated in bars by ADR-0050 decision 3):
 *
 *   (a) after ANY pass completes — manual or auto-fired — the latch re-arms; a
 *       pass that throws re-arms too, so one failure never disables auto-prune
 *       for the rest of the session;
 *   (b) an observation fires when usage is at or above the bar AND either usage
 *       has been below the bar since the last fire (a crossing), or it has grown
 *       by at least one re-arm delta since the baseline the last pass left. The
 *       delta is the explicit bar when one is configured, else half the window.
 *       The baseline after a pass is the pass's own post-removal reading — the
 *       first observation after it (ADR-0050 Amendment 2026-11-18): a pass at
 *       254 000 that removes 40 000 re-fires at 274 000, not 314 000;
 *   (c) a native host compaction is an external reset: it re-arms the latch as
 *       if a pass had completed, so a session the host compacted is pruned by
 *       the next crossing instead of waiting out a growth delta that the
 *       compaction already invalidated (the ISSUE-022 DoD backstop);
 *   (d) no automatic fire when the stop test holds (owner ruling 2026-11-30;
 *       ADR-0050): the reading is at or above 70% of the host window, OR the
 *       reading the last pass left is over 55% of it (single-tier; tiered mode's
 *       post-pass line is the adjustable `t2PostPassRatio`, default 40%). Native
 *       compaction is imminent at the first; a pass that still leaves over half
 *       the window buys little at the second. The host compacts and (c) re-arms
 *       from its surface. Both re-arm as the baseline does: a below-bar excursion
 *       lets the next crossing fire, and a window resolved later moves both
 *       lines. A manual pass is not the automatic trigger and is not affected.
 *
 * The old rule re-armed only below the line, so a single pass (or one throw)
 * left the session above half and the latch closed for good.
 *
 * Pure and session-local: it holds numbers, takes numbers, returns a boolean.
 */
export function resolveContextWindowTokens(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('cremator: contextWindowTokens must be null or a positive safe integer');
  }
  return value;
}

/**
 * The absolute prune bar as the mount resolves it (ADR-0050 decision 2):
 * absent or null means "no explicit bar" and the window path decides; anything
 * else must be a positive safe integer. Same shape as the window validator, so
 * the config resolver and the latch cannot disagree about what a bar is.
 */
export function resolvePruneThresholdTokens(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('cremator: pruneThresholdTokens must be null or a positive safe integer');
  }
  return value;
}

/**
 * The depth at or above which no automatic pass fires: 70% of the host window
 * (owner ruling 2026-11-30; ADR-0050), rounded UP so the line is always an
 * integer reading. A fractional line (333,333 × 0.7 = 233,333.1) cannot be
 * journaled as a token count; the bench's safe-integer reader records it as
 * `null`, losing the line from the record. The ceiling is the first integer at
 * or above 70%. No window means no line. A mount that journals the line before
 * any session opens reads it here, so no adapter keeps a copy of the share.
 */
export function skipThresholdOf(windowTokens: number | null): number | null {
  return windowTokens === null ? null : Math.ceil(windowTokens * 0.7);
}

/**
 * The single-tier post-pass stop line (the same ruling): the first reading OVER
 * 55% of the host window, which a pass must stay under for an automatic pass to
 * fire. Tiered mode does not use it: its post-pass line is the adjustable
 * `t2PostPassRatio` (default 40%). "Over" is strictly over, so the line is the
 * floor plus one — 220,001 on a 400,000 window; a pass that left 220,000 is not
 * over it. No window means no line.
 */
export function postPassStopThresholdOf(windowTokens: number | null): number | null {
  return windowTokens === null ? null : Math.floor(windowTokens * 0.55) + 1;
}

export type Tier = 't1' | 't2' | 't3';

/**
 * ADR-0112: the two shares are independent measures. T2 is read against the
 * total after a tier-1 pass and T3 against the total after a tier-2 fold, so
 * either share may sit above the other; they coincide only because the shipped
 * defaults are both 40%. Nothing orders them.
 */
export interface TieredCompactionConfig {
  readonly enabled: boolean;
  readonly pruneThresholdTokens: number;
  readonly t2PostPassRatio: number;
  readonly tierLineRatio: number;
  readonly keepReasoningTurns: number;
}

/**
 * One session's policy overrides for the next boundary (ISSUE-886). The mount
 * resolves a `policy.json` into these numbers; the latch only reads them.
 *
 * `t1Tokens` is the effective T1 bar: a ratio against the current window, an
 * absolute bar, or null to keep the configured bar. The two ratio fields
 * override the matching tiered-config shares. `enabled: false` stops automatic
 * passes; a manual pass is not the automatic trigger and is unaffected.
 */
export interface TriggerPolicyOverrides {
  readonly enabled: boolean;
  readonly t1Tokens: number | null;
  readonly t2PostPassRatio: number | null;
  readonly tierLineRatio: number | null;
  /**
   * ADR-0129: while a queued tier 2 stands, the automatic tier-1 trigger stops
   * firing and the context rolls to the host compaction point, where the hijack
   * runs the fold. A manual press never reads this flag. Absent means on (the
   * shipped default), so a caller that predates the field keeps the
   * roll-to-compaction behavior rather than silently re-arming tier 1.
   */
  readonly stopAutoTriggerNearCompaction?: boolean;
}

export const DEFAULT_TIERED_COMPACTION: TieredCompactionConfig = Object.freeze({
  enabled: true,
  pruneThresholdTokens: 100_000,
  t2PostPassRatio: 0.4,
  tierLineRatio: 0.4,
  keepReasoningTurns: 20,
});

export type BaselineReason = 'pass' | 'post-t1' | 'cold' | null;

export interface TierDecision {
  readonly fired: boolean;
  readonly tier: Tier | null;
  readonly reason:
    | 'invalid-reading'
    | 'baseline'
    | 'below-bar'
    | 'stood-down'
    | 'no-growth'
    | 't1'
    | 't1-tier-line'
    /**
     * ADR-0129: the option is on and the queued tier 2 stands, so this reading
     * fires no automatic tier 1. The context rolls to the host compaction
     * point, where the hijack runs the fold.
     */
    | 'queued-tier-2';
  /**
   * ADR-0105 decision 1: present only on the at-line stand-down that armed the
   * tier-2 queue at THIS observation, so the mount journals and persists the
   * arm without guessing from `tierState`. Every other decision keeps the three
   * fields it always carried; the key is absent, not false.
   */
  readonly t2Armed?: 'tier-line';
}

/**
 * Whether one host reading is a depth at all (ISSUE-909). A reading is a preset
 * token count: a NaN, an Infinity, a zero and a negative are misreadings — the
 * zero is the host row with no tokens — never depth, so the latch ignores them
 * instead of storing one as its baseline.
 */
function validReading(reading: number): boolean {
  return Number.isFinite(reading) && reading > 0;
}

/**
 * The latch's whole session-local state (ISSUE-336), in the plain shape a
 * mount persists beside the session's ledger and reads back on a remount.
 * The trigger stays pure: it exports and accepts the numbers; the mount owns
 * the file they live in.
 */
export interface PruneWindowTriggerState {
  readonly lastFireUsage: number | null;
  readonly belowSinceFire: boolean;
  readonly baselinePending: boolean;
  readonly baselineReason?: BaselineReason;
  readonly t1Count?: number;
  readonly t2Count?: number;
  readonly t1Failed45?: boolean;
  /**
   * ADR-0099: a tier-1 pass left the post-pass depth over the T2 line (40% of
   * the window by default; the field keeps its historic `t1Failed45` name), so
   * tier 2 is queued for the host-compaction hijack point. ADR-0105 adds the
   * other arming path: an at-line crossing that no boundary can turn into a
   * tier-1 pass arms it here too. Part of the stored snapshot, so the queue
   * survives a restart.
   */
  readonly t2Queued?: boolean;
  /**
   * ADR-0104: the current baseline came from a written T2 fold or T3 summary.
   * While it stands, a below-bar reading is the rebuilt depth, not a new low,
   * so the next fire needs one effective bar of growth above the baseline
   * rather than firing at the absolute bar. The mark survives a restart and
   * clears on a fire, a host compaction or a cold reset. Absent means false
   * (a writer that predates the field).
   */
  readonly rebuildBaseline?: boolean;
  /**
   * ISSUE-1180 C1: the current baseline's relation to the host point is already
   * accounted for — either the baseline was established at or above the point,
   * or a point that moved below it was armed once. While it stands, an
   * at/above-point reading does not arm a second time; a point that moves lower
   * again clears it. Part of the stored snapshot. Absent means false.
   */
  readonly pointBaselineConsumed?: boolean;
  /**
   * ISSUE-1200's cap-fire mark, retired by ADR-0126 (2026-12-08). The host point
   * no longer caps the tier-1 fire target and no fire reads this mark, so the
   * current trigger never writes it. The field stays in the state type so a
   * latch file written before that record still loads and validates; absent
   * means false, and a restored value is ignored.
   */
  readonly pointFireConsumed?: boolean;
  /**
   * ISSUE-1286: the standing baseline is the reading an at-line arm consumed
   * (ADR-0105 decision 2), not one a pass left. ADR-0050 decision 7's second
   * stop condition holds only a reading the last pass left, so this baseline
   * does not hold it: the tier line no longer moves the tier-1 fire point and
   * tier 1 fires on its own growth (ADR-0112). Every other baseline assignment
   * clears the mark. Part of the stored snapshot, so a restart keeps the
   * answer; absent means false (a writer that predates the field).
   */
  readonly lineArmBaseline?: boolean;
}

/**
 * ADR-0130: the fallback numbers a latch reads while no window resolves. They are
 * configuration (`windowlessT1BarTokens`, `windowlessEscalationTokens`; the
 * shipped defaults are 100,000 and 160,000) and they stand in only while no
 * window resolves: a known window keeps the ratios it always had. A mount that
 * passes neither gets a latch that is off without a window, exactly as today.
 */
export interface WindowlessFallback {
  readonly barTokens?: number | null;
  readonly escalationTokens?: number | null;
}

/**
 * ADR-0112: the effective tier line is exactly the configured ratio's line.
 * The host compaction point and the 70% stop line stay advisory warnings, and
 * the host route and the latch share this derivation.
 */
export function effectiveTierLineOf(
  windowTokens: number,
  ratio: number,
): number {
  return Math.ceil(windowTokens * ratio);
}

/**
 * One session's crossing latch. With neither an explicit bar nor a window the
 * feature is off (the mount stays record-only — ADR-0008's rollout order), and
 * every observation answers false. An explicit `thresholdTokens` arms the
 * latch on its own; `windowTokens` is then only the deprecated fallback.
 */
export class PruneWindowTrigger {
  /**
   * The host window the two stop lines and the deprecated half-window bar read.
   * Mutable because a mount may resolve it from the routed model after the
   * session opened (ADR-0071): the constructor value is the configured window,
   * and a null one can become a resolved number at a later boundary.
   */
  private windowTokens: number | null;
  /**
   * ADR-0106: the host's own compaction point in tokens, when the mount's host
   * config resolves one (OpenCode's `compaction.buffer`, the DSH host point).
   * ADR-0112: it no longer caps the tier line; it still bounds the tier-1 growth
   * target so that target cannot sit above the point where the host would
   * compact on its own. It is derived, never persisted; a window or model change
   * must set it again.
   */
  private hostPointTokens: number | null = null;
  private readonly thresholdTokens: number | null;
  private readonly tiered: TieredCompactionConfig | null;
  /**
   * The session policy in force (ISSUE-886). An override is null when the
   * session's `policy.json` names no value for it, so the configured value
   * stays in charge. `policyEnabled` is false only when the policy says so.
   */
  private policyEnabled = true;
  private policyT1Tokens: number | null = null;
  private policyT2PostPassRatio: number | null = null;
  private policyTierLineRatio: number | null = null;
  /**
   * The baseline: the usage at the last fire, or the first observation after
   * the last pass (its post-removal reading). Null when none is known.
   */
  private lastFireUsage: number | null = null;
  /** True once usage was observed below the line since that baseline. */
  private belowSinceFire = false;
  /**
   * True after a pass: the next observation is the pass's post-removal reading
   * and becomes the baseline without firing (ADR-0050 Amendment 2026-11-18).
   */
  private baselinePending = false;
  private baselineReason: BaselineReason = null;
  private t1Count = 0;
  /**
   * ISSUE-888: the T1 fires counted in `t1Count` whose pass has not reported
   * through `noteT1Completed`, `notePassCompleted` or `notePassSkipped` yet.
   * A skip gives one back. Not persisted: a restart ends the pending pass, so
   * the rehydrated latch starts with none.
   */
  private t1FiresPending = 0;
  private t2Count = 0;
  private t1Failed45 = false;
  /** ADR-0099: tier 2 waits here for the host-compaction hijack point. */
  private t2Queued = false;
  /**
   * ADR-0129: the policy option "stop auto trigger if nearing compaction",
   * on by default. While it is on and a queued tier 2 stands, no automatic
   * tier-1 fire happens at the next tier-1 point: the context rolls to the
   * host compaction point and the hijack runs the fold there. A manual press
   * (`/cremate`, the popover's `T1 cremate now`) does not come through the
   * latch and is not affected.
   */
  private policyStopAutoNearCompaction = true;
  /**
   * ADR-0104: the baseline came from a written T2 fold or T3 summary, so a
   * below-bar reading is the rebuilt depth, not an excursion. The mark keeps
   * `belowSinceFire` clear while it stands and clears on a fire, a host
   * compaction or a cold reset.
   */
  private rebuildBaseline = false;
  /**
   * ISSUE-1180 C1: true when an at/above-point at-line observation would only
   * repeat a transition the latch already consumed. `setHostPointTokens` clears
   * it when the point moves lower under the standing baseline; every baseline
   * assignment records whether the new baseline already sits at or above the
   * current point. Persisted, because a restart must not arm the same
   * lowered-point transition twice.
   */
  private pointBaselineConsumed = false;
  /**
   * ISSUE-1286: the standing baseline is the reading an at-line arm consumed
   * (ADR-0105 decision 2), not one a pass left. ADR-0050 decision 7's second
   * stop condition names "the reading right after the last pass - the
   * post-removal reading", so an arm's baseline does not hold it: ADR-0112
   * keeps the tier line out of the tier-1 fire point, and tier 1 fires on its
   * own growth. Every other baseline assignment clears the mark. Persisted,
   * because a restart must not turn an arm's baseline back into a pass's;
   * absent means false, so a record from an older writer reads as before.
   */
  private lineArmBaseline = false;
  /** ADR-0130: the tier-1 bar a pass reads while the window is unknown. */
  private readonly windowlessBarTokens: number | null;
  /** ADR-0130: the post-pass reading that arms the fold while it is unknown. */
  private readonly windowlessEscalationTokens: number | null;

  constructor(
    windowTokens: number | null,
    thresholdTokens?: number | null,
    tiered?: TieredCompactionConfig | null,
    windowless?: WindowlessFallback,
  ) {
    this.windowTokens = resolveContextWindowTokens(windowTokens);
    this.thresholdTokens = resolvePruneThresholdTokens(thresholdTokens);
    this.tiered = tiered ?? null;
    // Absent means "no fallback": the latch stays off without a window, so an
    // adapter that has not opted in yet (opencode's automatic lane, ADR-0130)
    // reads exactly what it read before.
    this.windowlessBarTokens = windowless?.barTokens ?? null;
    this.windowlessEscalationTokens = windowless?.escalationTokens ?? null;
  }

  private get isTiered(): boolean {
    return this.tiered !== null && this.tiered.enabled;
  }

  /**
   * Read-only view of the tiered compaction counters for journaling.
   */
  get tierState(): {
    t1Count: number;
    t2Count: number;
    t1Failed45: boolean;
    t2Queued: boolean;
    baselineReason: BaselineReason;
    /** ADR-0104: present only while a rebuild baseline stands. */
    rebuildBaseline?: boolean;
  } {
    return {
      t1Count: this.t1Count,
      t2Count: this.t2Count,
      t1Failed45: this.t1Failed45,
      t2Queued: this.t2Queued,
      baselineReason: this.baselineReason,
      ...(this.rebuildBaseline ? { rebuildBaseline: true } : {}),
    };
  }

  /**
   * ADR-0099: whether a tier-1 pass left the post-pass depth over the T2 line
   * (40% of the window by default; the field keeps its historic name) and tier
   * 2 is waiting for the host-compaction hijack point.
   */
  get tierTwoQueued(): boolean {
    return this.t2Queued;
  }

  /**
   * ADR-0129: the option in force for this session — "stop auto trigger if
   * nearing compaction". On by default. The mount reports it, and the trigger
   * reads it at one place: an observation that would fire tier 1 while a queued
   * tier 2 stands answers `queued-tier-2` instead.
   */
  get stopAutoTriggerNearCompaction(): boolean {
    return this.policyStopAutoNearCompaction;
  }

  /**
   * The first reading strictly over the tier-2 soft line, 40% of the window by
   * default (`floor(ratio × W) + 1`, so 40% itself is not over it). The hijack
   * reads the same number the post-tier-1 baseline did (ADR-0099); a session
   * policy ratio applies, and a latch with no window or no tiered config has no
   * line.
   */
  get t2SoftLine(): number | null {
    const ratio = this.policyT2PostPassRatio ?? this.tiered?.t2PostPassRatio;
    if (ratio === undefined || this.windowTokens === null) return null;
    return Math.floor(this.windowTokens * ratio) + 1;
  }

  /**
   * ADR-0099 decision 10: the first reading strictly over the tier-3 share,
   * `floor(share × W) + 1` — the same shape as {@link t2SoftLine}, one rung
   * down. It is read against the total after a tier-2 fold: a fold that leaves
   * the surface at or above this line escalates to tier 3 instead of being
   * written, because the total after tier 2 is over the tier-3 share. The
   * owner's words are "above N percent", so a total exactly at the share is not
   * over it; the arming line of ADR-0105 keeps its own derivation
   * (`effectiveTierLineOf`, at or above the share), because there the crossing
   * is what arms the queue. Null without a window or without a tiered config.
   */
  get t3SoftLine(): number | null {
    const ratio = this.policyTierLineRatio ?? this.tiered?.tierLineRatio;
    if (ratio === undefined || this.windowTokens === null) return null;
    return Math.floor(this.windowTokens * ratio) + 1;
  }

  /**
   * Replace the host window after the mount resolved the routed model's
   * capacity (ADR-0071). The latch state is unchanged: the caller decides
   * whether the new window is a cold boundary and re-arms separately. A null
   * value disables the window-derived path; an explicit bar still wins.
   * @param windowTokens - the exact route's positive window, or null when unknown.
   */
  setWindowTokens(windowTokens: number | null): void {
    this.windowTokens = resolveContextWindowTokens(windowTokens);
  }

  /**
   * ADR-0106 decision 2: replace the host compaction point. ADR-0126 took it out
   * of the tier line and out of the tier-1 growth target, so the point is read
   * at one place now: the lowered-point arm of the tier-2 queue, whose
   * `pointBaselineConsumed` mark this setter clears when the point moves under a
   * standing baseline. The mount recomputes it whenever the window changes (a
   * model switch, a later catalog resolution) and passes null when its host
   * config resolves no point; null is "no point", not a guessed fallback.
   * @param tokens - the host point in tokens, or null when none resolves.
   */
  setHostPointTokens(tokens: number | null): void {
    if (tokens !== null
      && (typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens < 1)) {
      throw new Error('cremator: hostPointTokens must be null or a positive safe integer');
    }
    const previous = this.hostPointTokens;
    this.hostPointTokens = tokens;
    /*
     * ISSUE-1180 C1: a point that moves lower under a standing baseline is the
     * lowered-point transition. Clear the consumed mark so the next
     * at/above-point observation arms the tier-2 queue once; the pre-step
     * resolving the same value every boundary changes nothing. On the first
     * probe after a restore there is no previous point to compare (the point is
     * derived and never persisted), so a point at or below the restored baseline
     * already sits behind it and no transition is armed on the first host row.
     * ADR-0126: this mark and this arm are about the queue, never about a
     * tier-1 fire.
     */
    if (tokens !== null && this.lastFireUsage !== null && tokens <= this.lastFireUsage) {
      if (previous === null) {
        this.pointBaselineConsumed = true;
      } else if (tokens < previous) {
        this.pointBaselineConsumed = false;
      }
    }
  }

  /**
   * Apply one session's policy overrides for the NEXT boundary (ISSUE-886).
   * Only the rules change: the baseline, the excursion mark, the tier counters
   * and the post-pass flags stay exactly as they were, because a policy change
   * says WHEN the next automatic pass may fire, never how many already ran.
   * `null` restores the configured values.
   *
   * The caller recomputes a ratio-derived `t1Tokens` against the current window,
   * so a model switch (ADR-0071) moves the bar with the window. A malformed
   * override is refused by name; the mount treats that as "no override".
   */
  applySessionPolicy(policy: TriggerPolicyOverrides | null): void {
    if (policy !== null) {
      if (typeof policy.enabled !== 'boolean') {
        throw new Error('cremator: policy enabled must be a boolean');
      }
      if (policy.t1Tokens !== null
        && (typeof policy.t1Tokens !== 'number' || !Number.isFinite(policy.t1Tokens)
          || policy.t1Tokens < 1)) {
        throw new Error('cremator: policy t1Tokens must be null or a positive number');
      }
      for (const [name, ratio] of [
        ['t2PostPassRatio', policy.t2PostPassRatio],
        ['tierLineRatio', policy.tierLineRatio],
      ] as const) {
        // ADR-0111: every percent seam floors at 10% so a stale or hand-written
        // share can never fire a pass on almost every request.
        if (ratio !== null && (typeof ratio !== 'number' || !Number.isFinite(ratio)
          || ratio < 0.1 || ratio >= 1)) {
          throw new Error(
            `cremator: policy ${name} must be null or a number in [0.1, 1)`);
        }
      }
    }
    // ADR-0112: a T2 share above the T3 share is a valid setting, not an
    // inversion to repair. The latch keeps every applied share exactly as given.
    this.policyEnabled = policy === null ? true : policy.enabled;
    this.policyT1Tokens = policy === null ? null : policy.t1Tokens;
    this.policyT2PostPassRatio = policy === null ? null : policy.t2PostPassRatio;
    this.policyTierLineRatio = policy === null ? null : policy.tierLineRatio;
    // ADR-0129: the option defaults to on, so a null override (no policy file)
    // and an override that does not name it both read as on.
    this.policyStopAutoNearCompaction = policy === null
      ? true
      : policy.stopAutoTriggerNearCompaction ?? true;
  }

  /**
   * The routed model changed, so the latch's baseline describes another model
   * (ADR-0072). Re-arm as a completed pass does: the next observation becomes
   * the baseline and does not fire. Unlike {@link notePassCompleted} this runs
   * even while the window is unknown, so a later resolution starts from the
   * switch rather than from a stale baseline.
   *
   * ISSUE-1175 / ADR-0104 decisions 2-3: the first reading is the new surface's
   * baseline even when it lands below the bar. It is not an excursion; the cold
   * baseline is the rebuilt depth, so the next fire is baseline + effective bar.
   */
  noteColdBoundary(): void {
    this.lastFireUsage = null;
    this.belowSinceFire = false;
    this.baselinePending = true;
    this.t1Count = 0;
    this.t2Count = 0;
    this.t1Failed45 = false;
    this.t2Queued = false;
    this.t1FiresPending = 0;
    this.baselineReason = 'cold';
    this.rebuildBaseline = false;
    this.pointBaselineConsumed = false;
    this.lineArmBaseline = false;
  }

  /** True when a configured bar (explicit or window-derived) arms the latch. */
  get enabled(): boolean {
    return this.threshold !== null;
  }

  /**
   * True when an automatic pass may fire at this boundary: the latch is armed
   * and the session policy has not turned automatic passes off (ISSUE-886).
   * A manual pass reads neither flag.
   */
  get autoEnabled(): boolean {
    if (!this.policyEnabled) return false;
    // ADR-0130: an unknown window arms the latch through the fallback bar, so
    // the automatic observation runs and the growth fire is measured against
    // that number. A configured bar with no window stays inert by name
    // (ADR-0078, ISSUE-1120): the stop lines it would have to respect are still
    // window-derived, and the fallback is not a stand-in for them.
    if (this.windowTokens === null && this.threshold !== null) return false;
    return this.effectiveBar !== null;
  }

  /**
   * ADR-0112: the effective tier line is the configured line; the shared
   * derivation is {@link effectiveTierLineOf}.
   */
  private tierLineOf(windowTokens: number, ratio: number): number {
    return effectiveTierLineOf(windowTokens, ratio);
  }

  /**
   * The token count a crossing is measured against. A session policy bar wins
   * (ISSUE-886); then an explicit configured bar; with neither, half the window
   * is the deprecated compatibility path; with neither window nor bar, the
   * trigger is off.
   *
   * ADR-0112: the resolved bar stands alone in every mode. Tiering does not
   * clamp it to the tier line, so a mount's journal names the configured bar.
   */
  get threshold(): number | null {
    const resolved = this.policyT1Tokens !== null ? this.policyT1Tokens
      : this.thresholdTokens !== null ? this.thresholdTokens
        : this.windowTokens === null ? null : this.windowTokens / 2;
    return resolved;
  }

  /**
   * ADR-0130: the bar the latch actually measures growth against. A configured
   * bar (explicit, policy or window-derived) is {@link threshold} and wins; with
   * no window and no bar, the configured fallback stands in.
   */
  private get effectiveBar(): number | null {
    const resolved = this.threshold;
    if (resolved !== null) return resolved;
    return this.windowTokens === null ? this.windowlessBarTokens : null;
  }

  /**
   * ADR-0130: the post-pass line that arms the fold while the window is unknown,
   * in the window-derived lines' place. A known window reads the ratio's line.
   */
  private get effectiveFoldLine(): number | null {
    return this.windowTokens === null ? this.windowlessEscalationTokens : null;
  }

  /**
   * The depth at or above which the automatic ask is stopped (owner ruling
   * 2026-11-30; ADR-0050): 70% of the host window, rounded UP so the line is
   * always an integer reading; see {@link skipThresholdOf}. Native compaction
   * is imminent there, so the ask would buy a few turns and cost one; the host
   * compacts and this latch re-arms from the compacted surface. No window
   * means no line.
   */
  get skipThreshold(): number | null {
    return skipThresholdOf(this.windowTokens);
  }

  /**
   * The first reading over 55% of the host window (the same ruling): once the
   * reading a pass left is at or above this line, no automatic pass fires until
   * the latch re-arms. No window means no line.
   */
  get postPassStopThreshold(): number | null {
    return postPassStopThresholdOf(this.windowTokens);
  }

  /**
   * The post-pass line of the trigger's current mode: the adjustable
   * `t2PostPassRatio` line (default 40%) in tiered mode, the single-tier 55%
   * line otherwise. The tiered stand-down and `t1Failed45` use this line; the
   * audit row records it as `postPassStopAt`. No window means no line.
   */
  get postPassStopLine(): number | null {
    if (this.windowTokens === null) return null;
    if (!this.isTiered) return this.postPassStopThreshold;
    const ratio = this.policyT2PostPassRatio ?? this.tiered!.t2PostPassRatio;
    return Math.floor(this.windowTokens * ratio) + 1;
  }

  /**
   * The growth after the last fire that re-fires the latch: the explicit bar
   * when one is configured, else half the window. The single-tier branch uses
   * this number; the tiered branch measures growth against the same bar, which
   * tiering does not clamp to the tier line (ADR-0112 removed ADR-0097's
   * clamp; the line only marks where the ladder queues its tier-2 fold). It
   * stays a named rule because ADR-0050 states re-arm in bars, not in
   * crossings.
   */
  private get rearmDelta(): number | null {
    // ADR-0130: one number, once — the bar the fire point uses is the bar the
    // re-arm growth uses, fallback included.
    return this.effectiveBar;
  }

  /**
   * The single-tier stop test (owner ruling 2026-11-30; ADR-0050): true when no
   * automatic pass may fire at this reading. Either condition is enough. The
   * reading is at or above the stop line, 70% of the host window: native
   * compaction is imminent, so the ask would buy a few turns and cost one. Or
   * the baseline — the reading the last pass left — is over the post-pass line,
   * 55% of the window: a pass that still leaves that much is the last of its
   * cycle. Tiered mode does not call this: its post-pass line is the adjustable
   * `t2PostPassRatio` (default 40%), applied at the tiered stand-down. The
   * second condition re-arms as the first does, through a below-bar excursion:
   * once a reading went under the bar since that pass, the next crossing fires
   * without a full bar, as it always did for a baseline above the stop line.
   * No window means no stop.
   */
  private stoodDown(estimatedTokens: number): boolean {
    const skipAt = this.skipThreshold;
    if (skipAt !== null && estimatedTokens >= skipAt) return true;
    const postPassStopAt = this.postPassStopThreshold;
    return postPassStopAt !== null && this.lastFireUsage !== null
      && !this.belowSinceFire && this.lastFireUsage >= postPassStopAt;
  }

  /**
   * ISSUE-1180 C1: records `reading` as the baseline and whether that baseline
   * already sits at or above the current host point. A baseline at or above the
   * point is not a lowered-point crossing by itself; a point that later moves
   * under it clears the mark through {@link setHostPointTokens}.
   *
   * ISSUE-1200: an at-rest pass baseline (`atRest`) is not a new crossing of the
   * point, so it keeps a consumed mark instead of re-arming the queue's arm.
   * ADR-0126: this mark decides the queue only; no tier-1 fire reads it.
   */
  private noteBaselineAt(reading: number, atRest = false): void {
    this.lastFireUsage = reading;
    // ISSUE-1286: every baseline assignment starts from "a pass left it".
    // Only the at-line arm below clears the mark again.
    this.lineArmBaseline = false;
    this.pointBaselineConsumed = (this.hostPointTokens !== null && reading >= this.hostPointTokens)
      || (atRest && this.pointBaselineConsumed);
  }

  /**
   * Records one observation and answers whether THIS observation fires and at
   * which tier. In single-tier mode (`!this.isTiered`), delegates to the
   * classic single-tier latch rules and emits `'t1'` on fire.
   *
   * A non-finite, zero or negative reading is refused by name and nothing is
   * recorded (ISSUE-909): the previous baseline, the excursion mark and the
   * tier counters stay exactly as they were, so a bad host row can neither
   * store itself as a baseline nor re-arm a crossing.
   */
  observeTier(reading: number, options: { billed?: boolean } = {}): TierDecision {
    const billed = options.billed ?? true;
    if (!validReading(reading)) return { fired: false, tier: null, reason: 'invalid-reading' };
    // A session policy can stop automatic passes without touching the latch:
    // no observation is recorded, so re-enabling resumes from the same baseline.
    if (!this.policyEnabled) return { fired: false, tier: null, reason: 'stood-down' };
    // ADR-0130: with no window, the configured fallback bar measures the growth
    // fire; a known window or an explicit bar is unchanged.
    const configuredBar = this.effectiveBar;
    if (configuredBar === null) return { fired: false, tier: null, reason: 'below-bar' };

    if (!this.isTiered) {
      if (this.baselinePending) {
        this.baselinePending = false;
        this.lastFireUsage = reading;
        /*
         * ISSUE-1175 / ADR-0104 decisions 2-3: a reading the cold boundary
         * consumed as its baseline is not an excursion in single-tier mode
         * either. The cold baseline is the rebuilt depth, so a later below-bar
         * read is no new low and the next fire is baseline + the bar.
         */
        const coldBaseline = this.baselineReason === 'cold';
        this.belowSinceFire = this.rebuildBaseline || coldBaseline
          ? false
          : reading < configuredBar;
        this.baselineReason = null;
        if (coldBaseline) this.rebuildBaseline = true;
        return { fired: false, tier: null, reason: 'baseline' };
      }
      // ADR-0121: the baseline is the lowest host-billed point the context
      // reached since the last fire. This branch is not a baseline write, so the
      // rule is applied for the ordinary observations only, one line below.
      this.lowerBaselineTo(reading, billed);
      if (reading < configuredBar) {
        if (this.rebuildBaseline) this.belowSinceFire = false;
        else this.belowSinceFire = true;
        return { fired: false, tier: null, reason: 'below-bar' };
      }
      if (this.stoodDown(reading)) return { fired: false, tier: null, reason: 'stood-down' };
      const delta = this.rearmDelta;
      const grew = this.lastFireUsage !== null && delta !== null
        && reading >= this.lastFireUsage + delta;
      // ADR-0121: growth is the only fire route; the excursion mark no longer
      // skips this test, it lowered the baseline above instead.
      if (this.lastFireUsage !== null && !grew) {
        return { fired: false, tier: null, reason: 'no-growth' };
      }
      this.belowSinceFire = false;
      this.lastFireUsage = reading;
      this.rebuildBaseline = false;
      return { fired: true, tier: 't1', reason: 't1' };
    }

    const tiered = this.tiered!;
    const t2PostPassRatio = this.policyT2PostPassRatio ?? tiered.t2PostPassRatio;
    const tierLineRatio = this.policyTierLineRatio ?? tiered.tierLineRatio;
    // ADR-0130: with no window, the post-pass reading arms the fold at the
    // configured fallback line instead of a share of a window nobody knows.
    const softLine = this.windowTokens === null
      ? this.effectiveFoldLine
      : Math.floor(this.windowTokens * t2PostPassRatio) + 1;
    const tierLine = this.windowTokens === null
      ? null
      : this.tierLineOf(this.windowTokens, tierLineRatio);
    const stopLine = this.skipThreshold;
    /**
     * ADR-0112: the configured-or-policy bar stands alone. Tiering does not
     * clamp it to the tier line; the line is only the point where the ladder
     * queues its tier-2 fold.
     */
    const bar = configuredBar;

    // Step 1: pending post-pass baseline
    if (this.baselinePending) {
      this.baselinePending = false;
      // ADR-0105/ADR-0106: the deferred reading is a baseline, so it never
      // fires, but it is also the only observation some crossings get. When it
      // lands at or above the effective line, arm the tier-2 queue here; no
      // later boundary can see the crossing a first host reading just skipped
      // over.
      const coldBaseline = this.baselineReason === 'cold';
      const wasQueued = this.t2Queued;
      const baselineAtLine = tierLine !== null && reading >= tierLine;
      this.noteBaselineAt(reading, !coldBaseline);
      /*
       * ISSUE-1175 / ADR-0104 decisions 2-3: a reading the cold boundary
       * consumed as its baseline is not an excursion, even below the bar. The
       * cold baseline becomes the rebuilt depth, so a later below-bar read is
       * no new low and the next fire is baseline + effective bar.
       */
      this.belowSinceFire = this.rebuildBaseline || coldBaseline ? false : reading < bar;
      if (this.baselineReason === 'post-t1' && softLine !== null) {
        // ADR-0099: the latest tier-1 pass decides the queue. A post-pass
        // reading over 40% queues tier 2 for the host-compaction hijack point;
        // a pass that brought the depth back to 40% or below clears the queue
        // the previous pass armed, because the premise ("the previous tier-1
        // trigger failed to bring the depth down to 40%") no longer holds.
        // ADR-0105 decision 2 / ISSUE-1180 C3: the consumed post-pass baseline
        // at or above the line is not itself a crossing, so the queue follows
        // the 40% test only; the line arm is charged when the line is crossed,
        // not when the pass baseline happens to land over it.
        this.t1Failed45 = reading >= softLine;
        // ADR-0099 decision 10: the total the pass left decides the rung. The
        // host point is where the hijack may run and never a reason to arm the
        // queue, so a post-pass depth at or above it arms nothing on its own; a
        // pass that leaves the depth at or below the share clears the queue.
        this.t2Queued = this.t1Failed45;
      } else if (baselineAtLine) {
        // No tier-1 pass ran, so `t1Failed45` is untouched; the baseline is the
        // first at-line reading of the cycle and arms the hijack.
        this.t2Queued = true;
      }
      this.baselineReason = null;
      if (coldBaseline) this.rebuildBaseline = true;
      return {
        fired: false,
        tier: null,
        reason: 'baseline',
        // ADR-0105 decision 1: the marker names a queue that started here.
        // The post-T1 branch can leave `t2Queued` false on an at-line baseline,
        // so the flag, not the geometry, decides the marker.
        ...(baselineAtLine && this.t2Queued && !wasQueued ? { t2Armed: 'tier-line' as const } : {}),
      };
    }

    /**
     * ADR-0129: the option, and the queued tier 2, hold the automatic tier-1
     * trigger. The step above has just taken the post-pass reading, so the queue
     * it armed (or kept) is the state of this observation: from here the context
     * grows to the host compaction point, where the hijack runs the fold as it
     * does today (ADR-0099).
     *
     * The hold is read at the two exits that would fire, not at the top: every
     * stand-down below keeps its own name and its own reason, and the hold names
     * itself only where this reading really would have fired. No tier counter
     * moves and the baseline stays where the pass left it, so nothing has to be
     * undone when the fold writes its own post-splice baseline. A manual press
     * does not pass through here: it runs a pass because a person asked for one,
     * not because a reading crossed a line.
     */
    const foldHoldsFire = this.policyStopAutoNearCompaction && this.t2Queued;

    // ADR-0121: the baseline is the lowest host-billed point the context reached
    // since the last fire, so a reading under it brings it down and the next fire
    // is one bar above that low. Applies before the at-line branch, so an arm's
    // growth point also follows the low.
    this.lowerBaselineTo(reading, billed);

    // Step 2: the effective line (ADR-0106 decision 2) — checked before no-growth
    const atLine = tierLine !== null && reading >= tierLine;
    const barAtLine = atLine && bar === tierLine;
    // ADR-0126: the cap fire is gone. The host point is a trigger, never a term
    // in the tier-1 fire target, so a baseline one bar under the point waits for
    // its own growth like any other (ADR-0121) and the pre-step runs the ladder
    // at the point itself (ADR-0108). ADR-0113's one-shot latch has nothing left
    // to hold.
    if (atLine) {
      // ADR-0099: the line no longer fires tier 2 or tier 3. ADR-0112: the bar is
      // not clamped to the line, so tier 1 fires here only when the configured
      // bar and the line coincide by value; every other bar waits for its own
      // growth, because the line no longer moves the tier-1 fire point.
      // ADR-0112's equality case: the configured bar and the line coincide by
      // value, so the exact 70% boundary may fire; anything above it is stopped.
      // ADR-0126: the host point's mark no longer holds this fire back, so the
      // one-shot property moves to the rule itself — one bar of growth (ADR-0121)
      // — and a reading that repeats at the line fires once, not on every step.
      if (!foldHoldsFire
        && bar === tierLine
        && this.lastFireUsage !== null && reading >= this.lastFireUsage + bar
        && (stopLine === null || reading <= stopLine)) {
        this.t1Count += 1;
        this.t1FiresPending += 1;
        this.belowSinceFire = false;
        this.noteBaselineAt(reading);
        this.rebuildBaseline = false;
        return { fired: true, tier: 't1', reason: 't1-tier-line' };
      }
      /**
       * ADR-0105 decision 1: a step can jump from below the bar past the line,
       * so no boundary below sees the crossing and no completed tier-1 pass can
       * queue tier 2 for the hijack point. The stand-down arms the queue itself,
       * once per crossing: the arm keeps the reading as the baseline, so a retry
       * or a same-depth boundary does not arm again while a crossing from below
       * the line, a below-bar excursion or a full bar of growth does. A baseline
       * below the line is itself the crossing (a first host reading, or a depth
       * this cycle has not passed), so the arm does not wait for one bar of
       * growth the jump already skipped. `t1Failed45` stays false and no tier
       * counter moves — no tier-1 pass ran here.
       *
       * ISSUE-1180 C1: a host point that routing moved below the standing
       * baseline is the same kind of crossing. The surface is already at or
       * over the point, so the pre-step cannot leave it stood down with an
       * empty queue. The arm consumes the transition once; a same-depth retry
       * does not arm again, while a below-bar excursion, a baseline below the
       * line or a full bar of growth still does.
       */
      const crossedLine = this.lastFireUsage === null
        || this.lastFireUsage < tierLine;
      const grewByBar = this.lastFireUsage !== null
        && reading >= this.lastFireUsage + bar;
      const loweredPoint = this.hostPointTokens !== null && this.lastFireUsage !== null
        && this.lastFireUsage >= this.hostPointTokens
        && reading >= this.hostPointTokens
        && !this.pointBaselineConsumed;
      // ISSUE-1200 / ISSUE-1286: the ordinary growth fire must be reachable
      // here; the arm stands down only while the reading is under
      // `baseline + bar` or at or over the 70% stop line. ADR-0126: no host-point
      // latch sits in this branch either.
      const latchGrowth = this.lastFireUsage !== null
        && reading >= this.lastFireUsage + bar
        && (stopLine === null || reading < stopLine);
      if (!latchGrowth) {
        if (!this.t2Queued
          && (this.belowSinceFire || crossedLine || grewByBar || loweredPoint)) {
          this.t2Queued = true;
          this.noteBaselineAt(reading);
          /*
           * ISSUE-1286: this reading is one an arm consumed, not one a pass
           * left, so the tiered post-pass stop below does not hold it
           * (ADR-0050 decision 7 names "the reading right after the last
           * pass"). ADR-0112: the line no longer moves the tier-1 fire point,
           * so this baseline only queues tier 2 and tier 1 fires on its own
           * growth from here. ADR-0126 retired the host-point cap latch, so no
           * host-point mark holds a later fire.
           */
          this.lineArmBaseline = true;
          this.belowSinceFire = false;
          return { fired: false, tier: null, reason: 'stood-down', t2Armed: 'tier-line' };
        }
        return { fired: false, tier: null, reason: 'stood-down' };
      }
    }

    // Step 3: below bar / no-growth
    if (reading < bar) {
      if (this.rebuildBaseline) this.belowSinceFire = false;
      else this.belowSinceFire = true;
      return { fired: false, tier: null, reason: 'below-bar' };
    }
    // The owner's second stop condition (ADR-0050 decision 7; ISSUE-839) in
    // tiered mode is the adjustable post-pass line, not the single-tier 55%
    // helper: a pass that left the depth over `t2PostPassRatio` (default 40%) is
    // the last of its cycle. The 70% stop line still bounds the step when a
    // policy raises the tier line above it; the below-bar excursion above
    // re-arms both. `t2PostPassRatio` reaches the latch through the policy
    // override (`policyT2PostPassRatio`) or the tiered defaults, and `softLine`
    // is that ratio's first reading over the line.
    if (stopLine !== null && reading >= stopLine) {
      return { fired: false, tier: null, reason: 'stood-down' };
    }
    if (!this.belowSinceFire && this.lastFireUsage !== null
      && softLine !== null && this.lastFireUsage >= softLine
      // ISSUE-1286: an arm's baseline is not "the reading right after the last
      // pass" (ADR-0050 decision 7), so this stop does not hold it; tier 1
      // fires on its own growth (ADR-0112). Every pass, splice, cold boundary
      // and fire baseline still holds it.
      && !this.lineArmBaseline) {
      return { fired: false, tier: null, reason: 'stood-down' };
    }
    /*
     * ADR-0126: the growth target is `baseline + bar` bounded by the 70% stop
     * line, and nothing else. The host point was a third term (ADR-0106 decision
     * 3) and the cap-fire latch kept it from clamping twice (ADR-0113); both are
     * gone, so a reading under the target does not fire whatever the point says,
     * and the pre-step runs the ladder at the point itself (ADR-0108).
     */
    // ADR-0121: growth is the only fire route; the excursion mark no longer
    // skips this test, it lowered the baseline above instead.
    if (this.lastFireUsage !== null
      && reading < Math.min(this.lastFireUsage + bar,
        stopLine ?? Number.POSITIVE_INFINITY)) {
      return { fired: false, tier: null, reason: 'no-growth' };
    }

    // Step 4: ordinary crossing reached. ADR-0099: only tier 1 fires here; a
    // queued tier 2 waits for the hijack point even though its 40% line is over.
    // ADR-0129: with the option on, an armed fold holds this fire too.
    if (foldHoldsFire) return { fired: false, tier: null, reason: 'queued-tier-2' };
    this.belowSinceFire = false;
    this.noteBaselineAt(reading);
    this.rebuildBaseline = false;
    this.t1Count += 1;
    this.t1FiresPending += 1;
    // ADR-0112: the fire arms nothing; the post-T1 baseline observation arms
    // the tier-2 fold when the post-pass total is over the T2 soft line.
    return { fired: true, tier: 't1', reason: 't1' };
  }

  /**
   * Records one observation and answers whether THIS observation fires.
   */
  observe(estimatedTokens: number, options: { billed?: boolean } = {}): boolean {
    return this.observeTier(estimatedTokens, options).fired;
  }

  /**
   * ADR-0121: the baseline is the lowest host-billed reading the context reached
   * since the last fire. A later reading under it brings it down, so the next
   * fire is always one bar above that low, in tiered and single-tier mode alike.
   * A local estimate is not a host reading and never becomes the baseline (the
   * baseline is "the first host reading after the apply, never a local estimate"
   * — ADR-0050 decision 3; ADR-0104:33-35; ISSUE-1285), so `billed` false leaves
   * the baseline alone.
   */
  private lowerBaselineTo(reading: number, billed: boolean): void {
    if (!billed || this.lastFireUsage === null) return;
    if (reading < this.lastFireUsage) this.lastFireUsage = reading;
  }

  /**
   * One pass completed — manual or auto, applied or refused, or it threw. The
   * next observation is the pass's post-removal reading and becomes the
   * baseline; the next fire needs one re-arm delta of NEW growth above it, or
   * a below-bar excursion (ADR-0050 Amendment 2026-11-18). A pass that refused
   * or threw leaves the surface unchanged, so the same rule holds: the next
   * reading describes what is actually in the context now.
   */
  notePassCompleted(): void {
    if (this.effectiveBar === null) return;
    this.t1FiresPending = 0;
    this.baselinePending = true;
    this.baselineReason = 'pass';
  }

  /**
   * A T1 pass completed: the next observation is its post-removal reading and
   * tests the T2 soft line (default 40%) for T2 escalation.
   */
  noteT1Completed(): void {
    if (this.effectiveBar === null) return;
    this.t1FiresPending = 0;
    this.baselinePending = true;
    this.baselineReason = 'post-t1';
  }

  /**
   * A written T3 summary at the host-compaction hijack point, or a written T2
   * fold through `noteT2FoldCompleted`, sets its post-splice baseline here: the
   * reading becomes the baseline immediately without deferring to
   * `baselinePending` and without touching the T2-line flags. A dry fold or a
   * summary that never landed writes no baseline; the hijack's own outcome
   * decides the next one (ADR-0099; ADR-0100).
   *
   * The reading is checked like `observeTier`'s (ISSUE-909): a NaN, an
   * Infinity, a zero or a negative stores nothing and returns `false`, so a
   * splice that reported no tokens leaves the old baseline in charge. `true`
   * means the reading became the baseline; `false` also covers a latch with no
   * bar, which stores nothing either.
   *
   * ADR-0104: a stored post-splice reading also sets the persisted rebuild
   * mark. The rebuilt depth is not an excursion: the mark keeps
   * `belowSinceFire` clear while it stands, so the next fire is the ordinary
   * growth fire at this baseline plus the effective bar. A fire, a host
   * compaction or a cold reset clears it.
   */
  noteTierSpliceCompleted(postSpliceTokens: number): boolean {
    const bar = this.threshold;
    if (bar === null || !validReading(postSpliceTokens)) return false;
    this.noteBaselineAt(postSpliceTokens);
    this.belowSinceFire = false;
    this.rebuildBaseline = true;
    this.baselinePending = false;
    this.baselineReason = null;
    return true;
  }

  /**
   * ADR-0099: take the queued tier-2 command, if one is queued. The queue is
   * spent whether the fold is written or abandoned at the hijack point; the
   * caller runs the dry fold after this returns `true`. The next observation is
   * not a baseline: the hijack's own outcome (a written fold's post-splice
   * reading, or a native compaction) sets the next one.
   *
   * ADR-0099 R-A: the T2-line miss that armed the queue is spent with it. The pair
   * never disagrees in a stored snapshot — `t1Failed45: true` with
   * `t2Queued: false` — and a restart reading the explicit field cannot derive
   * the queue back from the miss. A latch that was not queued is untouched.
   */
  consumeT2Queue(): boolean {
    if (!this.t2Queued) return false;
    this.t2Queued = false;
    this.t1Failed45 = false;
    return true;
  }

  /**
   * ADR-0099: a queued tier-2 fold was written at the hijack point. The queue
   * and the T2-line miss are consumed, the tier-2 counter records the pass, and the
   * post-splice reading becomes the baseline immediately — the same shape as
   * {@link noteTierSpliceCompleted}, which a non-queued splice uses. `true`
   * means the reading became the baseline; an invalid reading or a latch with
   * no bar stores nothing and answers `false`.
   */
  noteT2FoldCompleted(postSpliceTokens: number): boolean {
    this.t2Queued = false;
    this.t1Failed45 = false;
    this.t2Count += 1;
    return this.noteTierSpliceCompleted(postSpliceTokens);
  }

  /**
   * ADR-0099: the hijack point consumed the queued tier 2 but its dry fold
   * missed the T2 line (default 40%), so tier 3 runs at once on the untouched
   * surface. The attempt consumes the queue, the T2-line miss and the counters,
   * exactly as an attempted
   * T3 did under ADR-0095 decision 3; a T3 that lands then sets its post-splice
   * baseline through {@link noteTierSpliceCompleted}, and a T3 that fails leaves
   * the counters consumed with native compaction as the backstop.
   */
  noteT3HijackAttempted(): void {
    this.t1Count = 0;
    this.t2Count = 0;
    this.t1Failed45 = false;
    this.t2Queued = false;
    this.t1FiresPending = 0;
    this.baselineReason = null;
  }

  /**
   * A crossing reached the mount, but no pass could run — the adapter held no
   * unit an already-sent request had carried (the eligibility rule), so it had
   * nothing to table. The crossing is NOT consumed: the fire baseline is
   * cleared so the next above-bar observation fires, while a below-bar
   * excursion already seen stays seen. Without this, a first request that
   * crosses the bar before any result has been sent spends the crossing and
   * the next ask needs a full bar of new growth (ISSUE-300 item 11).
   *
   * A pass that DID run and found every unit settled, or whose ask was sent and
   * failed, must call `notePassCompleted` instead: the pass read the surface and
   * the next reading is its post-removal baseline.
   */
  notePassSkipped(): void {
    if (this.threshold === null) return;
    this.lastFireUsage = null;
    this.pointBaselineConsumed = false;
    /**
     * ISSUE-888: a fire that reaches here counted its crossing in `t1Count`,
     * but no pass ran, so the count was never a pass. Give it back — only a
     * fire this latch counted is resolved; a skip with no fire behind it (a
     * deferred apply, a stored-verdict pass) leaves the tally alone.
     */
    if (this.t1FiresPending > 0) {
      this.t1FiresPending -= 1;
      if (this.t1Count > 0) this.t1Count -= 1;
    }
  }

  /**
   * A native host compaction ended (`compaction/end` on dsh,
   * `session.compaction.ended` on opencode). The host rewrote the surface on
   * its own, so the old baseline no longer describes this session: re-arm as a
   * fresh latch and let the next observation fire. This is the ISSUE-022 DoD
   * backstop — native compaction is observed, never suppressed by this module.
   */
  noteNativeCompaction(): void {
    if (this.threshold === null) return;
    this.resetLadder();
  }

  /**
   * ADR-0126: a tier-3 summary landed over the tier-3 share, so the next trigger
   * is the host's own compaction and the ladder starts again from the surface
   * that summary left. Everything resets except the baseline, which becomes the
   * post-summary reading: the counters, the tier-2 queue and the tier-2 miss, the
   * excursion mark, the arm marks, the pending pass baseline and the rebuild mark.
   * A tier-2 fold, a refused summary and a summary over no share leave the state
   * alone. `true` means the reading became the baseline; an unusable reading
   * leaves the old baseline in charge and answers `false`.
   */
  noteT3ResultOverShare(postSpliceTokens: number): boolean {
    if (this.threshold === null || !validReading(postSpliceTokens)) return false;
    this.resetLadder();
    this.noteBaselineAt(postSpliceTokens);
    this.rebuildBaseline = true;
    return true;
  }

  /**
   * ADR-0126: the one reset a native compaction and a tier-3 result over the
   * tier-3 share both take — the baseline, the arm marks, the tier-2 queue and
   * the ladder state, exactly. A new baseline is assigned after it by the caller
   * that has one (a cold boundary defers its baseline, a summary keeps the
   * depth it left).
   */
  private resetLadder(): void {
    this.baselinePending = false;
    this.lastFireUsage = null;
    this.belowSinceFire = false;
    this.t1Count = 0;
    this.t2Count = 0;
    this.t1Failed45 = false;
    this.t2Queued = false;
    this.t1FiresPending = 0;
    this.baselineReason = null;
    this.rebuildBaseline = false;
    this.pointBaselineConsumed = false;
    this.lineArmBaseline = false;
  }

  /**
   * The state a remount restores (ISSUE-336): the baseline, the excursion mark
   * and the pending post-pass baseline. Plain numbers, no I/O — the mount
   * writes them beside the session's ledger and reads them back on restart.
   */
  snapshot(): PruneWindowTriggerState {
    if (!this.isTiered) {
      return {
        lastFireUsage: this.lastFireUsage,
        belowSinceFire: this.belowSinceFire,
        baselinePending: this.baselinePending,
        ...(this.rebuildBaseline ? { rebuildBaseline: true } : {}),
      };
    }
    return {
      lastFireUsage: this.lastFireUsage,
      belowSinceFire: this.belowSinceFire,
      baselinePending: this.baselinePending,
      baselineReason: this.baselineReason,
      t1Count: this.t1Count,
      t2Count: this.t2Count,
      t1Failed45: this.t1Failed45,
      t2Queued: this.t2Queued,
      ...(this.rebuildBaseline ? { rebuildBaseline: true } : {}),
      ...(this.pointBaselineConsumed ? { pointBaselineConsumed: true } : {}),

      ...(this.lineArmBaseline ? { lineArmBaseline: true } : {}),
    };
  }

  /**
   * Rehydrate a persisted snapshot (ISSUE-336), so the first above-bar
   * observation after a restart does not immediately re-ask just-judged units.
   * A malformed state is refused by name; a store reads fail-open and never
   * hands garbage here.
   */
  restore(state: PruneWindowTriggerState): void {
    const {
      lastFireUsage,
      belowSinceFire,
      baselinePending,
      baselineReason,
      t1Count,
      t2Count,
      t1Failed45,
      t2Queued,
      rebuildBaseline,
      pointBaselineConsumed,
      pointFireConsumed,
      lineArmBaseline,
    } = state;
    if (lastFireUsage !== null
      && (typeof lastFireUsage !== 'number' || !Number.isSafeInteger(lastFireUsage)
        || lastFireUsage < 0)) {
      throw new Error(
        'cremator: trigger state lastFireUsage must be null or a non-negative safe integer');
    }
    if (typeof belowSinceFire !== 'boolean') {
      throw new Error('cremator: trigger state belowSinceFire must be a boolean');
    }
    if (typeof baselinePending !== 'boolean') {
      throw new Error('cremator: trigger state baselinePending must be a boolean');
    }
    if (baselineReason !== undefined && baselineReason !== null
      && baselineReason !== 'pass' && baselineReason !== 'post-t1' && baselineReason !== 'cold') {
      throw new Error(
        'cremator: trigger state baselineReason must be null, "pass", "post-t1", or "cold"');
    }
    if (t1Count !== undefined
      && (typeof t1Count !== 'number' || !Number.isSafeInteger(t1Count) || t1Count < 0)) {
      throw new Error(
        'cremator: trigger state t1Count must be a non-negative safe integer');
    }
    if (t2Count !== undefined
      && (typeof t2Count !== 'number' || !Number.isSafeInteger(t2Count) || t2Count < 0)) {
      throw new Error(
        'cremator: trigger state t2Count must be a non-negative safe integer');
    }
    if (t1Failed45 !== undefined && typeof t1Failed45 !== 'boolean') {
      throw new Error('cremator: trigger state t1Failed45 must be a boolean');
    }
    if (t2Queued !== undefined && typeof t2Queued !== 'boolean') {
      throw new Error('cremator: trigger state t2Queued must be a boolean');
    }
    if (rebuildBaseline !== undefined && typeof rebuildBaseline !== 'boolean') {
      throw new Error('cremator: trigger state rebuildBaseline must be a boolean');
    }
    if (pointBaselineConsumed !== undefined && typeof pointBaselineConsumed !== 'boolean') {
      throw new Error('cremator: trigger state pointBaselineConsumed must be a boolean');
    }
    if (pointFireConsumed !== undefined && typeof pointFireConsumed !== 'boolean') {
      throw new Error('cremator: trigger state pointFireConsumed must be a boolean');
    }
    if (lineArmBaseline !== undefined && typeof lineArmBaseline !== 'boolean') {
      throw new Error('cremator: trigger state lineArmBaseline must be a boolean');
    }
    this.lastFireUsage = lastFireUsage;
    // ADR-0104: the mark keeps the excursion mark clear while it stands, so a
    // stored pair that contradicts that rule normalizes to the no-excursion side.
    this.belowSinceFire = rebuildBaseline === true ? false : belowSinceFire;
    this.rebuildBaseline = rebuildBaseline ?? false;
    this.pointBaselineConsumed = pointBaselineConsumed ?? false;
    this.lineArmBaseline = lineArmBaseline ?? false;
    // ADR-0126: a restored `pointFireConsumed` is validated above and then
    // ignored; no fire reads it any more, so an older latch restores at the
    // behaviour this build has.
    this.baselinePending = baselinePending;
    this.baselineReason = baselineReason ?? null;
    this.t1Count = t1Count ?? 0;
    this.t2Count = t2Count ?? 0;
    this.t1Failed45 = t1Failed45 ?? false;
    // A restart ends any pending pass: no fire survives to be given back.
    this.t1FiresPending = 0;
    /**
     * ADR-0099: a stored snapshot written before this field existed carries
     * the same state in `t1Failed45` — the T2-line miss that arms the queue — so
     * the queue is derived from it when the explicit field is absent. A
     * reader that predates the field therefore still restores a queued tier 2,
     * and the flag's only other value is false.
     */
    this.t2Queued = t2Queued ?? this.t1Failed45;
    /**
     * ADR-0099 R-A: an explicit `false` is a spent queue, so the T2-line miss
     * that armed it is spent too. A restored latch never carries the disagreeing
     * pair, and a file written before this rule (the old hijack's mid-pass
     * snapshot) restores as not queued exactly as the explicit field says.
     */
    if (t2Queued === false) this.t1Failed45 = false;
  }
}
