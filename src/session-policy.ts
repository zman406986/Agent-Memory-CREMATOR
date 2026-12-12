/**
 * Per-session policy overrides (ISSUE-886; GitHub Agent-Memory-CREMATOR#8).
 *
 * A session may tune the automatic ladder without a profile edit or a remount.
 * The overrides live in one small file beside the session's ledger:
 *
 *   `<crematorStorageRoot>/sessions/<id>/policy.json`
 *
 * `policy.json` > plugin `config` > defaults. The file is optional and
 * hand-editable; a missing or unreadable file is `{}`, which is exactly the
 * configured behavior, so every existing session is unchanged. The mount reads
 * it before each boundary and applies the numbers to the latch; `enabled: false`
 * stops automatic T1/T2/T3 only, while the manual `/cremate` and `forget` seams
 * keep working.
 *
 * The reader stats the file and re-parses only when its mtime changes, so a
 * boundary costs one stat in the steady state. The writer is atomic: a temp file
 * in the same directory is renamed over `policy.json`. A reset removes the file;
 * an ENOENT is not a failure.
 *
 * ISSUE-1428: the reader stays lenient so a hand-edited file never wedges a
 * boundary, but the writer refuses a file it could not read or parse. The
 * merge would otherwise start from `{}` and the rename would erase the only
 * copy; instead the file stays byte for byte and a timestamped copy is kept.
 */
import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync,
  writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_TIERED_COMPACTION, tierLineFromShare } from '@cremator/core';
import type { TieredCompactionConfig, TriggerPolicyOverrides } from '@cremator/core';
import { resolveSessionStorage } from './storage.js';

/** The file name under one session's directory. */
export const SESSION_POLICY_FILE = 'policy.json';

/**
 * The overrides one session may store. Every field is optional; an absent field
 * defers to the plugin config and then to the built-in default.
 */
export interface SessionPolicy {
  /**
   * `false` disables automatic T1/T2/T3 triggers for this session. Manual
   * `/cremate` and `forget` stay usable, and deterministic at-rest removals are
   * not an automatic tier trigger.
   */
  readonly enabled?: boolean;
  /** Tier 1 prune cadence as a fraction of the window (0.25 is 25%). */
  readonly t1TriggerRatio?: number;
  /**
   * An absolute T1 token bar (the Issue #8 shape). It arms the latch as the
   * tier-1 trigger, but no automatic observation or pass reads it until a
   * context window resolves, and the manual pass refuses `no-window` until
   * then (ADR-0078); with a window, it is used when no `t1TriggerRatio` is set.
   */
  readonly pruneThresholdTokens?: number;
  /** Tier 2 post-T1 fold threshold as a fraction of the window. */
  readonly t2PostPassRatio?: number;
  /**
   * The tier line as a fraction of the window. Nothing is clamped to it: the
   * tier-1 bar stands alone in every mode (ADR-0112).
   * The domain is [0.1, 1) at every seam (ISSUE-1119; ADR-0111): this
   * validator, the config resolver (`resolveTieredCompaction`), the latch's
   * override check and the dock's whole-percent sliders all refuse 1, so 0.99
   * (99%) is the highest line any of them accepts; 0.1 (10%) is the lowest.
   */
  readonly tierLineRatio?: number;
  /**
   * ADR-0129: "stop auto trigger if nearing compaction", on by default. While
   * it is on and a tier-1 pass left the post-T1 total over the tier-2 line (the
   * queued tier 2), the automatic tier-1 trigger stops firing: the context
   * rolls to the host compaction point, where the hijack runs the fold. Manual
   * presses (`/cremate`, the popover's `T1 cremate now`) are not affected.
   * `false` restores today's behavior, where tier 1 fires at its next point.
   */
  readonly stopAutoTriggerNearCompaction?: boolean;
}

/** The built-in three-tier proportions the route reports as `defaults`. */
export const SESSION_POLICY_DEFAULTS = Object.freeze({
  enabled: true,
  t1TriggerRatio: 0.25,
  t2PostPassRatio: DEFAULT_TIERED_COMPACTION.t2PostPassRatio,
  tierLineRatio: DEFAULT_TIERED_COMPACTION.tierLineRatio,
  stopAutoTriggerNearCompaction: true,
});

/** The config values a policy defers to. */
export interface SessionPolicyConfigView {
  readonly pruneThresholdTokens: number | null;
  readonly tieredCompaction: TieredCompactionConfig | null;
}

/**
 * The all-sessions defaults (ISSUE-1201, ADR-0114): one `sessionDefaults`
 * object in the plugin's own config row, under the field names a
 * `policy.json` uses. A field that is absent is not a default at all, so an
 * empty object leaves every session on the row config's own chain.
 */
export interface SessionDefaults {
  readonly enabled?: boolean;
  readonly t1TriggerRatio?: number;
  readonly t2PostPassRatio?: number;
  readonly tierLineRatio?: number;
  readonly stopAutoTriggerNearCompaction?: boolean;
}

/** The one config row key the defaults live under. */
export const SESSION_DEFAULTS_CONFIG_KEY = 'sessionDefaults';

/**
 * What the row stores: whole percents, 10 to 99, the numbers the popover's
 * sliders show. The plugin converts them to shares when it reads them, so the
 * policy layer and the config page agree on one band without a decimal in it.
 */
export interface StoredSessionDefaults {
  readonly enabled?: boolean;
  readonly t1Percent?: number;
  readonly t2Percent?: number;
  readonly t3Percent?: number;
  /**
   * ADR-0129: the option as a default, under the same field name a
   * `policy.json` uses. Absent is not a default.
   */
  readonly stopAutoTriggerNearCompaction?: boolean;
}

/** Nothing saved: every session follows the row config, as before ADR-0114. */
export const EMPTY_SESSION_DEFAULTS: SessionDefaults = Object.freeze({});

/**
 * One model's entry in the row's `modelSettings` record (ISSUE-1375, ADR-0140):
 * whether CREMATOR triggers automatically for that model, and the trigger size
 * in the two forms the policy already takes — a whole percent of the window or
 * an absolute count. Both size fields may stand; the share wins when they do.
 */
