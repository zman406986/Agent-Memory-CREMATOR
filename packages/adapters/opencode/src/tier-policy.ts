/**
 * The tier policy of one OpenCode session (ISSUE-1192; ADR-0110).
 *
 * The pill's sliders are percents. The ladder wants tokens. This module is the
 * one place that converts between them, so the GUI's numbers and the trigger's
 * numbers are the same arithmetic. It is pure: no filesystem, no core import,
 * because the built GUI bundle inlines it.
 *
 * Precedence: a stored per-session value, then the mount's
 * `crematorTieredCompaction`, then the shipped default. An absent draft keeps
 * today's mount behavior.
 */

import type { OpencodeModelSettingsEntry } from './tier-config.js';

/** What one session stores. Every field may defer to the mount. */
export interface OpencodeSessionPolicy {
  /** The auto-prune switch; null keeps the mount's `enabled`. */
  readonly autoPrune: boolean | null;
  /** The T1 bar as a percent of the window; null keeps the mount's bar. */
  readonly t1Percent: number | null;
  /** The T2 post-pass line as a percent; null keeps the mount's ratio. */
  readonly t2Percent: number | null;
  /** The tier line as a percent; null keeps the mount's ratio. */
  readonly t3Percent: number | null;
  /**
   * ADR-0129: "stop auto trigger if nearing compaction"; null means the
   * shipped answer, which is on. While it is on and the queued tier 2 stands,
   * the automatic tier-1 trigger stops and the context rolls to the host
   * compaction point, where the compaction hook runs the fold.
   */
  readonly stopAutoTriggerNearCompaction: boolean | null;
}

/** No write at all; the ladder keeps the mount's behavior. */
export const EMPTY_SESSION_POLICY: OpencodeSessionPolicy = Object.freeze({
  autoPrune: null,
  t1Percent: null,
  t2Percent: null,
  t3Percent: null,
  stopAutoTriggerNearCompaction: null,
});

/** Slider minimum, in whole percents (ADR-0111: no 0/off value). */
export const TIER_PERCENT_MIN = 10;
/** Slider maximum for T1 and T2, in whole percents (ADR-0106 decision 5). */
export const TIER_PERCENT_MAX = 99;
/** The 70% stop line, the same constant the core trigger reads. */
const STOP_LINE_SHARE = 0.7;

/** The mount's resolved tiered config, as this module reads it. */
export interface OpencodePolicyMount {
  readonly enabled: boolean;
  readonly pruneThresholdTokens: number;
  readonly t2PostPassRatio: number;
  readonly tierLineRatio: number;
}

/** The numbers the trigger needs for one session, or null for "keep config". */
export interface OpencodePolicyOverrides {
  readonly enabled: boolean;
  readonly t1Tokens: number | null;
  readonly t2PostPassRatio: number | null;
  readonly tierLineRatio: number | null;
  /** ADR-0129: the option in force; on when nothing names it. */
  readonly stopAutoTriggerNearCompaction: boolean;
}

/** One nullable integer among `policy.get`'s two blocks. */
export interface OpencodePolicyPercents {
  readonly t1?: number;
  readonly t2?: number;
  readonly t3?: number;
}

/** The tokens an effective policy fires at. */
export interface OpencodePolicyTokens {
  readonly t1?: number;
  readonly t2?: number;
  readonly t3?: number;
}

/**
 * `policy.get` and `policy.set` answer this shape. Unknown numbers are omitted,
 * not null, so the RPC schema stays plain JSON Schema. `reason` is present only
 * on a refusal.
 */
