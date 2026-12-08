// stored-rebuild-send.mjs — ISSUE-703. The sim's request capture, dry half.
// No key, no socket, no provider.
//
//   node --experimental-strip-types --no-warnings --import ./scripts/ts-resolve-hooks.mjs \
//     dev/sim/stored-rebuild-send.mjs --moment n1|n2|n3|v1|v2|v3|all [--out <dir>] [--dsh-root <path>]
//   ... --fixture <file.jsonl>   (the committed fixture; see dev/sim/fixtures)
//   ... --judge recorded|stand-in|live   (ISSUE-795; recorded is the default)
//   ... --live --kill-ms <n> --token-grant <n> [--evidence <dir>] [--base-url <url>]
//
// For each moment the script replays the recorded log through the product's block the
// way ISSUE-702's offline script does (dev/sim/replay-stored-rebuild.mjs), then builds two
// request objects with the host's own request-building code on the live route
// the product uses:
//   A  the request the host would send at the moment as recorded, before the block;
//   B  the request after the block.
// The wire is pi-ai's openai-completions body, captured at the builder's payload hook with
// a fetch that throws. Nothing leaves the process.
//
// One report per moment under `--out`: `<name>-send.json`. It holds the route, A's and B's
// byte sizes, the common prefix before the boundary (bytes and hash on each side), the
// boundary's surface index and seq, whether node 0 changed, the bytes removed per kind and
// added (receipt, markers, and the tool-result pass's net receipts, ISSUE-811), the receipt's
// share, the host's `measure().surfaceTokens` before and after, an estimated prompt size of
// each request to size the token grant, the reload result, and the provider fields left
// empty with the text "empty: dry mode". Each file's top level also records the run's local
// stops as launched: `killMs` and `tokenGrant` (ISSUE-811; null when the dry run passed none).
// ISSUE-763 adds the host's own trigger and the bar's own number. The trigger is the host's
// `compactIfNeeded(agent, "pressure")` run offline on copies of the log before the block and
// after it, with one threshold between the two readings: before the block a compaction
// starts, after it returns null and writes nothing, and the perturbed after call (the block
// not applied, the before log again) starts one. The bar's number is the web client's
// `projectedTokens ?? pressureTokens` from the token-meter's context-pressure projection,
// read before and after the block.
//
// THE LIVE MODE IS THE SECOND HALF OF ISSUE-703 (`--live`, never the default). The dry
// mode is the seam: the live mode runs the same capture and sends A then B per moment on
// the route named here. In this order inside the code: (1) the kill timer, `--kill-ms`,
// required, armed before any input; when it fires the process prints one line `kill-timer`
// on stderr and exits 124. (2) the token grant, `--token-grant`, required, written into the
// evidence folder before the first send; before each send the dry report's estimated prompt
// is compared with the grant's remainder and a send that does not fit is refused
// `grant-exhausted`; after each send the billed prompt and completion tokens are subtracted.
// (3) the key, read in-process from `~\.dsh\.credentials.yaml` (`C:\Users\<user>\.dsh\`, the
// second device uses the same shape; `DSH_CREDENTIALS_FILE` lets a test point at a
// temporary file) and never
// printed or exported (`docs/guides/ref-live-testing.md`). The evidence says only
// `key: found` or `key: missing`, and every recorded string — a provider error body,
// the reply head, an error or refusal text — passes one redaction step before it
// reaches the evidence, stdout or stderr: the key's value becomes `[redacted]`, and
// anything shaped like an `authorization` header value or a bearer token is removed.
//
// The provider fields are filled from each reply (cached and uncached prompt tokens, the
// reply's finish and completion tokens); a third send only if "then cached" were claimed,
// which the sim does not claim. `--base-url` is a test seam for the loopback mock; the
// recorded route is the default. With the default credentials path (no
// `DSH_CREDENTIALS_FILE`) it is refused `base-url-with-real-key` before the key file
// is opened.
//
// A moment is refused by name if a pin moved (the journal's crossing and plan lines, the plan
// cut, the committing step). Nothing here is product code.
//
// THE DRAW (`--judge`, ISSUE-795; dev/sim/stored-rebuild-judge.mjs). `recorded` is the recorded
// run's draw rows, as before. `stand-in` is the stand-in draw of a vanilla moment (v1, v2, v3;
// vanilla-moments.mjs). `live`, only with `--live`: the product's own pass runs in-process — the
// sim dispatches `agent/pre-step` the way the host does, the plugin's listener runs the step
// boundary with the real nodes, and the model seam the pass calls is wired to `askJudgeLive`
// (one send, the raw reply kept in the evidence, the grant debited). The tool-result verdicts are
// applied by the product's own apply leg and the two kinds' verdicts reach the block through the
// hand-off the plugin writes itself. The report's `judge` section and the table's judge columns
// (ISSUE-797) split the drop by part.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MAX_PLATFORM_TIMER_MS, timerDelayRefusal } from '../shared/timer-ms.mjs';
import {
  JUDGE_COLUMNS, VANILLA_NAMES, createLiveJudgeSeam, judgeModeOf, judgeReportOf, loadVanillaMoment,
  noDrawRefusalOf, standInHandoffsOf, vanillaSpecOf,
} from './stored-rebuild-judge.mjs';

const HERE = import.meta.dirname;
const REPO_ROOT = resolve(HERE, '..', '..');
const MOMENTS_ROOT = join(REPO_ROOT, 'scratchpad', 'launch', '2026-11-18-leak-safe-110');
const DRAW_ROOT = join(REPO_ROOT, 'scratchpad', 'launch', '2026-11-28-sim-tail-skip');
const DEFAULT_OUT = join(REPO_ROOT, 'scratchpad', 'launch', '2026-11-29-stored-rebuild-sim');
/** The evidence home for a live run (design section 9); disposable, never committed. */
const DEFAULT_EVIDENCE = DEFAULT_OUT;
/** The one line the kill timer prints before it exits nonzero. */
const KILL_TIMER_LINE = 'kill-timer';
/** The env var that points a test at a temporary credentials file. */
const CREDENTIALS_ENV = 'DSH_CREDENTIALS_FILE';
/** The key value the redaction step replaces; null until the live key is read. */
let REDACT_KEY = null;
/** One send's ceiling; the kill timer is the run's guard. */
export const CALL_TIMEOUT_MS = 120_000;
/** The reload child in ISSUE-702's script accepts only a home with this prefix. */
export const HOME_PREFIX = 'dsh-stored-rebuild-sim-';
/** ISSUE-702's script, whose `--reload` mode reloads the stored log in a fresh process. */
export const OFFLINE_SCRIPT = join(HERE, 'replay-stored-rebuild.mjs');

/** The bench's route for `--provider deepseek-official`. */
export const ROUTE = Object.freeze({
  provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1',
  contextWindow: 400_000, reasoningEffort: 'low',
});
/** The last user message that turns the history into a request; the probe sent the same one. */
export const FINAL_TEXT = 'Reply with the single word OK.';
/** A placeholder for the builder's key option. The fetch throws before any header is built. */
const DRY_KEY = 'dry-mode-not-a-key';
const DRY_TEXT = 'empty: dry mode';

/** The three recorded moments, pinned (replay-stored-rebuild.mjs:48-52). */
const MOMENTS = Object.freeze({
  n1: { run: 'racoons-n1-correct', round: 25, crossLine: 5589, planLine: 5590, planCut: 4550, turn: 4, step: 131 },
  n2: { run: 'racoons-n2-correct', round: 29, crossLine: 7509, planLine: 7510, planCut: 6403, turn: 5, step: 52 },
  n3: { run: 'racoons-n3-correct-3', round: 22, crossLine: 7918, planLine: 7919, planCut: 6598, turn: 5, step: 102 },
});
/** The draw's kind name → the product's verdict kind. */
const KIND_OF_DRAW = Object.freeze({ reasoning: 'assistant-reasoning', 'tool-call-arguments': 'tool-call-arguments' });
/** The fixture's synthesized verdict line. It is not a session event. */
const FIXTURE_DRAW_TYPE = 'replay-verdict-draw';

export class Refusal extends Error {
  constructor(reason, detail) {
    const safe = redact(detail);
    super(`${reason}: ${safe}`); this.reason = reason; this.detail = safe;
  }
}
export const refuse = (reason, detail) => { throw new Refusal(reason, detail); };
/**
 * The same refusal in this script's own class. Three other modules name a refusal the same
 * way — the judge module, the moments table (`pinMoment`) and the judge seam — each with a
 * class of its own; `reason` and `detail` are read off any of them, and the redaction step
 * runs here. Anything else is returned as it came.
 */
export function namedOf(error) {
  if (error instanceof Refusal) return error;
  return error !== null && typeof error === 'object' && typeof error.reason === 'string'
    ? new Refusal(error.reason, error.detail ?? '') : error;
}
/**
 * The one redaction step every recorded string passes through before it reaches the
 * evidence, stdout or stderr: anything shaped like an `authorization` header value or
 * a bearer token is removed, and the key's value becomes `[redacted]`. No recorded
 * text bypasses it — the error texts, the reply head and the refusal details all go
 * through here.
 */
export function redact(text) {
  if (text === null || text === undefined) return text;
  let out = String(text);
  out = out.replace(/authorization\s*[:=].*/giu, 'authorization: [redacted]');
  out = out.replace(/bearer\s+\S+/giu, 'bearer [redacted]');
  if (REDACT_KEY !== null && REDACT_KEY !== '') out = out.split(REDACT_KEY).join('[redacted]');
  return out;
}
export const errorText = (error) => redact(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
export const utf8 = (value) => Buffer.byteLength(value, 'utf8');
export const sha256 = (text) => createHash('sha256').update(text).digest('hex');
export const readJsonl = (file) => readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

// ---------------------------------------------------------------- the live guards
/** The credentials file: the env override for a test, else the home directory's. */
export function credentialsPath() {
  const override = process.env[CREDENTIALS_ENV];
  if (override !== undefined && override !== '') return resolve(override);
  return join(homedir(), '.dsh', '.credentials.yaml');
}

/**
 * `DEEPSEEK_API_KEY` from the `refs:` block, in-process only (the older sims'
 * shape). The return value is the only place the secret exists; the evidence
 * says `found` or `missing`, never the value.
 */
export function readKey() {
  const file = credentialsPath();
  if (!existsSync(file)) return { key: null };
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return { key: null }; }
  let inRefs = false;
  for (const line of text.split('\n')) {
    if (/^refs:\s*$/.test(line)) { inRefs = true; continue; }
    if (inRefs && /^\S/.test(line)) inRefs = false;
    if (!inRefs) continue;
    const match = /^\s+DEEPSEEK_API_KEY:\s*(\S+)\s*$/.exec(line);
    if (match !== null) return { key: match[1] };
  }
  return { key: null };
}