export interface ModelSettingsEntry {
  readonly enabled?: boolean;
  readonly t1Percent?: number;
  readonly t1Tokens?: number;
}

/**
 * The row's live `modelSettings` record. `differentiateModels` is the owner's
 * switch "differentiate settings for different models"; off leaves every model
 * on today's chain. `subagentsInheritParent` is "subagents always inherit the
 * parent session's settings", off by default. Keys are `provider/model`.
 */
export interface ModelSettings {
  readonly differentiateModels: boolean;
  readonly subagentsInheritParent: boolean;
  readonly models: Readonly<Record<string, ModelSettingsEntry>>;
}

/** The one config row key the per-model record lives under. */
export const MODEL_SETTINGS_CONFIG_KEY = 'modelSettings';

/** Nothing saved: every model follows the chain from `policy.json` down. */
export const EMPTY_MODEL_SETTINGS: ModelSettings = Object.freeze({
  differentiateModels: false,
  subagentsInheritParent: false,
  models: Object.freeze({}),
});

/** The effective numbers one session's boundary (and the route) act under. */
export interface EffectiveSessionPolicy {
  readonly enabled: boolean;
  readonly t1TriggerRatio: number | null;
  readonly t1Tokens: number | null;
  readonly t2PostPassRatio: number;
  readonly t2Tokens: number | null;
  /**
   * ADR-0106: the line the boundary acts under, not the stored slider: the
   * resolved configured ratio.
   */
  readonly tierLineRatio: number;
  readonly t3Tokens: number | null;
  /** The dock's slider ceiling in whole percent (10..99), null without a tiered window. */
  readonly t3MaxPercent: number | null;
  /** ADR-0129: the option in force for this session; on when nothing names it. */
  readonly stopAutoTriggerNearCompaction: boolean;
}

/** A `policy.json` that cannot be read as a policy. */
export class SessionPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionPolicyError';
  }
}

/** No durable storage root is configured, so no policy file can live anywhere. */
export class SessionPolicyUnavailable extends Error {
  constructor() {
    super('cremator: no durable storage root is configured for a session policy');
    this.name = 'SessionPolicyUnavailable';
  }
}

/**
 * ISSUE-1428: a `policy.json` that exists but cannot be read or parsed. A save
 * refuses by this name instead of merging over the empty policy and renaming
 * the only copy away.
 */
export class SessionPolicyFileUnreadable extends SessionPolicyError {
  constructor(message: string) {
    super(message);
    this.name = 'SessionPolicyFileUnreadable';
  }
}

const EMPTY_POLICY: SessionPolicy = Object.freeze({});
const POLICY_KEYS = new Set(['enabled', 't1TriggerRatio', 'pruneThresholdTokens',
  't2PostPassRatio', 'tierLineRatio', 'stopAutoTriggerNearCompaction']);
/**
 * Retired tier-schedule settings (ADR-0099 decision 6): a stored policy or an
 * older client may still name them. They are accepted and ignored so that file
 * loads, and they never become overrides.
 */
const RETIRED_POLICY_KEYS = new Set(['t2MinT1Count', 't3MinT2Count']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { code?: unknown }).code === 'ENOENT';
}

/**
 * ADR-0111: every percent seam accepts whole percents 10-99. A stored ratio is
 * a share, so 10% is the floor; a stale file below it is dropped by
 * {@link salvageRatio} and a PUT below it is refused here. ISSUE-1379: the
 * dropped field is reset to its default, never clamped into a value nobody
 * chose.
 */
const RATIO_MIN = 0.1;

function isRatio(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
    && value >= RATIO_MIN && value < 1;
}

/**
 * A stored ratio salvaged from disk. A stale share below 10%, a non-numeric,
 * zero or >= 1 value is dropped to the configured default, never clamped.
 */
function salvageRatio(value: unknown): number | null {
  return isRatio(value) ? value : null;
}