export interface OpencodePolicyView {
  readonly ok: boolean;
  readonly tiered: boolean;
  /** The effective auto-prune switch; false while the ladder is off. */
  readonly autoPrune: boolean;
  /**
   * ISSUE-1439 / ADR-0140 decision 5: whose `policy.json` this view read. A
   * fork that inherits its parent's settings reports `'parent'` and refuses a
   * session-scoped save; its own record is not in force.
   */
  readonly settingsSource?: 'parent' | 'session';
  readonly windowTokens?: number;
  readonly hostPointTokens?: number;
  /** The unclamped T1 bar, in tokens; present when a window and bar exist. */
  readonly t1BarTokens?: number;
  /** What fires, in tokens. */
  readonly effective?: OpencodePolicyTokens;
  /** The setting behind {@link effective}, in whole percents. */
  readonly effectivePercent?: OpencodePolicyPercents;
  /** The stored setting in tokens, when a window makes that convertible. */
  readonly stored?: OpencodePolicyTokens;
  /** The stored setting exactly as it sits in `policy.json`. */
  readonly storedPercent?: OpencodePolicyPercents;
  /**
   * The all-sessions defaults this session falls back to for a field it did not
   * set (ADR-0115). Present only for a field the defaults record names.
   */
  readonly defaultPercent?: OpencodePolicyPercents;
  /** Those defaults in tokens at the reported window. */
  readonly defaultTokens?: OpencodePolicyTokens;
  /** The defaults' auto-prune switch, when the record names one. */
  readonly defaultAutoPrune?: boolean;
  /** ADR-0129: the option in force for this session; on when nothing names it. */
  readonly stopAutoTriggerNearCompaction?: boolean;
  /** The option as this session's own record holds it (ADR-0129). */
  readonly storedStopAutoTriggerNearCompaction?: boolean;
  /** The option as the all-sessions defaults hold it (ADR-0129). */
  readonly defaultStopAutoTriggerNearCompaction?: boolean;
  /**
   * ADR-0129: whether the queued tier 2 (the fold) stands, and the point it
   * runs at. With the option on the fold runs at the host compaction point;
   * with it off it runs at the next tier-1 point, the reading
   * `nextFireTokens` reports. Both are absent while no fold is due.
   */
  readonly foldArmed?: boolean;
  readonly foldAtTokens?: number | null;
  readonly foldAtCompactionPoint?: boolean;
  /**
   * ISSUE-1407 finding 3 / ADR-0135: tier 1 is stood down by the pass that
   * armed the fold, so no next fire exists to draw. The menu says so instead of
   * naming a number the trigger will not fire; absent while tier 1 still fires.
   */
  readonly stoodDown?: boolean;
  /** Slider maxima: all three are 99; the host point is advisory (ADR-0112). */
  readonly maxPercent: OpencodePolicyPercents;
  readonly storedAutoPrune?: boolean;
  /** The next reading T1 fires at; present only when a window and bar exist. */
  readonly nextFireTokens?: number;
  readonly reason?: string;
}

/** One refusal of a draft, named so the GUI can show it. */
export interface OpencodePolicyRefusal {
  readonly reason: string;
  readonly detail: string;
}

/** The input `policyView` needs. */
export interface OpencodePolicyInput {
  readonly mount: OpencodePolicyMount | null;
  readonly policy: OpencodeSessionPolicy;
  /**
   * The all-sessions defaults (ADR-0115). A field the session did not set is
   * read from here before the mount config is consulted. Absent means none.
   */
  readonly defaults?: OpencodeSessionPolicy;
  readonly windowTokens: number | null;
  readonly hostPointTokens: number | null;
  /** The T1 baseline a pass left; null means the next fire is the bar. */
  readonly lastFireUsage: number | null;
  /**
   * ADR-0129: the queued tier 2 in the stored trigger state. The ladder reads
   * it here so the menu and the trigger name the same fold.
   */
  readonly foldArmed?: boolean;
  /**
   * ISSUE-1407 finding 3 / ADR-0135: the stand-down verdict itself, as
   * `t1StoodDownOf` reads it. The caller passes the trigger's own answer, so
   * the menu and the trigger cannot name different states.
   */
  readonly stoodDown?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
    && value >= TIER_PERCENT_MIN && value <= TIER_PERCENT_MAX;
}

/**
 * A positive window. The trigger's own resolver refuses a non-positive or
 * non-finite window; this module treats that as "no window".
 */
function usableWindow(windowTokens: number | null): number | null {
  return windowTokens !== null && Number.isFinite(windowTokens) && windowTokens >= 1
    ? Math.floor(windowTokens)
    : null;
}

