// stored-rebuild-judge.mjs — ISSUE-795 (the live judge mode) and ISSUE-797 (the judge columns).
// Plan: docs/plans/2026-11-29-dsh-stored-rebuild/vanilla-moments.md §4, tickets T3 and T5.
// The sim hands the plugin a draw through `options.rebuildHandoffs`. This module is the three
// ways the draw can come, and what the report says about it:
//   recorded  the recorded run's draw rows, as today (the sim's own `handoffOf`). The default.
//   stand-in  `standInDrawOf` (vanilla-moments.mjs, ISSUE-794) on a pinned vanilla moment.
//   live      the product's own pass, run in-process. The sim dispatches `agent/pre-step` the way
//             the host does (installed dsh-agent-loop, lib/index.js:685) and the plugin's own
//             listener runs the step boundary: the at-rest pass, the judge pass (table, ask text,
//             reader, merge), the tool-result apply, and the hand-off it writes itself
//             (src/plugin.ts:5273-5334). The model seam the pass calls — `ctx.llm`, read at
//             src/plugin.ts:7081 and streamed at src/llm-ask.ts:311 — is this module's: ONE send
//             through `askJudgeLive` (live-judge-seam.mjs, ISSUE-796), no re-ask. Nothing of the
//             product is copied here: the product's code does the work, run by its own listener.
// The step boundary is the host's, so the at-rest pass runs before the judge pass, as in a real
// run. On a vanilla surface that pass removes by byte proof what no judge is asked about; the
// report carries it as its own part (`judge.atRest`), beside the two the judge decided.
// Offline unless `--judge live`: no key, no socket; dsh runs only on a fresh temporary DSH_HOME.
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { askJudgeLive } from './live-judge-seam.mjs';
import { MOMENTS_ROOT, pinMoment, standInDrawOf, VANILLA_MOMENTS } from './vanilla-moments.mjs';

/** The three values of `--judge`; `recorded` is the default and yesterday's behaviour. */
export const JUDGE_MODES = Object.freeze(['recorded', 'stand-in', 'live']);
/**
 * What the `judge` column says: the three modes, then `unreadable` (the product's reader
 * rejected the reply) and `failed` (the ask itself failed: no reply, an error status, a refusal).
 */
export const JUDGE_STATES = Object.freeze(['recorded', 'stand-in', 'live', 'unreadable', 'failed']);
/** The vanilla moments' names, in the frozen table's order (v1, v2, v3). */
export const VANILLA_NAMES = Object.freeze(Object.keys(VANILLA_MOMENTS));

/** A named refusal of this module; the sim re-raises it in its own words. */
export class JudgeRefusal extends Error {
  constructor(reason, detail) {
    super(`${reason}: ${detail}`); this.reason = reason; this.detail = detail;
  }
}
const refuse = (reason, detail) => { throw new JudgeRefusal(reason, detail); };

/**
 * The `--judge` value of a run, refused by name when the arguments cannot run it: `live` needs
 * the kill timer and the token grant, which exist only under `--live`; `stand-in` is the vanilla
 * moments' draw (v1, v2, v3) and asks nothing.
 */
export function judgeModeOf(args) {
  const mode = args.judge ?? 'recorded';
  if (!JUDGE_MODES.includes(mode)) {
    refuse('argument', `--judge must be one of ${JUDGE_MODES.join(', ')}; got ${String(mode)}`);
  }
  if (mode === 'live' && !args.live) {
    refuse('argument', '--judge live runs only with --live: the ask needs the kill timer and the token grant');
  }
  if (mode === 'stand-in' && (args.fixture !== null && args.fixture !== undefined)) {
    refuse('argument', '--judge stand-in is the vanilla moments\' draw (v1, v2, v3); the fixture has its recorded draw');
  }
  return mode;
}

/** The sim's spec of a vanilla moment, or undefined when the name is not in the frozen table. */
export function vanillaSpecOf(name) {
  const row = VANILLA_MOMENTS[name];
  return row === undefined ? undefined : { vanilla: row };
}

/**
 * Pin a vanilla moment and read its log: the pins as read (`pinMoment` refuses by name before
 * any work), the header row and the raw event lines through the cut. Event seq k sits on line
 * k+1, so the prefix is lines 1..cutSeq+1 (vanilla-moments.mjs:100-102).
 */
export function loadVanillaMoment(spec, momentsRoot = MOMENTS_ROOT) {
  const pins = pinMoment(spec.vanilla, join(momentsRoot, spec.vanilla.run));
  const lines = readFileSync(pins.log, 'utf8').split(/\r?\n/u).filter((line) => line !== '');
  return { pins, headerRow: JSON.parse(lines[0]), rawEvents: lines.slice(1, spec.vanilla.cutSeq + 2) };
}