function isBar(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/**
 * The one file a session's overrides live in. `resolveSessionStorage` owns the
 * session-id guard (no `.`, `..`, separators or NUL) and the collision-free
 * directory name, so this derived path cannot escape the root.
 */
export function sessionPolicyPath(root: string, sessionId: string): string {
  const target = resolveSessionStorage(root, sessionId);
  return join(dirname(target.databasePath), SESSION_POLICY_FILE);
}

/**
 * Validate a client-supplied partial policy. Unknown fields and out-of-range
 * values are refused by name rather than silently dropped, so a typo in the
 * PUT body is visible to the caller. The two retired tier-schedule settings are
 * the exception: they are accepted and ignored so an old policy still loads.
 */
export function validateSessionPolicy(value: unknown,
  windowTokens: number | null = null): SessionPolicy {
  if (!isRecord(value)) throw new SessionPolicyError('policy must be a JSON object');
  for (const key of Object.keys(value)) {
    if (RETIRED_POLICY_KEYS.has(key)) continue;
    if (!POLICY_KEYS.has(key)) throw new SessionPolicyError(`unknown policy field: ${key}`);
  }
  const policy: {
    enabled?: boolean;
    t1TriggerRatio?: number;
    pruneThresholdTokens?: number;
    t2PostPassRatio?: number;
    tierLineRatio?: number;
    stopAutoTriggerNearCompaction?: boolean;
  } = {};
  if ('enabled' in value) {
    if (typeof value['enabled'] !== 'boolean') {
      throw new SessionPolicyError('enabled must be a boolean');
    }
    policy.enabled = value['enabled'];
  }
  if ('t1TriggerRatio' in value) {
    if (!isRatio(value['t1TriggerRatio'])) {
      throw new SessionPolicyError('t1TriggerRatio must be a finite number in [0.1, 1)');
    }
    policy.t1TriggerRatio = value['t1TriggerRatio'];
  }
  if ('pruneThresholdTokens' in value) {
    if (!isBar(value['pruneThresholdTokens'])) {
      throw new SessionPolicyError('pruneThresholdTokens must be a positive safe integer');
    }
    // ISSUE-1377 (owner rule: a wrong value is refused at save, never silently
    // clamped): a bar above the context window can never fire, so the number is
    // named and refused here instead of being stored and ignored later.
    if (windowTokens !== null && value['pruneThresholdTokens'] > windowTokens) {
      throw new SessionPolicyError(`the bar ${String(value['pruneThresholdTokens'])} is above `
        + `this session's context window ${String(windowTokens)}; a bar above the window `
        + 'can never fire');
    }
    policy.pruneThresholdTokens = value['pruneThresholdTokens'];
  }
  if ('t2PostPassRatio' in value) {
    if (!isRatio(value['t2PostPassRatio'])) {
      throw new SessionPolicyError('t2PostPassRatio must be a finite number in [0.1, 1)');
    }
    policy.t2PostPassRatio = value['t2PostPassRatio'];
  }
  if ('tierLineRatio' in value) {
    if (!isRatio(value['tierLineRatio'])) {
      throw new SessionPolicyError('tierLineRatio must be a finite number in [0.1, 1)');
    }
    policy.tierLineRatio = value['tierLineRatio'];
  }
  if ('stopAutoTriggerNearCompaction' in value) {
    if (typeof value['stopAutoTriggerNearCompaction'] !== 'boolean') {
      throw new SessionPolicyError('stopAutoTriggerNearCompaction must be a boolean');
    }
    policy.stopAutoTriggerNearCompaction = value['stopAutoTriggerNearCompaction'];
  }
  return Object.freeze(policy);
}

/** Whether a config value is a live reference (schemastery's volatile field). */
function isLiveReference(value: unknown): value is { get(): unknown } {
  return value !== null && typeof value === 'object'
    && typeof (value as { get?: unknown }).get === 'function';
}

/** One whole percent in the sliders' 10..99 band, or null when it is not one. */
function wholePercent(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && Math.floor(value) === value
    && value >= 10 && value <= 99 ? value : null;
}

/** The slider position nearest a share, kept inside the 10..99 band. */
function sliderPercent(ratio: number): number {
  return Math.min(99, Math.max(10, Math.round(ratio * 100)));
}

/**
 * Read the all-sessions defaults out of the row config (ISSUE-1201, ADR-0114).
 *
 * The row's `Config` declares `sessionDefaults` volatile, so the value handed
 * to `apply` is a live reference and `.get()` answers what the row holds at
 * this moment; a plain object is read as it is, so a stub host and a test need
 * no schema. The row stores whole percents; the shares the policy layer uses
 * are those percents divided by 100. A value outside the band is not a default:
 * the field is dropped and `onDropped` names it, never clamped into a setting
 * nobody chose. A value that is not a set of fields at all (a number, a string)
 * has no field to name, so the node itself is named by
 * {@link SESSION_DEFAULTS_CONFIG_KEY}.
 */
export function readSessionDefaults(value: unknown,
  onDropped?: (field: string) => void): SessionDefaults {
  let raw: unknown = value;
  if (isLiveReference(raw)) {
    try {
      raw = raw.get();
    } catch {
      return EMPTY_SESSION_DEFAULTS;
    }
  }
  // Nothing saved is not a mistake: an absent node (or an empty YAML key) is
  // silent, and the session simply follows the row config.
  if (raw === undefined || raw === null) return EMPTY_SESSION_DEFAULTS;
  if (!isRecord(raw)) {
    // Named, not silent: the plugin then says once that what stands in the row
    // is not a set of fields, and the page shows the same to the operator.
    onDropped?.(SESSION_DEFAULTS_CONFIG_KEY);
    return EMPTY_SESSION_DEFAULTS;
  }
  const defaults: {
    enabled?: boolean;
    t1TriggerRatio?: number;
    t2PostPassRatio?: number;
    tierLineRatio?: number;
    stopAutoTriggerNearCompaction?: boolean;
  } = {};
  if (raw['enabled'] !== undefined) {
    if (typeof raw['enabled'] === 'boolean') defaults.enabled = raw['enabled'];
    else onDropped?.('enabled');
  }
  // ADR-0129: the option is a plain boolean, so a stored non-boolean is named
  // and dropped like any other refused field; it is never read as false.
  if (raw['stopAutoTriggerNearCompaction'] !== undefined) {
    if (typeof raw['stopAutoTriggerNearCompaction'] === 'boolean') {
      defaults.stopAutoTriggerNearCompaction = raw['stopAutoTriggerNearCompaction'];
    } else {
      onDropped?.('stopAutoTriggerNearCompaction');
    }
  }
  for (const [stored, ratio] of [['t1Percent', 't1TriggerRatio'],
    ['t2Percent', 't2PostPassRatio'], ['t3Percent', 'tierLineRatio']] as const) {
    const candidate = raw[stored];
    if (candidate === undefined) continue;
    const percent = wholePercent(candidate);
    if (percent === null) onDropped?.(stored);
    else defaults[ratio] = percent / 100;
  }
  return Object.freeze(defaults);
}

/** True for exactly one non-empty `provider/model` pair. */
function isModelKey(value: string): boolean {
  const slash = value.indexOf('/');
  return slash > 0 && slash < value.length - 1 && value.indexOf('/', slash + 1) === -1;
}

/**
 * Read the row's `modelSettings` record (ISSUE-1375, ADR-0140).
 *
 * The row declares the field volatile, so the value handed to `apply` is a live
 * reference and `.get()` answers what the row holds now; a plain object is read
 * as it is, so a stub host and a test need no schema. Every rule is the one
 * ADR-0114 states for `sessionDefaults`: a value outside its band or of the
 * wrong type has that field dropped and named once through `onDropped`, never
 * clamped, while the rest of the record keeps answering. The record adds two
 * shapes of its own: a model key must be one `provider/model` pair, and an entry
 * must be a set of fields.
 */
export function readModelSettings(value: unknown,
  onDropped?: (field: string) => void): ModelSettings {
  let raw: unknown = value;
  if (isLiveReference(raw)) {
    try {
      raw = raw.get();
    } catch {
      return EMPTY_MODEL_SETTINGS;
    }
  }
  if (raw === undefined || raw === null) return EMPTY_MODEL_SETTINGS;
  if (!isRecord(raw)) {
    onDropped?.(MODEL_SETTINGS_CONFIG_KEY);
    return EMPTY_MODEL_SETTINGS;
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== 'differentiateModels' && key !== 'subagentsInheritParent'
      && key !== 'models') onDropped?.(key);
  }
  let differentiateModels = false;
  if (record['differentiateModels'] !== undefined) {
    if (typeof record['differentiateModels'] === 'boolean') {
      differentiateModels = record['differentiateModels'];
    } else onDropped?.('differentiateModels');
  }
  let subagentsInheritParent = false;
  if (record['subagentsInheritParent'] !== undefined) {
    if (typeof record['subagentsInheritParent'] === 'boolean') {
      subagentsInheritParent = record['subagentsInheritParent'];
    } else onDropped?.('subagentsInheritParent');
  }
  const models: Record<string, ModelSettingsEntry> = {};
  const rawModels = record['models'];
  if (rawModels !== undefined) {
    if (!isRecord(rawModels)) {
      onDropped?.('models');
    } else {
      const entries = rawModels as Record<string, unknown>;
      for (const [key, candidate] of Object.entries(entries)) {
        if (!isModelKey(key)) {
          onDropped?.(`models.${key}`);
          continue;
        }
        if (!isRecord(candidate)) {
          onDropped?.(`models.${key}`);
          continue;
        }
        const entry: { enabled?: boolean; t1Percent?: number; t1Tokens?: number } = {};
        for (const field of Object.keys(candidate)) {
          if (field !== 'enabled' && field !== 't1Percent' && field !== 't1Tokens') {
            onDropped?.(`models.${key}.${field}`);
          }
        }
        const enabled = candidate['enabled'];
        if (enabled !== undefined) {
          if (typeof enabled === 'boolean') entry.enabled = enabled;
          else onDropped?.(`models.${key}.enabled`);
        }
        const percent = candidate['t1Percent'];
        if (percent !== undefined) {
          const whole = wholePercent(percent);
          if (whole === null) onDropped?.(`models.${key}.t1Percent`);
          else entry.t1Percent = whole;
        }
        const tokens = candidate['t1Tokens'];
        if (tokens !== undefined) {
          if (isBar(tokens)) entry.t1Tokens = tokens;
          else onDropped?.(`models.${key}.t1Tokens`);
        }
        models[key] = Object.freeze(entry);
      }
    }
  }
  return Object.freeze({ differentiateModels, subagentsInheritParent,
    models: Object.freeze(models) });
}