/** The whole percent a ratio names, rounded to the nearest slider step. */
export function percentOfRatio(ratio: number): number {
  return Math.round(ratio * 100);
}

/** The whole percent a token count is of a window. */
export function percentOfTokens(tokens: number, windowTokens: number): number {
  return Math.round(tokens / windowTokens * 100);
}

/** The tokens a whole percent names at one window; at least one. */
export function tokensOfPercent(percent: number, windowTokens: number): number {
  return Math.max(1, Math.round(windowTokens * percent / 100));
}

/**
 * The line a stored share names (ISSUE-1339). The share is a decimal, not a
 * whole percent: 0.67232 of 200,000 is 134,464, while 67% of it is 134,000.
 * The share's shortest round-tripping decimal is parsed into an integer
 * fraction and the product is taken in integers, so the crossing's own
 * rounding is the only rounding.
 */
function tierLineFromShare(
  windowTokens: number,
  ratio: number,
  crossing: 'at-or-above' | 'over',
): number {
  const share = decimalFractionOf(ratio);
  const scaled = BigInt(windowTokens) * share.numerator;
  if (crossing === 'over') return Number(scaled / share.denominator) + 1;
  return Number((scaled + share.denominator - 1n) / share.denominator);
}

/** The stored decimal as an exact integer fraction (ISSUE-1339). */
function decimalFractionOf(value: number): { numerator: bigint; denominator: bigint } {
  const text = String(value);
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/u.exec(text);
  if (match === null) return { numerator: BigInt(Math.round(value * 100)), denominator: 100n };
  const whole = match[1] ?? '0';
  const digits = match[2] ?? '';
  const exponent = Number(match[3] ?? '0');
  let numerator = BigInt(whole + digits);
  let denominator = 10n ** BigInt(digits.length);
  if (exponent > 0) numerator *= 10n ** BigInt(exponent);
  if (exponent < 0) denominator *= 10n ** BigInt(-exponent);
  return { numerator, denominator };
}

/** The 70% stop line, rounded up like the trigger's `skipThresholdOf`. */
export function stopLineOf(windowTokens: number | null): number | null {
  const window = usableWindow(windowTokens);
  return window === null ? null : Math.ceil(window * STOP_LINE_SHARE);
}

/**
 * The tier-1 fire point, mirrored from core's `t1FireTargetOf`
 * (`packages/core/src/prune/window-trigger.ts:115-136`). This module is inlined
 * into the GUI bundle and imports no core module, so the function is repeated
 * here rather than imported; a test holds it to core's answer. The target is
 * the baseline plus the bar, capped at the last reading strictly under the 70%
 * stop line: the trigger stands down at the line itself, so a target ON the
 * line could never fire. ISSUE-1431: a growth point exactly on the tier line is
 * not a fire point either; it moves one token over, so the menu and the trigger
 * name the same reading. A missing baseline is the cold ladder, the bar alone.
 * Null only when the bar is unusable.
 */
function t1FireTargetTokensOf(
  baselineTokens: number | null,
  thresholdTokens: number | null,
  windowTokens: number | null,
  tierLineTokens: number | null = null,
): number | null {
  if (thresholdTokens === null || !Number.isFinite(thresholdTokens)
    || thresholdTokens <= 0) return null;
  const baseline = baselineTokens !== null && Number.isSafeInteger(baselineTokens)
    && baselineTokens >= 0 ? baselineTokens : null;
  const growth = (baseline ?? 0) + thresholdTokens;
  // ISSUE-1431: never exactly on the tier line; the first reading over it fires.
  const uncapped = tierLineTokens !== null && growth === tierLineTokens ? growth + 1 : growth;
  const stop = stopLineOf(windowTokens);
  const bounded = stop === null ? uncapped : Math.min(uncapped, stop - 1);
  return Math.max(1, Math.ceil(bounded));
}

/**
 * The tier line in tokens, exactly as configured (ADR-0112: neither the host
 * compaction point nor the 70% stop line caps it; both are advisory warnings).
 */