/** Arm the kill timer: one line on stderr, then a nonzero exit. */
export function armKillTimer(ms) {
  return setTimeout(() => {
    process.stderr.write(`${KILL_TIMER_LINE}\n`);
    process.exit(124);
  }, Math.min(ms, MAX_PLATFORM_TIMER_MS));
}

/** The grant file under the evidence folder; rewritten after each send. */
export function writeGrant(state, keyState) {
  const body = { grant: state.granted, used: state.used, remaining: state.remaining,
    updatedAt: new Date().toISOString() };
  if (keyState !== null && keyState !== undefined) { state.keyState = keyState; }
  if (state.keyState !== undefined) body.key = state.keyState;
  writeFileSync(state.path, `${JSON.stringify(body, null, 2)}\n`);
}

/** The usage fields under the provider's names: prompt, cached, uncached. */
function usageOf(raw) {
  const int = (value) => (Number.isSafeInteger(value) ? value : null);
  const prompt = int(raw?.prompt_tokens);
  const cached = int(raw?.prompt_cache_hit_tokens) ?? int(raw?.prompt_tokens_details?.cached_tokens);
  let uncached = int(raw?.prompt_cache_miss_tokens);
  if (uncached === null && prompt !== null && cached !== null) uncached = prompt - cached;
  return { prompt, cached, uncached };
}

/** One reply, JSON or SSE, read into its text, finish and usage. */
function parseReply(text, contentType) {
  const whole = { text: '', finish: null, usage: null };
  if (!String(contentType).includes('text/event-stream') && !text.trimStart().startsWith('data:')) {
    let json = null;
    try { json = JSON.parse(text); } catch { return whole; }
    const choice = json?.choices?.[0];
    const content = choice?.message?.content;
    whole.text = typeof content === 'string' ? content
      : Array.isArray(content) ? content.map((part) => part.text ?? '').join('') : '';
    whole.finish = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
    whole.usage = json?.usage ?? null;
    return whole;
  }
  for (const line of text.split(/\r?\n/u)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice('data:'.length).trim();
    if (payload === '' || payload === '[DONE]') continue;
    let chunk = null;
    try { chunk = JSON.parse(payload); } catch { continue; }
    if (chunk?.usage !== undefined && chunk.usage !== null) whole.usage = chunk.usage;
    const choice = chunk?.choices?.[0];
    if (choice === undefined) continue;
    const delta = choice.delta?.content;
    if (typeof delta === 'string') whole.text += delta;
    if (typeof choice.finish_reason === 'string') whole.finish = choice.finish_reason;
  }
  return whole;
}

/** One send: status, usage, completion, finish, the reply head and the time. No retry. */
export async function sendOnce({ side, body, baseURL, key, timeoutMs }) {
  const started = Date.now();
  const record = {
    side, httpStatus: null,
    usage: { prompt: null, cached: null, uncached: null },
    completionTokens: null, finish: null, replyHead: '',
    latencyMs: 0, sentAt: new Date(started).toISOString(), error: null,
  };
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${String(baseURL).replace(/\/+$/u, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: controller.signal,
      // A redirect is an error here, never a second request with the same header
      // (live-judge-seam.mjs does the same).
      redirect: 'error',
    });
    record.httpStatus = response.status;
    const text = await response.text();
    record.latencyMs = Date.now() - started;
    if (!response.ok) {
      // The provider's error body is never recorded raw: the status survives, the text
      // is redacted first and cut afterwards, so a key that crosses the cut leaves no
      // fragment of itself.
      record.error = redact(`http ${response.status}: ${text}`).slice(0, 300);
      return record;
    }
    const reply = parseReply(text, response.headers.get('content-type') ?? '');
    record.usage = usageOf(reply.usage);
    record.completionTokens = Number.isSafeInteger(reply.usage?.completion_tokens)
      ? reply.usage.completion_tokens : null;
    record.finish = redact(reply.finish);
    record.replyHead = redact(reply.text).slice(0, 200);
    return record;
  } catch (error) {
    record.latencyMs = Date.now() - started;
    record.error = controller.signal.aborted ? `timeout after ${timeoutMs} ms` : errorText(error);
    return record;
  } finally {
    clearTimeout(abort);
  }
}

/** The evidence table: the dry columns plus the provider columns. */
function markdownTable(rows) {
  const cell = (value) => (value === null || value === undefined ? '-'
    : String(value).replace(/\|/gu, '\\|').replace(/\r?\n/gu, ' '));
  const columns = [
    ['moment', (row) => row.moment], ['ok', (row) => row.ok],
    ['A bytes', (row) => row.bytes?.A], ['B bytes', (row) => row.bytes?.B],
    ['prefix', (row) => row.prefix?.bytes], ['prefix same', (row) => row.prefix?.identical],
    ['boundary', (row) => row.boundary?.surfaceIndex], ['seq', (row) => row.boundary?.seq],
    ['node0', (row) => row.boundary?.node0Changed],
    ['removed args', (row) => row.removed?.arguments],
    ['removed reas', (row) => row.removed?.reasoning],
    ['added receipt', (row) => row.added?.receipt],
    ['added markers', (row) => row.added?.markers],
    ['added toolres', (row) => row.added?.toolResultReceipts],
    ['added total', (row) => row.added?.total],
    ['receipt share', (row) => row.receiptShareOfRemoved === null ? null
      : Number(row.receiptShareOfRemoved).toFixed(4)],
    ['meter before', (row) => row.meter?.before?.surfaceTokens],
    ['meter after', (row) => row.meter?.after?.surfaceTokens],
    ['trigger before', (row) => row.triggerBefore],
    ['trigger after', (row) => row.triggerAfter],
    ['trigger threshold', (row) => row.triggerThreshold],
    ['bar before', (row) => row.barBefore],
    ['bar after', (row) => row.barAfter],
    ['est A', (row) => row.estimatedPromptTokens?.A],
    ['est B', (row) => row.estimatedPromptTokens?.B],
    ['reload', (row) => row.reload?.ok],
    // ISSUE-797: the judge columns, one module with the judge mode.
    ...JUDGE_COLUMNS,
    ['A http', (row) => row.provider?.sends?.A?.httpStatus],
    ['A prompt', (row) => row.provider?.sends?.A?.usage?.prompt],
    ['A cached', (row) => row.provider?.sends?.A?.usage?.cached],
    ['A uncached', (row) => row.provider?.sends?.A?.usage?.uncached],
    ['A completion', (row) => row.provider?.sends?.A?.completionTokens],
    ['A finish', (row) => row.provider?.sends?.A?.finish],
    ['B http', (row) => row.provider?.sends?.B?.httpStatus],
    ['B prompt', (row) => row.provider?.sends?.B?.usage?.prompt],
    ['B cached', (row) => row.provider?.sends?.B?.usage?.cached],
    ['B uncached', (row) => row.provider?.sends?.B?.usage?.uncached],
    ['B completion', (row) => row.provider?.sends?.B?.completionTokens],
    ['B finish', (row) => row.provider?.sends?.B?.finish],
    ['reply head', (row) => row.provider?.sends?.B?.replyHead
      ?? row.provider?.sends?.A?.replyHead],
  ];
  const head = `| ${columns.map(([name]) => name).join(' | ')} |`;
  const rule = `| ${columns.map(() => '---').join(' | ')} |`;
  const body = rows.map((row) => `| ${columns.map(([, read]) => cell(read(row))).join(' | ')} |`);
  return `${[head, rule, ...body].join('\n')}\n`;
}

// ---------------------------------------------------------------- arguments
function parseArgs(argv) {
  const out = { moment: null, out: DEFAULT_OUT, dshRoot: null, fixture: null,
    momentsRoot: MOMENTS_ROOT, drawRoot: DRAW_ROOT,
    live: false, killMs: null, tokenGrant: null, evidence: DEFAULT_EVIDENCE, baseURL: null,
    judge: 'recorded' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--moment') out.moment = argv[++i];
    else if (a === '--out') out.out = resolve(argv[++i]);
    else if (a === '--moments-root') out.momentsRoot = resolve(argv[++i]);
    else if (a === '--draw-root') out.drawRoot = resolve(argv[++i]);
    else if (a === '--dsh-root') out.dshRoot = argv[++i];
    else if (a === '--fixture') out.fixture = resolve(argv[++i]);
    else if (a === '--evidence') out.evidence = resolve(argv[++i]);
    else if (a === '--kill-ms') out.killMs = Number(argv[++i]);
    else if (a === '--token-grant') out.tokenGrant = Number(argv[++i]);
    else if (a === '--base-url') out.baseURL = String(argv[++i]);
    else if (a === '--live') out.live = true;
    else if (a === '--judge') out.judge = argv[++i];
    // The default; named so a caller can be explicit.
    else if (a === '--dry') continue;
    else refuse('argument', `unknown argument ${a}`);
  }
  return out;
}

