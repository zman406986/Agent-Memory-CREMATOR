// CREMATOR panel for OpenCode 2.6.0 and later: a composer pill with the session
// settings menu, and the "cremate" command. Everything it shows or changes goes
// through the RPC methods of the cremator-opencode server plugin.

const plugin = require("@opencode/plugin");
const panel = require("./session-panel.js");
const menu = require("./session-menu.js");

const STORE = "cremator-status";
const EVENT_PREFIX = `rpc.${panel.RPC_ID}.`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Servers = ctx.GetService("Servers");
  const Sessions = ctx.GetService("Sessions");
  const Models = ctx.GetService("Models");
  const Toast = ctx.GetService("Toast");
  const I18n = ctx.GetService("I18n");
  const status = ctx.GetService("Store").Value(STORE, { byKey: {} });
  const toastAllowed = panel.createToastGate();
  const state = { view: null };

  function keyOf(sessionId) {
    const key = Servers.Current();
    return `${key == null ? "local" : key}\n${sessionId}`;
  }

  function entryOf(sessionId) {
    return status.Get().byKey[keyOf(sessionId)];
  }

  function patch(key, entry) {
    const byKey = status.Get().byKey;
    const next = { byKey: { ...byKey } };
    next.byKey[key] = { ...panel.defaultEntry(), ...(byKey[key] ?? {}), ...entry };
    status.Set(next);
  }

  function toast(description, variant) {
    Toast.Show({ title: "CREMATOR", description, variant });
  }

  function call(method, input) {
    return Server.RpcAsync(panel.RPC_ID, method, input).then((response) => {
      if (response.ok !== true) {
        throw new Error(response.error ?? `rpc call failed: ${response.status}`);
      }
      return panel.rpcOutput(response.json);
    });
  }

  // The server plugin may still be starting when a chat opens: ask again, as the old panel does.
  function ask(method, input) {
    let last = null;
    const attempt = (n) =>
      call(method, input).catch((error) => {
        last = error;
        if (n >= panel.POLICY_RETRY_LIMIT || !panel.policyUnavailable(error)) throw error;
        return sleep(panel.POLICY_RETRY_MS).then(() => attempt(n + 1));
      });
    return attempt(1);
  }

  function onEvent(event) {
    const step = panel.eventStep(event.serverId, event);
    if (step === null) return;
    patch(step.key, step.entry);
    if (step.toast !== null && toastAllowed(step.toast.key)) toast(step.toast.description, step.toast.variant);
  }
  Server.OnEvent(EVENT_PREFIX).Connect(onEvent);

  function command(method, sessionId) {
    const key = keyOf(sessionId);
    patch(key, { running: true, failed: null, started: false });
    return ask(method, { sessionID: sessionId }).then(
      (output) => {
        if (output.ok === true) return undefined;
        const reason = typeof output.reason === "string" && output.reason !== "" ? output.reason : "no reason given";
        patch(key, { running: false, failed: reason });
        toast(panel.refusalText(reason), "default");
        return undefined;
      },
      (error) => {
        patch(key, { running: false, failed: "error" });
        toast("Cremation failed.", "error");
        return undefined;
      },
    );
  }

  function load(sessionId) {
    return call("policy.get", { sessionID: sessionId }).then((view) => {
      state.view = view;
    });
  }

  function refused(error) {
    toast(
      panel.policyUnavailable(error)
        ? "CREMATOR's server plugin is not reachable; reopen the menu."
        : panel.reasonOf(error),
      "default",
    );
  }

  function set(sessionId, body, reset) {
    const input = { sessionID: sessionId, ...(reset === true ? { clear: true } : body) };
    return call("policy.set", input).then(
      (view) => {
        if (view.ok === true) state.view = view;
        else toast(panel.refusalText(view.reason), "default");
      },
      refused,
    );
  }

  function step(sessionId, tier, delta) {
    const view = state.view;
    if (view === null) return undefined;
    const current = view.storedPercent?.[tier] ?? view.effectivePercent?.[tier];
    if (typeof current !== "number") return undefined;
    return set(sessionId, { [tier]: menu.clamp(current + delta) });
  }

  function saveDefaults(sessionId) {
    const view = state.view;
    if (view === null) return undefined;
    const body = {};
    for (const tier of ["t1", "t2", "t3"]) {
      const percent = view.storedPercent?.[tier];
      if (typeof percent === "number") body[tier] = percent;
    }
    if (typeof view.storedAutoPrune === "boolean") body.autoPrune = view.storedAutoPrune;
    if (typeof view.storedStopAutoTriggerNearCompaction === "boolean") {
      body.stopAutoTriggerNearCompaction = view.storedStopAutoTriggerNearCompaction;
    }
    return call("policy.setDefaults", { sessionID: sessionId, ...body }).then(
      (next) => {
        if (next.ok === true) toast("Defaults saved.", "success");
        else toast(panel.refusalText(next.reason), "default");
      },
      refused,
    );
  }

  function clearDefaults(sessionId) {
    return call("policy.setDefaults", { sessionID: sessionId, clear: true }).then(
      (next) => {
        if (next.ok === true) toast("Defaults cleared.", "success");
        else toast(panel.refusalText(next.reason), "default");
      },
      refused,
    );
  }

  const env = { Server, Sessions, Models, I18n, state, entryOf, load, set, step, command, saveDefaults, clearDefaults };

  function fillOf(sessionId) {
    const session = Sessions.Get(sessionId);
    if (session == null) return null;
    const model = Models.Get(session.usageProviderId ?? session.providerId ?? "", session.usageModelId ?? session.modelId ?? "");
    const limit = model == null ? undefined : model.contextLimit;
    return { percent: panel.percentOf(panel.usedOfUsage(session.usage), limit) };
  }

  ctx.AddComposerPill({
    id: "cremator-status",
    order: 10,
    show(props) {
      const entry = entryOf(props.sessionId);
      const capsule = panel.pillCapsule(entry, fillOf(props.sessionId));
      const view = { label: capsule.label };
      if (capsule.label !== "CREMATOR") view.title = "CREMATOR";
      if (capsule.tone !== undefined) view.tone = capsule.tone;
      const row = { id: "cremate", label: "Cremate now", run: () => command("cremate", props.sessionId) };
      if (entry !== undefined && entry.fired === false && typeof entry.reason === "string") row.detail = entry.reason;
      view.rows = [row];
      return view;
    },
    renderMenu(view, props) {
      return menu.menu(env, props);
    },
  });

  ctx.AddCommand({
    id: "cremate",
    title: "Cremate memory trash",
    description: "Remove provably useless parts of this chat now.",
    keywords: "memory context remove prune",
    group: "CREMATOR",
    section: "session",
    slash: { name: "cremate" },
    run() {
      const session = Sessions.Routed();
      if (session == null) return false;
      command("cremate", session.id);
      return undefined;
    },
  });
});