export function tierLineOf(
  windowTokens: number | null,
  ratio: number,
): number | null {
  const window = usableWindow(windowTokens);
  if (window === null) return null;
  return tierLineFromShare(window, ratio, 'at-or-above');
}

/**
 * The T3 slider maximum at one window. ADR-0112: no cap, so it is the whole
 * percent range ceiling for every window. The host point is advisory only.
 */
export function maxT3PercentOf(
  windowTokens: number | null,
): number | null {
  const window = usableWindow(windowTokens);
  if (window === null) return null;
  return TIER_PERCENT_MAX;
}

/** The T2 post-pass line in tokens (`postPassStopLine` in the core trigger). */
export function t2LineOf(
  windowTokens: number | null,
  ratio: number,
): number | null {
  const window = usableWindow(windowTokens);
  return window === null ? null : tierLineFromShare(window, ratio, 'over');
}

/**
 * Reads one stored record leniently. A malformed file is treated as no write,
 * so a hand-edited `policy.json` cannot wedge a mount.
 */
export function parseStoredPolicy(text: string): OpencodeSessionPolicy {
  const result = parseStoredPolicyResult(text);
  return result.ok ? result.policy : EMPTY_SESSION_POLICY;
}

/**
 * ISSUE-1428: the same read, keeping a malformed file distinct from a record
 * that names nothing. The boundary keeps using {@link parseStoredPolicy}; a
 * save uses this so it can refuse instead of merging over the empty record.
 */
export function parseStoredPolicyResult(text: string):
{ readonly ok: true; readonly policy: OpencodeSessionPolicy }
| { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    return { ok: false,
      reason: `the file is not valid JSON (${error instanceof Error ? error.message : String(error)})` };
  }
  return { ok: true, policy: policyFromParsed(parsed) };
}

function policyFromParsed(parsed: unknown): OpencodeSessionPolicy {
  if (!isRecord(parsed)) return EMPTY_SESSION_POLICY;
  const autoPrune = parsed['autoPrune'];
  const t1Percent = parsed['t1Percent'];
  const t2Percent = parsed['t2Percent'];
  const t3Percent = parsed['t3Percent'];
  /*
   * ADR-0111: a stored whole percent below the 10% floor clamps up to it, so a
   * stale file can never fire a pass near every request. A value above the
   * ceiling is still dropped to the mount's setting, as before.
   */
  const storedPercent = (value: unknown): number | null => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value)
      || value > TIER_PERCENT_MAX) {
      return null;
    }
    return Math.max(TIER_PERCENT_MIN, value);
  };
  return {
    autoPrune: typeof autoPrune === 'boolean' ? autoPrune : null,
    t1Percent: storedPercent(t1Percent),
    t2Percent: storedPercent(t2Percent),
    t3Percent: storedPercent(t3Percent),
    // ADR-0129: a stored value that is not a boolean is not a setting, so the
    // session reads the defaults and then the shipped answer (on).
    stopAutoTriggerNearCompaction:
      typeof parsed['stopAutoTriggerNearCompaction'] === 'boolean'
        ? parsed['stopAutoTriggerNearCompaction'] as boolean
        : null,
  };
}

/** The exact text `policy.json` holds; a clean write keeps only known fields. */
export function serializeSessionPolicy(policy: OpencodeSessionPolicy): string {
  return `${JSON.stringify({
    version: 1,
    ...(policy.autoPrune === null ? {} : { autoPrune: policy.autoPrune }),
    ...(policy.t1Percent === null ? {} : { t1Percent: policy.t1Percent }),
    ...(policy.t2Percent === null ? {} : { t2Percent: policy.t2Percent }),
    ...(policy.t3Percent === null ? {} : { t3Percent: policy.t3Percent }),
    ...(policy.stopAutoTriggerNearCompaction === null ? {}
      : { stopAutoTriggerNearCompaction: policy.stopAutoTriggerNearCompaction }),
  }, null, 2)}\n`;
}

