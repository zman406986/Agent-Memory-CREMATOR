// The composer pill's settings menu, as arithmetic and scheduling without a
// DOM (ISSUE-1192; ADR-0110). `ui/gui-experimental.tsx` renders these values;
// keeping the numbers here makes them typechecked and testable in Node.
//
// The view this reads is `policy.get` / `policy.set`'s answer:
//   effective      — the tokens that will fire, at this session's window;
//   effectivePercent — the share the ladder resolves for that window;
//   storedPercent  — what this session's own record says, when it has one;
//   maxPercent     — accepted for shape compatibility; every slider is 10..99;
//   nextFireTokens — when T1 fires next, absent while no window is known or
//                    while tier 1 is stood down (ISSUE-1407);
//   stoodDown      — the trigger's stand-down verdict, drawn in place of the
//                    next-fire number (ADR-0135).

import {
  formatTokens, t2LineOf, tierLineOf, tokensOfPercent, TIER_PERCENT_MAX, TIER_PERCENT_MIN,
} from './tier-policy.js';
import type { OpencodePolicyPercents, OpencodePolicyView } from './tier-policy.js';

/** The three tiers the menu has a slider for, in the order it shows them. */
export const MENU_TIERS = Object.freeze(['t1', 't2', 't3'] as const);
export type MenuTier = typeof MENU_TIERS[number];

/** What one slider shows: its setting, its range end, and the tokens under it. */
export interface PolicyMenuSlider {
  /** The slider's value: the stored share when one exists, else the effective. */
  readonly percent: number | null;
  /** The slider's end: every tier runs independently to 99. */
  readonly maxPercent: number;
  /** The tokens this share names at the reported window; null when unknown. */
  readonly tokens: number | null;
  /** The text under the slider: `40,000 tokens`, or `—` with no window. */
  readonly text: string;
}