/**
 * The entry the record has for one model, or null when the switch is off or the
 * model is not in the record. The caller passes the model key `provider/id`.
 */
export function modelEntryOf(modelSettings: ModelSettings,
  modelKey: string | null): ModelSettingsEntry | null {
  if (!modelSettings.differentiateModels || modelKey === null) return null;
  return modelSettings.models[modelKey] ?? null;
}

/** One side of the settings chain: a session's own saved values and its model. */
export interface SettingsSource {
  readonly policy: SessionPolicy;
  readonly modelKey: string | null;
}

/**
 * The one function a session resolves its trigger settings through at a boundary
 * (ISSUE-1375, ADR-0140 decision 6). The source is parent-first exactly when the
 * mount passes a parent (override on and the session is a subagent); the model
 * entry is read only when the switch is on and the source names a model. The
 * child's own window is the one every share resolves against.
 */
export function boundarySettingsOf(input: {
  readonly session: SettingsSource;
  readonly parent: SettingsSource | null;
  readonly windowTokens: number | null;
  readonly defaults: SessionDefaults;
  readonly modelSettings: ModelSettings;
}, onRefused?: (message: string) => void): TriggerPolicyOverrides {
  const source = input.parent ?? input.session;
  return triggerOverridesOf(source.policy, input.windowTokens, input.defaults,
    modelEntryOf(input.modelSettings, source.modelKey), onRefused);
}

/**
 * Which layer the status line names: the session's own, the model's, the
 * defaults, or — when more than one layer supplies a value — `mixed`
 * (ISSUE-1403).
 */
export type SettingsLayer = 'session' | 'model' | 'defaults' | 'mixed';

/** The words the status line uses for the five values it can name a layer for. */
const SETTINGS_VALUE_WORDS = Object.freeze({
  enabled: 'the automatic trigger switch',
  t1: 'the T1 size',
  t2: 'the tier 2 share',
  t3: 'the tier 3 line',
  stop: 'the stop near compaction switch',
});

/**
 * ISSUE-1403: the layer each value resolves from, in the order the popover shows
 * them, by the same precedence the latch reads (`triggerOverridesOf`). Presence
 * of one key is not "this layer decides": a file holding only the stop switch
 * still takes its T1 size from the model's entry or the defaults.
 */
export interface SettingsLayers {
  readonly layer: SettingsLayer;
  readonly session: readonly string[];
  readonly model: readonly string[];
  readonly defaults: readonly string[];
}

/**
 * `entrySizeRefused` is ADR-0140 decision 5: a size above the window is not put in
 * force, so the layer that supplies the size is the one after the entry.
 */
export function settingsLayersOf(policy: SessionPolicy,
  modelEntry: ModelSettingsEntry | null, entrySizeRefused = false): SettingsLayers {
  const session: string[] = [];
  const model: string[] = [];
  const defaults: string[] = [];
  const namesT1 = policy.t1TriggerRatio !== undefined
    || policy.pruneThresholdTokens !== undefined;
  const entryNamesT1 = modelEntry !== null
    && (modelEntry.t1Percent !== undefined || modelEntry.t1Tokens !== undefined);
  // The switch and the size can come from the model's entry; the other three
  // fall straight from the session's file to the all-sessions defaults.
  if (policy.enabled !== undefined) session.push(SETTINGS_VALUE_WORDS.enabled);
  else if (modelEntry?.enabled !== undefined) model.push(SETTINGS_VALUE_WORDS.enabled);
  else defaults.push(SETTINGS_VALUE_WORDS.enabled);
  if (namesT1) session.push(SETTINGS_VALUE_WORDS.t1);
  else if (entryNamesT1 && !entrySizeRefused) model.push(SETTINGS_VALUE_WORDS.t1);
  else defaults.push(SETTINGS_VALUE_WORDS.t1);
  if (policy.t2PostPassRatio !== undefined) session.push(SETTINGS_VALUE_WORDS.t2);
  else defaults.push(SETTINGS_VALUE_WORDS.t2);
  if (policy.tierLineRatio !== undefined) session.push(SETTINGS_VALUE_WORDS.t3);
  else defaults.push(SETTINGS_VALUE_WORDS.t3);
  if (policy.stopAutoTriggerNearCompaction !== undefined) session.push(SETTINGS_VALUE_WORDS.stop);
  else defaults.push(SETTINGS_VALUE_WORDS.stop);
  const supplied = [session, model, defaults].filter(list => list.length > 0).length;
  const layer: SettingsLayer = supplied !== 1
    ? 'mixed' : session.length > 0 ? 'session' : model.length > 0 ? 'model' : 'defaults';
  return { layer, session, model, defaults };
}