/** True when the record asks for nothing; applying it is a no-op. */
export function isEmptyPolicy(policy: OpencodeSessionPolicy): boolean {
  return policy.autoPrune === null && policy.t1Percent === null
    && policy.t2Percent === null && policy.t3Percent === null
    && policy.stopAutoTriggerNearCompaction === null;
}

/**
 * A session's record with the all-sessions defaults filled in (ADR-0115). A
 * field the session set keeps its value; an absent field takes the default. This
 * is the record the ladder fires on and the menu shows, one layer above the
 * session's own write and one below nothing.
 */
export function withDefaults(
  policy: OpencodeSessionPolicy,
  defaults: OpencodeSessionPolicy = EMPTY_SESSION_POLICY,
): OpencodeSessionPolicy {
  return {
    autoPrune: policy.autoPrune ?? defaults.autoPrune,
    t1Percent: policy.t1Percent ?? defaults.t1Percent,
    t2Percent: policy.t2Percent ?? defaults.t2Percent,
    t3Percent: policy.t3Percent ?? defaults.t3Percent,
    stopAutoTriggerNearCompaction:
      policy.stopAutoTriggerNearCompaction ?? defaults.stopAutoTriggerNearCompaction,
  };
}

/**
 * Merges an RPC draft into the current record and validates every field it
 * names (ISSUE-1192). `undefined` leaves a field as it stands; `null` clears it
 * back to the mount.
 */
export function mergePolicyDraft(
  current: OpencodeSessionPolicy,
  draft: unknown,
): { readonly ok: true; readonly policy: OpencodeSessionPolicy } | { readonly ok: false; readonly refusal: OpencodePolicyRefusal } {
  if (!isRecord(draft)) {
    return { ok: false, refusal: { reason: 'invalid-draft', detail: 'the draft must be an object' } };
  }
  const field = (
    name: 'autoPrune' | 'stopAutoTriggerNearCompaction' | 't1Percent' | 't2Percent' | 't3Percent',
    currentValue: boolean | number | null,
    accept: (value: unknown) => boolean,
  ): { readonly ok: true; readonly value: boolean | number | null } | { readonly ok: false; readonly refusal: OpencodePolicyRefusal } => {
    if (!(name in draft)) return { ok: true, value: currentValue };
    const value = draft[name];
    if (value === null) return { ok: true, value: null };
    if (!accept(value)) {
      return {
        ok: false,
        refusal: {
          reason: `${name}-invalid`,
          detail: name === 'autoPrune' || name === 'stopAutoTriggerNearCompaction'
            ? `${name} must be a boolean or null`
            : `${name} must be a whole percent in ${TIER_PERCENT_MIN}..${TIER_PERCENT_MAX}, or null`,
        },
      };
    }
    return { ok: true, value: value as boolean | number };
  };
  const autoPrune = field('autoPrune', current.autoPrune, value => typeof value === 'boolean');
  if (!autoPrune.ok) return { ok: false, refusal: autoPrune.refusal };
  const stopNear = field('stopAutoTriggerNearCompaction',
    current.stopAutoTriggerNearCompaction, value => typeof value === 'boolean');
  if (!stopNear.ok) return { ok: false, refusal: stopNear.refusal };
  const t1 = field('t1Percent', current.t1Percent, isPercent);
  if (!t1.ok) return { ok: false, refusal: t1.refusal };
  const t2 = field('t2Percent', current.t2Percent, isPercent);
  if (!t2.ok) return { ok: false, refusal: t2.refusal };
  const t3 = field('t3Percent', current.t3Percent, isPercent);
  if (!t3.ok) return { ok: false, refusal: t3.refusal };
  const policy: OpencodeSessionPolicy = {
    autoPrune: autoPrune.value as boolean | null,
    t1Percent: t1.value as number | null,
    t2Percent: t2.value as number | null,
    t3Percent: t3.value as number | null,
    stopAutoTriggerNearCompaction: stopNear.value as boolean | null,
  };
  // ADR-0112: every tier share is independent. A T2 above T3, or a T3 above the
  // host compaction point, is stored as written; only the per-field
  // whole-percent range is validated. The host point is advisory (a warning),
  // never a refusal.
  return { ok: true, policy };
}

