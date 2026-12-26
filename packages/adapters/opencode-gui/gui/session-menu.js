// The session settings menu of the Psychoscript panel, drawn with `@opencode/ui` nodes.
// It shows what the server plugin answers to `policy.get` and sends changes back with
// `policy.set` and `policy.setDefaults`; it computes no tier line itself.

const ui = require("@opencode/ui");
const panel = require("./session-panel.js");

const TIERS = Object.freeze(["t1", "t2", "t3"]);
const STEP = 5;
const MIN_PERCENT = 10;
const MAX_PERCENT = 99;

// The tier lines, as packages/adapters/opencode/src/policy-menu.ts carries them.
const TIER_COPY = Object.freeze({
  en: {
    t1: { prefix: "T1 auto cremate every new >", suffix: "" },
    t2: { prefix: "T2 queue a fold at the compaction point if post T1 total >", suffix: "" },
    t3: { prefix: "T3 compact if post T2 total >", suffix: "" },
  },
  zh: {
    t1: { prefix: "增量每 >", suffix: "时触发 T1 自动焚化" },
    t2: { prefix: "当T1结果 >", suffix: "时排队，到压缩点再折叠古早内容" },
    t3: { prefix: "当T2结果 >", suffix: "时触发 T3 压缩古早内容" },
  },
});

function languageOf(tag) {
  return typeof tag === "string" && /^zh(?:[-_]|$)/i.test(tag.trim()) ? "zh" : "en";
}

function clamp(percent) {
  return percent < MIN_PERCENT ? MIN_PERCENT : percent > MAX_PERCENT ? MAX_PERCENT : percent;
}

function percentText(value) {
  return typeof value === "number" && Number.isFinite(value) ? `${value}%` : "unset";
}

function muted(text) {
  return ui.text(text, { size: 12, weight: "regular", lineHeight: 16, color: "text-muted", shrink: true, minW: 0, wrap: true });
}

function strong(text) {
  return ui.text(text, { size: 13, weight: "medium", lineHeight: 16, color: "text-chrome", shrink: true, minW: 0, wrap: true });
}

function action(key, label, onPress) {
  return ui.row(
    { key, role: "button", h: 28, px: 12, align: "center", radius: 4, hover: "surface-hover", hoverTransition: "instant", onPress },
    [strong(label)],
  );
}

function tierRow(env, view, language, tier, sessionId) {
  const copy = TIER_COPY[language][tier];
  const effective = view === null ? {} : (view.effectivePercent ?? {});
  const suffix = copy.suffix === "" ? "" : ` ${copy.suffix}`;
  return ui.row({ w: "full", minH: 28, px: 12, gap: 8, align: "center", justify: "between" }, [
    muted(`${copy.prefix} ${percentText(effective[tier])}${suffix}`),
    ui.row({ gap: 4 }, [
      action(`${tier}-down`, "−", () => env.step(sessionId, tier, -STEP)),
      action(`${tier}-up`, "+", () => env.step(sessionId, tier, STEP)),
    ]),
  ]);
}

function switchRow(key, label, checked, disabled, onChange) {
  return ui.row({ w: "full", minH: 28, px: 12, gap: 8, align: "center", justify: "between" }, [
    muted(label),
    ui.switch({ key, checked, disabled, onChange }),
  ]);
}

// `env` is what init.js hands over: the services, the loaded policy view, and the calls.
function menu(env, props) {
  const session = env.Sessions.Get(props.sessionId);
  if (session == null) return null;
  const language = languageOf(env.I18n.Locale().tag);
  const view = env.views.Get().byKey[props.sessionId] ?? null;
  const on = view !== null && view.ok === true && view.tiered === true;
  const rows = [ui.box({ w: "full", px: 12, pt: 8 }, [strong("Session settings")])];

  const usage = panel.usedOfUsage(session.usage);
  const model = env.Models.Get(session.usageProviderId ?? session.providerId ?? "", session.usageModelId ?? session.modelId ?? "");
  const limit = model == null ? undefined : model.contextLimit;
  const percent = panel.percentOf(usage, limit);
  const usageLine = percent === null
    ? "Context usage is not known yet."
    : `${usage} of ${limit} tokens (${percent}% ctx)`;
  rows.push(ui.box({ w: "full", px: 12 }, [muted(usageLine)]));

  env.load(props.sessionId);
  if (view === null) {
    rows.push(ui.box({ w: "full", px: 12, py: 4 }, [muted("Loading tier settings…")]));
  } else if (!on) {
    rows.push(ui.box({ w: "full", px: 12, py: 4 }, [muted("Tier settings are not active for this chat.")]));
    if (typeof view.reason === "string") rows.push(ui.box({ w: "full", px: 12 }, [muted(view.reason)]));
  } else {
    for (const tier of TIERS) rows.push(tierRow(env, view, language, tier, props.sessionId));
    if (typeof view.nextFireTokens === "number") {
      rows.push(ui.box({ w: "full", px: 12 }, [muted(`Next T1 fire: ${view.nextFireTokens} tokens`)]));
    }
    const foldLine = view.foldArmed === true
      ? "T2 fold armed; it folds at the compaction point."
      : "T2 fold not armed.";
    rows.push(ui.box({ w: "full", px: 12 }, [muted(foldLine)]));
  }

  const autoOn = view !== null && view.autoPrune === true;
  const stopNearOn = view !== null && view.stopAutoTriggerNearCompaction !== false;
  rows.push(switchRow("auto", "Auto cremate", autoOn, !on, (event) => env.set(props.sessionId, { autoPrune: event.checked === true })));
  rows.push(switchRow("stopNear", "Stop auto cremate near the compaction point", stopNearOn, !on, (event) => env.set(props.sessionId, { stopAutoTriggerNearCompaction: event.checked === true })));
  rows.push(action("cremate", "Cremate now", () => env.command("cremate", props.sessionId)));
  rows.push(action("fold", "Trigger T2 fold now", () => env.command("cremateT2", props.sessionId)));
  rows.push(action("reset", "Reset this chat's settings", () => env.set(props.sessionId, { clear: true }, true)));
  rows.push(action("save-defaults", "Save as default for all sessions", () => env.saveDefaults(props.sessionId)));
  rows.push(action("clear-defaults", "Clear the all-sessions defaults", () => env.clearDefaults(props.sessionId)));

  const entry = env.entryOf(props.sessionId);
  const last = entry !== undefined && entry.last !== null && typeof entry.last === "object" ? entry.last : null;
  let lastLine = null;
  if (entry !== undefined && entry.fired === true) lastLine = `Last pass: asked ${panel.whole(entry.rows)} row(s).`;
  else if (last !== null) lastLine = `Last pass: ${panel.passLabel(last)}`;
  else if (entry !== undefined && typeof entry.failed === "string") lastLine = `Last pass failed: ${entry.failed}.`;
  else if (entry !== undefined && entry.fired === false && typeof entry.reason === "string") lastLine = `Last pass: ${panel.refusalText(entry.reason)}`;
  if (lastLine !== null) rows.push(ui.box({ w: "full", px: 12, py: 4 }, [muted(lastLine)]));

  return ui.col({ w: "full", gap: 4, py: 6 }, rows);
}

module.exports = { menu, TIER_COPY, languageOf, clamp };