function percentOf(view: OpencodePolicyView, tier: MenuTier, draft: boolean): number | null {
  const stored: OpencodePolicyPercents | undefined = view.storedPercent;
  const storedValue = stored === undefined ? undefined : stored[tier];
  if (typeof storedValue === 'number' && Number.isFinite(storedValue)) {
    // ISSUE-1198: every tier is independent. A stored share is shown as stored,
    // including T2 above T3 and T3 above the host point.
    return storedValue;
  }
  const effective = view.effectivePercent;
  const value = effective === undefined ? undefined : effective[tier];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function windowOf(view: OpencodePolicyView): number | null {
  return typeof view.windowTokens === 'number' && Number.isFinite(view.windowTokens)
    && view.windowTokens > 0 ? view.windowTokens : null;
}

/** The slider range for every tier: whole percents 10..99, independently. */
export function sliderMaxOf(view: OpencodePolicyView, tier: MenuTier): number {
  void view;
  void tier;
  return TIER_PERCENT_MAX;
}

/** The tokens one slider's share names at the reported window. */
function sliderTokensOf(
  view: OpencodePolicyView,
  tier: MenuTier,
  percent: number,
  draft: boolean,
): number | null {
  const windowTokens = windowOf(view);
  if (windowTokens === null) return null;
  void draft;
  // ISSUE-1194: with no stored share this is the line the server reports, not
  // the rounded percent's arithmetic. The T1 bar can sit below the window's
  // half share (e.g. 100,000 on 300,000 shows as 33%), and "currently" must
  // name the bar that fires. A dragged row writes storedPercent, so drafts
  // keep the percent-derived number below.
  const stored = view.storedPercent?.[tier];
  if (typeof stored !== 'number' || !Number.isFinite(stored)) {
    if (tier === 't1') {
      const bar = view.t1BarTokens;
      if (typeof bar === 'number' && Number.isFinite(bar)) return bar;
    }
    const effective = view.effective?.[tier];
    if (typeof effective === 'number' && Number.isFinite(effective)) return effective;
  }
  if (tier === 't1') return tokensOfPercent(percent, windowTokens);
  if (tier === 't2') return t2LineOf(windowTokens, percent / 100);
  return tierLineOf(windowTokens, percent / 100);
}

/** One slider's value, cap, tokens and text. */
export function sliderOf(
  view: OpencodePolicyView,
  tier: MenuTier,
  draft = false,
): PolicyMenuSlider {
  const maxPercent = sliderMaxOf(view, tier);
  const raw = percentOf(view, tier, draft);
  // ISSUE-1198: the track is 10..99 for every tier. The bounds keep a stored
  // value on the track; no tier line clamps or rewrites another tier's share.
  const percent = raw === null ? null : Math.max(TIER_PERCENT_MIN, Math.min(maxPercent, Math.round(raw)));
  const tokens = percent === null ? null : sliderTokensOf(view, tier, percent, draft);
  return {
    percent,
    maxPercent,
    tokens,
    text: tokens === null ? '—' : `${formatTokens(tokens)} tokens`,
  };
}

/**
 * `Next T1 fire: 40,000 tokens`; null while the window is unknown.
 *
 * ISSUE-1407 finding 3 / ADR-0135: a stood-down tier 1 fires nothing, so the
 * row names the state and the point the fold waits for instead of a number.
 * The number is still drawn while tier 1 stands.
 */
export function nextFireTextOf(
  view: OpencodePolicyView,
  language: MenuLanguage = 'en',
): string | null {
  if (view.stoodDown === true) {
    return language === 'zh'
      ? '下一个 T1 触发：无；T1 已停火，折叠等压缩点执行'
      : 'Next T1 fire: none; tier 1 is stood down and the fold waits for the compaction point';
  }
  const tokens = view.nextFireTokens;
  if (typeof tokens !== 'number' || !Number.isFinite(tokens)) return null;
  return `Next T1 fire: ${formatTokens(Math.floor(tokens))} tokens`;
}

/** The auto-prune switch: the stored choice, else the mount's. */
export function autoPruneOf(view: OpencodePolicyView): boolean {
  if (typeof view.storedAutoPrune === 'boolean') return view.storedAutoPrune;
  return view.autoPrune === true;
}

/**
 * ADR-0129: the option's box. The stored choice, else the value in force; on
 * when the view names nothing, because the shipped answer is on.
 */
export function stopAutoTriggerNearCompactionOf(view: OpencodePolicyView): boolean {
  if (typeof view.storedStopAutoTriggerNearCompaction === 'boolean') {
    return view.storedStopAutoTriggerNearCompaction;
  }
  return view.stopAutoTriggerNearCompaction !== false;
}

/**
 * ADR-0129: the defaults' copy of the option — the stored default, or null when
 * the defaults record names none. It never borrows this session's own answer: a
 * session that switched the option off has not set a default.
 */
export function defaultsStopAutoTriggerNearCompactionOf(
  view: OpencodePolicyView,
): boolean | null {
  return typeof view.defaultStopAutoTriggerNearCompaction === 'boolean'
    ? view.defaultStopAutoTriggerNearCompaction
    : null;
}

/** The option's label, the owner's words verbatim (ADR-0129). */
export const STOP_AUTO_TRIGGER_LABEL: Readonly<Record<MenuLanguage, string>> = {
  en: 'stop auto trigger if nearing compaction',
  zh: '接近压缩点时停止自动触发',
};

/**
 * ISSUE-1429 / ADR-0142: the per-model record is edited in the host JSON, not
 * in this menu. One sentence names the file and both standard locations; it is
 * the session Auto cremate row's tooltip, so the menu draws no per-model
 * trigger or auto-cremate control of its own.
 */
export const PER_MODEL_SETTINGS_HINT: Readonly<Record<MenuLanguage, string>> = {
  en: 'Per-model settings are edited in opencode.json (project root, or ~/.config/opencode/opencode.json).',
  zh: '每个模型的设置写在 opencode.json 里（项目根目录，或 ~/.config/opencode/opencode.json）。',
};

/**
 * ADR-0129: the row that says the fold is due and the point it runs at. The
 * view names both; null while no fold is due, so the menu never predicts one.
 * The two sentences are the same arithmetic the trigger reads: with the option
 * on the fold runs at the host compaction point, with it off at the next tier-1
 * point.
 */
export function foldDueTextOf(
  view: OpencodePolicyView,
  language: MenuLanguage = 'en',
): string | null {
  if (view.foldArmed !== true) return null;
  const tokens = typeof view.foldAtTokens === 'number' && Number.isFinite(view.foldAtTokens)
    ? ` (${formatTokens(Math.floor(view.foldAtTokens))})` : '';
  const atCompactionPoint = view.foldAtCompactionPoint === true;
  if (language === 'zh') {
    return atCompactionPoint
      ? `折叠已排队；将在压缩点执行${tokens}`
      : `折叠已排队；将在下一个 T1 点执行${tokens}`;
  }
  return atCompactionPoint
    ? `Fold due; runs at the compaction point${tokens}`
    : `Fold due; runs at the next T1 point${tokens}`;
}

/**
 * The line the menu shows when the ladder is not mounted at all, or a save
 * refusal's reason. An `ok` answer has nothing to say.
 */
export function menuNoticeOf(view: OpencodePolicyView): string | null {
  if (typeof view.reason === 'string' && view.reason !== '') return view.reason;
  if (view.tiered !== true) {
    return 'Tiered compaction is off (crematorTieredCompaction); the ladder is not mounted.';
  }
  return null;
}

/** A debounced call: the last arguments win, once the quiet window passes. */
export interface Debounced<A extends readonly unknown[]> {
  call(...args: A): void;
  cancel(): void;
  /** True while one write is still waiting for its quiet window. */
  readonly pending: boolean;
}

/**
 * Coalesces the drag's input events into one call, 150 ms after the last one
 * (ADR-0110). A refusal leaves the draft alone, so the next move needs no wait.
 */
export function debounce<A extends readonly unknown[]>(
  run: (...args: A) => void,
  ms: number,
): Debounced<A> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const state = {
    call(...args: A): void {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        run(...args);
      }, ms);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as { unref: () => void }).unref();
      }
    },
    cancel(): void {
      if (timer === null) return;
      clearTimeout(timer);
      timer = null;
    },
    get pending(): boolean {
      return timer !== null;
    },
  };
  return state;
}