/** The trigger overrides a stored policy names, or null for "keep config". */
export function overridesOf(
  policy: OpencodeSessionPolicy,
  windowTokens: number | null,
  mount: OpencodePolicyMount | null,
  /** ISSUE-1375 / ADR-0140: the model's own entry, read between the session
   * record and the mount's config. */
  modelEntry: OpencodeModelSettingsEntry | null = null,
): OpencodePolicyOverrides | null {
  if (isEmptyPolicy(policy) && modelEntry === null) return null;
  const window = usableWindow(windowTokens);
  let modelTokens: number | null = null;
  // A session's own bar is the first layer: when it names one, the entry's
  // size is inert and is neither used nor refused (ISSUE-1375).
  if (modelEntry !== null && policy.t1Percent === null) {
    if (modelEntry.t1Percent !== undefined) {
      modelTokens = window === null ? modelEntry.t1Tokens ?? null
        : tokensOfPercent(modelEntry.t1Percent, window);
    } else if (modelEntry.t1Tokens !== undefined) {
      modelTokens = modelEntry.t1Tokens;
    }
  }
  if (modelTokens !== null && window !== null && modelTokens > window) {
    throw new Error(`cremator: the model's T1 bar ${String(modelTokens)} is above its`
      + ` context window ${String(window)}; a bar above the window can never fire`);
  }
  return {
    enabled: policy.autoPrune ?? modelEntry?.enabled ?? mount?.enabled ?? true,
    t1Tokens: policy.t1Percent !== null && window !== null
      ? tokensOfPercent(policy.t1Percent, window)
      : modelTokens,
    t2PostPassRatio: policy.t2Percent === null ? null : policy.t2Percent / 100,
    tierLineRatio: policy.t3Percent === null ? null : policy.t3Percent / 100,
    // ADR-0129: on when neither the session nor the defaults name it, the same
    // answer the view reports.
    stopAutoTriggerNearCompaction: policy.stopAutoTriggerNearCompaction ?? true,
  };
}

/** The pieces of {@link OpencodePolicyView} that do not depend on a policy. */
function storedBlocksOf(
  policy: OpencodeSessionPolicy,
): Pick<OpencodePolicyView,
  'storedPercent' | 'storedAutoPrune' | 'storedStopAutoTriggerNearCompaction'> {
  const storedPercent: { t1?: number; t2?: number; t3?: number } = {
    ...(policy.t1Percent === null ? {} : { t1: policy.t1Percent }),
    ...(policy.t2Percent === null ? {} : { t2: policy.t2Percent }),
    ...(policy.t3Percent === null ? {} : { t3: policy.t3Percent }),
  };
  return {
    ...(Object.keys(storedPercent).length === 0 ? {} : { storedPercent }),
    ...(policy.autoPrune === null ? {} : { storedAutoPrune: policy.autoPrune }),
    ...(policy.stopAutoTriggerNearCompaction === null
      ? {} : { storedStopAutoTriggerNearCompaction: policy.stopAutoTriggerNearCompaction }),
  };
}

/**
 * The all-sessions defaults as the menu shows them (ADR-0115): the stored
 * percents, their tokens at this window, and the switch, each only when the
 * defaults record names it.
 */
