'use strict';

// The panel's logic that needs no host. Both entry files use it: the prebuilt bundle
// for OpenCode below 2.6.0 (packages/adapters/opencode/ui/gui-experimental.tsx) and
// the Psychoscript plugin for 2.6.0 and later (packages/adapters/opencode-gui/gui/init.js).

const RPC_ID = 'cremator-opencode';

const EVENTS = Object.freeze([
  'rpc.cremator-opencode.started',
  'rpc.cremator-opencode.ended',
  'rpc.cremator-opencode.failed',
  'rpc.cremator-opencode.applied',
]);

const RETRY_MS = 1000;
const POLICY_RETRY_MS = 250;
const POLICY_RETRY_LIMIT = 10;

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

// A session's token counts as the desktop reports them: flat fields, no cache object.
function usedOfUsage(usage) {
  if (!isObject(usage)) return null;
  let total = 0;
  for (const field of TOKEN_FIELDS) total += count(usage[field]);
  total += count(usage.cacheRead);
  total += count(usage.cacheWrite);
  return total;
}

function percentOf(used, limit) {
  if (typeof used !== 'number' || !Number.isFinite(used) || typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
    return null;
  }
  const percent = Math.round((used / limit) * 100);
  return percent < 0 ? 0 : percent > 100 ? 100 : percent;
}

function lastAssistantWithUsage(messages, boundaryMessageID) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  let end = messages.length;
  if (typeof boundaryMessageID === 'string' && boundaryMessageID !== '') {
    const boundary = messages.findIndex((message) => isObject(message) && message.id === boundaryMessageID);
    if (boundary >= 0) end = boundary;
  }
  let start = 0;
  for (let index = end - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (isObject(message) && message.type === 'compaction' && message.status === 'completed') {
      start = index + 1;
      break;
    }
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

function contextStatus(input) {
  const source = isObject(input) ? input : {};
  const used = usedTokens(lastAssistantWithUsage(source.messages, source.boundary));
  const limit = source.limit;
  if (used === null || typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
    return { used: null, limit: null, percent: null };
  }
  return { used, limit, percent: percentOf(used, limit) };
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

function policyUnavailable(error) {
  const message = reasonOf(error).toLowerCase();
  return message.includes('rpc is unavailable') || message.includes('rpc call failed');
}

function outputOf(result) {
  if (result === null || typeof result !== 'object') return {};
  return result.output !== null && typeof result.output === 'object' ? result.output : {};
}

// The body of a POST /api/rpc/<id>/<method> answer: the output itself, or wrapped as `output`.
function rpcOutput(body) {
  if (body === null || typeof body !== 'object') return {};
  if ('output' in body) return outputOf(body);
  return body;
}

function defaultEntry() {
  return { running: false, failed: null, last: null, started: false };
}

// One server event as one change to one status entry, with the toast it earns or null.
function eventStep(serverId, event) {
  if (event === null || typeof event !== 'object') return null;
  const data = payload(event);
  if (typeof data.sessionID !== 'string' || data.sessionID === '') return null;
  const key = `${serverId}\n${data.sessionID}`;
  if (event.type === EVENTS[0]) {
    return { key, entry: { running: true, failed: null, started: true }, toast: null };
  }
  if (event.type === EVENTS[1]) {
    const fired = data.fired === true;
    const reason = words(data.reason, fired ? 'table' : 'no-fire');
    return {
      key,
      entry: { running: false, fired, reason, rows: whole(data.rows) },
      toast: {
        key: `${key}\n${fired ? 'fired' : reason}`,
        description: fired
          ? `Cremation asked ${whole(data.rows)} row(s); removals apply at the next step.`
          : refusalText(reason),
        variant: fired ? 'success' : 'default',
      },
    };
  }
  if (event.type === EVENTS[2]) {
    const reason = words(data.reason, 'no reason given');
    const failure = reason === 'error' || reason === 'ask-failed';
    return {
      key,
      entry: { running: false, failed: reason },
      toast: {
        key: `${key}\n${reason}`,
        description: failure ? 'Cremation failed.' : refusalText(reason),
        variant: failure ? 'error' : 'default',
      },
    };
  }
  if (event.type === EVENTS[3]) {
    return {
      key,
      entry: {
        running: false,
        failed: null,
        last: {
          removals: whole(data.removals),
          bytes: whole(data.bytes),
          keptLines: whole(data.keptLines),
          droppedLines: whole(data.droppedLines),
        },
        fired: null,
        reason: null,
      },
      toast: null,
    };
  }
  return null;
}

// What the pill shows for one status entry: the label, and a tone only when something happened.
function pillCapsule(entry, fill) {
  const running = entry !== undefined && entry.running === true;
  const failed = entry !== undefined && typeof entry.failed === 'string' ? entry.failed : null;
  const last = entry !== undefined && entry.last !== null && typeof entry.last === 'object' ? entry.last : null;
  const percent = fill === null || fill === undefined ? null : fill.percent;
  let label;
  if (running) label = 'Cremating…';
  else if (last !== null) label = passLabel(last);
  else if (percent !== null && percent !== undefined) label = `${percent}% ctx`;
  else label = 'CREMATOR';
  let tone;
  if (running) tone = 'warning';
  else if (failed !== null) tone = 'danger';
  else if (last !== null) tone = 'success';
  return { label, tone };
}

// A toast passes only when its key is new, or 2 seconds passed since the same key last passed.
function createToastGate() {
  let lastKey = '';
  let lastAt = 0;
  return (key) => {
    const now = Date.now();
    if (lastKey === key && now - lastAt < 2000) return false;
    lastKey = key;
    lastAt = now;
    return true;
  };
}

module.exports = {
  RPC_ID, EVENTS, RETRY_MS, POLICY_RETRY_MS, POLICY_RETRY_LIMIT, TOKEN_FIELDS, CACHE_FIELDS, KB, MB,
  isObject, count, usedTokens, usedOfUsage, percentOf, lastAssistantWithUsage, contextStatus,
  oneDecimal, formatBytes, passLabel, REFUSAL_TEXT, refusalText, payload, words, whole, reasonOf,
  policyUnavailable, outputOf, rpcOutput, defaultEntry, eventStep, pillCapsule, createToastGate,
};
