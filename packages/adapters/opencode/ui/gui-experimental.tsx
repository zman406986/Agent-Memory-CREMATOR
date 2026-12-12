/**
 * The desktop app's CREMATOR surface (OpenCode 2.4.0, ISSUE-551, ADR-0073).
 *
 * Two contributions, both from this part:
 *   - the `/cremate` command, in the composer's slash menu;
 *   - a composer pill that shows context fill, the last applied pass, or the
 *     pass now in flight, with one row that runs the same RPC.
 *
 * This is the source of `gui-experimental.cjs`, built by
 * `vite.gui.config.ts` with `@opencode/plugin/gui/vite` (ISSUE-1192). The
 * desktop loads one prebuilt CommonJS file and inlines local modules, so the
 * bundle must not require one; the build exists to inline this file's local
 * import (the menu arithmetic in `src/policy-menu.ts`). It replaced the
 * hand-copied `gui-experimental.js` twin, which is gone.
 *
 * The menu builds its DOM when the popover opens instead of compiling JSX: the
 * same bundle is also loaded in the desktop's main process, where a JSX
 * template's module-scope call has no `document`. Everything the menu touches
 * lives inside the callback the window runs.
 *
 * `Command` and `ComposerPill` are the host's registry tokens. Each token is the
 * public `{ kind: 'registry', id }` shape; building one here keeps this part free
 * of a runtime import from the host SDK, so it loads before the desktop provides
 * that module. The status arithmetic is inlined for the same reason: the
 * desktop's GUI bundle loader shares no local module, and a local status require
 * kept this entire part from loading (ISSUE-604).
 *
 * The pill subscribes to the RPC's lifecycle events lazily, once per server and
 * only when a composer asks for the pill. A guarded loop keeps retrying a closed
 * stream; one AbortController per server stops them all when the plugin goes
 * away. The store is window-local memory keyed by the session key, so two
 * sessions on two servers never share a pass.
 */

'use strict';

import {
  autoPruneOf,
  debounce,
  defaultsAutoPruneOf,
  defaultsStopAutoTriggerNearCompactionOf,
  defaultsSliderOf,
  DEFAULTS_COPY,
  foldDueTextOf,
  menuLanguageOf,
  menuNoticeOf,
  nextFireTextOf,
  PER_MODEL_SETTINGS_HINT,
  sliderOf,
  stopAutoTriggerNearCompactionOf,
  STOP_AUTO_TRIGGER_LABEL,
  TIER_COPY,
  tierTextOf,
} from '../src/policy-menu';
import { formatTokens } from '../src/tier-policy';

const Command = Object.freeze({ kind: 'registry', id: 'command' });
const ComposerPill = Object.freeze({ kind: 'registry', id: 'composer-pill' });

const RPC_ID = 'cremator-opencode';

/** The slider floor (ADR-0111): whole percents 10–99, no 0/off position. */
const SLIDER_MIN = 10;
/** Every tier ends at 99; no host point or sibling share shortens the track. */
const SLIDER_MAX = 99;
/** T2 and T3's shipped default when the payload omits their effective share. */
const DEFAULT_T2_PERCENT = 40;
const DEFAULT_T3_PERCENT = 40;
/** The share above which the T2 cost and T3 hijack warnings show. */
const WARNING_ABOVE = 40;
const T2_WARNING = 'Setting T2 bar too high means T1 will do more work near the harness\' native compaction point, good for maximizing context window but bad for cost savings.';
const T3_WARNING = 'T3 will still try to hijack compaction, which happens earlier than the set point. Manual compaction will not be hijacked.';
const RETRY_MS = 1000;
const POLICY_RETRY_MS = 250;
const POLICY_RETRY_LIMIT = 10;
const EVENTS = Object.freeze([
  'rpc.cremator-opencode.started',
  'rpc.cremator-opencode.ended',
  'rpc.cremator-opencode.failed',
  'rpc.cremator-opencode.applied',
]);
const STARTED = EVENTS[0];
const ENDED = EVENTS[1];
const FAILED = EVENTS[2];
const APPLIED = EVENTS[3];

/* The menu's own root, as a rule's selector: every rule below is scoped to it. */
const MENU_BUTTON_RULE = '[data-cremator-menu=\'session-settings\']';
/**
 * The popover's button shape (ISSUE-1388). One rule names every button under the
 * menu's own root, so each one shows a boundary, padding and the host's small
 * corner radius, and a button added later gets the same shape with no second edit.
 * The states need a stylesheet: an inline style cannot say hover, pressed or
 * keyboard focus. Every colour, overlay and radius is a token of the host's theme,
 * the same ones the app's own buttons use, so the shape holds in light and dark;
 * the value after each comma is what a host without that token shows.
 */
const MENU_BUTTON_CSS = MENU_BUTTON_RULE + ' button{'
  + 'box-sizing:border-box;padding:2px 8px;'
  + 'border:1px solid var(--v2-border-border-strong,currentColor);'
  + 'border-radius:var(--radius-sm,4px);'
  + 'background-color:var(--v2-background-bg-button-neutral,transparent);'
  + 'cursor:pointer;}'
  + MENU_BUTTON_RULE + ' button:hover:not(:disabled){'
  + 'background-image:linear-gradient(var(--v2-overlay-simple-overlay-hover,transparent),'
  + 'var(--v2-overlay-simple-overlay-hover,transparent));}'
  + MENU_BUTTON_RULE + ' button:active:not(:disabled){'
  + 'background-image:linear-gradient(var(--v2-overlay-simple-overlay-pressed,transparent),'
  + 'var(--v2-overlay-simple-overlay-pressed,transparent));}'
  + MENU_BUTTON_RULE + ' button:focus-visible{'
  + 'outline:2px solid var(--v2-border-border-focus,currentColor);outline-offset:1px;}'
  + MENU_BUTTON_RULE + ' button:disabled{cursor:not-allowed;opacity:0.5;}';

/**
 * The status arithmetic the pill shows, inlined on purpose. The desktop loads a
 * plugin's GUI bundle with a fixed set of shared modules and refuses a local
 * `require` — `./status.cjs` was the load error that kept this whole part from
 * registering (ISSUE-604). The terminal part still shares `status.cjs`; this is
 * that helper's copy for this bundle, with the same arithmetic.
 */
const TOKEN_FIELDS = Object.freeze(['input', 'output', 'reasoning']);
const CACHE_FIELDS = Object.freeze(['read', 'write']);
const KB = 1024;
const MB = 1024 * 1024;

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** The tokens one step billed: input, cache read, cache write, output, reasoning. */
function usedTokens(message) {
  if (!isObject(message)) return null;
  const tokens = message.tokens;
  if (!isObject(tokens)) return null;
  let total = 0;
  for (const field of TOKEN_FIELDS) total += count(tokens[field]);
  const cache = tokens.cache;
  for (const field of CACHE_FIELDS) total += count(isObject(cache) ? cache[field] : 0);
  return total;
}