function defaultsBlocksOf(
  defaults: OpencodeSessionPolicy,
  window: number | null,
): Pick<OpencodePolicyView,
  'defaultPercent' | 'defaultTokens' | 'defaultAutoPrune'
  | 'defaultStopAutoTriggerNearCompaction'> {
  const defaultPercent: { t1?: number; t2?: number; t3?: number } = {
    ...(defaults.t1Percent === null ? {} : { t1: defaults.t1Percent }),
    ...(defaults.t2Percent === null ? {} : { t2: defaults.t2Percent }),
    ...(defaults.t3Percent === null ? {} : { t3: defaults.t3Percent }),
  };
  const defaultTokens: { t1?: number; t2?: number; t3?: number } = {
    ...(defaults.t1Percent === null || window === null
      ? {} : { t1: tokensOfPercent(defaults.t1Percent, window) }),
    ...(defaults.t2Percent === null || window === null
      ? {} : { t2: t2LineOf(window, defaults.t2Percent / 100) as number }),
    ...(defaults.t3Percent === null || window === null
      ? {} : { t3: tierLineOf(window, defaults.t3Percent / 100) as number }),
  };
  return {
    ...(Object.keys(defaultPercent).length === 0 ? {} : { defaultPercent }),
    ...(Object.keys(defaultTokens).length === 0 ? {} : { defaultTokens }),
    ...(defaults.autoPrune === null ? {} : { defaultAutoPrune: defaults.autoPrune }),
    ...(defaults.stopAutoTriggerNearCompaction === null
      ? {} : { defaultStopAutoTriggerNearCompaction: defaults.stopAutoTriggerNearCompaction }),
  };
}

/**
 * The effective numbers of one session: what the trigger will fire at and what
 * the sliders should show. Recomputed at every window change (ADR-0110).
 */