/** The installed dsh packages: `npm root -g`, else the folder beside node. */
function dshRootOf(override) {
  if (override) return resolve(override);
  const candidates = [];
  const npm = spawnSync('npm root -g', { encoding: 'utf8', shell: true });
  if (npm.status === 0) candidates.push(npm.stdout.trim());
  candidates.push(join(dirname(process.execPath), 'node_modules'));
  for (const root of candidates) {
    const packages = join(root, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai');
    if (existsSync(join(packages, 'dsh-session', 'lib', 'index.js'))) return packages;
  }
  refuse('dsh-root', 'the installed dsh packages were not found; pass --dsh-root');
}

function walkFiles(dir, name, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, name, out);
    else if (entry.name === name) out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------- the host, loaded by path
let DSH_ROOT = null;
export const loadDsh = (rel) => import(pathToFileURL(join(DSH_ROOT, rel)).href);

/**
 * ISSUE-805 S1a: the chain driver's (`increment-chain.mjs`) one init, before any helper
 * of this file is used from it: the dsh root is resolved the way `main` resolves it
 * (`--dsh-root`, else the installed packages), and a live key — when the driver runs
 * live — is handed to the one redaction step and kept nowhere else. The helpers keep
 * their bodies; the one-moment run's behaviour does not move.
 */
export function initChainSim({ dshRoot = null, key = null } = {}) {
  DSH_ROOT = dshRootOf(dshRoot);
  if (typeof key === 'string' && key !== '') REDACT_KEY = key;
  return DSH_ROOT;
}

export async function bootStore() {
  const cordis = await loadDsh('cordis/lib/index.js');
  const sessionMod = await loadDsh('dsh-session/lib/index.js');
  const jsonl = await loadDsh('dsh-session-persistence-jsonl/lib/index.js');
  const projectionMod = await loadDsh('dsh-session-projection/lib/index.js');
  const meterMod = await loadDsh('dsh-token-meter/lib/index.js');
  const ctx = new cordis.Context();
  ctx.plugin(sessionMod.SessionStore);
  ctx.plugin(projectionMod.default);
  ctx.plugin(meterMod.default);
  ctx.plugin({ name: jsonl.name, apply: jsonl.apply, Config: jsonl.Config },
    { root: join(process.env.DSH_HOME, 'sessions'), compression: 'none', listConcurrency: 3 });
  if (typeof ctx.start === 'function') await ctx.start();
  const ready = async (name) => {
    for (let i = 0; i < 250 && typeof ctx.get(name) !== 'object'; i += 1) {
      await new Promise((done) => setTimeout(done, 20));
    }
  };
  await ready('sessionPersistence');
  await ready('tokenMeter');
  await new Promise((done) => setTimeout(done, 100));
  return { ctx, sessionMod };
}

// ---------------------------------------------------------------- the copied log
export const bucketOf = (cwd) => `--${cwd.replace(/[^A-Za-z0-9]+/gu, '-')}--`;

export function copyLogInto(home, sessionId, header, rawEvents) {
  const cwd = join(home, 'work');
  mkdirSync(cwd, { recursive: true });
  const rewritten = JSON.stringify({ ...header, cwd });
  const dir = join(home, 'sessions', bucketOf(cwd), sessionId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'session.v4.jsonl');
  writeFileSync(file, `${[rewritten, ...rawEvents].join('\n')}\n`);
  return { file, cwd };
}

// ---------------------------------------------------------------- the hand-off, the pass's way
async function handoffOf({ sessionId, sync, drawRows, product }) {
  const { UnitTracker, DEFAULT_CONFIG, sha256Sync } = product.core;
  const barBytes = DEFAULT_CONFIG.protocol.barBytes;
  const scopeNodes = product.dsh.toCoreTranscript(sync.scopeItems).map((envelope) => envelope.node);
  const units = new UnitTracker({ sessionId, barBytes }).units({
    sessionId, revision: 'replay', nodes: [], scopeNodes,
    currentTurnOrdinal: sync.currentTurnOrdinal, currentStepOrdinal: sync.currentStepOrdinal,
    completedThroughTurnOrdinal: sync.completedThroughTurnOrdinal,
  });
  const unitById = new Map(units.map((unit) => [unit.id, unit]));
  const itemById = new Map(sync.scopeItems.map((item) => [item.id, item]));
  const verdicts = [];
  const removedUnits = new Map();
  const unmapped = [];
  for (const row of drawRows) {
    const kind = KIND_OF_DRAW[row.kind];
    if (kind === undefined) continue;
    const unit = row.unitId !== undefined
      ? unitById.get(row.unitId)
      : units.find((candidate) => candidate.kind === kind
        && (row.callId === undefined || itemById.get(candidate.nodeId)?.callId === row.callId)
        && (row.blockOrdinals === undefined
          || JSON.stringify([...(itemById.get(candidate.nodeId)?.blockOrdinals ?? [])]) === JSON.stringify(row.blockOrdinals)));
    const item = unit === undefined ? undefined : itemById.get(unit.nodeId);
    if (unit === undefined || item === undefined || unit.kind !== kind) { unmapped.push(row.unitId ?? row.kind); continue; }
    const range = unit.span.byteRange;
    const bytes = item.bytes.slice(range.startByte, range.endByteExclusive);
    const at = item.parentMessageId.lastIndexOf(':');
    const seq = at >= 0 ? Number(item.parentMessageId.slice(at + 1)) : Number.NaN;
    verdicts.push({
      unitId: unit.id, kind, action: 'forgetall',
      nodeSeq: Number.isSafeInteger(seq) ? seq : null, digest: sha256Sync(bytes),
    });
    removedUnits.set(unit.id, kind === 'tool-call-arguments'
      ? { kind, unitId: unit.id, nodeId: unit.nodeId, bytes, callId: item.callId,
        callOrdinal: 1, toolName: item.toolName ?? null }
      : { kind, unitId: unit.id, nodeId: unit.nodeId, bytes,
        blockOrdinals: [...item.blockOrdinals],
        turnOrdinal: item.turnOrdinal, stepOrdinal: item.stepOrdinal });
  }
  if (unmapped.length > 0) refuse('verdict-unmapped', `${unmapped.length} verdict row(s) name a unit the product does not derive at this moment: ${unmapped.join(', ')}`);
  if (verdicts.length === 0) refuse('verdict-none', 'no forgetall verdict on the two kinds at this moment');
  verdicts.sort((left, right) => (left.nodeSeq ?? -1) - (right.nodeSeq ?? -1));
  return { verdicts, removedUnits };
}

// ---------------------------------------------------------------- the surface reading
export function surfaceOf(session) {
  const messages = session.deriveMessages();
  return {
    nodes: [...session.surface.nodes], messages,
    bytes: utf8(JSON.stringify(messages)),
    digests: messages.map((message) => sha256(JSON.stringify(message))),
  };
}

/** The first message index whose bytes differ; -1 when every message is the same. */
function firstChanged(before, after) {
  const length = Math.max(before.length, after.length);
  for (let i = 0; i < length; i += 1) {
    if (JSON.stringify(before[i]) !== JSON.stringify(after[i])) return i;
  }
  return -1;
}

/**
 * The web bar's own number (ISSUE-763). The web client's `contextOccupancy` takes
 * `usedTokens = pressure?.projectedTokens ?? pressure?.pressureTokens` against
 * `contextWindow` (dsh-client-ui-conversation lib/client.js:21441-21445); the host serves
 * the `contextPressure` wire field with `projectedTokens` (dsh-api-session-controller
 * lib/typert.host.js:164), and the token-meter's context-pressure projection computes it in
 * its wire view as `max(0, pressureTokens + surfaceTokens - sampledSurfaceTokens)`
 * (dsh-token-meter lib/index.js:493). This reads the same projection's state and applies
 * the same view, with the client's own fallback. `null` until a provider reports usage —
 * the same absence the web shows.
 */
export function barNumberOf(tokenMeter, session) {
  const state = tokenMeter.contextPressureProjectionHandle?.stateOf(session);
  if (state === undefined || state === null) return null;
  const projected = state.pressureTokens === undefined || state.sampledSurfaceTokens === undefined
    ? undefined
    : Math.max(0, state.pressureTokens + state.surfaceTokens - state.sampledSurfaceTokens);
  return projected ?? state.pressureTokens ?? null;
}

// ---------------------------------------------------------------- the host's own compaction trigger
// ISSUE-763. The trigger runs the way `test/rebuild-gates-host.test.ts` runs it offline: a
// stub adapter registered on the host's own `LlmRuntime` serves only the static model-info
// lookup — no key, no socket — and `BasicCompactionEngine`'s
// `compactIfNeeded(agent, "pressure")` prices the log against the context window the stub
// returns. Each call works on a copy of the log in its own fresh temp `DSH_HOME`, deleted
// after, so the report's reload and prefix facts are not disturbed. Above the threshold the
// compaction starts (a `compaction/start` row is written) and the summarization call that
// follows is the expected offline failure; below it the call returns null and writes nothing.
const TRIGGER_CONFIG = Object.freeze({
  thresholdRatio: 1, headroomTokens: 0, retainTokens: 1, maxTokens: 4096,
  summarizationProvider: 'deepseek', summarizationModel: 'deepseek-flash',
  compactionRetries: 0, maxOverflowRetries: 0, modelPolicies: [], auto: false,
});

// ISSUE-804. The sentinel the trigger stub's `stream()` throws: above the threshold the
// offline check is done once the `compaction/start` row exists — the summarizing call is
// the one thing it must never do, so the stop is named, not reported as a failure. The
// code is matched through the error's cause chain, because the host wraps the throw.
const TRIGGER_STUB_CODE = 'OFFLINE_TRIGGER_STUB';
const isTriggerStubError = (value) => {
  for (let node = value, depth = 0; node !== null && node !== undefined && depth < 8;
    depth += 1, node = node.cause) {
    if (node.code === TRIGGER_STUB_CODE) return true;
  }
  return false;
};

/**
 * One offline trigger call on a copy of the given log. Returns the outcome —
 * `'compaction'` when a `compaction/start` row was written or a started compaction came
 * back, `null` when the call stood down and wrote nothing, `'error'` when it failed before
 * starting one — plus the last `compaction/start` seq, the trigger's own reading and the
 * redacted error text.
 */
export async function triggerOutcome({ headerRow, events, threshold }) {
  const home = mkdtempSync(join(tmpdir(), HOME_PREFIX));
  const outerHome = process.env.DSH_HOME;
  let ctx = null;
  let detach = null;
  let handle = null;
  try {
    process.env.DSH_HOME = home;
    const { ctx: booted } = await bootStore();
    ctx = booted;
    copyLogInto(home, headerRow.id, headerRow, events);
    handle = await ctx.sessionPersistence.open(headerRow.id, 'write');
    const slice = await handle.read(0);
    const session = ctx.sessions.prepare(headerRow.id, {
      seed: [...slice.events], meta: structuredClone(handle.header),
      inheritedEventCount: handle.inheritedEventCount, eventState: slice.eventState,
    });
    const unstored = session.snapshotEvents(slice.events.length);
    if (unstored.length > 0) await handle.append(unstored);
    detach = ctx.sessions.enter(session);
    ctx.sessions.announce(session);

    const windowRef = { contextWindow: threshold };
    const llmMod = await loadDsh('dsh-llm/lib/index.js');
    const compactionMod = await loadDsh('dsh-compaction-basic/lib/index.js');
    // ISSUE-804: the stub extends the host's own `LlmAdapter`, so the summarizing call
    // gets past `prepareCall` with the real one and dies at the `stream()` override —
    // the trigger check only reads the `compaction/start` row, never a reply.
    class TriggerStubAdapter extends llmMod.LlmAdapter {
      providerInfo(provider) { return { id: provider, name: `sim provider ${provider}` }; }
      providerRetryPolicy() { return undefined; }
      imageRequestPricing() { return undefined; }
      async resolveModel(provider, model) {
        return {
          provider, id: model, name: `sim model ${model}`,
          context: { contextWindow: windowRef.contextWindow },
        };
      }
      stream() {
        throw new llmMod.LlmError('offline trigger stub stops before a real send', TRIGGER_STUB_CODE, {
          cause: { code: TRIGGER_STUB_CODE },
        });
      }
    }
    const llm = new llmMod.LlmRuntime(ctx);
    llm.registerAdapter(['deepseek'], new TriggerStubAdapter());
    const engine = new compactionMod.BasicCompactionEngine(ctx, { ...TRIGGER_CONFIG });

    const reading = ctx.tokenMeter.measure(session, session.requestHeader()).totalTokens;
    const loadedSeq = session.seq;
    let outcome;
    let error = null;
    let caught = null;
    try {
      const result = await engine.compactIfNeeded({ session, options: {} }, 'pressure');
      outcome = result === null ? null : 'compaction';
    } catch (cause) {
      caught = cause;
      outcome = null;
    }
    // Only rows this call wrote count: a copied real log can carry the recorded
    // run's own closed compactions from before the moment.
    let startSeq = null;
    for (let seq = loadedSeq; seq < session.seq; seq += 1) {
      if (session.eventAt(seq)?.type === 'compaction/start') startSeq = seq;
    }
    // ISSUE-804: the stub's own stop after a started compaction is not a failure —
    // it is named in `summary` with `error` left null; anything else lands in error.
    let summary = null;
    if (caught !== null) {
      if (startSeq !== null && isTriggerStubError(caught)) {
        summary = 'empty: offline trigger check stops after compaction/start';
      } else {
        error = errorText(caught);
      }
    }
    const result = startSeq !== null ? 'compaction' : (error !== null ? 'error' : outcome);
    return summary === null
      ? { result, startSeq, reading, error }
      : { result, startSeq, reading, error, summary };
  } finally {
    try { await handle?.close(); } catch { /* the home goes below */ }
    try { detach?.(); } catch { /* best effort */ }
    try { await ctx?.stop?.(); } catch { /* same */ }
    if (outerHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = outerHome;
    try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* the flag says so */ }
  }
}

// ---------------------------------------------------------------- the wire the bench's route sends
// dsh's `llm-pi-ai` turns harness messages into pi-ai messages, then pi-ai's openai-completions
// builder makes the body. The builder is called here (loaded by path); the dsh half is copied in
// its text-only shape because the installed module does not export it (probe.mjs, ISSUE-681).
const emptyPiUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const flattenText = (message) => message.content.filter((block) => block.type === 'text').map((block) => block.text).join('');
function parseArguments(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed;
  } catch { /* fall through */ }
  return {};
}
function foreignAssistant(message) {
  const content = [];
  for (const block of message.content) {
    if (block.type === 'text') content.push({ type: 'text', text: block.text });
    else if (block.type === 'reasoning') content.push({ type: 'thinking', thinking: block.text });
    else if (block.type === 'tool-call') content.push({ type: 'toolCall', id: block.id, name: block.name, arguments: parseArguments(block.arguments) });
    else throw new Error(`pi-ai chat history cannot represent a ${block.type} block`);
  }
  return {
    role: 'assistant', content, api: 'dsh-foreign', provider: message.source.provider, model: message.source.model,
    usage: emptyPiUsage(), stopReason: content.some((piece) => piece.type === 'toolCall') ? 'toolUse' : 'stop', timestamp: 0,
  };
}
function readReplayState(value) {
  const invalid = (why) => { throw new Error(`invalid pi-ai replay state: ${why}`); };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid('expected a replay envelope');
  const response = value.response;
  if (typeof response !== 'object' || response === null || Array.isArray(response)) invalid('expected a response object');
  if (response.kind !== 'pi-ai') invalid('unknown state kind');
  if (response.version !== 2) invalid(`unsupported version ${String(response.version)}`);
  for (const key of ['api', 'provider', 'model']) if (typeof response[key] !== 'string' || response[key].length === 0) invalid(`${key} must be a non-empty string`);
  if (!['stop', 'length', 'toolUse', 'error', 'aborted'].includes(String(response.stopReason))) invalid('unknown stopReason');
  if (!Array.isArray(value.blocks)) invalid('blocks must be an array');
  for (const [index, block] of value.blocks.entries()) {
    if (typeof block !== 'object' || block === null || Array.isArray(block)) invalid(`block ${index} must be an object`);
    if (!['text', 'reasoning', 'tool-call'].includes(String(block.type))) invalid(`block ${index} has an unknown type`);
  }
  return { response, blocks: value.blocks };
}
function replayedAssistant(message, source, rawState) {
  const state = readReplayState(rawState);
  if (state.response.provider !== source.provider) throw new Error('invalid pi-ai replay state: provider does not match assistant source');
  if (state.response.model !== source.model) throw new Error('invalid pi-ai replay state: model does not match assistant source');
  if (state.blocks.length !== message.content.length) throw new Error('invalid pi-ai replay state: block count does not match assistant content');
  const content = message.content.map((block, index) => {
    const replay = state.blocks[index];
    if (replay === undefined || replay.type !== block.type) throw new Error(`invalid pi-ai replay state: block ${index} does not match assistant content`);
    if (block.type === 'text') return { type: 'text', text: block.text, ...(replay.textSignature === undefined ? {} : { textSignature: replay.textSignature }) };
    if (block.type === 'reasoning') return { type: 'thinking', thinking: block.text, ...(replay.thinkingSignature === undefined ? {} : { thinkingSignature: replay.thinkingSignature }), ...(replay.redacted === undefined ? {} : { redacted: replay.redacted }) };
    return {
      type: 'toolCall', id: block.id, name: block.name, arguments: parseArguments(block.arguments),
      ...(replay.thoughtSignature === undefined ? {} : { thoughtSignature: replay.thoughtSignature }),
      ...(replay.namespace === undefined ? {} : { namespace: replay.namespace }),
    };
  });
  const r = state.response;
  return {
    role: 'assistant', content, api: r.api, provider: r.provider, model: r.model,
    ...(r.responseModel === undefined ? {} : { responseModel: r.responseModel }),
    ...(r.responseId === undefined ? {} : { responseId: r.responseId }),
    ...(r.providerThinkingLevel === undefined ? {} : { providerThinkingLevel: r.providerThinkingLevel }),
    usage: emptyPiUsage(), stopReason: r.stopReason, timestamp: 0,
  };
}
/**
 * How the installed harness converts one text-only user message. dsh 0.2.2's
 * adapter flattened the host's text blocks to a string; 0.2.3's keeps the blocks
 * (`dsh-llm-pi-ai/lib/index.js`, `textBlocks`). The wire pair mirrors the
 * installed adapter on either host; the send report keeps the shape its pinned
 * byte count was written for, so `note.userContentBlocks` selects the new one.
 */