/** The layer in force under the record, by the same precedence the latch reads. */
export function settingsLayerOf(policy: SessionPolicy,
  modelEntry: ModelSettingsEntry | null): SettingsLayer {
  return settingsLayersOf(policy, modelEntry).layer;
}

/**
 * The values the popover's save item writes: this session's effective numbers,
 * each rounded to the whole percent every slider offers, so the config page's
 * fields land on a position their controls can show. Rounding here picks the
 * nearest position for the values in force; it never changes a stored setting.
 */
export function sessionDefaultsFromEffective(
  effective: EffectiveSessionPolicy): StoredSessionDefaults {
  const defaults: {
    enabled: boolean;
    t1Percent: number;
    t2Percent: number;
    t3Percent: number;
    stopAutoTriggerNearCompaction: boolean;
  } = {
    enabled: effective.enabled,
    t1Percent: sliderPercent(effective.t1TriggerRatio ?? SESSION_POLICY_DEFAULTS.t1TriggerRatio),
    t2Percent: sliderPercent(effective.t2PostPassRatio),
    t3Percent: sliderPercent(effective.tierLineRatio),
    stopAutoTriggerNearCompaction: effective.stopAutoTriggerNearCompaction,
  };
  return Object.freeze(defaults);
}

/** The config row's shape for a defaults object already in force. */
export function storedDefaultsOf(defaults: SessionDefaults): StoredSessionDefaults {
  const stored: {
    enabled?: boolean;
    t1Percent?: number;
    t2Percent?: number;
    t3Percent?: number;
    stopAutoTriggerNearCompaction?: boolean;
  } = {};
  if (defaults.enabled !== undefined) stored.enabled = defaults.enabled;
  if (defaults.t1TriggerRatio !== undefined) stored.t1Percent = sliderPercent(defaults.t1TriggerRatio);
  if (defaults.t2PostPassRatio !== undefined) stored.t2Percent = sliderPercent(defaults.t2PostPassRatio);
  if (defaults.tierLineRatio !== undefined) stored.t3Percent = sliderPercent(defaults.tierLineRatio);
  if (defaults.stopAutoTriggerNearCompaction !== undefined) {
    stored.stopAutoTriggerNearCompaction = defaults.stopAutoTriggerNearCompaction;
  }
  return Object.freeze(stored);
}

/** The plain words for one all-sessions field that is not a setting. */
export function sessionDefaultsResetWords(field: string): string {
  if (field === SESSION_DEFAULTS_CONFIG_KEY) {
    return 'Reset every all-sessions default: the stored value is not a set of fields.';
  }
  if (field === 'enabled') {
    return 'Reset the automatic switch to the default: the stored value is not true or false.';
  }
  if (field === 'stopAutoTriggerNearCompaction') {
    return 'Reset the near-compaction stop to the default: the stored value is not true or false.';
  }
  const label = field === 't1Percent' ? 'T1' : field === 't2Percent' ? 'T2' : 'T3';
  return `Reset ${label} to the default: the stored value is not a whole percent from 10 to 99.`;
}

/**
 * ISSUE-1381: the all-sessions row as a defaults record, with every field that
 * cannot be a default removed and named. A valid field is left exactly as it
 * was stored, and the caller saves this record so the page and the next
 * boundary read the same reset values.
 */
export function repairSessionDefaults(value: unknown): {
  readonly stored: StoredSessionDefaults;
  readonly resets: readonly PolicyReset[];
} {
  const dropped: string[] = [];
  const defaults = readSessionDefaults(value, (field) => { dropped.push(field); });
  const resets: PolicyReset[] = [];
  for (const field of dropped) {
    if (resets.some(reset => reset.field === field)) continue;
    resets.push({ field, message: sessionDefaultsResetWords(field) });
  }
  return { stored: storedDefaultsOf(defaults), resets };
}

/**
 * A partial PUT is merged over the stored overrides; absent fields are kept.
 * ISSUE-1032: `t1TriggerRatio` and `pruneThresholdTokens` are two spellings of
 * one bar, and the ratio wins every effective read, so the setting the patch
 * names replaces the other — the last save wins instead of becoming inert.
 * A token-count patch clears the ratio; a ratio patch clears the count.
 */
export function mergeSessionPolicy(base: SessionPolicy,
  patch: SessionPolicy): SessionPolicy {
  const merged: {
    enabled?: boolean;
    t1TriggerRatio?: number;
    pruneThresholdTokens?: number;
    t2PostPassRatio?: number;
    tierLineRatio?: number;
    stopAutoTriggerNearCompaction?: boolean;
  } = { ...base, ...patch };
  if ('pruneThresholdTokens' in patch) delete merged.t1TriggerRatio;
  else if ('t1TriggerRatio' in patch) delete merged.pruneThresholdTokens;
  return Object.freeze(merged);
}

/** True when the policy names no override at all, so its file can go away. */
export function isEmptySessionPolicy(policy: SessionPolicy): boolean {
  return Object.keys(policy).length === 0;
}

/** One stored value that could not be a setting, and the plain words for it. */
export interface PolicyReset {
  readonly field: string;
  readonly message: string;
}

const RATIO_LABELS: Readonly<Record<string, string>> = Object.freeze({
  t1TriggerRatio: 'T1',
  t2PostPassRatio: 'T2',
  tierLineRatio: 'T3',
});

function percentWords(value: number): string {
  return `${String(Math.round(value * 1000) / 10)}%`;
}