export function policyView(input: OpencodePolicyInput): OpencodePolicyView {
  const mount = input.mount;
  const defaults = input.defaults ?? EMPTY_SESSION_POLICY;
  // ADR-0115: the effective numbers are the session's own fields with the
  // all-sessions defaults filled in. `stored` stays the session's own record, so
  // the menu can tell a session setting from an inherited one.
  const applied = withDefaults(input.policy, defaults);
  const window = usableWindow(input.windowTokens);
  const point = input.hostPointTokens !== null && Number.isFinite(input.hostPointTokens)
    ? Math.floor(input.hostPointTokens)
    : null;
  const tiered = mount !== null && mount.enabled;
  const maxT3Percent = maxT3PercentOf(window);
  const base = {
    ok: true,
    tiered,
    autoPrune: applied.autoPrune ?? mount?.enabled ?? false,
    // ADR-0129: the option in force; on when neither the session nor the
    // defaults name it.
    stopAutoTriggerNearCompaction: applied.stopAutoTriggerNearCompaction ?? true,
    maxPercent: {
      t1: TIER_PERCENT_MAX,
      t2: TIER_PERCENT_MAX,
      ...(maxT3Percent === null ? {} : { t3: maxT3Percent }),
    } as OpencodePolicyPercents,
    ...storedBlocksOf(input.policy),
    ...defaultsBlocksOf(defaults, window),
    ...(window === null ? {} : { windowTokens: window }),
    ...(point === null ? {} : { hostPointTokens: point }),
  };
  if (!tiered) return base;

  // The mount's T1 is an absolute token count, not a share; with a window it
  // reads as that share for the slider, and without one it still fires in tokens.
  const t1Percent = applied.t1Percent ?? (window === null
    ? null
    : Math.max(TIER_PERCENT_MIN, Math.min(TIER_PERCENT_MAX,
      percentOfTokens(mount.pruneThresholdTokens, window))));
  const t3Ratio = applied.t3Percent === null
    ? mount.tierLineRatio
    : applied.t3Percent / 100;
  const t3Percent = Math.max(TIER_PERCENT_MIN, Math.min(TIER_PERCENT_MAX,
    applied.t3Percent ?? percentOfRatio(t3Ratio)));
  // ADR-0112: T2 is a post-T1 total and T3 a post-T2 total, so the view reports
  // the configured T2 share even when it sits above T3.
  const t2Ratio = applied.t2Percent === null
    ? mount.t2PostPassRatio
    : applied.t2Percent / 100;
  const t2Percent = Math.max(TIER_PERCENT_MIN, Math.min(TIER_PERCENT_MAX,
    applied.t2Percent ?? percentOfRatio(t2Ratio)));
  const barTokens = window === null
    ? null
    : applied.t1Percent === null
      ? mount.pruneThresholdTokens
      : tokensOfPercent(applied.t1Percent, window);
  // ADR-0112: T1's bar is reported as configured, not clamped to the tier line;
  // ISSUE-1431: the next fire target moves one token over the line when the bar's
  // growth point would land exactly on it. The stop line still bounds the target.
  // ADR-0126: the host point is reported beside the target and bounds nothing.
  const t1Tokens = barTokens;
  const t2Tokens = t2LineOf(window, t2Ratio);
  const t3Tokens = tierLineOf(window, t3Ratio);
  /**
   * ISSUE-1407 finding 3 / ADR-0135: a stood-down tier 1 fires nothing, so
   * there is no next fire to name. The bar above the baseline is arithmetic
   * the trigger no longer runs; drawing it was the ISSUE-1382 defect on this
   * side of the mount.
   */
  const stoodDown = input.stoodDown === true;
  const nextFireTokens = stoodDown || t1Tokens === null
    ? null
    : t1FireTargetTokensOf(input.lastFireUsage, t1Tokens, window, t3Tokens);
  /**
   * ADR-0129: the fold the menu reports. The queued tier 2 is the armed state;
   * the option in force decides the point it runs at. With the option on the
   * context rolls to the host compaction point, where the compaction hook runs
   * the fold; with it off tier 1 fires at its next point and the fold runs
   * there. Both numbers come from this view, so the menu and the ladder cannot
   * name different points.
   */
  const stopNear = applied.stopAutoTriggerNearCompaction ?? true;
  const foldArmed = input.foldArmed === true;
  /**
   * ISSUE-1407 finding 3: a stood-down tier 1 has no next point to run the fold
   * at, so the fold waits for the compaction point whatever the option says.
   * Naming the next T1 point here would name a fire the trigger has stopped.
   */
  const foldAtCompactionPoint = stopNear || stoodDown;
  const foldAt = !foldArmed ? null
    : foldAtCompactionPoint ? point
      : (nextFireTokens === null ? null : Math.floor(nextFireTokens));
  const effective: { t1?: number; t2?: number; t3?: number } = {
    ...(t1Tokens === null ? {} : { t1: Math.floor(t1Tokens) }),
    ...(t2Tokens === null ? {} : { t2: t2Tokens }),
    ...(t3Tokens === null ? {} : { t3: t3Tokens }),
  };
  const effectivePercent: { t1?: number; t2?: number; t3?: number } = {
    ...(t1Percent === null ? {} : { t1: t1Percent }),
    ...(t2Percent === null ? {} : { t2: t2Percent }),
    ...(t3Percent === null ? {} : { t3: t3Percent }),
  };
  const stored = input.policy.t1Percent === null && input.policy.t2Percent === null
    && input.policy.t3Percent === null
    ? {}
    : {
      ...(input.policy.t1Percent === null || window === null ? {} : {
        t1: tokensOfPercent(input.policy.t1Percent, window),
      }),
      ...(input.policy.t2Percent === null || window === null ? {} : {
        t2: t2LineOf(window, input.policy.t2Percent / 100) as number,
      }),
      ...(input.policy.t3Percent === null || window === null ? {} : {
        t3: tierLineOf(window, input.policy.t3Percent / 100) as number,
      }),
    };
  return {
    ...base,
    ...(barTokens === null ? {} : { t1BarTokens: Math.floor(barTokens) }),
    ...(Object.keys(effective).length === 0 ? {} : { effective }),
    ...(Object.keys(effectivePercent).length === 0 ? {} : { effectivePercent }),
    ...(Object.keys(stored).length === 0 ? {} : { stored }),
    ...(nextFireTokens === null ? {} : { nextFireTokens: Math.floor(nextFireTokens) }),
    ...(stoodDown ? { stoodDown: true } : {}),
    ...(foldArmed ? {
      foldArmed: true,
      foldAtCompactionPoint,
      ...(foldAt === null ? {} : { foldAtTokens: foldAt }),
    } : {}),
  };
}

/** `12,345` — the token text the menu shows under each slider. */
export function formatTokens(value: number): string {
  const text = String(Math.max(0, Math.floor(value)));
  let out = '';
  for (let index = 0; index < text.length; index += 1) {
    if (index > 0 && (text.length - index) % 3 === 0) out += ',';
    out += text[index];
  }
  return out;
}