function userContentOf(message, note) {
  const text = flattenText(message);
  return note?.userContentBlocks === true ? [{ type: 'text', text }] : text;
}

/** Whether the installed adapter keeps user text as blocks. Read for verification
 * only; no host code is copied. */
function installedUserContentBlocks() {
  try {
    const manifest = JSON.parse(
      readFileSync(join(DSH_ROOT, 'dsh-llm-pi-ai', 'package.json'), 'utf8'));
    const [core] = String(manifest.version ?? '').split('-');
    const [major, minor, patch] = core.split('.').map(Number);
    return Number.isSafeInteger(major) && (major > 0 || minor > 2 || (minor === 2 && patch >= 3));
  } catch (error) {
    // The fallback answer is the old string shape, which is legal for a host
    // that cannot be versioned; say why the manifest was unreadable instead of
    // answering it silently (no behavior change).
    process.stderr.write('stored-rebuild-send: the installed dsh-llm-pi-ai version '
      + `could not be read (${error instanceof Error ? error.message : String(error)}); `
      + 'answering the old string user-content shape\n');
    return false;
  }
}

/** `toPiContext` for text-only history: the leading system message is the system prompt. */
function piContextOf(messages, tools, note) {
  const text = [];
  let end = 0;
  for (const message of messages) {
    if (message.role !== 'system') break;
    text.push(flattenText(message));
    end += 1;
  }
  const systemPrompt = text.filter(Boolean).join('\n\n') || undefined;
  const toolNames = new Map();
  const out = [];
  for (const message of messages.slice(end)) {
    if (message.role === 'developer' || message.role === 'system') throw new Error(`the span holds a mid-history ${message.role} message; the dsh conversion of it is not copied`);
    if (message.role === 'assistant') {
      let assistant;
      if (message.source?.replayState === undefined) assistant = foreignAssistant(message);
      else {
        try { assistant = replayedAssistant(message, message.source, message.source.replayState); }
        catch (error) { note.degraded.push(error.message); assistant = foreignAssistant(message); }
      }
      for (const block of assistant.content) if (block.type === 'toolCall') toolNames.set(block.id, block.name);
      out.push(assistant);
      continue;
    }
    if (message.role === 'tool') {
      const content = flattenText(message);
      out.push({ role: 'toolResult', toolCallId: message.toolCallId,
        toolName: toolNames.get(message.toolCallId) ?? 'unknown',
        content: [{ type: 'text', text: content || '(no output)' }], isError: message.isError ?? false, timestamp: 0 });
      continue;
    }
    out.push({ role: 'user', content: userContentOf(message, note), timestamp: 0 });
  }
  const piTools = tools.filter((tool) => !tool.deferLoading)
    .map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
  return { ...(systemPrompt === undefined ? {} : { systemPrompt }), messages: out, ...(piTools.length > 0 ? { tools: piTools } : {}) };
}