/** The newest usage-bearing assistant step after the last completed compaction. */
function lastAssistantWithUsage(messages, boundaryMessageID) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  let start = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isObject(message) && message.type === 'compaction' && message.status === 'completed') {
      start = index + 1;
      break;
    }
  }
  let end = messages.length;
  if (typeof boundaryMessageID === 'string' && boundaryMessageID !== '') {
    const boundary = messages.findIndex((message) => isObject(message) && message.id === boundaryMessageID);
    if (boundary >= 0) end = boundary;
  }
  for (let index = end - 1; index >= start; index -= 1) {
    const message = messages[index];
    if (!isObject(message)) continue;
    if (message.type !== 'assistant') continue;
    if (!isObject(message.tokens)) continue;
    return message;
  }
  return null;
}

/** `{ used, limit, percent }`; all nulls until usage and a positive limit exist. */
function contextStatus(input) {
  const source = isObject(input) ? input : {};
  const used = usedTokens(lastAssistantWithUsage(source.messages, source.boundary));
  const limit = source.limit;
  if (used === null || typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
    return { used: null, limit: null, percent: null };
  }
  const percent = Math.round((used / limit) * 100);
  return { used, limit, percent: percent < 0 ? 0 : percent > 100 ? 100 : percent };
}

function oneDecimal(value) {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function formatBytes(bytes) {
  const value = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (value >= MB) return `${oneDecimal(value / MB)} MB`;
  if (value >= KB) return `${oneDecimal(value / KB)} KB`;
  return `${Math.round(value)} B`;
}

/**
 * `1 unit · ~1.5 KB` — one pass's removals and its approximate bytes — or, when
 * the pass kept part of a unit, `1 unit · kept 40 of 3000 lines (2960 dropped)`
 * (ISSUE-1361). Inlined from `status.cjs` for the same bundle reason.
 */
function passLabel(pass) {
  const source = isObject(pass) ? pass : {};
  const removals = typeof source.removals === 'number' && Number.isFinite(source.removals) && source.removals > 0
    ? Math.floor(source.removals)
    : 0;
  const bytes = typeof source.bytes === 'number' && Number.isFinite(source.bytes) && source.bytes > 0
    ? source.bytes
    : 0;
  const keptLines = whole(source.keptLines);
  const droppedLines = whole(source.droppedLines);
  const head = `${removals} ${removals === 1 ? 'unit' : 'units'}`;
  if (droppedLines > 0) {
    const bytesPart = bytes > 0 ? ` · ~${formatBytes(bytes)}` : '';
    return `${head}${bytesPart} · kept ${keptLines} of ${keptLines + droppedLines} lines (${droppedLines} dropped)`;
  }
  return `${head} · ~${formatBytes(bytes)}`;
}

/**
 * Plain text for a refusal reason, inlined for the same bundle reason. A
 * refusal is not a failure: "no rows" means the pass ran and found nothing.
 */
const REFUSAL_TEXT = Object.freeze({
  'no-rows': 'Nothing to cremate.',
  'no-session': 'No chat request to cremate yet.',
  'no-array': 'No chat request to cremate yet.',
  'ask-off': 'Cremation is off for this install.',
  'ask-in-flight': 'A cremation is already running.',
  'ask-standdown': 'Cremation skipped: the ledger is not healthy.',
  'claimed-unit': 'Nothing new to cremate.',
  'claimed-revision': 'This request was already cremated.',
  'request-unreadable': 'The saved request could not be read.',
  'closing': 'Cremation is shutting down.',
  'no-fire': 'Nothing was removed.',
  'ask-failed': 'The cremation ask failed; nothing was removed.',
  'busy': 'A cremation is already running.',
});

function refusalText(reason) {
  const named = typeof reason === 'string' && reason !== '' ? reason : 'no reason given';
  return REFUSAL_TEXT[named] ?? `Cremation: ${named}.`;
}

/** One event's `data` object; an unexpected payload reads as empty, never throws. */
function payload(event) {
  if (event === null || typeof event !== 'object') return {};
  return event.data !== null && typeof event.data === 'object' ? event.data : {};
}

function words(value, fallback) {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

function whole(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function reasonOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * ISSUE-1193: the desktop can show the menu before the server part registers
 * `policy.get`. Only the host's cold reply is retried; a permission or shape
 * error is final at once. Same 250 ms x 10 shape as the terminal's `/cremate`
 * retry (ISSUE-1190).
 */
function policyUnavailable(error) {
  const message = reasonOf(error).toLowerCase();
  return message.includes('rpc is unavailable') || message.includes('rpc call failed');
}

async function readPolicy(client, sessionID) {
  let last = null;
  for (let attempt = 1; attempt <= POLICY_RETRY_LIMIT; attempt += 1) {
    try {
      return await client.rpc.call({
        rpcID: RPC_ID,
        method: 'policy.get',
        input: { sessionID },
      });
    } catch (error) {
      last = error;
      if (!policyUnavailable(error) || attempt === POLICY_RETRY_LIMIT) break;
      await new Promise((resolve) => setTimeout(resolve, POLICY_RETRY_MS));
    }
  }
  throw last;
}

/** `client.rpc.call` answers `{ output }`; anything else reads as an empty payload. */
function outputOf(result) {
  if (result === null || typeof result !== 'object') return {};
  return result.output !== null && typeof result.output === 'object' ? result.output : {};
}

function entryOf(store, key) {
  const entry = store.byKey[key];
  return entry === null || typeof entry !== 'object' ? undefined : entry;
}

/** Edits one session's entry, creating the store slot the first time. */
function update(setStore, key, mutate) {
  setStore((draft) => {
    if (draft.byKey === null || typeof draft.byKey !== 'object') draft.byKey = {};
    const current = draft.byKey[key];
    if (current === null || typeof current !== 'object') {
      draft.byKey[key] = { running: false, failed: null, last: null };
    }
    mutate(draft.byKey[key]);
  });
}

function infoOf(data, sessionID) {
  const info = data.session.get(sessionID);
  return info === null || typeof info !== 'object' ? undefined : info;
}

/** The session's selected model's declared context window, or undefined. */
function limitOf(data, session, info) {
  const ref = info === undefined ? undefined : info.model;
  if (ref === null || typeof ref !== 'object') return undefined;
  const location = info.location !== null && typeof info.location === 'object' ? info.location : session.location;
  const catalog = data.location.model.list(location);
  if (catalog === undefined) return undefined;
  const match = catalog.find((entry) => entry !== null && typeof entry === 'object'
    && entry.providerID === ref.providerID
    && (entry.modelID === ref.id || entry.id === ref.id));
  if (match === undefined) return undefined;
  const limit = match.limit;
  const value = limit === null || typeof limit !== 'object' ? undefined : limit.context;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Context fill for the pill: the newest usage-bearing assistant step after the
 * last completed compaction and before the revert boundary, over the model's
 * window. All nulls when the host has not reported either yet.
 */
function fillOf(data, session, info) {
  const boundary = info === undefined || info.revert === undefined || info.revert === null
    ? undefined
    : info.revert.messageID;
  return contextStatus({
    messages: data.session.message.list(session.id),
    limit: limitOf(data, session, info),
    boundary,
  });
}

/**
 * One toast per pass. The RPC reply and the event stream both describe the same
 * pass; whichever lands first shows it, and its twin inside the window is
 * dropped. A pass started by the location-scoped server command has only the
 * event, so the event path still reports it.
 */
let lastToastKey = '';
let lastToastAt = 0;
function toastOnce(ctx, key, description, variant) {
  const now = Date.now();
  if (lastToastKey === key && now - lastToastAt < 2000) return;
  lastToastKey = key;
  lastToastAt = now;
  ctx.toast.show({ title: 'CREMATOR', description, variant });
}

/** Applies one lifecycle event to the store; a finished pass raises one toast. */
function applyEvent(ctx, setStore, server, event) {
  if (event === null || typeof event !== 'object') return;
  const data = payload(event);
  if (typeof data.sessionID !== 'string' || data.sessionID === '') return;
  const key = `${server.id}\n${data.sessionID}`;
  if (event.type === STARTED) {
    update(setStore, key, (entry) => {
      entry.running = true;
      entry.failed = null;
    });
    return;
  }
  if (event.type === ENDED) {
    const fired = data.fired === true;
    const reason = words(data.reason, fired ? 'table' : 'no-fire');
    update(setStore, key, (entry) => {
      entry.running = false;
      entry.fired = fired;
      entry.reason = reason;
      entry.rows = whole(data.rows);
    });
    toastOnce(ctx, `${key}\n${fired ? 'fired' : reason}`,
      fired
        ? `Cremation asked ${whole(data.rows)} row(s); removals apply at the next step.`
        : refusalText(reason),
      fired ? 'success' : 'default');
    return;
  }
  if (event.type === FAILED) {
    const reason = words(data.reason, 'no reason given');
    update(setStore, key, (entry) => {
      entry.running = false;
      entry.failed = reason;
    });
    const failure = reason === 'error' || reason === 'ask-failed';
    toastOnce(ctx, `${key}\n${reason}`,
      failure ? 'Cremation failed.' : refusalText(reason),
      failure ? 'error' : 'default');
    return;
  }
  if (event.type === APPLIED) {
    update(setStore, key, (entry) => {
      entry.running = false;
      entry.failed = null;
      entry.last = {
        removals: whole(data.removals),
        bytes: whole(data.bytes),
        // ISSUE-1361: present only when the pass kept part of a unit.
        keptLines: whole(data.keptLines),
        droppedLines: whole(data.droppedLines),
      };
      entry.fired = null;
      entry.reason = null;
    });
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Starts this server's event loop unless one is already running. The loop
 * tolerates a closed or refused stream and retries after a short wait; the pill
 * still renders from the store and the RPC reply meanwhile.
 */
function ensureLoop(ctx, setStore, loops, server) {
  if (loops.has(server.id)) return;
  const controller = new AbortController();
  loops.set(server.id, controller);
  const run = async () => {
    let wait = 0;
    while (!controller.signal.aborted) {
      if (wait > 0) await sleep(wait, controller.signal);
      if (controller.signal.aborted) break;
      try {
        const events = server.client.event.subscribe({ types: EVENTS, signal: controller.signal });
        for await (const event of events) {
          if (controller.signal.aborted) break;
          applyEvent(ctx, setStore, server, event);
        }
      } catch {
        // A closed or refused stream is retried; the pill does not depend on it.
      }
      wait = RETRY_MS;
    }
    if (loops.get(server.id) === controller) loops.delete(server.id);
  };
  void run();
}

/** Runs the manual pass for one session and records its typed result. */
function cremate(ctx, setStore, session) {
  update(setStore, session.key, (entry) => {
    entry.running = true;
    entry.failed = null;
  });
  return session.server.client.rpc.call({
    rpcID: RPC_ID,
    method: 'cremate',
    input: { sessionID: session.id },
  }).then((result) => {
    const output = outputOf(result);
    const fired = output.fired === true;
    const reason = words(output.reason, fired ? 'table' : 'no-fire');
    const rows = whole(output.rows);
    update(setStore, session.key, (entry) => {
      entry.running = false;
      entry.fired = fired;
      entry.reason = reason;
      entry.rows = rows;
    });
    toastOnce(ctx, `${session.server.id}\n${session.id}\n${fired ? 'fired' : reason}`,
      fired
        ? `Cremation asked ${rows} row(s); removals apply at the next step.`
        : refusalText(reason),
      fired ? 'success' : 'default');
    return output;
  }).catch((error) => {
    const reason = reasonOf(error);
    update(setStore, session.key, (entry) => {
      entry.running = false;
      entry.failed = reason;
    });
    ctx.toast.show({
      title: 'CREMATOR',
      description: `Cremation failed: ${reason}.`,
      variant: 'error',
    });
    return { ok: false, fired: false, reason, rows: 0, failed: true };
  });
}

/** The pill's one view: label, tone and the row that runs the pass. */
function pillView(ctx, store, setStore, loops, input) {
  const session = input === null || typeof input !== 'object' ? undefined : input.session;
  if (session === null || typeof session !== 'object') return undefined;
  const data = session.server.data;
  ensureLoop(ctx, setStore, loops, session.server);

  const entry = entryOf(store, session.key);
  const running = entry !== undefined && entry.running === true;
  const failed = entry !== undefined && typeof entry.failed === 'string' ? entry.failed : null;
  const last = entry !== undefined && entry.last !== null && typeof entry.last === 'object' ? entry.last : null;
  const fill = fillOf(data, session, infoOf(data, session.id));

  let label;
  if (running) label = 'Cremating…';
  else if (last !== null) label = passLabel(last);
  else if (fill.percent !== null) label = `${fill.percent}% ctx`;
  else label = 'CREMATOR';

  const row = {
    id: 'cremate',
    label: 'Cremate now',
    run: () => cremate(ctx, setStore, session),
  };
  if (entry !== undefined && entry.fired === false && typeof entry.reason === 'string') {
    row.detail = entry.reason;
  }

  const view = { label, rows: [row] };
  if (label !== 'CREMATOR') view.title = 'CREMATOR';
  if (running) view.tone = 'warning';
  else if (failed !== null) view.tone = 'danger';
  else if (last !== null) view.tone = 'success';
  return view;
}

/**
 * The pill's popover (ISSUE-1192; ADR-0110). It reads this session's effective
 * policy through `policy.get`, writes one field at a time through `policy.set`,
 * and shows the effective values the answer names. A refusal leaves the dragged
 * values in place and puts the reason on one line; nothing is guessed here.
 *
 * ISSUE-1198: every slider is independent and runs 10..99. Slider caps do not
 * follow a tier line, a sibling share, or the host compaction point; the live
 * percent and token count sit inside the tier sentence. The UI language is
 * Chinese when `ctx.locale.locale()` (or navigator.language) starts with `zh`.
 */
/** The host's interface tag, then the browser's; empty when neither answers. */
function localeTagOf(ctx) {
  try {
    if (ctx && ctx.locale && typeof ctx.locale.locale === 'function') {
      const tag = ctx.locale.locale();
      if (typeof tag === 'string' && tag.trim() !== '') return tag;
    }
  } catch {
    // A host without a locale service is not an error; fall through.
  }
  try {
    if (typeof navigator !== 'undefined' && navigator && typeof navigator.language === 'string') {
      return navigator.language;
    }
  } catch {
    // navigator can be absent in a terminal-side host.
  }
  return '';
}

function menuOf(ctx, store, setStore, session) {
  const doc = document;
  const language = menuLanguageOf(localeTagOf(ctx));
  const root = doc.createElement('div');
  root.setAttribute('data-cremator-menu', 'session-settings');
  // ISSUE-1418: the host owns the popover frame and keeps it at 320px, so the
  // frame's 4px inset leaves 312px. The menu fills that frame instead of forcing
  // a width wider than the surface it sits on: a 420px root overflowed the
  // background by 108px (ISSUE-1412). border-box keeps the 2px padding inside.
  root.style.cssText = 'display:flex;flex-direction:column;gap:10px;width:100%;'
    + 'min-width:0;max-width:none;box-sizing:border-box;'
    + 'padding:2px;font:inherit;color:inherit;';
  /*
   * ISSUE-1388: the button shape rides inside the root. A style element there
   * reaches this popover only and leaves with it, and it is made here, in the
   * window's callback, where a document exists.
   */
  const shape = doc.createElement('style');
  shape.textContent = MENU_BUTTON_CSS;
  root.appendChild(shape);

  const title = doc.createElement('div');
  title.textContent = 'Session settings';
  title.style.cssText = 'font-weight:600;';
  root.appendChild(title);

  const notice = doc.createElement('div');
  notice.hidden = true;
  notice.style.cssText = 'font-size:11px;line-height:1.4;opacity:0.8;';
  root.appendChild(notice);

  const rows = {};
  const sliders = doc.createElement('div');
  sliders.style.cssText = 'display:flex;flex-direction:column;gap:8px;';
  root.appendChild(sliders);

  function fallbackPercentOf(tier) {
    if (tier === 't2') return DEFAULT_T2_PERCENT;
    if (tier === 't3') return DEFAULT_T3_PERCENT;
    return SLIDER_MIN;
  }

  /** T3's tooltip names the host compaction point as an advisory, never a cap. */
  function hostCapTextOf(next) {
    const tokens = next?.hostPointTokens;
    if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return '';
    return ` · Harness' native compaction point: ${formatTokens(tokens)} tokens`;
  }

  function addSlider(tier) {
    const copy = TIER_COPY[language][tier];
    const box = doc.createElement('div');
    box.style.cssText = 'display:flex;flex-direction:column;gap:2px;';
    const head = doc.createElement('div');
    head.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;font-size:12px;';
    const name = doc.createElement('span');
    name.textContent = copy.prefix;
    const value = doc.createElement('span');
    value.style.cssText = 'font-variant-numeric:tabular-nums;opacity:0.8;';
    const suffix = doc.createElement('span');
    suffix.textContent = copy.suffix;
    head.append(name, value, suffix);
    const input = doc.createElement('input');
    input.type = 'range';
    input.min = String(SLIDER_MIN);
    input.max = String(SLIDER_MAX);
    input.step = '1';
    input.value = String(fallbackPercentOf(tier));
    input.disabled = true;
    input.setAttribute('aria-label', copy.prefix);
    input.style.cssText = 'width:100%;accent-color:currentColor;';
    const tokens = doc.createElement('div');
    tokens.style.cssText = 'font-size:11px;font-variant-numeric:tabular-nums;opacity:0.7;';
    const warning = doc.createElement('div');
    warning.hidden = true;
    warning.setAttribute('role', 'note');
    warning.style.cssText = 'font-size:11px;line-height:1.4;color:var(--dsh-danger,#d9534f);';
    box.append(head, input, tokens, warning);
    sliders.appendChild(box);
    rows[tier] = { input, value, suffix, tokens, name, warning };
    input.addEventListener('input', () => {
      // ISSUE-1198: every tier is independent. The slider's own 10..99 track is
      // the only bound; no tier line, sibling share, or host point rewrites it.
      const percent = Math.max(SLIDER_MIN, Math.min(SLIDER_MAX,
        Math.round(Number(input.value) || SLIDER_MIN)));
      paint(tier, percent);
      queue(`${tier}Percent`, percent);
    });
  }

  addSlider('t1');
  addSlider('t2');
  addSlider('t3');

  const autoRow = doc.createElement('label');
  autoRow.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:12px;';
  const auto = doc.createElement('input');
  auto.type = 'checkbox';
  auto.disabled = true;
  const autoText = doc.createElement('span');
  autoText.textContent = 'Auto cremate';
  auto.setAttribute('aria-label', 'Auto cremate');
  autoRow.append(auto, autoText);
  // ISSUE-1429 / ADR-0142: the per-model record lives in opencode.json. The
  // session switch stays; this tooltip names the file and both locations the
  // host reads, so the menu needs no per-model control.
  autoRow.setAttribute('title', PER_MODEL_SETTINGS_HINT[language]);
  // ADR-0129: the option's box, with the owner's label verbatim, under the
  // switch it changes the behaviour of.
  const stopNearRow = doc.createElement('label');
  stopNearRow.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:12px;';
  const stopNear = doc.createElement('input');
  stopNear.type = 'checkbox';
  stopNear.disabled = true;
  const stopNearText = doc.createElement('span');
  stopNearText.textContent = STOP_AUTO_TRIGGER_LABEL[language];
  stopNear.setAttribute('aria-label', STOP_AUTO_TRIGGER_LABEL[language]);
  stopNearRow.append(stopNear, stopNearText);
  root.appendChild(autoRow);
  root.appendChild(stopNearRow);
  auto.addEventListener('change', () => {
    queue('autoPrune', auto.checked);
  });
  stopNear.addEventListener('change', () => {
    queue('stopAutoTriggerNearCompaction', stopNear.checked);
  });

  /*
   * ADR-0115: the all-sessions defaults — one setting per value above, on the
   * same 10..99 track, with the same labels and units — and the item that
   * copies this session's values into them. The section is built on the first
   * open, so the popover still opens with the nodes it always had.
   */
  const defaultsCopy = DEFAULTS_COPY[language];
  // ISSUE-1264: the save item and the reset item write the same record, so one
  // defaults write is open at a time. A click that arrives while the other
  // action's request is open is refused here, in plain words, and both items
  // work again when that request answers.
  const defaultsBusyCopy = language === 'zh'
    ? '未写入：另一个默认设置写入仍在进行中。该写入完成后此项恢复可用。'
    : 'Not written: another defaults write is still in flight.'
      + ' This item works again when that write lands.';
  // ISSUE-1269 (owner ruling 2026-12-07: "just also queue reset to take effect
  // after 150 ms"): a reset waits the same window a defaults drag waits, so a
  // drag made just before the click is sent inside it and lands first. The item
  // says this while it waits, and a second click inside the window is told the
  // same thing: it starts no second reset.
  const defaultsResetWaitCopy = language === 'zh'
    ? '重置为默认值：等待 150 毫秒，让此前的拖动先落地。'
    : 'Reset to default: waiting 150 ms, so a drag made just before this click lands first.';
  // ISSUE-1264: a writer that throws where it is called returns no promise, so
  // neither the `finally` that ends the gate nor the writer's own failure text
  // ever runs. The click names what it knows, in this menu's language.
  function defaultsWriteFailed(item: 'save' | 'reset', reason: unknown): string {
    return language === 'zh'
      ? `${item === 'save' ? '保存失败' : '重置失败'}：${reasonOf(reason)}。`
      : `${item === 'save' ? 'Save failed' : 'Reset failed'}: ${reasonOf(reason)}.`;
  }
  let defaultsWriteOpen = false;
  function beginDefaultsWrite(): boolean {
    if (defaultsWriteOpen) return false;
    defaultsWriteOpen = true;
    return true;
  }
  function endDefaultsWrite(): void {
    defaultsWriteOpen = false;
  }
  const defaultsToggle = doc.createElement('button');
  defaultsToggle.type = 'button';
  defaultsToggle.textContent = defaultsCopy.title;
  defaultsToggle.setAttribute('aria-expanded', 'false');
  defaultsToggle.style.cssText = 'font-size:12px;text-align:left;';
  root.appendChild(defaultsToggle);
  const defaultsBox = doc.createElement('div');
  defaultsBox.hidden = true;
  defaultsBox.setAttribute('data-cremator-defaults', 'all-sessions');
  defaultsBox.style.cssText = 'display:flex;flex-direction:column;gap:8px;padding-top:6px;'
    + 'border-top:1px solid currentColor;';
  root.appendChild(defaultsBox);
  const defaultsHint = doc.createElement('div');
  defaultsHint.textContent = defaultsCopy.hint;
  defaultsHint.style.cssText = 'font-size:11px;line-height:1.4;opacity:0.7;';
  defaultsBox.appendChild(defaultsHint);
  const defaultRows = {};
  let defaultsAuto = null;
  let defaultsAutoValue = null;
  let defaultsStopNear = null;
  let defaultsStopNearValue = null;
  let defaultsBuilt = false;
  // ISSUE-1264: the view the defaults section draws from. It is its own copy
  // because the section and the session sliders take their answers separately:
  // a queued slider write holds the whole view back, and the defaults section
  // must not wait for a write it does not belong to.
  let defaultsView = null;

  const nextFire = doc.createElement('div');
  nextFire.hidden = true;
  nextFire.style.cssText = 'font-size:11px;font-variant-numeric:tabular-nums;opacity:0.8;';
  root.appendChild(nextFire);

  // ADR-0129: the line that says the fold is due and where it runs. Hidden
  // while no fold is due, so the menu never predicts one.
  const foldDue = doc.createElement('div');
  foldDue.hidden = true;
  foldDue.style.cssText = 'font-size:11px;font-variant-numeric:tabular-nums;opacity:0.8;';
  root.appendChild(foldDue);

  const lastPass = doc.createElement('div');
  lastPass.style.cssText = 'font-size:11px;opacity:0.8;';
  root.appendChild(lastPass);

  const actions = doc.createElement('div');
  actions.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;';
  root.appendChild(actions);
  const cremateButton = doc.createElement('button');
  cremateButton.type = 'button';
  // ADR-0122: the owner's two items, one per rung, side by side.
  cremateButton.textContent = 'T1 cremate now';
  cremateButton.style.cssText = 'flex:1;';
  const cremateT2Button = doc.createElement('button');
  cremateT2Button.type = 'button';
  // The owner's label for this one names where its fold lands (ADR-0122).
  cremateT2Button.textContent = 'T2 cremate at next compaction';
  cremateT2Button.style.cssText = 'flex:1;';
  const resetButton = doc.createElement('button');
  resetButton.type = 'button';
  resetButton.textContent = 'Reset';
  resetButton.disabled = true;
  resetButton.style.cssText = 'flex:1;';
  const saveDefaultsButton = doc.createElement('button');
  saveDefaultsButton.type = 'button';
  saveDefaultsButton.textContent = defaultsCopy.saveItem;
  saveDefaultsButton.disabled = true;
  saveDefaultsButton.style.cssText = 'flex-basis:100%;';
  /*
   * ADR-0115 decision 6: the inverse of the save item, beside it, so the pair
   * reads as one setting with two actions. It is disabled with the save item:
   * both write the same record.
   */
  const resetDefaultsButton = doc.createElement('button');
  resetDefaultsButton.type = 'button';
  resetDefaultsButton.textContent = defaultsCopy.resetItem;
  resetDefaultsButton.disabled = true;
  resetDefaultsButton.style.cssText = 'flex-basis:100%;';
  actions.append(cremateButton, cremateT2Button, resetButton, saveDefaultsButton,
    resetDefaultsButton);

  /*
   * ISSUE-1202 review: the save item lives in the always-visible actions row, so
   * its confirmation lives beside it — not inside the collapsible box, where a
   * collapsed section would hide the only sign the write landed.
   */
  const defaultsSaved = doc.createElement('div');
  defaultsSaved.hidden = true;
  defaultsSaved.setAttribute('role', 'status');
  defaultsSaved.style.cssText = 'font-size:11px;line-height:1.4;opacity:0.8;';
  root.appendChild(defaultsSaved);

  const error = doc.createElement('div');
  error.hidden = true;
  error.style.cssText = 'font-size:11px;line-height:1.4;color:var(--dsh-danger,#d9534f);';
  root.appendChild(error);

  let view = null;
  let pending = {};
  let writeSeq = 0;
  const flush = debounce(() => {
    const body = pending;
    pending = {};
    write(body, false);
  }, 150);

  function setError(text) {
    error.hidden = text === '';
    error.textContent = text;
    // A named failure replaces a success line; the two never stand together.
    if (text !== '') showSaved('');
  }

  function lastPassText() {
    const entry = entryOf(store, session.key);
    const last = entry !== undefined && entry.last !== null && typeof entry.last === 'object'
      ? entry.last : null;
    if (entry !== undefined && entry.fired === true) {
      return `Last pass: asked ${whole(entry.rows)} row(s).`;
    }
    if (last !== null) return `Last pass: ${passLabel(last)}`;
    if (entry !== undefined && typeof entry.failed === 'string') {
      return `Last pass failed: ${entry.failed}.`;
    }
    if (entry !== undefined && entry.fired === false && typeof entry.reason === 'string') {
      return `Last pass: ${refusalText(entry.reason)}`;
    }
    return 'Last pass: none yet.';
  }

  function paintRow(tier, slider) {
    const row = rows[tier];
    const stored = slider.percent;
    const shown = stored === null ? fallbackPercentOf(tier) : stored;
    const percent = Math.max(SLIDER_MIN, Math.min(slider.maxPercent, Math.round(shown)));
    row.input.min = String(SLIDER_MIN);
    row.input.max = String(slider.maxPercent);
    row.input.value = String(percent);
    // T1 is whatever the backend reports; only T2/T3 carry a menu fallback.
    const shownTokens = slider.tokens === null ? null : slider.text;
    row.value.textContent = stored === null && tier === 't1'
      ? 'not set'
      : `${percent}%${shownTokens === null ? '' : ` (${shownTokens})`}`;
    row.tokens.textContent = slider.tokens === null ? slider.text : `currently ${slider.text}`;
    const tip = tierTextOf(tier, language, percent, shownTokens)
      + (tier === 't3' ? hostCapTextOf(view) : '');
    row.name.setAttribute('title', tip);
    row.input.setAttribute('title', tip);
    row.input.setAttribute('aria-valuetext',
      `${percent}%${shownTokens === null ? '' : ` (${shownTokens})`}`);
    // ISSUE-1195: presentation only. The warning tracks the shown value and
    // never changes what the slider writes or how a tier fires.
    const warning = tier === 't2' ? T2_WARNING : tier === 't3' ? T3_WARNING : null;
    const show = warning !== null && percent > WARNING_ABOVE;
    // ISSUE-1198: the node is created once and stays in place. Only a change
    // across the warning line touches it, so drag steps above the line do not
    // re-announce the same text.
    const warningText = show ? warning : '';
    if (row.warning.hidden !== !show) row.warning.hidden = !show;
    if (row.warning.textContent !== warningText) row.warning.textContent = warningText;
  }

  function paint(tier, percent) {
    const probe = {
      ...(view === null ? { ok: true, tiered: false, autoPrune: false, maxPercent: {} } : view),
      storedPercent: {
        ...(view !== null && view.storedPercent ? view.storedPercent : {}),
        [tier]: percent,
      },
    };
    paintRow(tier, sliderOf(probe, tier, true));
  }

  function applyView(next) {
    view = next;
    const on = next.tiered === true;
    for (const tier of ['t1', 't2', 't3']) {
      const row = rows[tier];
      paintRow(tier, sliderOf(next, tier));
      row.input.disabled = !on;
    }
    auto.checked = autoPruneOf(next);
    auto.disabled = !on;
    stopNear.checked = stopAutoTriggerNearCompactionOf(next);
    stopNear.disabled = !on;
    resetButton.disabled = !on;
    saveDefaultsButton.disabled = !on;
    resetDefaultsButton.disabled = !on;
    const fire = nextFireTextOf(next, language);
    nextFire.hidden = fire === null;
    nextFire.textContent = fire === null ? '' : fire;
    const fold = foldDueTextOf(next, language);
    foldDue.hidden = fold === null;
    foldDue.textContent = fold === null ? '' : fold;
    // A live ladder says nothing; a dead one names why (one source for the
    // sentence, so the menu and its tests cannot drift).
    const line = on ? null : menuNoticeOf(next);
    notice.hidden = line === null;
    notice.textContent = line === null ? '' : line;
    lastPass.textContent = lastPassText();
  }

  function write(body, reset) {
    const seq = ++writeSeq;
    session.server.client.rpc.call({
      rpcID: RPC_ID,
      method: 'policy.set',
      input: { sessionID: session.id, ...body },
    }).then((result) => {
      if (seq !== writeSeq) return;
      const output = outputOf(result);
      if (output.ok === true) {
        setError('');
        if (Object.keys(pending).length === 0) applyView(output);
        return;
      }
      // The draft stays: the sliders keep what the user dragged, and the next
      // answer from the server is the only thing that moves them back.
      setError(typeof output.reason === 'string' && output.reason !== ''
        ? output.reason : 'The write was refused.');
    }).catch((reason) => {
      if (seq !== writeSeq) return;
      setError(`Save failed: ${reasonOf(reason)}.`);
    });
    if (reset === true) flush.cancel();
  }

  function queue(field, value) {
    pending = { ...pending, [field]: value };
    flush.call();
  }

  /** One defaults row: the stored default on its own track, or `not set`. */
  function paintDefaultRow(tier, slider) {
    const row = defaultRows[tier];
    if (row === undefined) return;
    row.input.min = String(SLIDER_MIN);
    row.input.max = String(slider.maxPercent);
    const stored = slider.percent;
    if (stored === null) {
      row.input.value = String(fallbackPercentOf(tier));
      row.value.textContent = defaultsCopy.notSet;
      row.tokens.textContent = defaultsCopy.notSet;
      row.input.setAttribute('aria-valuetext', defaultsCopy.notSet);
      return;
    }
    const percent = Math.max(SLIDER_MIN, Math.min(slider.maxPercent, Math.round(stored)));
    row.input.value = String(percent);
    row.value.textContent = `${percent}%${slider.tokens === null ? '' : ` (${slider.text})`}`;
    row.tokens.textContent = slider.tokens === null ? slider.text : `default: ${slider.text}`;
    row.input.setAttribute('aria-valuetext', row.value.textContent);
  }

  function paintDefaults() {
    if (!defaultsBuilt || defaultsView === null) return;
    const on = defaultsView.tiered === true;
    for (const tier of ['t1', 't2', 't3']) {
      paintDefaultRow(tier, defaultsSliderOf(defaultsView, tier));
      defaultRows[tier].input.disabled = !on;
    }
    if (defaultsAuto !== null) {
      // The switch shows the stored default, or `not set`. It never borrows this
      // session's own switch: that is not a default.
      const storedAuto = defaultsAutoPruneOf(defaultsView);
      defaultsAuto.checked = storedAuto === true;
      defaultsAuto.disabled = !on;
      if (defaultsAutoValue !== null) {
        const text = storedAuto === null ? defaultsCopy.notSet : '';
        if (defaultsAutoValue.textContent !== text) defaultsAutoValue.textContent = text;
      }
    }
    if (defaultsStopNear !== null) {
      // ADR-0129: the stored default, or 'not set'; never this session's own
      // answer, because that is not a default.
      const storedStopNear = defaultsStopAutoTriggerNearCompactionOf(defaultsView);
      defaultsStopNear.checked = storedStopNear === true;
      defaultsStopNear.disabled = !on;
      if (defaultsStopNearValue !== null) {
        const text = storedStopNear === null ? defaultsCopy.notSet : '';
        if (defaultsStopNearValue.textContent !== text) defaultsStopNearValue.textContent = text;
      }
    }
    saveDefaultsButton.disabled = !on;
    resetDefaultsButton.disabled = !on;
  }

  function buildDefaults() {
    if (defaultsBuilt) return;
    defaultsBuilt = true;
    for (const tier of ['t1', 't2', 't3']) {
      const copy = TIER_COPY[language][tier];
      const box = doc.createElement('div');
      box.style.cssText = 'display:flex;flex-direction:column;gap:2px;';
      const head = doc.createElement('div');
      head.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;font-size:12px;';
      const name = doc.createElement('span');
      name.textContent = copy.prefix;
      const value = doc.createElement('span');
      value.style.cssText = 'font-variant-numeric:tabular-nums;opacity:0.8;';
      const suffix = doc.createElement('span');
      suffix.textContent = copy.suffix;
      head.append(name, value, suffix);
      const input = doc.createElement('input');
      input.type = 'range';
      input.min = String(SLIDER_MIN);
      input.max = String(SLIDER_MAX);
      input.step = '1';
      input.value = String(fallbackPercentOf(tier));
      input.disabled = true;
      input.setAttribute('aria-label', `${defaultsCopy.title}: ${copy.prefix}`);
      input.setAttribute('data-cremator-default', tier);
      input.style.cssText = 'width:100%;accent-color:currentColor;';
      const tokens = doc.createElement('div');
      tokens.style.cssText = 'font-size:11px;font-variant-numeric:tabular-nums;opacity:0.7;';
      box.append(head, input, tokens);
      defaultsBox.appendChild(box);
      defaultRows[tier] = { input, value, tokens };
      input.addEventListener('input', () => {
        const percent = Math.max(SLIDER_MIN, Math.min(SLIDER_MAX,
          Math.round(Number(input.value) || SLIDER_MIN)));
        value.textContent = `${percent}%`;
        queueDefault(`${tier}Percent`, percent);
      });
    }
    const autoLabel = doc.createElement('label');
    autoLabel.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:12px;';
    const autoInput = doc.createElement('input');
    autoInput.type = 'checkbox';
    autoInput.disabled = true;
    autoInput.setAttribute('aria-label', `${defaultsCopy.title}: Auto cremate`);
    autoInput.setAttribute('data-cremator-default', 'auto');
    const autoText = doc.createElement('span');
    autoText.textContent = 'Auto cremate';
    const autoValue = doc.createElement('span');
    autoValue.style.cssText = 'font-size:11px;opacity:0.7;';
    autoValue.setAttribute('data-cremator-default-value', 'auto');
    autoLabel.append(autoInput, autoText, autoValue);
    defaultsBox.appendChild(autoLabel);
    defaultsAuto = autoInput;
    defaultsAutoValue = autoValue;
    autoInput.addEventListener('change', () => {
      queueDefault('autoPrune', autoInput.checked);
    });
    // ADR-0129: the option as a default, built and painted like the switch
    // above, so the record a new session starts from can name it.
    const stopNearLabel = doc.createElement('label');
    stopNearLabel.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:12px;';
    const stopNearInput = doc.createElement('input');
    stopNearInput.type = 'checkbox';
    stopNearInput.disabled = true;
    stopNearInput.setAttribute('aria-label',
      `${defaultsCopy.title}: ${STOP_AUTO_TRIGGER_LABEL[language]}`);
    stopNearInput.setAttribute('data-cremator-default', 'stop-near');
    const stopNearTextIn = doc.createElement('span');
    stopNearTextIn.textContent = STOP_AUTO_TRIGGER_LABEL[language];
    const stopNearValue = doc.createElement('span');
    stopNearValue.style.cssText = 'font-size:11px;opacity:0.7;';
    stopNearValue.setAttribute('data-cremator-default-value', 'stop-near');
    stopNearLabel.append(stopNearInput, stopNearTextIn, stopNearValue);
    defaultsBox.appendChild(stopNearLabel);
    defaultsStopNear = stopNearInput;
    defaultsStopNearValue = stopNearValue;
    stopNearInput.addEventListener('change', () => {
      queueDefault('stopAutoTriggerNearCompaction', stopNearInput.checked);
    });
    paintDefaults();
  }

  let defaultsPending = {};
  let defaultsSeq = 0;
  const flushDefaults = debounce(() => {
    // ISSUE-1264: a change queued just before a save or a clear started is
    // dropped the same way: the record it would write is the one that write is
    // replacing, so it is not sent and the rows go back to what is written.
    if (defaultsWriteOpen) {
      defaultsPending = {};
      showSaved('');
      setError(defaultsBusyCopy);
      paintDefaults();
      return;
    }
    const body = defaultsPending;
    defaultsPending = {};
    writeDefaults(body);
  }, 150);

  // ISSUE-1269: the reset's own 150 ms window, the same one a defaults drag
  // waits. The gate is not taken until the window ends, which is the point: a
  // drag queued just before the click is sent inside the window and lands first.
  let resetDefaultsQueued = false;
  const queueResetDefaults = debounce(() => {
    resetDefaultsQueued = false;
    resetDefaultsButton.textContent = defaultsCopy.resetItem;
    runResetDefaults();
  }, 150);

  function queueDefault(field, value) {
    // ISSUE-1264: a save or a clear holds the whole record. A defaults field
    // sent now can land behind that write and put a value back, so it is not
    // sent: the refusal is the same sentence the two items use, and the rows
    // repaint from the record so the slider keeps showing what is written.
    if (defaultsWriteOpen) {
      showSaved('');
      setError(defaultsBusyCopy);
      paintDefaults();
      return;
    }
    defaultsPending = { ...defaultsPending, [field]: value };
    flushDefaults.call();
  }

  function showSaved(text) {
    defaultsSaved.hidden = text === '';
    defaultsSaved.textContent = text;
  }

  /** The only defaults writer: a draft of fields, or this session's values. */
  function writeDefaults(body) {
    const seq = ++defaultsSeq;
    return session.server.client.rpc.call({
      rpcID: RPC_ID,
      method: 'policy.setDefaults',
      input: { sessionID: session.id, ...body },
    }).then((result) => {
      if (seq !== defaultsSeq) return;
      const output = outputOf(result);
      if (output.ok === true) {
        setError('');
        showSaved(defaultsCopy.saved);
        // ISSUE-1264: the section repaints from every defaults answer. A queued
        // session slider write holds the whole view back on purpose — that write
        // is the newer state for the sliders — but the record this answer names
        // is not the slider's, so the defaults section takes it now.
        defaultsView = output;
        paintDefaults();
        if (Object.keys(pending).length === 0) applyView(output);
        return;
      }
      showSaved('');
      setError(typeof output.reason === 'string' && output.reason !== ''
        ? output.reason : 'The write was refused.');
    }).catch((reason) => {
      if (seq !== defaultsSeq) return;
      showSaved('');
      setError(`Save failed: ${reasonOf(reason)}.`);
    });
  }

  defaultsToggle.addEventListener('click', () => {
    buildDefaults();
    const open = defaultsBox.hidden;
    defaultsBox.hidden = !open;
    defaultsToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) paintDefaults();
  });

  saveDefaultsButton.addEventListener('click', () => {
    if (!beginDefaultsWrite()) {
      showSaved('');
      setError(defaultsBusyCopy);
      return;
    }
    // ISSUE-1269: a field write still inside the debounce belongs to the record
    // this save replaces, and the reset click drops it for the same reason. Left
    // alone it fires during the save and puts "Not written" over the save's own
    // confirmation.
    defaultsPending = {};
    flushDefaults.cancel();
    saveDefaultsButton.disabled = true;
    let done: Promise<void>;
    try {
      done = writeDefaults({ fromSession: true });
    } catch (reason) {
      // ISSUE-1264: a writer that throws where it is called returns no promise,
      // so the `finally` that ends the gate is never registered: the gate would
      // stay shut with nothing left to answer it and both items would stay
      // disabled. The throw ends the gate here and names the failure.
      endDefaultsWrite();
      saveDefaultsButton.disabled = view === null || view.tiered !== true;
      showSaved('');
      setError(defaultsWriteFailed('save', reason));
      return;
    }
    done.finally(() => {
      endDefaultsWrite();
      saveDefaultsButton.disabled = view === null || view.tiered !== true;
    });
  });

  /**
   * The only defaults clearer: one call, `clear: true`, and the record goes, so
   * the mount's own config answers again (ADR-0115 decision 6). The answer is the
   * same view a read gives, so the section repaints from the record the server
   * now holds instead of a guess.
   */
  function clearDefaults() {
    const seq = ++defaultsSeq;
    return session.server.client.rpc.call({
      rpcID: RPC_ID,
      method: 'policy.setDefaults',
      input: { sessionID: session.id, clear: true },
    }).then((result) => {
      if (seq !== defaultsSeq) return;
      const output = outputOf(result);
      if (output.ok === true) {
        setError('');
        showSaved(defaultsCopy.resetDone);
        // ISSUE-1264: the same split. A clear that answers while a slider write
        // is queued still repaints the defaults, so the section cannot keep the
        // numbers the reset just removed, and the slider's own late answer does
        // not paint them back.
        defaultsView = output;
        paintDefaults();
        if (Object.keys(pending).length === 0) applyView(output);
        return;
      }
      showSaved('');
      setError(typeof output.reason === 'string' && output.reason !== ''
        ? output.reason : 'The reset was refused.');
    }).catch((reason) => {
      if (seq !== defaultsSeq) return;
      showSaved('');
      setError(`Reset failed: ${reasonOf(reason)}.`);
    });
  }

  resetDefaultsButton.addEventListener('click', () => {
    // ISSUE-1269: a reset already inside its 150 ms window. A second click starts
    // no second reset and leaves the waiting words where they are.
    if (resetDefaultsQueued) {
      showSaved('');
      setError(defaultsResetWaitCopy);
      return;
    }
    if (defaultsWriteOpen) {
      showSaved('');
      setError(defaultsBusyCopy);
      return;
    }
    resetDefaultsQueued = true;
    resetDefaultsButton.textContent = defaultsResetWaitCopy;
    showSaved('');
    setError('');
    queueResetDefaults.call();
  });

  /** ISSUE-1269: the clear itself, 150 ms after the click. */
  function runResetDefaults() {
    if (!beginDefaultsWrite()) {
      showSaved('');
      setError(defaultsBusyCopy);
      return;
    }
    // A field write still inside the debounce must not land after the clear and
    // put the record back: the reset is the newer intent for every field.
    defaultsPending = {};
    flushDefaults.cancel();
    resetDefaultsButton.disabled = true;
    let done: Promise<void>;
    try {
      done = clearDefaults();
    } catch (reason) {
      // ISSUE-1264: the same catch as the save item. A clearer that throws where
      // it is called never registers its `finally`, so the throw ends the gate
      // here and names the failure in this menu's language.
      endDefaultsWrite();
      resetDefaultsButton.disabled = view === null || view.tiered !== true;
      showSaved('');
      setError(defaultsWriteFailed('reset', reason));
      return;
    }
    done.finally(() => {
      endDefaultsWrite();
      resetDefaultsButton.disabled = view === null || view.tiered !== true;
    });
  }

  cremateButton.addEventListener('click', () => {
    cremateButton.disabled = true;
    cremate(ctx, setStore, session).then((output) => {
      lastPass.textContent = output !== null && typeof output === 'object' && output.fired === true
        ? `Last pass: asked ${whole(output.rows)} row(s).`
        : `Last pass: ${refusalText(output !== null && typeof output === 'object'
          ? output.reason : undefined)}`;
    }).finally(() => {
      cremateButton.disabled = false;
    });
  });

  /*
   * ADR-0122: one press orders the tier-2 fold the host point runs. This
   * adapter applies a fold only at the host's compaction hook (ADR-0103), so
   * the item says where the fold lands instead of pretending it already ran.
   */
  cremateT2Button.addEventListener('click', () => {
    cremateT2Button.disabled = true;
    session.server.client.rpc.call({
      rpcID: RPC_ID,
      method: 'cremateT2',
      input: { sessionID: session.id },
    }).then((result) => {
      const output = outputOf(result);
      lastPass.textContent = output.reason === 'ordered'
        ? 'T2 cremate at next compaction: ordered; the fold lands at this chat\'s next compaction.'
        : 'T2 cremate at next compaction: ' + refusalText(output.reason) + '.';
    }).catch((error) => {
      lastPass.textContent = 'T2 cremate at next compaction failed: ' + reasonOf(error) + '.';
    }).finally(() => {
      cremateT2Button.disabled = false;
    });
  });

  resetButton.addEventListener('click', () => {
    pending = {};
    flush.cancel();
    write({ clear: true }, true);
  });

  lastPass.textContent = lastPassText();
  notice.hidden = false;
  notice.textContent = 'Loading settings…';
  readPolicy(session.server.client, session.id).then((result) => {
    const output = outputOf(result);
    if (output.ok !== true) {
      const reason = typeof output.reason === 'string' && output.reason !== ''
        ? output.reason : 'the server refused the read';
      notice.hidden = true;
      notice.textContent = '';
      setError(`Settings unavailable: ${reason}.`);
      return;
    }
    setError('');
    // ISSUE-1264: the read on open is a defaults answer — it names the record the
    // server holds — so the section takes its fields. A session slider answer
    // never does: it carries the defaults as they were when that write was
    // handled, and painting from it would put a cleared record back.
    defaultsView = output;
    paintDefaults();
    applyView(output);
  }).catch((reason) => {
    notice.hidden = true;
    notice.textContent = '';
    setError(`Settings unavailable: ${reasonOf(reason)}.`);
  });
  return root;
}

const plugin = {
  setup(ctx) {
    const [store, setStore] = ctx.storage.memory('cremator-status', { initial: { byKey: {} } });
    const loops = new Map();

    /**
     * Subscribe to every listed server's events as soon as one exists. The
     * lifecycle events are the only feedback a pass started by the
     * location-scoped `/cremate` command produces, and that command does not
     * call this part. The pill starts the same loop when it renders;
     * `ensureLoop` keeps one per server. A host without the servers seam still
     * mounts: discovery is a no-op.
     */
    const discover = () => {
      if (ctx.servers === undefined || typeof ctx.servers.list !== 'function') return;
      for (const id of ctx.servers.list()) {
        const server = ctx.servers.get(id);
        if (server !== undefined && server !== null) ensureLoop(ctx, setStore, loops, server);
      }
    };
    discover();
    const discovery = setInterval(discover, 1000);
    if (typeof discovery.unref === 'function') discovery.unref();

    const removeCommand = ctx.add(Command, () => ({
      id: 'cremate',
      title: 'Cremate memory trash',
      description: 'Remove provably useless parts of this chat now.',
      keywords: 'memory context remove prune',
      group: 'CREMATOR',
      section: 'session',
      slash: { name: 'cremate' },
      run() {
        const session = ctx.sessions.current();
        if (session === undefined) return false;
        cremate(ctx, setStore, session);
        return undefined;
      },
    }));

    const removePill = ctx.add(ComposerPill, () => ({
      id: 'cremator-status',
      order: 10,
      show(input) {
        return pillView(ctx, store, setStore, loops, input);
      },
      /**
       * ISSUE-1192: the popover the pill opens. With a `menu` the host ignores
       * the view's `rows`, so `Cremate now` lives in here beside the sliders.
       */
      menu(input) {
        return menuOf(ctx, store, setStore, input.session);
      },
    }));

    return () => {
      clearInterval(discovery);
      removeCommand();
      removePill();
      for (const controller of loops.values()) controller.abort();
      loops.clear();
    };
  },
};

// The build emits this as CommonJS: the host reads the definition from the
// module's `default`, so the bundle exports exactly that.
export default plugin;