function ratioReset(field: string, value: unknown): PolicyReset {
  const label = RATIO_LABELS[field] ?? field;
  const message = typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1
    ? `Reset ${label} to the default: ${percentWords(value)} is below 10%.`
    : `Reset ${label} to the default: the stored value is not a whole percent from 10 to 99.`;
  return { field, message };
}

/**
 * Turn a stored JSON object into a policy one field at a time: a hand-edited
 * file with one bad number still keeps its other, valid overrides. A value that
 * cannot be a setting is named in `resets` and dropped, so a reader can reset
 * only that field to its default (ISSUE-1379). A file that is not an object (or
 * does not parse) is `{}` — the configured behavior.
 */
function salvageSessionPolicy(parsed: unknown, resets: PolicyReset[] = []): SessionPolicy {
  if (!isRecord(parsed)) return EMPTY_POLICY;
  const policy: {
    enabled?: boolean;
    t1TriggerRatio?: number;
    pruneThresholdTokens?: number;
    t2PostPassRatio?: number;
    tierLineRatio?: number;
    stopAutoTriggerNearCompaction?: boolean;
  } = {};
  if (typeof parsed['enabled'] === 'boolean') policy.enabled = parsed['enabled'];
  else if ('enabled' in parsed) {
    resets.push({ field: 'enabled',
      message: 'Reset the automatic switch to the default: the stored value is not true or false.' });
  }
  if (typeof parsed['stopAutoTriggerNearCompaction'] === 'boolean') {
    policy.stopAutoTriggerNearCompaction = parsed['stopAutoTriggerNearCompaction'];
  } else if ('stopAutoTriggerNearCompaction' in parsed) {
    resets.push({ field: 'stopAutoTriggerNearCompaction',
      message: 'Reset the near-compaction stop to the default: the stored value is not true or false.' });
  }
  const t1TriggerRatio = salvageRatio(parsed['t1TriggerRatio']);
  if (t1TriggerRatio !== null) policy.t1TriggerRatio = t1TriggerRatio;
  else if ('t1TriggerRatio' in parsed) resets.push(ratioReset('t1TriggerRatio', parsed['t1TriggerRatio']));
  if (isBar(parsed['pruneThresholdTokens'])) {
    policy.pruneThresholdTokens = parsed['pruneThresholdTokens'];
  } else if ('pruneThresholdTokens' in parsed) {
    resets.push({ field: 'pruneThresholdTokens',
      message: 'Reset the T1 bar to the default: the stored value is not a positive whole number.' });
  }
  const t2PostPassRatio = salvageRatio(parsed['t2PostPassRatio']);
  if (t2PostPassRatio !== null) policy.t2PostPassRatio = t2PostPassRatio;
  else if ('t2PostPassRatio' in parsed) resets.push(ratioReset('t2PostPassRatio', parsed['t2PostPassRatio']));
  const tierLineRatio = salvageRatio(parsed['tierLineRatio']);
  if (tierLineRatio !== null) policy.tierLineRatio = tierLineRatio;
  else if ('tierLineRatio' in parsed) resets.push(ratioReset('tierLineRatio', parsed['tierLineRatio']));
  return Object.freeze(policy);
}

type PolicyFileState =
  | { readonly kind: 'missing' }
  | { readonly kind: 'readable'; readonly policy: SessionPolicy;
      readonly resets: readonly PolicyReset[] }
  | { readonly kind: 'unreadable'; readonly reason: string };

function fileErrorOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The file's state, keeping "missing" distinct from "cannot be read or parsed". */
function readPolicyFileState(path: string): PolicyFileState {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return { kind: 'missing' };
    return { kind: 'unreadable', reason: `the file cannot be read (${fileErrorOf(error)})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { kind: 'unreadable', reason: `the file is not valid JSON (${fileErrorOf(error)})` };
  }
  const resets: PolicyReset[] = [];
  const policy = salvageSessionPolicy(parsed, resets);
  return { kind: 'readable', policy, resets };
}

function unreadableAsidePath(path: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
  return `${path}.unreadable-${stamp}`;
}

/**
 * ISSUE-1379 owner ruling: a stored setting survives a window or model change
 * while it is valid; one that is smaller than 10% or larger than the window
 * allows is reset to its default, alone. The returned policy drops only those
 * fields, so every valid value stays exactly as stored.
 */
export function repairSessionPolicyForWindow(policy: SessionPolicy,
  windowTokens: number | null): { readonly policy: SessionPolicy;
    readonly resets: readonly PolicyReset[] } {
  const repaired: {
    enabled?: boolean;
    t1TriggerRatio?: number;
    pruneThresholdTokens?: number;
    t2PostPassRatio?: number;
    tierLineRatio?: number;
    stopAutoTriggerNearCompaction?: boolean;
  } = { ...policy };
  const resets: PolicyReset[] = [];
  for (const field of ['t1TriggerRatio', 't2PostPassRatio', 'tierLineRatio'] as const) {
    const value = repaired[field];
    if (value === undefined) continue;
    if (!isRatio(value)) {
      delete repaired[field];
      resets.push(ratioReset(field, value));
    }
  }
  const bar = repaired.pruneThresholdTokens;
  if (bar !== undefined) {
    if (!isBar(bar)) {
      delete repaired.pruneThresholdTokens;
      resets.push({ field: 'pruneThresholdTokens',
        message: 'Reset the T1 bar to the default: the stored value is not a positive whole number.' });
    } else if (windowTokens !== null && bar > windowTokens) {
      delete repaired.pruneThresholdTokens;
      resets.push({ field: 'pruneThresholdTokens',
        message: `Reset the T1 bar to the default: ${String(bar)} tokens is above the context `
          + `window ${String(windowTokens)}.` });
    } else if (windowTokens !== null && bar < windowTokens * RATIO_MIN) {
      delete repaired.pruneThresholdTokens;
      resets.push({ field: 'pruneThresholdTokens',
        message: `Reset the T1 bar to the default: ${String(bar)} tokens is below 10% of the `
          + `context window ${String(windowTokens)}.` });
    }
  }
  return { policy: resets.length === 0 ? policy : Object.freeze(repaired), resets };
}

/**
 * Copy a file a save must not overwrite to a timestamped sibling. Exclusive
 * create keeps a repeated save from replacing an earlier kept copy; a rare
 * same-millisecond collision gets a short unique suffix.
 */
function keepUnreadableCopy(path: string): string {
  const aside = unreadableAsidePath(path);
  try {
    copyFileSync(path, aside, constants.COPYFILE_EXCL);
    return aside;
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'EEXIST') throw error;
    const unique = `${aside}-${randomUUID().slice(0, 8)}`;
    copyFileSync(path, unique, constants.COPYFILE_EXCL);
    return unique;
  }
}

/**
 * The mtime-cached reader one mount owns. The cache is keyed by the policy
 * path; `read` parses only when the file's mtime changed. A write or a clear
 * through this store drops the entry, so the next read sees its own change.
 */
export class SessionPolicyStore {
  private readonly cache = new Map<string, { readonly mtimeMs: number;
    readonly policy: SessionPolicy; readonly resets: readonly PolicyReset[] }>();

  /** Read one session's overrides and the fields a reset dropped. */
  readDetailed(root: string, sessionId: string): { readonly policy: SessionPolicy;
    readonly resets: readonly PolicyReset[] } {
    const path = sessionPolicyPath(root, sessionId);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {
      this.cache.delete(path);
      return { policy: EMPTY_POLICY, resets: [] };
    }
    const cached = this.cache.get(path);
    if (cached !== undefined && cached.mtimeMs === mtimeMs) {
      return { policy: cached.policy, resets: cached.resets };
    }
    const state = readPolicyFileState(path);
    const policy = state.kind === 'readable' ? state.policy : EMPTY_POLICY;
    const resets = state.kind === 'readable' ? state.resets : [];
    this.cache.set(path, { mtimeMs, policy, resets });
    return { policy, resets };
  }

  /** Read one session's overrides; never parses an unchanged file twice. */
  read(root: string, sessionId: string): SessionPolicy {
    return this.readDetailed(root, sessionId).policy;
  }

  /**
   * Replace one session's overrides atomically. ISSUE-1428: when the existing
   * file cannot be read or parsed, the save refuses, keeps the file byte for
   * byte and copies it aside first; a merge must never erase the only copy.
   */
  write(root: string, sessionId: string, policy: SessionPolicy): void {
    const path = sessionPolicyPath(root, sessionId);
    const existing = readPolicyFileState(path);
    if (existing.kind === 'unreadable') {
      let aside: string | null = null;
      let copyFailure: string | null = null;
      try {
        aside = keepUnreadableCopy(path);
      } catch (error) {
        copyFailure = fileErrorOf(error);
      }
      throw new SessionPolicyFileUnreadable(
        `refusing to save over unreadable ${SESSION_POLICY_FILE}: ${existing.reason}; `
        + (aside === null
          ? `the copy could not be written (${copyFailure ?? 'unknown error'})`
          : `a copy was kept at ${aside}`));
    }
    const directory = dirname(path);
    mkdirSync(directory, { recursive: true });
    const temp = join(directory,
      `.${SESSION_POLICY_FILE}.${String(process.pid)}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, `${JSON.stringify(policy, null, 2)}\n`, 'utf8');
      renameSync(temp, path);
    } catch (error) {
      try { rmSync(temp, { force: true }); } catch { /* best-effort cleanup */ }
      throw error;
    }
    this.cache.delete(path);
  }

  /** Remove one session's overrides; a missing file is already reset. */
  clear(root: string, sessionId: string): void {
    const path = sessionPolicyPath(root, sessionId);
    try {
      rmSync(path);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    this.cache.delete(path);
  }
}

function tokensFor(windowTokens: number, ratio: number): number {
  return Math.max(1, Math.round(windowTokens * ratio));
}

/**
 * The numbers a route reports as `effective` (ISSUE-886). The policy wins,
 * then the model entry for the automatic switch (ISSUE-1421: the same chain
 * `triggerOverridesOf` reads), then the all-sessions defaults (ADR-0114), then
 * the plugin config, then the built-in proportions. Token counts are null
 * exactly when the window is unknown, as the route contract states. An absolute
 * policy bar still arms the latch without a window through
 * {@link triggerOverridesOf}, but no automatic observation runs and the manual
 * pass refuses `no-window` until a window resolves (ADR-0078).
 */