/** The pi-ai builder, loaded from the installed tree beside the dsh packages. */
export async function wireBuilder() {
  const piAiRoot = join(resolve(DSH_ROOT, '..'), '@earendil-works', 'pi-ai', 'dist');
  if (!existsSync(join(piAiRoot, 'api', 'openai-completions.js'))) {
    refuse('pi-ai-root', `the installed pi-ai builder is absent at ${piAiRoot}`);
  }
  const catalog = await import(pathToFileURL(join(piAiRoot, 'providers', 'all.js')).href);
  const piAi = await import(pathToFileURL(join(piAiRoot, 'api', 'openai-completions.js')).href);
  const transcriptTools = await import(pathToFileURL(join(piAiRoot, 'utils', 'transcript.js')).href);
  const model = { ...catalog.getBuiltinModel(ROUTE.provider, ROUTE.model),
    baseUrl: ROUTE.baseURL, contextWindow: ROUTE.contextWindow };
  const transcriptOf = (hostMessages, toolsOfRequest, note) => transcriptTools.normalizeContext(piContextOf(hostMessages, toolsOfRequest, note));
  /** Build the body and stop at the payload hook; the fetch never runs. */
  const capture = async (hostMessages, toolsOfRequest, note) => {
    let payload = null;
    const eventTypes = [];
    const stream = piAi.streamSimple(model, transcriptOf(hostMessages, toolsOfRequest, note), {
      apiKey: DRY_KEY, reasoning: ROUTE.reasoningEffort, maxRetries: 0,
      fetch: async () => { throw new Error('the dry capture never opens a socket'); },
      onPayload: (params) => { payload = params; throw new Error('payload captured'); },
    });
    for await (const event of stream) eventTypes.push(event.type);
    if (payload === null || eventTypes.at(-1) !== 'error') {
      throw new Error(`the route builder did not stop at the captured payload (events ${eventTypes.join(',')})`);
    }
    return payload;
  };
  return { capture, model };
}