/** The stand-in draw as the map the sim hands the plugin, keyed by the run's session id. */
export async function standInHandoffsOf(spec, momentsRoot, dshRoot) {
  const draw = await standInDrawOf(spec.vanilla, join(momentsRoot, spec.vanilla.run), { dshRoot });
  return draw.rebuildHandoffs;
}

/** The host's usage row as the product reads it (src/usage.ts): uncached input beside the caches. */
const usageChunkOf = (usage) => ({ inputTokens: usage.uncached, outputTokens: usage.completion,
  cacheReadTokens: usage.cached ?? 0, cacheWriteTokens: 0 });
/** The provider's finish reason in the host's own names; `length` is the host's `max-tokens`. */
const finishOf = (reason) => (reason === 'length' ? 'max-tokens' : reason);
const textOf = (error) => (error instanceof Error ? error.message : String(error));

/**
 * The model seam the product's pass calls. `stream(request)` is the one method `askWire` uses
 * (src/llm-ask.ts:311): it builds the request body with the sim's own builder (`capture`, the
 * one that builds A and B), sends it once through `askJudgeLive`, and answers the product with
 * the host's chunk shapes — the reply's text, the usage, the finish. The product's reader reads
 * the reply as it came (the seam's `replyText`, in the return only); the evidence file and the
 * report's excerpts hold the redacted text; the grant is debited by the seam's `billedTokens`.
 * A second call is the product's own re-ask; it is refused before any socket, so the mock (and
 * the provider) see one request. The product reads that as a refused stream and fails open.
 * `record` is what the report reads: sends, the body's size, the seam's reply, a refusal.
 */
export function createLiveJudgeSeam({ capture, route, grant, killMs, credentialsFile, evidenceDir,
  moment, allowedBaseUrl, writeGrant }) {
  const record = { sends: 0, reaskRefused: 0, body: null, reply: null, refusal: null, failure: null };
  const llm = {
    stream(request) {
      return (async function* askOnce() {
        if (record.sends > 0) {
          record.reaskRefused += 1;
          throw new Error('the sim sends one judge ask; the re-ask is refused');
        }
        record.sends += 1;
        let body;
        try {
          // The fork carries no `tools` field when the host's header names none.
          body = await capture(request.messages, request.tools ?? [], { degraded: [] });
        } catch (error) {
          record.failure = `the ask body could not be built: ${textOf(error)}`;
          throw error;
        }
        record.body = { bytes: Buffer.byteLength(JSON.stringify(body), 'utf8'),
          messages: body.messages?.length ?? null, tools: body.tools?.length ?? null };
        let reply;
        try {
          reply = await askJudgeLive({ askPrompt: body, route, grant, killMs, credentialsFile,
            evidenceDir, moment, allowedBaseUrl });
        } catch (error) {
          record.refusal = { reason: error?.reason ?? 'send-error', detail: error?.detail ?? textOf(error) };
          throw new Error(`${record.refusal.reason}: ${record.refusal.detail}`);
        }
        record.reply = reply;
        grant.used += reply.billedTokens;
        grant.remaining = grant.granted - grant.used;
        writeGrant();
        if (!reply.ok) {
          record.failure = reply.error;
          throw new Error(`the judge send answered ${reply.error}`);
        }
        // The original, not the redacted file text: the reader must see the reply as it came.
        yield { type: 'text-delta', index: 0, text: reply.replyText };
        if (reply.usage !== null) yield { type: 'usage', usage: usageChunkOf(reply.usage) };
        if (reply.finishReason !== null) yield { type: 'finish', reason: finishOf(reply.finishReason) };
      })();
    },
  };
  return { llm, record };
}

// ---------------------------------------------------------------- the report
/** One point is one percent of the bytes of send A (plan §Words): bytes of A, in points. */
const points = (bytes, bytesA) => (bytes === null || bytes === undefined || !bytesA ? null
  : Number(((bytes / bytesA) * 100).toFixed(2)));
const countBy = (records, keyOf) => {
  const out = new Map();
  for (const record of records) { const key = keyOf(record); out.set(key, (out.get(key) ?? 0) + 1); }
  return out;
};

/**
 * The `judge` section of a moment's report, read off what the product itself wrote: its journal
 * lines (the sim's `journal` sink), the hand-off the block read, and the seam's record. For
 * `recorded` and `stand-in` the counts are the handed verdicts and nothing was asked.
 */