/** The two interface languages the menus carry. */
export type MenuLanguage = 'zh' | 'en';

/** One tier's wording: the pinned prefix and suffix around the live numbers. */
export interface TierCopy {
  prefix: string;
  suffix: string;
}

/**
 * ISSUE-1198: the owner's exact tier sentences. The live percent and token
 * amount sit between `prefix` and `suffix`; the wording never changes.
 */
export const TIER_COPY: Readonly<Record<MenuLanguage, Readonly<Record<MenuTier, TierCopy>>>> = {
  en: {
    t1: { prefix: 'T1 auto cremate every new >', suffix: '' },
    // ADR-0129: the fold is queued and runs at the compaction point, so the row
    // no longer promises a fold the moment the total is over it.
    t2: { prefix: 'T2 queue a fold at the compaction point if post T1 total >', suffix: '' },
    t3: { prefix: 'T3 compact if post T2 total >', suffix: '' },
  },
  zh: {
    t1: { prefix: '增量每 >', suffix: '时触发 T1 自动焚化' },
    t2: { prefix: '当T1结果 >', suffix: '时排队，到压缩点再折叠古早内容' },
    t3: { prefix: '当T2结果 >', suffix: '时触发 T3 压缩古早内容' },
  },
};

/** The language for a BCP 47 tag: Chinese when it starts with `zh`, else English. */
export function menuLanguageOf(tag: string | null | undefined): MenuLanguage {
  return typeof tag === 'string' && /^zh(?:[-_]|$)/i.test(tag.trim()) ? 'zh' : 'en';
}

/** The all-sessions defaults section's wording (ADR-0115). */
export interface DefaultsCopy {
  /** The section's button and heading. */
  readonly title: string;
  /** The one line saying who the defaults apply to. */
  readonly hint: string;
  /** The popover item that copies this session's values into the defaults. */
  readonly saveItem: string;
  /** The confirmation the copy item shows after a write. */
  readonly saved: string;
  /** The popover item that clears the defaults record whole (ADR-0115 decision 6). */
  readonly resetItem: string;
  /** The confirmation the reset item shows after the record is gone. */
  readonly resetDone: string;
  /** The value line when the defaults record names no percent for a tier. */
  readonly notSet: string;
}

export const DEFAULTS_COPY: Readonly<Record<MenuLanguage, DefaultsCopy>> = {
  en: {
    title: 'All-sessions defaults',
    hint: 'Sessions with no saved settings start here.',
    saveItem: 'Save current settings as all sessions default',
    saved: 'Saved as all-sessions defaults.',
    resetItem: 'Reset to default',
    resetDone: 'Reset: a session with no saved settings starts from the mount settings again.',
    notSet: 'not set',
  },
  zh: {
    title: '所有会话默认值',
    hint: '没有保存过自身设置的会话从这里开始。',
    saveItem: '把当前设置保存为所有会话默认值',
    saved: '已保存为所有会话默认值。',
    resetItem: '重置为默认值',
    resetDone: '已重置：没有保存过自身设置的会话将重新从挂载配置开始。',
    notSet: '未设置',
  },
};

/**
 * One defaults slider: the stored default, its tokens at this window, and the
 * text under it. Same shape as a session slider, so the section reuses the
 * menu's painting rules; `percent` is null when the record names no share.
 */
export function defaultsSliderOf(view: OpencodePolicyView, tier: MenuTier): PolicyMenuSlider {
  const raw: number | undefined = view.defaultPercent?.[tier];
  const percent = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  const tokenValue: number | undefined = view.defaultTokens?.[tier];
  const tokens = typeof tokenValue === 'number' && Number.isFinite(tokenValue) ? tokenValue : null;
  return {
    percent,
    maxPercent: TIER_PERCENT_MAX,
    tokens,
    text: tokens === null ? '—' : `${formatTokens(tokens)} tokens`,
  };
}

/**
 * The defaults' auto-cremate switch: the stored default, or null when the
 * defaults record names no switch. It never borrows the open session's own
 * switch — a session that switched auto-cremate off has not set a default.
 */
export function defaultsAutoPruneOf(view: OpencodePolicyView): boolean | null {
  return typeof view.defaultAutoPrune === 'boolean'
    ? view.defaultAutoPrune
    : null;
}

/** The sentence a row shows for one tier at one live bar. */
export function tierTextOf(
  tier: MenuTier,
  language: MenuLanguage,
  percent: number,
  tokens: string | null,
): string {
  const copy = TIER_COPY[language][tier];
  const value = tokens === null ? `${percent}%` : `${percent}% (${tokens})`;
  return `${copy.prefix} ${value}${copy.suffix}`;
}