// ---------------------------------------------------------------- one moment
async function captureMoment(name, spec, args) {
  const home = mkdtempSync(join(tmpdir(), HOME_PREFIX));
  const realDsh = join(homedir(), '.dsh');
  if (home === realDsh || home.startsWith(realDsh)) throw new Error('the temporary DSH_HOME lands inside the real ~/.dsh');
  const row = { moment: name, ok: false, refusals: [] };
  const detachDisposers = [];
  let ctx = null;
  let handle = null;
  try {
    process.env.DSH_HOME = home;
    const { ctx: booted, sessionMod } = await bootStore();
    ctx = booted;

    // ---- the moment's inputs, pins first
    let headerRow;
    let rawEvents;
    let drawRows;
    let pins;
    if (spec.fixture !== undefined) {
      const lines = readFileSync(spec.fixture, 'utf8').split(/\r?\n/u).filter(Boolean);
      const draws = lines.filter((line) => JSON.parse(line).type === FIXTURE_DRAW_TYPE);
      const log = lines.filter((line) => JSON.parse(line).type !== FIXTURE_DRAW_TYPE);
      headerRow = JSON.parse(log[0]);
      rawEvents = log.slice(1);
      drawRows = draws.flatMap((line) => JSON.parse(line).rows);
      pins = { fixture: spec.fixture, events: rawEvents.length };
    } else if (spec.vanilla !== undefined) {
      // ISSUE-795: a vanilla moment (v1, v2, v3) — pinned by the frozen table first. It has no
      // recorded draw: the judge mode brings one.
      const vanilla = loadVanillaMoment(spec, args.momentsRoot);
      headerRow = vanilla.headerRow;
      rawEvents = vanilla.rawEvents;
      drawRows = [];
      pins = vanilla.pins;
      if ((args.judge ?? 'recorded') === 'recorded') {
        refuse('judge-recorded-unavailable', `a vanilla moment has no recorded draw; pass --judge stand-in or --judge live (${spec.vanilla.id})`);
      }
    } else {
      const evidence = join(args.momentsRoot, spec.run, 'evidence');
      const journalPath = join(evidence, 'racoons', 'cremator-events.jsonl');
      const sessionFiles = walkFiles(join(evidence, 'sessions'), 'session.v4.jsonl');
      if (!existsSync(journalPath) || sessionFiles.length !== 1) {
        refuse('moment-input', `journal or one session log is absent under ${evidence}`);
      }
      const journal = readJsonl(journalPath);
      const recorded = readJsonl(sessionFiles[0]);
      const cross = journal[spec.crossLine - 1];
      const plan = journal[spec.planLine - 1];
      if (!(cross?.kind === 'prune-threshold' && cross.crossed === true
        && plan?.kind === 'prune-plan' && plan.round === spec.round)) {
        refuse('moment-shape', `journal lines ${spec.crossLine} and ${spec.planLine} are not a crossing and a plan at round ${spec.round}`);
      }
      const planCut = recorded.reduce((cut, event) => (typeof event.seq === 'number'
        && typeof event.time === 'number' && event.time <= plan.atMs ? Math.max(cut, event.seq) : cut), -1);
      if (planCut !== spec.planCut) refuse('plan-cut-pin', `the pass cut the log at seq ${planCut}; pinned ${spec.planCut}`);
      const commitRow = recorded.find((event) => event.type === 'step/start' && event.seq > planCut);
      if (commitRow === undefined) refuse('committing-step', 'no step opens after the pass');
      if (commitRow.data.turn !== spec.turn || commitRow.data.step !== spec.step) {
        refuse('committing-step-pin', `the block would commit in step ${commitRow.data.turn}:${commitRow.data.step}; pinned ${spec.turn}:${spec.step}`);
      }
      const prefixEnd = commitRow.seq;
      headerRow = recorded[0];
      const logLines = readFileSync(sessionFiles[0], 'utf8').split(/\r?\n/u).filter(Boolean);
      rawEvents = logLines.slice(1).filter((line) => {
        const seq = JSON.parse(line).seq;
        return typeof seq === 'number' && seq <= prefixEnd;
      });
      const drawPath = join(args.drawRoot, `${spec.run}-r${spec.round}`, `${spec.run}-r${spec.round}`, 'draw-01.json');
      if (!existsSync(drawPath)) refuse('draw-absent', `no recorded judge answer for this moment at ${drawPath}`);
      const draw = JSON.parse(readFileSync(drawPath, 'utf8'));
      const answerOf = new Map((draw.rowResults ?? []).map((answer) => [answer.index, answer]));
      drawRows = (draw.rowMap ?? [])
        .filter((drawRow) => KIND_OF_DRAW[drawRow.kind] !== undefined
          && answerOf.get(drawRow.index)?.action === 'forgetall')
        .map((drawRow) => ({ unitId: drawRow.unitId, kind: drawRow.kind }));
      const roundVerdicts = journal.filter((line) => line.kind === 'prune-verdict' && line.round === spec.round);
      const twoKindIds = new Set(drawRows.map((drawRow) => drawRow.unitId));
      pins = {
        run: spec.run, round: spec.round, planCut,
        committingStep: { turn: spec.turn, step: spec.step, startSeq: prefixEnd },
        prefixEvents: rawEvents.length,
        journal: {
          pruneVerdictLinesOfTheRound: roundVerdicts.length,
          verdictsOnTheTwoKinds: roundVerdicts.filter((line) => twoKindIds.has(line.unitId)).length,
          note: 'the recorded run tabled tool results only; no journal line names either scope kind',
        },
        draw: { path: drawPath, rows: drawRows.length },
      };
    }
    const sessionId = headerRow.id;
    row.pins = pins;

    // ---- copy the log into the fresh home and load it through the store (ISSUE-702's order)
    copyLogInto(home, sessionId, headerRow, rawEvents);
    handle = await ctx.sessionPersistence.open(sessionId, 'write');
    const slice = await handle.read(0);
    const closers = sessionMod.interruptedTurnClosers(slice.events);
    const session = ctx.sessions.prepare(sessionId, {
      seed: [...slice.events], meta: structuredClone(handle.header),
      inheritedEventCount: handle.inheritedEventCount, eventState: slice.eventState,
    });
    const unstored = session.snapshotEvents(slice.events.length);
    if (unstored.length > 0) await handle.append(unstored);
    const detach = ctx.sessions.enter(session);
    ctx.sessions.announce(session);
    detachDisposers.push(detach);
    let commitStep = { turn: 0, step: 0 };
    for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
      const event = session.eventAt(seq);
      if (event?.type === 'step/start') { commitStep = { turn: event.data.turn, step: event.data.step }; break; }
    }
    row.load = { events: slice.events.length, surfaceNodes: session.surface.nodes.length,
      logLength: session.seq, headerVersion: handle.header.version,
      tailClosersAvailableButNotWritten: closers.map((event) => event.type),
      unstoredSuffixStored: unstored.map((event) => event.type) };

    // ---- the product, its own surface reading, and the hand-off
    const product = {
      core: await import('@cremator/core'),
      dsh: await import('../../src/index.js'),
      plugin: await import('../../src/plugin.js'),
      mountState: await import('../../src/mount-state.js'),
      storage: await import('../../src/storage.js'),
    };
    const sync = product.plugin.surfaceTranscript(
      { id: sessionId, seq: session.seq, eventAt: (seq) => session.eventAt(seq), surface: { nodes: session.surface.nodes } },
      { sessionId });
    // ---- the draw, by judge mode (ISSUE-795): the recorded rows, the stand-in, or — live —
    // the pass's own hand-off, which the plugin writes below. The wire test imports this
    // capture with no `judge`, so an absent value is the recorded draw.
    const judge = args.judge ?? 'recorded';
    let handoff = null;
    if (judge === 'recorded') {
      handoff = await handoffOf({ sessionId, sync, drawRows, product });
    } else if (judge === 'stand-in') {
      handoff = (await standInHandoffsOf(spec, args.momentsRoot, DSH_ROOT)).get(sessionId) ?? null;
      if (handoff === null) refuse('verdict-unmapped', 'the stand-in draw names another session than the log');
    }

    const journal = [];
    const handoffs = new Map(handoff === null ? [] : [[sessionId, handoff]]);
    const header = session.requestHeader?.();
    const config = { ...(header?.config ?? {}) };
    const tools = header?.tools ?? [];
    const crematorRoot = join(home, 'storages', 'cremator');
    const ctxLike = Object.create(ctx);
    const disposes = [];
    ctxLike.effect = (register) => {
      const result = register();
      if (typeof result === 'function') disposes.push(result);
      return result;
    };
    const { capture } = await wireBuilder();
    let liveJudge = null;
    if (judge === 'live') {
      // The host's model seam (`ctx.llm`) is the live judge seam: one send, the body built by
      // the same builder as A and B. The one base URL a send may go to is the test seam's, else
      // the recorded route's — the same rule the A and B sends follow.
      const allowedBaseUrl = args.baseURL ?? ROUTE.baseURL;
      liveJudge = createLiveJudgeSeam({ capture, route: { ...ROUTE, baseURL: allowedBaseUrl },
        grant: args.grant, killMs: args.killMs, credentialsFile: credentialsPath(),
        evidenceDir: args.evidence, moment: name, allowedBaseUrl,
        writeGrant: () => writeGrant(args.grant, null) });
      ctxLike.llm = liveJudge.llm;
    }
    await product.plugin.createRacoonsPlugin({
      storage: { root: crematorRoot },
      journal: (record) => { journal.push(record); },
      rebuildHostBase: DSH_ROOT,
      rebuildHandoffs: handoffs,
      judgeRoute: { provider: String(config.provider ?? ''), model: String(config.model ?? '') },
      config: { contextWindowTokens: 400_000, pruneThresholdTokens: 1,
        entryAskTrigger: { mode: 'off' }, episodeNoNewPathSteps: null,
        pruneAskScope: 'expanded' },
    }).apply(ctxLike, {});
    row.disposes = disposes;

    const { scopeTarget } = await loadDsh('dsh-scope/lib/index.js');
    const agent = { session, options: {} };
    const meter = () => ctx.tokenMeter.measure(session);
    const bar = () => barNumberOf(ctx.tokenMeter, session);
    const before = surfaceOf(session);
    const meterBefore = meter();
    const barBefore = bar();
    const entrySeq = session.seq;
    if (liveJudge !== null) {
      // The host's own step boundary (installed dsh-agent-loop, lib/index.js:685): the plugin's
      // listener runs it — the at-rest pass, the judge pass through the seam above, the
      // tool-result apply, and the hand-off on the two kinds. The product's code does the work;
      // the sim only dispatches, as it does for `agent/request` below.
      await ctx.waterfall(scopeTarget(agent, agent), 'agent/pre-step',
        { agent, messages: [], turn: commitStep.turn, step: commitStep.step,
          signal: new AbortController().signal },
        () => Promise.resolve({ kind: 'enter', messages: [] }));
      const { refusal } = liveJudge.record;
      if (refusal !== null) refuse(refusal.reason, refusal.detail);
      handoff = handoffs.get(sessionId) ?? null;
    }
    await ctx.waterfall(scopeTarget(agent, agent), 'agent/request',
      { agent, turn: commitStep.turn, step: commitStep.step, signal: new AbortController().signal },
      () => Promise.resolve(config));
    const after = surfaceOf(session);
    const meterAfter = meter();
    const barAfter = bar();
    await ctx.sessions?.flush?.(session);
    await handle.close();
    handle = null;

    // ---- the journal lines and the rebuild rows
    const kindsOf = (kind) => journal.filter((record) => record.kind === kind);
    const applied = kindsOf('rebuild-applied');
    const withheld = kindsOf('rebuild-withheld');
    const refused = kindsOf('rebuild-refused');
    const receiptEvent = (() => {
      for (let seq = entrySeq; seq < session.seq; seq += 1) {
        const event = session.eventAt(seq);
        if (event?.type !== 'user/message') continue;
        const data = event.data ?? {};
        const message = data.message !== undefined ? data.message : data;
        if (message?.source?.kind === 'cremator-receipt') return event;
      }
      return null;
    })();
    const receiptMessage = receiptEvent === null ? null
      : (receiptEvent.data.message !== undefined ? receiptEvent.data.message : receiptEvent.data);
    const receiptText = receiptMessage === null ? ''
      : (receiptMessage.content ?? []).map((block) => block.text ?? '').join('');
    const appliedIds = new Set();
    if (applied.length > 0) {
      for (const verdict of handoff?.verdicts ?? []) {
        if (!withheld.some((line) => line.unitId === verdict.unitId)) appliedIds.add(verdict.unitId);
      }
    }
    // No draw (a live judge that gave the block nothing) reads as no removed unit.
    const removedUnits = handoff?.removedUnits ?? new Map();
    const removedOfKind = (kind) => [...appliedIds]
      .map((unitId) => removedUnits.get(unitId))
      .filter((unit) => unit !== undefined && unit.kind === kind)
      .reduce((sum, unit) => sum + unit.bytes.length, 0);

    // ---- the boundary: the first message that changed. Under a live judge that can be a tool
    // result the pass replaced, earlier than the block's own boundary.
    const change = firstChanged(before.messages, after.messages);
    const boundaryNode = change >= 0 ? (before.nodes[change] ?? null) : null;

    // ---- bytes added: the receipt's text and every removed call's marker, read off B
    const markerOf = (unit) => {
      for (const message of after.messages) {
        if (message.role !== 'assistant') continue;
        for (const block of message.content ?? []) {
          if (block.type === 'tool-call' && block.id === unit.callId) return block.arguments;
        }
      }
      refuse('marker-absent', `no copied call ${String(unit.callId)} carries the marker of ${unit.unitId}`);
      return '';
    };
    const markerBytes = [...appliedIds]
      .map((unitId) => removedUnits.get(unitId))
      .filter((unit) => unit !== undefined && unit.kind === 'tool-call-arguments')
      .reduce((sum, unit) => sum + utf8(markerOf(unit)), 0);
    const receiptBytes = utf8(receiptText);
    const removedBytes = removedOfKind('tool-call-arguments') + removedOfKind('assistant-reasoning');

    // ISSUE-811: what the tool-result pass added, net. A result the pass replaced carries its
    // receipt and summary where the original content stood. The inequality only picks the
    // pass's candidates: the block's own copies can differ in host metadata (a new message
    // id), so the delta reads the TEXT bytes the wire carries, and a metadata-only change
    // contributes zero. The per-result delta (new content minus old) is what the A and B wire
    // bytes already carry, so `removed - added` closes against `A - B`. Paired by call id; a
    // result that left the surface counts as its old bytes, one that appeared as its new ones.
    const toolResultsOf = (messages) => new Map(messages
      .filter((message) => message.role === 'tool')
      .map((message) => [message.toolCallId, message]));
    const resultsBefore = toolResultsOf(before.messages);
    const resultsAfter = toolResultsOf(after.messages);
    let toolResultReceipts = 0;
    for (const [callId, old] of resultsBefore) {
      const replacement = resultsAfter.get(callId);
      if (replacement === undefined) toolResultReceipts -= utf8(flattenText(old));
      else if (JSON.stringify(replacement) !== JSON.stringify(old)) {
        toolResultReceipts += utf8(flattenText(replacement)) - utf8(flattenText(old));
      }
    }
    for (const [callId, replacement] of resultsAfter) {
      if (!resultsBefore.has(callId)) toolResultReceipts += utf8(flattenText(replacement));
    }

    // ---- the two request objects, built the way the probe built them
    const finalMessage = { role: 'user', content: [{ type: 'text', text: FINAL_TEXT }] };
    const noteA = { degraded: [], userContentBlocks: args.wireUserBlocks === true };
    const noteB = { degraded: [], userContentBlocks: args.wireUserBlocks === true };
    const wireA = await capture([...before.messages, finalMessage], tools, noteA);
    const wireB = await capture([...after.messages, finalMessage], tools, noteB);
    const bytesA = utf8(JSON.stringify(wireA));
    const bytesB = utf8(JSON.stringify(wireB));
    // The receipt message's own wire bytes (ISSUE-811): its full serialization in B, the
    // envelope the added.receipt text bytes ride in. It bounds the part of
    // `bytes.A - bytes.B` that no added/removed field can attribute.
    const receiptWireMessage = wireB.messages.find((message) =>
      typeof message.content === 'string' && receiptText !== '' && message.content === receiptText);
    const receiptWireBytes = receiptWireMessage === undefined ? null : utf8(JSON.stringify(receiptWireMessage));
    // ISSUE-764's seam: the pair and the same host inputs stay in memory for the
    // wire test's adapter drive (`storedRebuildWirePair`); the written reports,
    // built from `row.report`, never carry them.
    row.wire = { A: wireA, B: wireB,
      hostMessages: { before: before.messages, after: after.messages, final: finalMessage },
      tools };

    // ---- the wire prefix before the boundary
    const wireChange = wireA.messages.findIndex((message, index) => JSON.stringify(message) !== JSON.stringify(wireB.messages[index]));
    const wireOffset = wireA.messages.length - (before.messages.length + 1);
    const prefixA = JSON.stringify(wireA.messages.slice(0, wireChange < 0 ? wireA.messages.length : wireChange));
    const prefixB = JSON.stringify(wireB.messages.slice(0, wireChange < 0 ? wireB.messages.length : wireChange));
    const prefixBytesA = utf8(prefixA);
    const prefixBytesB = utf8(prefixB);
    // The honest check, independent of the cut above: the two full message serializations
    // are byte-compared for their common prefix, and that length is set against the
    // boundary's own byte offset in A (the summed byte lengths of the wire messages
    // before the boundary, plus A's array bracket and separators). The prefix is honest
    // exactly when the first differing byte falls inside the boundary message itself:
    // divergence earlier means the prefix hides a change, divergence later means the
    // boundary message did not change at all.
    const serializedA = Buffer.from(JSON.stringify(wireA.messages), 'utf8');
    const serializedB = Buffer.from(JSON.stringify(wireB.messages), 'utf8');
    let wireCommon = 0;
    const shorter = Math.min(serializedA.length, serializedB.length);
    while (wireCommon < shorter && serializedA[wireCommon] === serializedB[wireCommon]) wireCommon += 1;
    const boundaryIndex = change + wireOffset;
    let boundaryOffset = 1; // A's serialization opens with the array bracket
    for (let i = 0; i < boundaryIndex && i < wireA.messages.length; i += 1) {
      boundaryOffset += utf8(JSON.stringify(wireA.messages[i])) + 1; // the message and its separator
    }
    const boundaryMessageBytes = boundaryIndex >= 0 && boundaryIndex < wireA.messages.length
      ? utf8(JSON.stringify(wireA.messages[boundaryIndex])) : -1;
    const prefixIdentical = change >= 0 && boundaryMessageBytes >= 0
      && wireCommon >= boundaryOffset && wireCommon < boundaryOffset + boundaryMessageBytes;

    // ---- reload in a fresh child: ISSUE-702's own `--reload` mode
    const expectPath = join(home, 'reload-expect.json');
    writeFileSync(expectPath, JSON.stringify({ sessionId, nodes: after.nodes, digests: after.digests }));
    const child = spawnSync(process.execPath, [OFFLINE_SCRIPT, '--reload', expectPath, '--dsh-root', DSH_ROOT],
      { env: { ...process.env, DSH_HOME: home }, encoding: 'utf8', timeout: 240_000 });
    const line = String(child.stdout ?? '').split(/\r?\n/u).find((text) => text.startsWith('RELOAD_RESULT '));
    const reload = line === undefined
      ? { ok: false, stage: 'child process', error: redact(`exit ${String(child.status)}: ${String(child.stderr ?? '')}`).slice(-600) }
      : JSON.parse(line.slice('RELOAD_RESULT '.length));

    // ---- the host's own trigger on the real moment (ISSUE-763): the same
    // `compactIfNeeded(agent, "pressure")` the pressure gate runs offline, with one
    // threshold between the two readings, on copies of the logs so the reload and
    // prefix facts above stay untouched. Before the block a compaction starts; after
    // it the call returns null and writes nothing. The third call is the perturb:
    // the after call with the block not applied — the before log again — and it must
    // start a compaction.
    const afterLogPath = join(home, 'sessions', bucketOf(join(home, 'work')), sessionId, 'session.v4.jsonl');
    const afterLines = readFileSync(afterLogPath, 'utf8').split(/\r?\n/u).filter(Boolean);
    const afterHeader = JSON.parse(afterLines[0]);
    const triggerThreshold = Math.floor((meterBefore.totalTokens + meterAfter.totalTokens) / 2);
    const triggerBefore = await triggerOutcome({ headerRow, events: rawEvents, threshold: triggerThreshold });
    const triggerAfter = await triggerOutcome({ headerRow: afterHeader, events: afterLines.slice(1), threshold: triggerThreshold });
    const triggerPerturb = await triggerOutcome({ headerRow, events: rawEvents, threshold: triggerThreshold });

    // ---- the host's estimate of each request, to size the token grant
    const { estimateToolsTokens } = await loadDsh('dsh-token-meter/lib/types/estimate.js');
    const toolsTokens = estimateToolsTokens(header);
    const estimated = (reading) => Math.max(reading.surfaceTokens, reading.totalTokens) + toolsTokens;

    row.report = {
      moment: name,
      tool: 'dev/sim/stored-rebuild-send.mjs',
      mode: args.live ? 'live' : 'dry',
      route: { provider: ROUTE.provider, model: ROUTE.model, baseURL: ROUTE.baseURL,
        reasoningEffort: ROUTE.reasoningEffort, contextWindow: ROUTE.contextWindow,
        headerConfig: config, headerTools: tools.length },
      finalText: FINAL_TEXT,
      bytes: { A: bytesA, B: bytesB, wireMessages: { A: wireA.messages.length, B: wireB.messages.length } },
      boundary: { surfaceIndex: change, seq: boundaryNode,
        wireFirstChangedIndex: wireChange, wireChangeIsTheBoundary: wireChange === change + wireOffset,
        node0Changed: change === 0 },
      prefix: { bytes: prefixBytesA, bytesA: prefixBytesA, bytesB: prefixBytesB,
        sha256A: sha256(prefixA), sha256B: sha256(prefixB), identical: prefixIdentical,
        commonBytes: wireCommon, boundaryBytes: boundaryOffset, boundaryMessageBytes },
      removed: { arguments: removedOfKind('tool-call-arguments'),
        reasoning: removedOfKind('assistant-reasoning'), total: removedBytes },
      added: { receipt: receiptBytes, markers: markerBytes,
        toolResultReceipts,
        total: receiptBytes + markerBytes + toolResultReceipts,
        receiptWireBytes,
        how: 'toolResultReceipts is the tool-result pass\'s NET bytes on replaced results '
          + '(replacing receipt and summary minus the content it replaced), the delta the '
          + 'A and B wire bytes carry, so removed - added.total closes against bytes.A - bytes.B' },
      receiptShareOfRemoved: removedBytes === 0 ? null : receiptBytes / removedBytes,
      meter: {
        before: { surfaceTokens: meterBefore.surfaceTokens, totalTokens: meterBefore.totalTokens },
        after: { surfaceTokens: meterAfter.surfaceTokens, totalTokens: meterAfter.totalTokens },
      },
      triggerThreshold,
      triggerHow: 'floor((meter.before.totalTokens + meter.after.totalTokens) / 2), handed to the trigger as the stub model-info contextWindow',
      triggerBefore: triggerBefore.result,
      triggerAfter: triggerAfter.result,
      triggerPerturb: triggerPerturb.result,
      barBefore,
      barAfter,
      triggerDetail: { before: triggerBefore, after: triggerAfter, perturb: triggerPerturb },
      estimatedPromptTokens: { A: estimated(meterBefore), B: estimated(meterAfter),
        how: 'max(measure().surfaceTokens, measure().totalTokens) + estimateToolsTokens(header), the probe\'s grant measure without max_tokens' },
      reload: { ok: reload.ok === true, stage: reload.stage ?? null, error: reload.error ?? null },
      provider: {
        mode: DRY_TEXT,
        sends: {
          A: { cachedTokens: DRY_TEXT, uncachedTokens: DRY_TEXT },
          B: { cachedTokens: DRY_TEXT, uncachedTokens: DRY_TEXT },
        },
        reply: { finish: DRY_TEXT, completionTokens: DRY_TEXT },
      },
      replayDegrades: { A: noteA.degraded.length, B: noteB.degraded.length, sample: noteB.degraded[0] ?? null },
      verdicts: { handed: handoff?.verdicts.length ?? 0, applied: appliedIds.size,
        withheld: withheld.map((entry) => ({ kind: entry.unitKind, reason: entry.reason })) },
      journal: { applied: applied.length, withheld: withheld.length, refused: refused.map((entry) => entry.reason) },
      // ISSUE-795 / ISSUE-797: the draw's own section — rows asked, verdicts by kind, usage,
      // the raw reply, and the drop split by part (at-rest, tool results, the two kinds).
      judge: judgeReportOf({ mode: judge, journal, handoff, seam: liveJudge, bytesA, twoKindBytes: removedBytes }),
      temporaryHomeRemoved: null,
    };

    // ---- the two sends, live only: A then B, never a third. A moment where nothing changed
    // (a live judge that gave no draw) is not sent: B would be A.
    let sendsOk = change >= 0;
    if (args.live && change < 0) {
      row.report.provider = { mode: 'live', sends: { A: null, B: null }, reply: null,
        note: 'not sent: nothing changed, so B is A' };
    }
    if (args.live && change >= 0) {
      const provider = { mode: 'live', sends: { A: null, B: null }, reply: null };
      row.report.provider = provider;
      try {
        for (const side of ['A', 'B']) {
          const estimate = row.report.estimatedPromptTokens[side];
          if (estimate > args.grant.remaining) {
            refuse('grant-exhausted', `${side} estimates ${estimate} prompt tokens; the grant has ${args.grant.remaining} of ${args.grant.granted} left`);
          }
          const record = await sendOnce({
            side, body: side === 'A' ? wireA : wireB,
            baseURL: args.baseURL ?? ROUTE.baseURL, key: args.key,
            timeoutMs: CALL_TIMEOUT_MS,
          });
          provider.sends[side] = record;
          if (record.error === null) {
            args.grant.used += (record.usage.prompt ?? 0) + (record.completionTokens ?? 0);
            args.grant.remaining = args.grant.granted - args.grant.used;
            writeGrant(args.grant, null);
          }
          if (record.error !== null) break;
        }
        provider.reply = provider.sends.B !== null
          ? { finish: provider.sends.B.finish, completionTokens: provider.sends.B.completionTokens }
          : { finish: provider.sends.A?.finish ?? null, completionTokens: provider.sends.A?.completionTokens ?? null };
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        row.refusals.push({ reason: error.reason, detail: error.detail });
        return row;
      }
      sendsOk = ['A', 'B'].every((side) => {
        const record = provider.sends[side];
        return record !== null && record !== undefined && record.error === null
          && Number.isInteger(record.httpStatus) && record.httpStatus >= 200 && record.httpStatus < 300;
      });
    }

    // A verdict the live judge kept (`keep-whole` or `partial-answer`, ISSUE-810) is an
    // answer, not a failure; any other withheld line is.
    const keptByJudge = (entry) => judge === 'live'
      && (entry.reason === 'keep-whole' || entry.reason === 'partial-answer');
    row.ok = applied.length === 1 && withheld.filter((entry) => !keptByJudge(entry)).length === 0
      && reload.ok === true && prefixIdentical && change >= 0 && sendsOk;
    if (refused.length > 0) refuse('rebuild-refused', `the product refused the block: ${refused.map((entry) => entry.reason).join(', ')}`);
    if (applied.length !== 1) {
      const noDraw = judge === 'live' ? noDrawRefusalOf(row.report.judge, handoff) : null;
      if (noDraw !== null) refuse(noDraw.reason, noDraw.detail);
      refuse('rebuild-not-applied', `the listener wrote ${applied.length} rebuild-applied line(s), ${withheld.length} withheld`);
    }
    return row;
  } catch (error) {
    const cause = namedOf(error);
    if (cause instanceof Refusal) { row.refusals.push({ reason: cause.reason, detail: cause.detail }); return row; }
    row.error = errorText(cause); return row;
  } finally {
    try { await handle?.close(); } catch { /* the home goes below */ }
    for (const detach of detachDisposers) {
      try { detach(); } catch { /* best effort */ }
    }
    for (const dispose of [...(row.disposes ?? [])].reverse()) {
      try { await dispose(); } catch { /* best effort */ }
    }
    try { await ctx?.stop?.(); } catch { /* same */ }
    try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* the flag says so */ }
    if (row.report !== undefined) row.report.temporaryHomeRemoved = !existsSync(home);
  }
}