export function judgeReportOf({ mode, journal, handoff, seam, bytesA, twoKindBytes }) {
  const lines = (kind) => journal.filter((record) => record.kind === kind);
  const section = { mode, state: mode, round: null, sends: 0, rawReply: null, redacted: null,
    ask: null, usage: null,
    rows: null, verdicts: null, refused: null, deferred: null, reaskRefused: 0,
    atRest: null, toolResults: null,
    twoKinds: { removedBytes: twoKindBytes, pointsOfA: points(twoKindBytes, bytesA) }, error: null };
  if (mode !== 'live') {
    // A recorded draw is the forgetall rows alone; what the judge kept is not in it.
    const unknown = mode === 'recorded' ? null : 0;
    const handed = countBy(handoff?.verdicts ?? [], (verdict) => verdict.kind);
    section.verdicts = { toolResults: null,
      reasoning: { forgetall: handed.get('assistant-reasoning') ?? 0, keeplines: unknown, keep: unknown },
      arguments: { forgetall: handed.get('tool-call-arguments') ?? 0, keeplines: unknown, keep: unknown } };
    return section;
  }
  const plan = lines('prune-plan')[0] ?? null;
  const recorded = lines('prune-recorded')[0] ?? null;
  const skips = lines('prune-skip');
  const off = lines('prune-off')[0] ?? lines('prune-unseeded')[0] ?? null;
  const reply = seam.record.reply;
  section.round = plan?.round ?? null;
  section.sends = seam.record.sends;
  section.reaskRefused = seam.record.reaskRefused;
  section.rawReply = reply?.file ? basename(reply.file) : null;
  section.redacted = reply?.redacted ?? null;
  section.ask = seam.record.body === null ? null : { ...seam.record.body, estimate: reply?.estimate ?? null };
  section.usage = reply?.usage === null || reply?.usage === undefined ? null
    : { prompt: reply.usage.prompt, cached: reply.usage.cached, uncached: reply.usage.uncached,
      completion: reply.usage.completion, billed: reply.billedTokens, http: reply.status };
  // What happened, by the product's own lines: a refused ask names itself (`prune-skip`,
  // `prune-off`); a reply the reader rejected is `no-verdict`; otherwise the judge answered.
  const answered = reply?.ok === true && lines('prune-ask').some((ask) => ask.status === 'answered');
  const unreadable = skips.find((skip) => skip.reason === 'no-verdict') ?? null;
  if (!answered) {
    section.state = 'failed';
    section.error = seam.record.refusal ? `${seam.record.refusal.reason}: ${seam.record.refusal.detail}`
      : seam.record.failure ?? skips[0]?.reason ?? off?.reason ?? 'the pass asked nothing';
  } else if (unreadable !== null) {
    section.state = 'unreadable';
    section.error = `${unreadable.code}: ${unreadable.message}`;
  }
  section.refused = recorded?.passAttempts?.finalRefusals ?? null;
  section.deferred = recorded?.passAttempts?.deferred ?? null;
  // Rows asked by kind: the plan's own counts split tool results from the two kinds; the two
  // kinds' own split is read off their verdict lines, so it is exact only when every row was
  // decided (a refused or deferred row names no kind in the journal).
  const withheld = lines('prune-withheld');
  const byKind = new Map(['assistant-reasoning', 'tool-call-arguments']
    .map((kind) => [kind, countBy(withheld.filter((line) => line.unitKind === kind), (line) => line.action)]));
  const decided = (section.refused ?? 0) + (section.deferred ?? 0) === 0;
  const askedOf = (kind) => (plan === null ? null
    : decided ? [...byKind.get(kind).values()].reduce((sum, count) => sum + count, 0) : null);
  section.rows = plan === null ? null : { toolResults: plan.askRows - plan.askOnly,
    reasoning: askedOf('assistant-reasoning'), arguments: askedOf('tool-call-arguments'),
    twoKinds: plan.askOnly, all: plan.askRows };
  // Verdicts by kind and action. The two kinds are one `prune-withheld` line each. A tool result
  // has a line only when it is removed (`prune-verdict`, origin l2); a kept one is the rest of
  // the answered rows, the answered count being the table loop's own.
  const judged = lines('prune-verdict').filter((line) => line.origin === 'l2');
  const removed = countBy(judged, (line) => line.action);
  const answeredAll = lines('prune-table').reduce((sum, line) => sum + (line.answered ?? 0), 0);
  const verdictsOf = (kind) => {
    const actions = byKind.get(kind);
    return { forgetall: actions.get('forgetall') ?? 0, keeplines: actions.get('keeplines') ?? 0,
      keep: actions.get('keepall') ?? 0 };
  };
  section.verdicts = { toolResults: { forgetall: removed.get('forgetall') ?? 0,
    keeplines: removed.get('keeplines') ?? 0, keep: Math.max(0, answeredAll - withheld.length
      - (removed.get('forgetall') ?? 0) - (removed.get('keeplines') ?? 0)) },
  reasoning: verdictsOf('assistant-reasoning'), arguments: verdictsOf('tool-call-arguments') };
  // The two apply legs of the same step boundary, each the product's own number.
  const apply = lines('prune-apply')[0] ?? null;
  const skipped = lines('prune-apply-skipped')[0] ?? null;
  const toolBytes = apply?.status === 'applied' ? apply.removedBytes ?? null : 0;
  section.toolResults = { replaced: { rows: apply?.status === 'applied' ? apply.removals : 0, bytes: toolBytes },
    apply: apply?.status ?? (skipped ? `skipped:${skipped.reason}` : 'not-run'),
    pointsOfA: points(toolBytes, bytesA) };
  const atRest = lines('at-rest')[0] ?? null;
  const application = journal.find((record) => record.kind === 'telemetry'
    && record.event?.kind === 'application' && record.event.intentId === atRest?.intentId);
  const restBytes = application?.event.removedBytes ?? 0;
  section.atRest = { status: atRest?.status ?? 'not-run',
    rows: application === undefined ? 0 : application.event.recallIds?.length ?? null,
    closedEpisodes: application === undefined ? 0 : application.event.sealedEpisodeIds?.length ?? null,
    bytes: restBytes, pointsOfA: points(restBytes, bytesA) };
  return section;
}