export function effectiveSessionPolicy(policy: SessionPolicy, windowTokens: number | null,
  config: SessionPolicyConfigView,
  defaults: SessionDefaults = EMPTY_SESSION_DEFAULTS,
  modelEntry: ModelSettingsEntry | null = null): EffectiveSessionPolicy {
  // ISSUE-1421: the switch is answered by the same chain the latch reads, so
  // the payload and `triggerOverridesOf` cannot name opposite states.
  const enabled = policy.enabled ?? modelEntry?.enabled
    ?? defaults.enabled ?? SESSION_POLICY_DEFAULTS.enabled;
  const t2PostPassRatio = policy.t2PostPassRatio
    ?? defaults.t2PostPassRatio
    ?? config.tieredCompaction?.t2PostPassRatio
    ?? SESSION_POLICY_DEFAULTS.t2PostPassRatio;
  const tierLineRatio = policy.tierLineRatio
    ?? defaults.tierLineRatio
    ?? config.tieredCompaction?.tierLineRatio
    ?? SESSION_POLICY_DEFAULTS.tierLineRatio;
  // ADR-0112: the two shares measure different things (T2 a post-T1 total, T3 a
  // post-T2 total), so the effective T2 is reported as configured, never clamped
  // to the T3 line.

  const configBar = config.pruneThresholdTokens;
  /**
   * ADR-0112: in tiered mode the line is the configured ratio, in tokens. The
   * host compaction point and the 70% stop line no longer cap it; they are
   * advisory warnings only.
   */
  const tierLineTokens = windowTokens === null || config.tieredCompaction === null
    ? null : tierLineFromShare(windowTokens, tierLineRatio, 'at-or-above');
  // ADR-0112: report the configured share exactly; the token line is rounded
  // up, so dividing it back by the window prints 0.330006… for a named 33%.
  const effectiveTierLineRatio = tierLineRatio;
  let t1TriggerRatio: number | null;
  let t1Tokens: number | null;
  if (windowTokens === null) {
    // No window means no token count to report. A ratio the file names is
    // still shown, because the next window will read it; an absolute bar stays
    // usable by the boundary but has no window-relative number here.
    t1TriggerRatio = policy.t1TriggerRatio ?? defaults.t1TriggerRatio ?? null;
    t1Tokens = null;
  } else if (policy.t1TriggerRatio !== undefined) {
    t1TriggerRatio = policy.t1TriggerRatio;
    t1Tokens = tokensFor(windowTokens, policy.t1TriggerRatio);
  } else if (policy.pruneThresholdTokens !== undefined) {
    t1Tokens = policy.pruneThresholdTokens;
    t1TriggerRatio = policy.pruneThresholdTokens / windowTokens;
  } else if (defaults.t1TriggerRatio !== undefined) {
    t1TriggerRatio = defaults.t1TriggerRatio;
    t1Tokens = tokensFor(windowTokens, defaults.t1TriggerRatio);
  } else if (configBar !== null) {
    t1Tokens = configBar;
    t1TriggerRatio = configBar / windowTokens;
  } else {
    // No policy bar and no configured bar (single-tier compatibility, and
    // tiered mode with no config bar). The latch's threshold is half the
    // window in both modes (`packages/core/src/prune/window-trigger.ts`,
    // `threshold`), so the route reports the same half (ISSUE-1034).
    t1TriggerRatio = 0.5;
    t1Tokens = tokensFor(windowTokens, 0.5);
  }
  // ADR-0112: T1 is independent of the tier line, so its bar is reported as
  // configured. All three sliders run to the range ceiling; the host point is
  // advisory only and caps nothing.
  const t3MaxPercent = windowTokens === null || config.tieredCompaction === null
    ? null : 99;

  /**
   * ISSUE-998: the T2 and T3 readouts are the latch's own lines, not rounded
   * proportions — T2 is the first reading strictly over its ratio and T3 is the
   * tier line. Both come from the stored share's exact decimal product
   * (ISSUE-1339), so the menu and the boundary cannot name different counts.
   */
  return Object.freeze({
    enabled,
    t1TriggerRatio,
    t1Tokens,
    t2PostPassRatio,
    t2Tokens: windowTokens === null
      ? null : tierLineFromShare(windowTokens, t2PostPassRatio, 'over'),
    tierLineRatio: effectiveTierLineRatio,
    t3Tokens: tierLineTokens,
    t3MaxPercent,
    // ADR-0129: the policy wins, then the all-sessions default, then the
    // shipped answer, which is on.
    stopAutoTriggerNearCompaction: policy.stopAutoTriggerNearCompaction
      ?? defaults.stopAutoTriggerNearCompaction
      ?? SESSION_POLICY_DEFAULTS.stopAutoTriggerNearCompaction,
  });
}

/**
 * The latch overrides a boundary applies. Only fields the file actually names
 * are overridden, so an absent `policy.json` leaves every configured value in
 * charge (`null` means "no override"). A ratio-derived T1 bar is computed
 * against the window this boundary resolved, so a model switch moves it.
 */
export function triggerOverridesOf(policy: SessionPolicy,
  windowTokens: number | null,
  defaults: SessionDefaults = EMPTY_SESSION_DEFAULTS,
  modelEntry: ModelSettingsEntry | null = null,
  /** Named once when the entry's size is refused; the field alone is dropped. */
  onRefused?: (message: string) => void): TriggerPolicyOverrides {
  // ADR-0140 decision 3: within one entry the share wins when both forms stand,
  // exactly as a `policy.json` reads its own two spellings. A share with no
  // window resolves no count, so the entry's own count is the fallback then.
  let entryTokens: number | null = null;
  if (modelEntry !== null) {
    if (modelEntry.t1Percent !== undefined) {
      entryTokens = windowTokens === null
        ? modelEntry.t1Tokens ?? null
        : tokensFor(windowTokens, modelEntry.t1Percent / 100);
    } else if (modelEntry.t1Tokens !== undefined) {
      entryTokens = modelEntry.t1Tokens;
    }
  }
  let t1Tokens: number | null;
  if (policy.t1TriggerRatio !== undefined) {
    t1Tokens = windowTokens === null
      ? policy.pruneThresholdTokens ?? null
      : tokensFor(windowTokens, policy.t1TriggerRatio);
  } else if (policy.pruneThresholdTokens !== undefined) {
    t1Tokens = policy.pruneThresholdTokens;
  } else if ((modelEntry !== null
    && (modelEntry.t1Percent !== undefined || modelEntry.t1Tokens !== undefined))) {
    // The entry names the size, so it sits between the session's file and the
    // defaults even when no window resolves its share. ADR-0140 decision 5: a
    // count above the window can never fire. The size alone is refused and
    // named, never clamped; the entry's other fields stay in force, above all
    // its off switch, and the size falls to the next layer.
    if (entryTokens !== null && windowTokens !== null && entryTokens > windowTokens) {
      onRefused?.(`the model's T1 bar ${String(entryTokens)} is above its context window `
        + String(windowTokens));
      t1Tokens = defaults.t1TriggerRatio !== undefined && windowTokens !== null
        ? tokensFor(windowTokens, defaults.t1TriggerRatio) : null;
    } else {
      t1Tokens = entryTokens;
    }
  } else if (defaults.t1TriggerRatio !== undefined) {
    t1Tokens = windowTokens === null
      ? null
      : tokensFor(windowTokens, defaults.t1TriggerRatio);
  } else {
    t1Tokens = null;
  }
  return {
    enabled: policy.enabled ?? modelEntry?.enabled
      ?? defaults.enabled ?? SESSION_POLICY_DEFAULTS.enabled,
    t1Tokens,
    t2PostPassRatio: policy.t2PostPassRatio ?? defaults.t2PostPassRatio ?? null,
    tierLineRatio: policy.tierLineRatio ?? defaults.tierLineRatio ?? null,
    // ADR-0129: the latch's own default is on as well, so this is the same
    // answer a session with no value gets from the route.
    stopAutoTriggerNearCompaction: policy.stopAutoTriggerNearCompaction
      ?? defaults.stopAutoTriggerNearCompaction
      ?? SESSION_POLICY_DEFAULTS.stopAutoTriggerNearCompaction,
  };
}