/**
 * ISSUE-764's one exported helper: one moment's wire pair, built by this script's
 * own capture (dry, offline, a fresh temporary DSH_HOME), for
 * `dev/sim/stored-rebuild-wire.test.mjs` to hash-compare with the installed
 * adapter's `apply`. `args.fixture` names the committed fixture; otherwise `name`
 * is one of the recorded moments (n1, n2, n3) and `args.momentsRoot` and
 * `args.drawRoot` point at the recorded roots.
 */
export async function storedRebuildWirePair(name, args) {
  DSH_ROOT = dshRootOf(args.dshRoot ?? null);
  // The caller hash-compares this pair with the installed adapter's own request,
  // so the pair follows the installed adapter's user-content shape (ISSUE-999).
  args = { ...args, wireUserBlocks: installedUserContentBlocks() };
  const spec = args.fixture !== undefined && args.fixture !== null
    ? { fixture: args.fixture } : MOMENTS[name];
  if (spec === undefined) {
    refuse('argument', `name must be one of ${Object.keys(MOMENTS).join(', ')}, or pass --fixture`);
  }
  const row = await captureMoment(name, spec, args);
  return { moment: name, ok: row.ok, refusals: row.refusals,
    error: row.error ?? null, report: row.report, wire: row.wire };
}