/** Why the live judge gave the block nothing, or null when the block had a draw. */
export function noDrawRefusalOf(section, handoff) {
  if (section.state === 'unreadable') {
    return { reason: 'judge-unreadable',
      detail: `${section.error}; the reply is kept verbatim in ${section.rawReply}` };
  }
  if (section.state === 'failed') return { reason: 'judge-failed', detail: section.error };
  if ((handoff?.removedUnits?.size ?? 0) === 0) {
    return { reason: 'verdict-none', detail: 'the judge gave no forgetall on the two kinds at this moment' };
  }
  return null;
}

// ---------------------------------------------------------------- the table's judge columns
const triple = (value, ...keys) => (value === null || value === undefined ? null
  : keys.map((key) => value[key] ?? '-').join('/'));
const fixed2 = (value) => (value === null || value === undefined ? null : Number(value).toFixed(2));

/** `[name, read]` pairs in the sim's own column shape; spliced into its table after `reload`. */
export const JUDGE_COLUMNS = Object.freeze([
  ['judge', (row) => row.judge?.state],
  ['judge sends', (row) => row.judge?.sends],
  ['judge rows', (row) => triple(row.judge?.rows, 'toolResults', 'reasoning', 'arguments', 'all')],
  ['rows refused', (row) => row.judge?.refused],
  ['rows deferred', (row) => row.judge?.deferred],
  ['verdicts tools', (row) => triple(row.judge?.verdicts?.toolResults, 'forgetall', 'keeplines', 'keep')],
  ['verdicts reas', (row) => triple(row.judge?.verdicts?.reasoning, 'forgetall', 'keeplines', 'keep')],
  ['verdicts args', (row) => triple(row.judge?.verdicts?.arguments, 'forgetall', 'keeplines', 'keep')],
  ['judge http', (row) => row.judge?.usage?.http],
  ['judge prompt', (row) => row.judge?.usage?.prompt],
  ['judge cached', (row) => row.judge?.usage?.cached],
  ['judge uncached', (row) => row.judge?.usage?.uncached],
  ['judge completion', (row) => row.judge?.usage?.completion],
  ['judge billed', (row) => row.judge?.usage?.billed],
  ['judge reply', (row) => row.judge?.rawReply],
  ['at-rest rows', (row) => row.judge?.atRest?.rows],
  ['at-rest bytes', (row) => row.judge?.atRest?.bytes],
  ['at-rest pts', (row) => fixed2(row.judge?.atRest?.pointsOfA)],
  ['tools replaced rows', (row) => row.judge?.toolResults?.replaced?.rows],
  ['tools replaced bytes', (row) => row.judge?.toolResults?.replaced?.bytes],
  ['tools replaced pts', (row) => fixed2(row.judge?.toolResults?.pointsOfA)],
  ['two kinds bytes', (row) => row.judge?.twoKinds?.removedBytes],
  ['two kinds pts', (row) => fixed2(row.judge?.twoKinds?.pointsOfA)],
].map(Object.freeze));