/**
 * The spec of a moment name (ISSUE-795): the fixture, a recorded moment (n1..n3) or a vanilla
 * one (v1..v3, the frozen table). The stand-in is the vanilla moments' draw alone.
 */
function specOf(name, args) {
  const judge = args.judge ?? 'recorded';
  if (args.fixture !== null && args.fixture !== undefined) return { fixture: args.fixture };
  const spec = MOMENTS[name] ?? vanillaSpecOf(name);
  if (spec === undefined) {
    refuse('argument', `--moment must be one of ${[...Object.keys(MOMENTS), ...VANILLA_NAMES].join(', ')}, all`);
  }
  if (judge === 'stand-in' && spec.vanilla === undefined) {
    refuse('argument', `--judge stand-in is the vanilla moments' draw; ${name} is not one of ${VANILLA_NAMES.join(', ')}`);
  }
  return spec;
}

/** The moments a run covers: the fixture; else `all` — the set the judge mode serves, the
 *  recorded moments under `recorded` and the vanilla ones otherwise — or the one named. */
function namesOf(args) {
  if (args.fixture !== null && args.fixture !== undefined) return ['fixture'];
  if (args.moment === 'all') {
    return (args.judge ?? 'recorded') === 'recorded' ? Object.keys(MOMENTS) : [...VANILLA_NAMES];
  }
  return [String(args.moment)];
}

// ---------------------------------------------------------------- main, dry and live
/**
 * The live path. Order inside the code: the kill timer is armed first, the token
 * grant is written into the evidence folder second, the key is read third. The
 * per-moment capture is the dry one; the provider fields are filled from the
 * two replies.
 */
async function mainLive(args) {
  // 1. the kill timer, before any input is read
  if (args.killMs === null) {
    refuse('kill-ms-missing', '--kill-ms <n> is required for live; it is armed before any input');
  }
  if (!Number.isSafeInteger(args.killMs) || args.killMs <= 0) {
    refuse('kill-ms-invalid', `--kill-ms must be a positive integer of ms; got ${String(args.killMs)}`);
  }
  const killRefusal = timerDelayRefusal(args.killMs, '--kill-ms');
  if (killRefusal !== null) refuse('kill-ms-invalid', killRefusal);
  const timer = armKillTimer(args.killMs);
  try {
    // 2. the token grant, written before the first send
    if (args.tokenGrant === null) {
      refuse('token-grant-missing', '--token-grant <n> is required for live; its value lands in the evidence before the first send');
    }
    if (!Number.isSafeInteger(args.tokenGrant) || args.tokenGrant <= 0) {
      refuse('token-grant-invalid', `--token-grant must be a positive integer of tokens; got ${String(args.tokenGrant)}`);
    }
    mkdirSync(args.evidence, { recursive: true });
    const state = { granted: args.tokenGrant, used: 0, remaining: args.tokenGrant,
      path: join(args.evidence, 'grant.json'), keyState: undefined };
    writeGrant(state, null);

    // The test seam never carries the home key: `--base-url` with the default
    // credentials path (no `DSH_CREDENTIALS_FILE`) is refused before the key file
    // is opened.
    const credentialsOverride = process.env[CREDENTIALS_ENV];
    if (args.baseURL !== null && (credentialsOverride === undefined || credentialsOverride === '')) {
      refuse('base-url-with-real-key', '--base-url is a test seam; point DSH_CREDENTIALS_FILE at a temporary credentials file');
    }

    // 3. the key, in-process, never printed
    const { key } = readKey();
    writeGrant(state, key === null ? 'missing' : 'found');
    if (key === null) refuse('key-missing', 'no DEEPSEEK_API_KEY in the credentials file');
    REDACT_KEY = key;

    args.key = key;
    args.grant = state;
    DSH_ROOT = dshRootOf(args.dshRoot);

    const names = namesOf(args);
    const rows = [];
    let allOk = true;
    for (const name of names) {
      const spec = args.fixture !== null && args.fixture !== undefined ? { fixture: args.fixture } : specOf(name, args);
      const row = await captureMoment(name, spec, args);
      const prefix = name === 'fixture' ? 'fixture' : name;
      const written = { ...(row.report ?? { moment: name, mode: 'live' }), ok: row.ok,
        refusals: row.refusals, error: row.error ?? null, pins: row.pins,
        killMs: args.killMs, tokenGrant: args.tokenGrant, grant: args.grant.used };
      writeFileSync(join(args.evidence, `${prefix}-send.json`), `${JSON.stringify(written, null, 2)}\n`);
      rows.push(written);
      allOk = allOk && row.ok;
      const provider = row.report?.provider;
      process.stdout.write(`[${name}] ${row.ok ? 'ok' : 'not-ok'} A ${row.report?.bytes.A ?? '-'}`
        + ` B ${row.report?.bytes.B ?? '-'} judge ${row.report?.judge?.state ?? '-'}`
        + ` sends ${provider?.sends.A?.httpStatus ?? '-'}`
        + `/${provider?.sends.B?.httpStatus ?? '-'} grant used ${args.grant.used} of ${args.grant.granted}`
        + `${row.ok ? '' : ` ${JSON.stringify(row.refusals ?? row.error)}`}\n`);
      if (row.refusals.some((entry) => entry.reason === 'grant-exhausted')) break;
    }
    const table = markdownTable(rows);
    writeFileSync(join(args.evidence, 'stored-rebuild-send.md'), table);
    process.stdout.write(table);
    process.stdout.write(`evidence ${args.evidence}\n`);
    return allOk ? 0 : 1;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- main
async function main(args) {
  // ISSUE-795: the judge mode is checked before any input is read (`--judge live` only with
  // `--live`; the stand-in only on a vanilla moment).
  const judge = judgeModeOf(args);
  if (args.live) return mainLive(args);
  DSH_ROOT = dshRootOf(args.dshRoot);
  const names = namesOf(args);
  mkdirSync(args.out, { recursive: true });
  const report = { script: 'stored-rebuild-send', mode: 'dry', offline: true, judge,
    startedAt: new Date().toISOString(), dshPackages: DSH_ROOT, rows: [] };
  let allOk = true;
  for (const name of names) {
    const spec = args.fixture !== null && args.fixture !== undefined ? { fixture: args.fixture } : specOf(name, args);
    const row = await captureMoment(name, spec, args);
    report.rows.push(row);
    const prefix = name === 'fixture' ? 'fixture' : name;
    const rowFile = join(args.out, `${prefix}-send.json`);
    const written = { ...(row.report ?? { moment: name, mode: 'dry' }), ok: row.ok,
      refusals: row.refusals, error: row.error ?? null, pins: row.pins,
      killMs: args.killMs, tokenGrant: args.tokenGrant };
    writeFileSync(rowFile, `${JSON.stringify(written, null, 2)}\n`);
    allOk = allOk && row.ok;
    const r = row.report;
    process.stdout.write(`[${name}] ${row.ok ? 'ok' : 'not-ok'} A ${r?.bytes.A ?? '-'} B ${r?.bytes.B ?? '-'}`
      + ` judge ${r?.judge?.state ?? '-'}`
      + ` prefix ${r?.prefix.bytes ?? '-'} boundary ${r?.boundary.surfaceIndex ?? '-'} seq ${r?.boundary.seq ?? '-'}`
      + `${row.ok ? '' : ` ${JSON.stringify(row.refusals ?? row.error)}`}\n`);
  }
  const reportPath = join(args.out, 'stored-rebuild-send.json');
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const table = markdownTable(report.rows.map((row) => ({ ...(row.report ?? { moment: row.moment, mode: 'dry' }),
    ok: row.ok, refusals: row.refusals, error: row.error ?? null, pins: row.pins })));
  writeFileSync(join(args.out, 'stored-rebuild-send.md'), table);
  process.stdout.write(`report ${reportPath}\n`);
  process.stdout.write(table);
  return allOk ? 0 : 1;
}

// main() runs only when this file is the entry script; as an import, the module
// stays quiet and offers `storedRebuildWirePair` (ISSUE-764's wire test) and the
// chain driver's exports (ISSUE-805 S1a), with `initChainSim` called first.
if (process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
    process.exitCode = await main(args);
  } catch (error) {
    process.stderr.write(`stored-rebuild-send refused: ${errorText(namedOf(error))}\n`);
    process.exitCode = 2;
  }
}
