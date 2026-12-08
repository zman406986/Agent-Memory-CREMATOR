#!/usr/bin/env node
/**
 * The expanded-scope MOUNT-seam audit (ISSUE-656; ADR-0079, ADR-0080).
 *
 * `expanded-scope-audit.mjs` drives the plan, the merge, the guard, the ledger
 * and the revert. This lane starts one layer earlier and stays on the mount's
 * own wires, with a fake model seam and a fake host journal:
 *
 *   mount    = the shipped `runRecordOnlyPrune`, given a fake `DshLlmService`,
 *              a captured main request as the seed, and a journal collector
 *   journal  = one `prune-withheld` line per judged-but-withheld verdict, and
 *              the per-kind `withheldCount` on `prune-recorded`
 *   durable  = `writePruneRound` / `readWithheldUnitIds` in a temp session dir;
 *              a second pass over the same snapshot must not re-ask an
 *              unchanged withheld id, and a changed body must be asked
 *   skip     = `applyPrunePass` over a pass whose only verdicts are withheld
 *              skips as `no-removals`, with no engine call and no ledger row
 *   mixed    = a tool-result removal in the same pass still applies, receipts
 *              and recalls byte-exact while the scope verdicts are withheld
 *   rows     = `buildPruneAskRows`: a one-line arguments row shows two quotes
 *              and `[1 line]`, a reasoning row shows `(turn T step S)`, and a
 *              100-line result row keeps its shipped bytes
 *   wiring   = whether `planPrunePass` hands the snapshot's `scopeNodes` to the
 *              row builder; PENDING with the exact missing seam until it does
 *
 * Non-vacuity: `runAudit` runs the perturbation proof first. The journal gate's
 * own predicate must go RED when a `prune-withheld` line is duplicated, and the
 * durable gate's must go RED when the persisted ids are not handed to the next
 * pass. Each perturbed run and its restored run use the same predicate the gate
 * uses. The audit cannot be green without that proof.
 *
 * Not landed is named, never passed: a gate whose seam is absent from the dist
 * reports PENDING with the file and the fact that is missing; a seam the dist
 * declares but which emits the wrong line or row is a FAIL. A stale dist is a
 * named FAIL telling you to rebuild, because measuring an old build would label
 * a landed change as a missing seam.
 *
 * Offline by construction: the model seam is a local async generator, the only
 * ledger is a temp sqlite file plus a blob directory, and the only host is a
 * fake surface. No socket, no key, no provider call.
 *
 * Precondition: `@cremator/core` and the root package are built from the tree
 * being audited.
 *
 * Run by hand:
 *
 *   npm run build -w @cremator/core
 *   npx tsc -p tsconfig.build.json
 *   node dev/sim/expanded-scope-mount-audit.mjs [--self-check] [--json]
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FileBlobStore, Guard, SqliteLedger, UNIT_KINDS, UnitTracker, VerdictTracker,
  buildPruneAskRows, fromBytes, planVerdictApplication, receiptLine,
  renderPruneAskRows, sha256Sync, toBytes,
} from "@cremator/core";
import * as dsh from "cremator-dsh";
import { optionsOf, parseDevArgs } from "../shared/args.mjs";

/** The audit's own name; every record carries it. */
export const AUDIT_NAME = "expanded-scope-mount-seams";
/** The three statuses a gate may report. */
export const GATE_STATUSES = Object.freeze(["PASS", "PENDING", "FAIL"]);
/** Every gate's stable name, so a report can be diffed between runs. */
export const GATE_NAMES = Object.freeze({
  build: "build: the dist under audit declares the mount seams the source declares",
  withheldJournal: "withheld: one prune-withheld line per verdict and per-kind counts in prune-recorded",
  withheldOnly: "withheld-only: a pass of withheld verdicts alone skips as no-removals, no ledger row",
  durable: "durable: an unchanged withheld id is not re-asked; a changed body is asked",
  mixedApply: "mixed: the tool result still applies, receipts and recalls byte-exact",
  rows: "rows: the arguments, reasoning and 100-line result rows keep their declared bytes",
  passRows: "rows: planPrunePass hands the scope node to the row builder (mount wiring)",
});

const SESSION = "sim:expanded-scope-mount-audit";
const BAR_BYTES = 8;
const FIXTURE_PATH = "src/sim-fixture.ts";
const WINDOW_TOKENS = 200_000;
const ROUND = Object.freeze({
  journal: 11, withheldOnly: 12, durableOne: 20, durableTwo: 21, durableThree: 22,
  mixed: 30, passRows: 40,
});

/** The product config this audit validates under; only `barBytes` is arithmetic here. */
const AUDIT_CONFIG = {
  thresholds: {
    capBytes: 8,
    capHeadBytes: null,
    episodeNoNewPathSteps: null,
    sealMaxLatencyTurns: 1,
    evictAfterClosedTurns: null,
  },
  freshZone: { maxNodes: null, maxBytes: null },
  sealMode: "append",
  enableSpans: false,
  protocol: {
    barBytes: BAR_BYTES,
    advertisedLabelLimit: 40,
    retryLimit: 2,
    minCutFreedBytes: 4096,
    revisitShare: 0.5,
  },
};

/**
 * The host dsh declares (ADR-0007): it can mutate a result and apply a revert,
 * it cannot rewrite history. The withheld rule rests on that last false value.
 */
const AUDIT_CAPABILITIES = {
  mutateResult: true,
  rewriteHistory: false,
  atRest: true,
  liveTokens: false,
  log: true,
  appendRecords: true,
  rehydrateOnResume: false,
  revertHistory: true,
};

/** A ledger the guard must never touch: a verdict scene carries no recall. */
const NO_LEDGER = {
  prepare: async () => { throw new Error("the guard must not prepare"); },
  append: async () => { throw new Error("the guard must not append"); },
  events: async function* () { throw new Error("the guard must not read events"); },
  recall: async () => { throw new Error("the guard must not recall"); },
  close: async () => {},
};

const UNICODE_BODY = [
  "intro — канonical",
  "línea dos · 日本語のテキスト",
  "emoji 🦝 and a tab\there",
  "line four, no punctuation",
  "line five",
  "tail line without newline",
].join("\n");

const ARGUMENTS_BODY = '{"path":"src/sim-fixture.ts","pattern":"TODO","limit":40}';

const REASONING_BODY = [
  "the call found the fixture path in the index",
  "the second thought names no tool and no result",
  "a third thought line",
].join("\n");

/** A 100-line body: equal-length lines, so the 30/70 shares land on 30 and 70. */
const LONG_RESULT_BODY = Array.from({ length: 100 }, (_, index) =>
  `row ${String(index + 1).padStart(3, "0")} alpha beta gamma delta epsilon zeta eta theta`)
  .join("\n");

/** A refusal of this lane's own vocabulary, not a product failure. */
export class AuditRefusal extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = "AuditRefusal";
    this.code = code;
  }
}

/**
 * A gate that cannot run because the product seam it needs is not landed yet.
 * It is a PENDING record with a reason, never a PASS and never a silent skip.
 */
class PendingSeam extends Error {
  constructor(reason, facts = {}) {
    super(reason);
    this.name = "PendingSeam";
    this.facts = facts;
  }
}

const refuse = (code, message) => { throw new AuditRefusal(code, message); };
const pending = (reason, facts = {}) => { throw new PendingSeam(reason, facts); };

/** `assert` with this lane's own code source, and a real throw on failure. */
function requireFact(condition, code, message) {
  if (!condition) refuse("audit-gate-failed", `${code}: ${message}`);
}

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const shaText = text => sha256Sync(toBytes(text));

/** Every text block of one host replacement payload, in order. */
function contentBlocksOf(appendData) {
  const message = appendData?.message;
  const blocks = message !== undefined && typeof message === "object" && message !== null
    ? message.content
    : appendData?.content;
  return Array.isArray(blocks) ? blocks : [];
}

/** The text blocks' text, joined in order. */
function textOfBlocks(blocks) {
  return blocks.map(block => (block.type === "text" ? block.text : "")).join("");
}

/** One dsh export, or PENDING naming the missing function. */
function requireDshFunction(name, purpose) {
  const value = dsh[name];
  if (typeof value !== "function") {
    pending(`product seam: cremator-dsh exports no ${name} (${purpose});`
      + ` src/index.ts must export it before the mount seam can be audited`);
  }
  return value;
}

// --- fixtures ---------------------------------------------------------------

/** A tool result the tracker cuts one whole unit from. */
function resultNodeOf(body, { id = "result-1", callId = "call-1", step = 2 } = {}) {
  const bytes = toBytes(body);
  return {
    id,
    kind: "tool-result",
    turnOrdinal: 1,
    stepOrdinal: step,
    bytes,
    sha256: sha256Sync(bytes),
    byteLength: bytes.byteLength,
    callId,
    embeddedRecords: [],
    evidence: {
      kind: "read",
      target: { key: FIXTURE_PATH },
      source: { nodeId: id, sha256: sha256Sync(bytes), byteLength: bytes.byteLength },
      sourceRecallId: null,
      paths: [{
        pathKey: FIXTURE_PATH,
        displayPath: FIXTURE_PATH,
        title: null,
        lineCount: body.split("\n").length,
        byteLength: bytes.byteLength,
        outcome: "hit",
      }],
    },
  };
}

/** The assistant message that declared the call, so the pairing survives. */
function assistantNodeOf({ id = "assistant-1", toolCallIds = ["call-1"], step = 1 } = {}) {
  const body = "reading the fixture";
  const bytes = toBytes(body);
  return {
    id,
    kind: "message",
    role: "assistant",
    turnOrdinal: 1,
    stepOrdinal: step,
    bytes,
    sha256: sha256Sync(bytes),
    byteLength: bytes.byteLength,
    toolCallIds,
  };
}

/** The argument payload of one call, as the host wrote it: one verbatim line. */
function argumentsNodeOf(body, {
  id = "arguments-1", callId = "call-1", parentMessageNodeId = "assistant-1",
  turn = 1, step = 1,
} = {}) {
  const bytes = toBytes(body);
  return {
    id,
    kind: "tool-call-arguments",
    turnOrdinal: turn,
    stepOrdinal: step,
    bytes,
    sha256: sha256Sync(bytes),
    byteLength: bytes.byteLength,
    callId,
    parentMessageNodeId,
  };
}

/** The resendable reasoning of one assistant turn. */
function reasoningNodeOf(body, {
  id = "reasoning-1", parentMessageNodeId = "assistant-1", turn = 1, step = 1,
} = {}) {
  const bytes = toBytes(body);
  return {
    id,
    kind: "assistant-reasoning",
    turnOrdinal: turn,
    stepOrdinal: step,
    bytes,
    sha256: sha256Sync(bytes),
    byteLength: bytes.byteLength,
    parentMessageNodeId,
    blockOrdinals: [0],
  };
}

/** A snapshot with the shipped shape: surface-aligned nodes, optional scope nodes. */
function snapshotOf({ nodes, scopeNodes = [], revision = "revision-1" }) {
  return {
    sessionId: SESSION,
    revision,
    currentTurnOrdinal: 5,
    completedThroughTurnOrdinal: 4,
    currentStepOrdinal: 2,
    nodes,
    ...(scopeNodes.length === 0 ? {} : { scopeNodes }),
    cache: { kind: "warm", watermarkNodeIndex: 0 },
    retentionEvidence: [],
  };
}

/** The expanded scene: one result plus one arguments and one reasoning node. */
export function expandedScene({
  argsBody = ARGUMENTS_BODY, argsTurn = 1, argsStep = 1,
  reasonTurn = 1, reasonStep = 1, resultBody = UNICODE_BODY,
} = {}) {
  const result = resultNodeOf(resultBody);
  const assistant = assistantNodeOf({ toolCallIds: [result.callId] });
  const args = argumentsNodeOf(argsBody, { callId: result.callId,
    turn: argsTurn, step: argsStep });
  const reasoning = reasoningNodeOf(REASONING_BODY, { turn: reasonTurn, step: reasonStep });
  const snapshot = snapshotOf({ nodes: [assistant, result], scopeNodes: [args, reasoning] });
  return { snapshot, result, assistant, args, reasoning, surface: surfaceOf(snapshot),
    nodes: [result] };
}

/** The scope-only scene: one assistant message, no tool result at all. */
function scopeOnlyScene() {
  const assistant = assistantNodeOf();
  const args = argumentsNodeOf(ARGUMENTS_BODY);
  const reasoning = reasoningNodeOf(REASONING_BODY);
  const snapshot = snapshotOf({ nodes: [assistant], scopeNodes: [args, reasoning] });
  return { snapshot, assistant, args, reasoning, surface: surfaceOf(snapshot), nodes: [] };
}

/** The row scene: a 100-line result and scope rows carrying known turn and step. */
export function rowScene() {
  return expandedScene({ resultBody: LONG_RESULT_BODY,
    argsTurn: 3, argsStep: 1, reasonTurn: 4, reasonStep: 7 });
}

/** The surface nodes the fake host exposes, aligned with the snapshot's nodes. */
function surfaceOf(snapshot) {
  return snapshot.nodes.map((node, index) => {
    if (node.kind === "message") {
      return {
        id: node.id, seq: index, type: "assistant/message",
        blocks: [{ type: "text", text: fromBytes(node.bytes) },
          ...node.toolCallIds.map(callId => ({ type: "tool-call", id: callId }))],
        data: { message: { role: "assistant", content: [{ type: "text", text: fromBytes(node.bytes) }] } },
      };
    }
    if (node.kind === "tool-result") {
      return {
        id: node.id, seq: index, type: "tool/result",
        blocks: [{ type: "text", text: fromBytes(node.bytes) }],
        callId: node.callId,
        data: { message: { role: "tool", toolCallId: node.callId,
          content: [{ type: "text", text: fromBytes(node.bytes) }] } },
      };
    }
    refuse("audit-fixture-unsupported", `a surface node of kind ${String(node.kind)} is not modeled`);
  });
}

// --- the fake mount seams ---------------------------------------------------

/** A journal sink that records `{kind, ...fields}` and can duplicate one kind. */
export function journalCollector({ duplicateKind = null } = {}) {
  const records = [];
  let duplicated = false;
  const journal = (kind, fields) => {
    records.push({ kind, ...fields });
    if (!duplicated && duplicateKind === kind) {
      duplicated = true;
      records.push({ kind, ...fields });
    }
  };
  return { records, journal, ofKind: kind => records.filter(record => record.kind === kind) };
}

/** The text of the last message a fake model seam was handed: the appended ask. */
function lastMessageText(messages) {
  const last = messages[messages.length - 1];
  const content = last?.content;
  if (!Array.isArray(content)) return "";
  return content.map(block => (block?.type === "text" ? String(block.text) : "")).join("");
}

/** The indices the ask's own table lines name, read from the ask bytes. */
function tableIndicesOf(text) {
  return [...text.matchAll(/^(\d+)\. \[/gmu)].map(match => Number(match[1]));
}

/**
 * The captured main request a fork is seeded from. A system-role message stays
 * a message (the capture never lifts it), so the seed is the shipped shape.
 */
function seedOf() {
  const capture = requireDshFunction("captureMainRequest", "the prune fork's seed");
  const captured = capture({
    messages: [
      { role: "system", content: [{ type: "text", text: "audit harness prompt" }] },
      { role: "user", content: [{ type: "text", text: "find the fixture" }] },
    ],
    tools: [],
  });
  if (captured === null || captured === undefined) {
    refuse("audit-seed", "captureMainRequest refused the audit's own message list");
  }
  return captured;
}

/**
 * One mount pass: the shipped `runRecordOnlyPrune` over a fake model seam. The
 * fake answers every index the ask itself lists, so a changed row count is
 * observed rather than hard-coded. The answer mapping is the 3option wire shape
 * (`{"1":{"forgetall":"..."}}`), which core's own reader parses.
 */
async function runMountPass({
  snapshot, round, journal, withheldUnitIds,
  actionFor = () => ({ forgetall: "audit forget" }),
  askScope = "expanded", grammar = "3option",
}) {
  const run = requireDshFunction("runRecordOnlyPrune", "the record-only prune pass");
  const calls = [];
  const llm = {
    stream(options) {
      calls.push(options);
      const indices = tableIndicesOf(lastMessageText(options.messages ?? []));
      const answer = Object.fromEntries(indices.map(index => [String(index), actionFor(index)]));
      const payload = JSON.stringify(answer);
      return (async function* emit() {
        yield { type: "text-delta", index: 0, text: payload };
        yield { type: "finish", reason: "stop" };
      })();
    },
  };
  const outcome = await run({
    sessionId: SESSION,
    snapshot,
    transcript: [],
    round,
    barBytes: BAR_BYTES,
    episodeNoNewPathSteps: null,
    llm,
    route: () => ({ provider: "audit", model: "audit-model" }),
    seed: () => seedOf(),
    journal,
    askScope,
    grammar,
    ...(withheldUnitIds === undefined ? {} : { withheldUnitIds }),
  });
  return { outcome, llmCalls: calls };
}

/**
 * The withheld verdicts a pass produced, as the journal gate expects them. A
 * document with no withheld list is a missing seam, not an empty verdict set.
 */
function withheldExpectationOf(outcome) {
  const withheld = outcome.application?.withheld;
  if (!Array.isArray(withheld)) {
    pending("product seam: PrunePassApplication carries no withheld list"
      + " (packages/core/src/prune/pass-merge.ts; ADR-0079 §Decision 5), so the"
      + " mount has no judged-but-withheld verdict to journal");
  }
  return withheld.map(verdict => ({ unitId: verdict.unitId, kind: verdict.kind }));
}

// --- ledger and apply helpers (the proven path of the sibling audit) --------

/**
 * Opens the real durable pair in a temp directory, runs `body`, and closes and
 * removes the directory whatever the body did.
 */
async function withTempLedger(body) {
  const root = mkdtempSync(join(tmpdir(), "racoons-mount-audit-"));
  const ledger = await SqliteLedger.open({
    databasePath: join(root, "ledger.sqlite"),
    blobStore: new FileBlobStore(join(root, "blobs")),
    clock: { nowMs: () => 1_000 },
  });
  try {
    return await body({ ledger, root });
  } finally {
    await ledger.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
}

/** A fresh guard per case: no case may inherit another case's bound session. */
function freshGuard() {
  return new Guard({
    ledger: NO_LEDGER,
  });
}

/** The guard's receipt for one prune document and one plan set. */
async function validatePrune({ scene, document, plans, eventId, round }) {
  return freshGuard().validate({
    input: {
      kind: "prune",
      eventId,
      // The pass's own round: every removal's `answeredInRound` must fall inside
      // it, so a guard fed round 1 would report the pass's round-30 verdicts as
      // `unknown-unit` (the `pointed` check in `guard/checks-verdicts.ts`).
      round,
      verdicts: document,
      window: WINDOW_TOKENS,
    },
    snapshot: scene.snapshot,
    capabilities: AUDIT_CAPABILITIES,
    config: AUDIT_CONFIG,
    plans,
    sealedEpisodeIds: [],
    nowMs: 10,
  });
}

/** Every issue code the guard reported, in order, deduplicated. */
function codesOf(validation) {
  if (validation.ok) return [];
  return [...new Set(validation.issues.map(issue => issue.code))];
}

/** A plan over exactly the removals a document names, through the shipped planner. */
function planOfDocument({ scene, units, document, round = 1 }) {
  const tracker = new VerdictTracker({ units, round });
  for (const removal of document.removals) {
    if (removal.origin !== "l2") continue;
    const verdict = removal.action === "forgetall"
      ? { unitId: removal.unitId, action: "forgetall", summary: removal.summary,
          answeredInRound: removal.answeredInRound }
      : { unitId: removal.unitId, action: removal.action, ranges: removal.ranges,
          answeredInRound: removal.answeredInRound };
    const outcome = tracker.judge(verdict);
    requireFact(outcome.status === "accepted", "audit-verdict-not-accepted",
      `the tracker refused a document removal: ${outcome.status}`);
  }
  const plan = planVerdictApplication({
    state: tracker.state(),
    baseRevision: scene.snapshot.revision,
    nodes: scene.snapshot.nodes,
  });
  requireFact(plan !== null, "audit-plan-missing",
    "the shipped planner produced no plan for the document's removals");
  return plan;
}

/** A fake dsh host log: splices the surface exactly like the host's replace. */
class RevertHost {
  #surface;
  #nextSeq;
  appends = [];

  constructor(surface) {
    this.#surface = surface.map(node => ({ ...node }));
    this.#nextSeq = this.#surface.reduce((max, node) => Math.max(max, node.seq + 1), 0);
  }

  surface() { return this.#surface; }

  nextSeq() { return this.#nextSeq; }

  append(type, data, intent) {
    const seq = this.#nextSeq;
    this.#nextSeq += 1;
    const blocks = contentBlocksOf(data).map(block => ({ ...block }));
    const appended = type === "user/message"
      ? { content: blocks }
      : { ...data, message: { ...data.message, content: blocks } };
    this.appends.push({ type, data: appended, intent });
    const start = this.#surface.findIndex(node => node.seq === intent.surfaceOp.startSeq);
    const end = this.#surface.findIndex(node => node.seq === intent.surfaceOp.endSeq);
    const replacement = { id: `appended-${String(seq)}`, seq, type, blocks, data: appended,
      ...(typeof data.message?.toolCallId === "string" ? { callId: data.message.toolCallId } : {}) };
    this.#surface = [...this.#surface.slice(0, start), replacement, ...this.#surface.slice(end + 1)];
    return { seq };
  }
}

/**
 * One approved document through the guard, the receipt, the host append and the
 * real ledger recall. The returned facts are raw observations; the gate's own
 * predicate decides green or red.
 */
export async function applyDocumentAndRecall({ scene, units, document, round = 1, eventId }) {
  const plan = planOfDocument({ scene, units, document, round });
  const validation = await validatePrune({ scene, document, plans: [plan], eventId, round });
  requireFact(validation.ok === true, "audit-guard-refused",
    `the guard refused an approved document: ${codesOf(validation).join(", ")}`);
  const application = validation.application;
  requireFact(application.archives.length === 1, "audit-archive-count",
    `expected one archive, got ${String(application.archives.length)}`);
  requireFact(application.appendRecords.length === 1, "audit-receipt-count",
    `expected one receipt, got ${String(application.appendRecords.length)}`);
  requireFact(application.revert !== undefined, "audit-revert-missing",
    "a verdict application must carry its approved revert");

  const derive = requireDshFunction("partialKeepsFromArchives", "the archived partial keeps");
  const partial = derive(application.archives);
  requireFact(partial.status === "derived", "audit-partial-keeps",
    `the archived partial keeps are unusable: ${partial.status === "invalid" ? partial.detail : ""}`);

  const apply = requireDshFunction("applyValidatedRevert", "the host revert write");
  const host = new RevertHost(scene.surface);
  const outcome = apply(host, application.revert, application.appendRecords, partial);
  requireFact(outcome.status === "applied", "audit-apply-refused",
    `the host refused the approved revert: ${outcome.status === "refused" ? outcome.code : outcome.status}`);

  const appended = host.appends[0];
  requireFact(appended !== undefined, "audit-append-missing", "the host recorded no append");
  const blocks = contentBlocksOf(appended.data);
  const receiptText = blocks.length === 0 ? "" : blocks[blocks.length - 1].text;
  const keptText = textOfBlocks(blocks.slice(0, -1));
  const note = plan.notes[0];
  const recallId = application.archives[0].recall.id;
  const expectedReceipt = receiptLine({
    path: note.path, ranges: note.ranges, label: note.label, recallId,
  });

  const recalled = await withTempLedger(async ({ ledger, root }) => {
    await ledger.prepare(application);
    requireFact(existsSync(join(root, "ledger.sqlite")), "audit-ledger-absent",
      "the prepare wrote no sqlite file");
    const record = await ledger.recall(recallId);
    return { text: fromBytes(record.parts[0].bytes), spans: record.parts[0].removedRanges.length };
  });

  return {
    appendCount: host.appends.length,
    appendType: appended.type,
    archiveRemovalIds: application.archives.map(archive => archive.removalId),
    recallId,
    expectedReceipt,
    appendedReceipt: receiptText,
    keptText,
    recalledText: recalled.text,
    recalledSpans: recalled.spans,
    bodyText: fromBytes(scene.result.bytes),
  };
}

// --- gate predicates --------------------------------------------------------

/**
 * The journal gate's one predicate. `runAudit`'s self-check feeds it a run whose
 * journal duplicated one `prune-withheld` line; the same function must go red.
 */
export function withheldJournalAgrees(facts) {
  const expected = facts.expected ?? [];
  const lines = facts.lines ?? [];
  if (facts.recordedLines !== 1) return false;
  if (facts.recordedHasWithheldCountKey !== true) return false;
  if (lines.length !== expected.length) return false;
  const seen = new Set();
  for (const line of lines) {
    const match = expected.find(entry => entry.unitId === line.unitId);
    if (match === undefined) return false;
    if (seen.has(line.unitId)) return false;
    seen.add(line.unitId);
    if (line.unitKind !== match.kind) return false;
    if (line.action !== "forgetall") return false;
    if (line.round !== facts.round || line.answeredInRound !== facts.round) return false;
  }
  if (seen.size !== expected.length) return false;
  const counts = facts.recordedWithheldCount ?? {};
  return UNIT_KINDS.every(kind => hasOwn(counts, kind)
    && counts[kind] === expected.filter(entry => entry.kind === kind).length);
}

/** The only-withheld gate's predicate: no removal, no ask, no ledger row. */
export function withheldOnlyAgrees(facts) {
  return facts.removals === 0
    && facts.withheldEntries === 2
    && facts.kept === 2
    && facts.keptNamesWithheld === true
    && facts.engineCalls === 0
    && facts.skipReason === "no-removals"
    && facts.applyLines === 0
    && facts.recallRefs === false
    && facts.ledgerEvents === 0
    && facts.l2RemovalsAllZero === true;
}

/** The durable gate's first half: unchanged ids were not asked again. */
export function durableNoReaskAgrees(facts) {
  const persisted = facts.persistedIds ?? [];
  return facts.wrote === true
    && facts.writeErrors === 0
    && persisted.length === 2
    && (facts.readBack ?? []).length === persisted.length
    && (facts.preservedOnOtherWrite ?? []).join("\u0000") === persisted.join("\u0000")
    && (facts.pass2AskedIds ?? []).every(id => !persisted.includes(id))
    && persisted.every(id => (facts.pass2AlreadyWithheld ?? []).includes(id))
    && (facts.pass2WithheldLineIds ?? []).length === 0;
}

/** The durable gate's second half: the changed body minted a new id and was asked. */
export function durableChangedBodyAgrees(facts) {
  const changed = facts.changed;
  if (changed === undefined || changed === null) return false;
  return changed.newArgsId !== changed.oldArgsId
    && (changed.askedIds ?? []).includes(changed.newArgsId)
    && !(changed.askedIds ?? []).includes(changed.oldArgsId)
    && !(changed.askedIds ?? []).includes(changed.reasoningId)
    && (changed.withheldLineIds ?? []).length === 1
    && changed.withheldLineIds[0] === changed.newArgsId;
}

/** The mixed gate's predicate: the result's receipt and recall are exact. */
export function mixedApplyAgrees(facts) {
  return facts.guardOk === true
    && facts.withheldEntries === 2
    && facts.removals === 1
    && facts.keptNamesWithheld === true
    && facts.appendType === "tool/result"
    && facts.appendCount === 1
    && facts.archiveRemovalIds.length === 1
    && facts.archiveRemovalIds[0] === facts.resultUnitId
    && (facts.withheldIds ?? []).every(id => !facts.archiveRemovalIds.includes(id))
    && (facts.withheldIds ?? []).every(id => !facts.appendedReceipt.includes(id))
    && facts.appendedReceipt === facts.expectedReceipt
    && facts.expectedReceipt.includes(facts.recallId)
    && /^recall:sha256:[0-9a-f]{64}$/u.test(facts.recallId)
    && facts.recalledText === facts.bodyText;
}

/** The row gate's predicate: three exact rows, each from its own kind's rule. */
export function rowsAgree(facts) {
  const rows = facts.rows ?? {};
  const expected = facts.expected ?? {};
  return rows.resultRow === expected.resultRow
    && rows.argumentsRow === expected.argumentsRow
    && rows.reasoningRow === expected.reasoningRow
    && rows.resultRowTwoVerdict === expected.resultRowTwoVerdict
    && rows.oneLineArgumentQuoteCount === 2
    && rows.argumentsRowOneLineSuffix === true;
}

/** The wiring gate's predicate: the pass's own rows are the builder's rows. */
export function passRowsAgree(facts) {
  const rows = facts.rows ?? {};
  const expected = facts.expected ?? {};
  return rows.resultRow === expected.resultRow
    && rows.argumentsRow === expected.argumentsRow
    && rows.reasoningRow === expected.reasoningRow;
}

// --- local derivations (independent of the renderer under test) ------------

/** Byte length of one string, the same arithmetic the shares use. */
const byteLengthOf = text => toBytes(text).byteLength;

/** The start byte of every line, 1-based line i at index i-1. */
function lineStartsOf(body) {
  const lines = body.split("\n");
  const starts = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += byteLengthOf(line) + 1;
  }
  return { lines, starts, byteLength: offset - 1 };
}

/** The 1-based line holding a byte share of the whole body. */
function lineAtShare(body, share) {
  const { starts, byteLength } = lineStartsOf(body);
  if (starts.length === 0) return 0;
  const offset = Math.min(Math.floor(share * byteLength), byteLength - 1);
  let at = 0;
  for (let index = 0; index < starts.length; index += 1) {
    if (starts[index] <= offset) at = index;
  }
  return at + 1;
}

/**
 * The tail of one line, with ADR-0042's fallbacks stated once: the last up to
 * six whole words, drop leading words over forty code points, a one-word line
 * answers its last thirty code points, and an over-long last word answers its
 * own last thirty. The fixtures here stay under the bound, so this is an exact
 * independent derivation, not an approximation of the product.
 */
function lineTailQuote(line) {
  const words = line.trimEnd().split(/\s+/u).filter(word => word.length > 0);
  const last = words[words.length - 1];
  if (last === undefined) return "";
  if (words.length === 1) return [...last].slice(-30).join("");
  let first = Math.max(0, words.length - 6);
  let quote = words.slice(first).join(" ");
  while (first < words.length - 1 && [...quote].length > 40) {
    first += 1;
    quote = words.slice(first).join(" ");
  }
  if (first === words.length - 1 && [...quote].length > 40) {
    return [...quote].slice(-30).join("");
  }
  return quote;
}

/** The line's bytes through a share, then that prefix's own tail quote. */
function oneLineQuoteAt(line, share) {
  const length = byteLengthOf(line);
  if (length === 0) return "";
  const offset = Math.min(Math.floor(share * length), length - 1);
  return lineTailQuote(line.slice(0, offset + 1));
}

/**
 * The three expected rows of the row scene, derived from the bodies alone.
 * `resultLabel` is the whole call's kind label: the builder call in the row gate
 * supplies `Read` through `callFacts`, while the mount pass has no transcript
 * item here, so the node's own evidence kind (`read`) is the label.
 */
function expectedRowsOf(scene, resultLabel = "Read") {
  const result = LONG_RESULT_BODY;
  const resultA = lineTailQuote(lineStartsOf(result).lines[lineAtShare(result, 0.3) - 1]);
  const resultB = lineTailQuote(lineStartsOf(result).lines[lineAtShare(result, 0.7) - 1]);
  const resultRow = `1. [${resultLabel}] ${FIXTURE_PATH} (call #1) — line ${String(lineAtShare(result, 0.3))}`
    + ` of 100 ends with "${resultA}" · line ${String(lineAtShare(result, 0.7))} of 100`
    + ` ends with "${resultB}"`;
  const args = ARGUMENTS_BODY;
  const argsRow = `2. [arguments] (call #1) — line 1 of 1 ends with "${oneLineQuoteAt(args, 0.3)}"`
    + ` · line 1 of 1 ends with "${oneLineQuoteAt(args, 0.7)}"`;
  const reasoning = REASONING_BODY;
  const reasonA = lineTailQuote(lineStartsOf(reasoning).lines[lineAtShare(reasoning, 0.3) - 1]);
  const reasonB = lineTailQuote(lineStartsOf(reasoning).lines[lineAtShare(reasoning, 0.7) - 1]);
  const reasoningRow = `3. [reasoning] (turn 4 step 7) — line ${String(lineAtShare(reasoning, 0.3))}`
    + ` of 3 ends with "${reasonA}" · line ${String(lineAtShare(reasoning, 0.7))} of 3`
    + ` ends with "${reasonB}"`;
  return {
    resultRow,
    resultRowTwoVerdict: `${resultRow} [100 lines]`,
    argumentsRow: `${argsRow} [1 line]`,
    reasoningRow: `${reasoningRow} [3 lines]`,
    argumentsRowThreeOption: argsRow,
  };
}

// --- gate 1: the withheld journal and the record's per-kind counts ----------

/**
 * One expanded pass whose three rows all answer `forgetall`. The result is a
 * removal; the two scope verdicts must be withheld, one journal line each, and
 * the record's `withheldCount` must count them per kind.
 */
async function withheldJournalCase({ build, duplicateWithheldLine = false }) {
  requireBuildSeams(build, ["scopeNodes", "askOnly", "withheldApplication",
    "withheldJournal", "withheldCount"], "the withheld journal");
  const scene = expandedScene();
  const collector = journalCollector({
    duplicateKind: duplicateWithheldLine ? "prune-withheld" : null,
  });
  const { outcome } = await runMountPass({
    snapshot: scene.snapshot, round: ROUND.journal, journal: collector.journal,
  });
  if (outcome.application === null) {
    refuse("audit-pass-refused", `the mount pass sent no ask: ${String(outcome.refusedFor)}`);
  }
  const expected = withheldExpectationOf(outcome);
  const lines = collector.ofKind("prune-withheld");
  const recorded = collector.ofKind("prune-recorded");
  const withheldCount = recorded.length === 1 ? recorded[0].withheldCount : null;
  return {
    round: outcome.plan.round,
    expected,
    applicationWithheldCount: expected.length,
    lines: lines.map(line => ({
      unitId: line.unitId,
      unitKind: line.unitKind,
      action: line.action,
      round: line.round,
      answeredInRound: line.answeredInRound,
    })),
    recordedLines: recorded.length,
    recordedHasWithheldCountKey: recorded.length === 1 && hasOwn(recorded[0], "withheldCount"),
    recordedWithheldCount: withheldCount,
    askRows: outcome.plan.askRows.length,
    askOnly: outcome.plan.askOnly.size,
  };
}

// --- gate 2: a pass of withheld verdicts alone skips ----------------------

/**
 * A snapshot with only scope nodes. Every verdict is withheld, so the merged
 * document holds no removals: `applyPrunePass` must skip as `no-removals`
 * without calling the engine, and the real ledger must stay empty.
 */
async function withheldOnlyCase({ build }) {
  requireBuildSeams(build, ["scopeNodes", "askOnly", "withheldApplication",
    "withheldJournal", "withheldCount"], "the only-withheld skip");
  const scene = scopeOnlyScene();
  const collector = journalCollector();
  const { outcome } = await runMountPass({
    snapshot: scene.snapshot, round: ROUND.withheldOnly, journal: collector.journal,
  });
  if (outcome.application === null) {
    refuse("audit-pass-refused", `the mount pass sent no ask: ${String(outcome.refusedFor)}`);
  }
  const expected = withheldExpectationOf(outcome);
  const withheldIds = expected.map(entry => entry.unitId);
  const kept = outcome.application.kept;

  const apply = requireDshFunction("applyPrunePass", "the mount's prune apply leg");
  let engineCalls = 0;
  const engine = {
    process: async () => {
      engineCalls += 1;
      throw new Error("the engine must not be called for a pass with no removals");
    },
  };
  const skipJournal = journalCollector();
  const applied = await apply({
    sessionId: SESSION,
    engine,
    application: outcome.application,
    round: outcome.plan.round,
    windowTokens: WINDOW_TOKENS,
    journal: skipJournal.journal,
  });
  const skipLines = skipJournal.ofKind("prune-apply-skipped");
  const applyLines = skipJournal.ofKind("prune-apply").length;
  const recallRefs = JSON.stringify(collector.records).includes("recall:");

  const ledgerEvents = await withTempLedger(async ({ ledger }) => {
    const events = [];
    for await (const event of ledger.events(SESSION)) events.push(event);
    return events.length;
  });
  const l2 = collector.ofKind("prune-recorded")[0]?.l2RemovalCount ?? null;
  return {
    removals: outcome.application.removals.length,
    withheldEntries: withheldIds.length,
    kept: kept.length,
    keptNamesWithheld: withheldIds.every(id => kept.includes(id)),
    engineCalls,
    appliedWasNull: applied === null,
    skipReason: skipLines[0]?.reason ?? null,
    skipLines: skipLines.length,
    applyLines,
    recallRefs,
    ledgerEvents,
    l2RemovalsAllZero: l2 !== null && Object.values(l2).every(count => count === 0),
  };
}

// --- gate 3: the durable withheld ids --------------------------------------

/** A per-session durable target beside the ledger's own path, as the mount resolves it. */
function durableTargetOf(root) {
  return { databasePath: join(root, "ledger.sqlite"), blobRoot: root };
}

/**
 * Two passes over one snapshot. Pass one answers every row `forgetall`; its
 * withheld ids are written to the round file. Pass two is handed the ids read
 * back from disk: an unchanged id must not be asked again, no new
 * `prune-withheld` line may appear, and the result row still asks. A third pass
 * over a changed arguments body must ask the new id and not the old one.
 *
 * `useDurable: false` is the perturbation: the same pass two without the ids,
 * which re-asks both withheld units and must turn the gate's predicate red.
 */
async function durableCase({ build, useDurable, includeChanged }) {
  requireBuildSeams(build, ["scopeNodes", "askOnly", "withheldApplication",
    "withheldJournal", "withheldCount", "withheldDurable"], "the durable withheld ids");
  const readWithheld = requireDshFunction("readWithheldUnitIds", "the durable withheld read");
  const writeRound = requireDshFunction("writePruneRound", "the durable round write");

  const scene = expandedScene();
  const roundFile = mkdtempSync(join(tmpdir(), "racoons-mount-durable-"));
  const target = durableTargetOf(roundFile);
  const writeJournal = journalCollector();
  try {
    const first = journalCollector();
    const passOne = await runMountPass({
      snapshot: scene.snapshot, round: ROUND.durableOne, journal: first.journal,
    });
    if (passOne.outcome.application === null) {
      refuse("audit-pass-refused", `pass one sent no ask: ${String(passOne.outcome.refusedFor)}`);
    }
    const withheld = withheldExpectationOf(passOne.outcome);
    const persisted = withheld.map(entry => entry.unitId).sort();
    if (persisted.length !== 2) {
      refuse("audit-withheld-count", `pass one withheld ${String(persisted.length)} units, expected 2`);
    }
    const wrote = writeRound(target, ROUND.durableOne, writeJournal.journal, SESSION,
      undefined, persisted);
    const readBack = [...readWithheld(target)].sort();
    const wroteOther = writeRound(target, ROUND.durableTwo, writeJournal.journal, SESSION);
    const preserved = [...readWithheld(target)].sort();

    const second = journalCollector();
    const passTwo = await runMountPass({
      snapshot: scene.snapshot, round: ROUND.durableTwo, journal: second.journal,
      ...(useDurable ? { withheldUnitIds: new Set(readBack) } : {}),
    });
    const pass2AskedIds = passTwo.outcome.plan.askRows.map(row => row.unit.id);
    const pass2AlreadyWithheld = [...passTwo.outcome.plan.alreadyWithheld];
    const pass2WithheldLineIds = second.ofKind("prune-withheld").map(line => line.unitId);

    const units = passOne.outcome.plan.units;
    const argsUnit = units.find(unit => unit.kind === "tool-call-arguments");
    const reasoningUnit = units.find(unit => unit.kind === "assistant-reasoning");
    requireFact(argsUnit !== undefined && reasoningUnit !== undefined, "audit-fixture-missing",
      "the expanded scene must carry one unit of each scope kind");

    let changed = null;
    if (includeChanged) {
      const changedScene = expandedScene({ argsBody: `${ARGUMENTS_BODY} ` });
      const third = journalCollector();
      const passThree = await runMountPass({
        snapshot: changedScene.snapshot, round: ROUND.durableThree, journal: third.journal,
        withheldUnitIds: new Set(readBack),
      });
      const newArgsUnit = passThree.outcome.plan.units.find(unit =>
        unit.kind === "tool-call-arguments");
      requireFact(newArgsUnit !== undefined, "audit-fixture-missing",
        "the changed arguments body must still mint one unit");
      changed = {
        oldArgsId: argsUnit.id,
        newArgsId: newArgsUnit.id,
        reasoningId: reasoningUnit.id,
        askedIds: passThree.outcome.plan.askRows.map(row => row.unit.id),
        withheldLineIds: third.ofKind("prune-withheld").map(line => line.unitId),
        alreadyWithheld: [...passThree.outcome.plan.alreadyWithheld],
      };
    }

    return {
      wrote,
      wroteOther,
      writeErrors: writeJournal.ofKind("prune-round-error").length,
      persistedIds: persisted,
      readBack,
      preservedOnOtherWrite: preserved,
      pass2AskedIds,
      pass2AlreadyWithheld,
      pass2WithheldLineIds,
      changed,
    };
  } finally {
    rmSync(roundFile, { recursive: true, force: true });
  }
}

// --- gate 4: the tool result still applies beside the withheld verdicts -----

/**
 * The expanded pass again, this time through the guard, the real ledger, the
 * host append and `applyValidatedRevert`. The only removal is the tool result;
 * the withheld verdicts must leave its receipt and recall byte-exact and add no
 * archive of their own.
 */
async function mixedApplyCase({ build }) {
  requireBuildSeams(build, ["scopeNodes", "askOnly", "withheldApplication",
    "withheldJournal", "withheldCount"], "the mixed apply");
  const scene = expandedScene();
  const collector = journalCollector();
  const { outcome } = await runMountPass({
    snapshot: scene.snapshot, round: ROUND.mixed, journal: collector.journal,
  });
  if (outcome.application === null) {
    refuse("audit-pass-refused", `the mount pass sent no ask: ${String(outcome.refusedFor)}`);
  }
  const withheld = withheldExpectationOf(outcome);
  const document = outcome.application;
  requireFact(document.removals.length === 1, "audit-mixed-removals",
    `the expanded pass must keep exactly one removal, got ${String(document.removals.length)}`);
  const resultUnit = outcome.plan.units.find(unit => unit.kind === "tool-result");
  requireFact(resultUnit !== undefined, "audit-fixture-missing",
    "the expanded scene must carry one tool-result unit");

  const facts = await applyDocumentAndRecall({
    scene, units: outcome.plan.units, document, round: outcome.plan.round,
    eventId: "audit:mixed",
  });
  return {
    ...facts,
    guardOk: true,
    withheldEntries: withheld.length,
    withheldIds: withheld.map(entry => entry.unitId),
    removals: document.removals.length,
    resultUnitId: resultUnit.id,
    keptNamesWithheld: withheld.map(entry => entry.unitId)
      .every(id => document.kept.includes(id)),
    resultUnitArchived: facts.archiveRemovalIds[0] === resultUnit.id,
  };
}

// --- gate 5: the three row kinds -------------------------------------------

/**
 * One mixed row list through `buildPruneAskRows`, with NO caller options: the
 * unit's kind alone must select the arguments one-line path and the reasoning
 * row's `(turn T step S)`. The 100-line result row is rendered beside them and
 * must be byte-identical to its shipped bytes.
 */
async function rowsCase({ build }) {
  requireBuildSeams(build, ["scopeNodes"], "the row builder's scope kinds");
  const scene = rowScene();
  const units = new UnitTracker({ sessionId: SESSION, barBytes: BAR_BYTES }).units(scene.snapshot);
  const resultUnit = units.find(unit => unit.kind === "tool-result");
  const argsUnit = units.find(unit => unit.kind === "tool-call-arguments");
  const reasoningUnit = units.find(unit => unit.kind === "assistant-reasoning");
  if (resultUnit === undefined || argsUnit === undefined || reasoningUnit === undefined) {
    pending("product seam: UnitTracker does not mint a unit of each row kind from"
      + " SessionSnapshot.scopeNodes (packages/core/src/units/tracker.ts; ADR-0079)");
  }
  const rows = buildPruneAskRows([
    { unit: resultUnit, node: scene.result,
      callFacts: { toolName: "Read", targetPath: FIXTURE_PATH } },
    { unit: argsUnit, node: scene.args },
    { unit: reasoningUnit, node: scene.reasoning },
  ]);
  requireFact(rows.length === 3, "audit-row-count", `expected three rows, got ${String(rows.length)}`);
  const argsRow = rows[1];
  const reasoningRow = rows[2];
  if ("refusal" in argsRow.anchor || "refusal" in reasoningRow.anchor) {
    pending("product seam: buildPruneAskRows does not hand a scope node to the anchor"
      + ` (${String(argsRow.anchor.refusal ?? reasoningRow.anchor.refusal)};`
      + " packages/core/src/prune/ask.ts, ADR-0079 §Decision 1)");
  }
  if (argsRow.anchor.anchors.length !== 2) {
    pending("product seam: the arguments row does not select ADR-0080's one-line path"
      + ` (anchors: ${String(argsRow.anchor.anchors.length)};`
      + " packages/core/src/prune/ask.ts must set oneLineBody for a tool-call-arguments unit)");
  }
  if (reasoningRow.anchor.rowDetail === undefined) {
    pending("product seam: a reasoning row carries no (turn T step S) (PruneRowDetail;"
      + " packages/core/src/prune/ask.ts must set rowDetail from the scope node)");
  }
  const shipped = renderPruneAskRows(rows).split("\n");
  const twoVerdict = renderPruneAskRows(rows, { grammar: "jsonl-20-nokeepall" }).split("\n");
  const expected = expectedRowsOf(scene);
  return {
    rows: {
      resultRow: shipped[0],
      argumentsRow: twoVerdict[1],
      reasoningRow: twoVerdict[2],
      resultRowTwoVerdict: twoVerdict[0],
      oneLineArgumentQuoteCount:
        (twoVerdict[1].match(/line 1 of 1 ends with "/gu) ?? []).length,
      argumentsRowOneLineSuffix: twoVerdict[1].endsWith(" [1 line]"),
    },
    expected,
  };
}

// --- gate 6: the plan path hands the scope node to the builder --------------

/**
 * The same rows built through the mount's own pass path: `runRecordOnlyPrune`
 * calls `planPrunePass`, which must hand the snapshot's scope nodes to
 * `buildPruneAskRows`. Until `src/prune.ts` passes `scopeNodes`, the two scope
 * rows refuse `missing-node` and this gate reports PENDING with that exact seam.
 */
async function passRowsCase({ build }) {
  requireBuildSeams(build, ["scopeNodes", "askOnly"], "the plan's scope rows");
  const scene = rowScene();
  const collector = journalCollector();
  const { outcome } = await runMountPass({
    snapshot: scene.snapshot, round: ROUND.passRows, journal: collector.journal,
  });
  if (outcome.application === null) {
    refuse("audit-pass-refused", `the row pass sent no ask: ${String(outcome.refusedFor)}`);
  }
  const plan = outcome.plan;
  const argsRow = plan.askRows.find(row => row.unit.kind === "tool-call-arguments");
  const reasoningRow = plan.askRows.find(row => row.unit.kind === "assistant-reasoning");
  if (argsRow === undefined || reasoningRow === undefined) {
    pending("product seam: planPrunePass does not list the ask-only scope units as rows"
      + " (packages/core/src/prune/pass.ts; ADR-0079 §Decision 5)");
  }
  if ("refusal" in argsRow.anchor || "refusal" in reasoningRow.anchor) {
    pending("product seam: runRecordOnlyPrune does not hand the snapshot's scope nodes"
      + " to planPrunePass"
      + ` (${String(argsRow.anchor.refusal ?? reasoningRow.anchor.refusal)};`
      + " src/prune.ts omits `scopeNodes: snapshot.scopeNodes`, and"
      + " packages/core/src/prune/pass.ts builds the ask-only item from the unit and"
      + " call facts only) — the mount's ask cannot show the arguments or"
      + " reasoning bytes");
  }
  if (argsRow.anchor.anchors.length !== 2 || reasoningRow.anchor.rowDetail === undefined) {
    pending("product seam: planPrunePass's scope rows reach the builder but not its"
      + " kind-selected shape (one-line arguments / reasoning row detail)");
  }
  const rendered = renderPruneAskRows(plan.askRows, { grammar: "jsonl-20-nokeepall" }).split("\n");
  const indexOf = kind => plan.askRows.findIndex(row => row.unit.kind === kind);
  // The mount pass carries no transcript item here, so the result row's label
  // is the node's own evidence kind (`read`), never a caller-supplied tool name.
  const expected = expectedRowsOf(scene, "read");
  return {
    rows: {
      resultRow: rendered[indexOf("tool-result")],
      argumentsRow: rendered[indexOf("tool-call-arguments")],
      reasoningRow: rendered[indexOf("assistant-reasoning")],
    },
    expected: {
      resultRow: expected.resultRowTwoVerdict,
      argumentsRow: expected.argumentsRow,
      reasoningRow: expected.reasoningRow,
    },
    askOnly: plan.askOnly.size,
  };
}

// --- build freshness --------------------------------------------------------

/**
 * The seams this lane reads, as a token in a source file and in the dist the
 * import resolves to. A source-declares/dist-does-not pair is a stale build.
 */
const BUILD_CHECKS = [
  { key: "scopeNodes", root: "core", token: "scopeNodes",
    source: "packages/core/src/units/tracker.ts", dist: ["units", "tracker.js"] },
  { key: "askOnly", root: "core", token: "askOnly",
    source: "packages/core/src/prune/pass.ts", dist: ["prune", "pass.js"] },
  { key: "withheldApplication", root: "core", token: "withheld",
    source: "packages/core/src/prune/pass-merge.ts", dist: ["prune", "pass-merge.js"] },
  { key: "withheldJournal", root: "root", token: "prune-withheld",
    source: "src/prune.ts", dist: ["prune.js"] },
  { key: "withheldCount", root: "root", token: "withheldCount",
    source: "src/prune-record.ts", dist: ["prune-record.js"] },
  { key: "withheldDurable", root: "root", token: "withheldUnitIds",
    source: "src/prune-round-store.ts", dist: ["prune-round-store.js"] },
];

/** Which seams the source declares, which the imported dist declares, and whether it is stale. */
function buildFacts() {
  const coreRoot = dirname(fileURLToPath(import.meta.resolve("@cremator/core")));
  const packageRoot = dirname(fileURLToPath(import.meta.resolve("cremator-dsh")));
  const read = path => (existsSync(path) ? readFileSync(path, "utf8") : "");
  // The lane's resolve hook maps package names (and their internal `.js` imports)
  // to TypeScript source. The file that actually ran can then be the `.ts` sibling
  // of the dist path, so read whichever exists; in the source lane the imported
  // code is the source tree and nothing older is there to compare (ISSUE-999).
  const imported = path => {
    if (existsSync(path)) return path;
    const sourceSibling = path.replace(/\.js$/u, ".ts");
    return existsSync(sourceSibling) ? sourceSibling : path;
  };
  const sourcePath = relative => fileURLToPath(new URL(`../../${relative}`, import.meta.url));
  const sourceDeclares = {};
  const distDeclares = {};
  const files = {};
  for (const check of BUILD_CHECKS) {
    const distPath = imported(join(check.root === "core" ? coreRoot : packageRoot, ...check.dist));
    sourceDeclares[check.key] = read(sourcePath(check.source)).includes(check.token);
    distDeclares[check.key] = read(distPath).includes(check.token);
    files[check.key] = { source: check.source, dist: distPath };
  }
  const missingInSource = BUILD_CHECKS
    .filter(check => sourceDeclares[check.key] !== true)
    .map(check => check.source);
  const stale = BUILD_CHECKS
    .filter(check => sourceDeclares[check.key] === true && distDeclares[check.key] !== true)
    .map(check => check.key);
  return {
    sourceDeclares,
    distDeclares,
    missingInSource,
    stale,
    files,
    distExportsReadWithheld: typeof dsh.readWithheldUnitIds === "function",
    distExportsWriteRound: typeof dsh.writePruneRound === "function",
  };
}

/** A gate that needs a dist seam the build did not produce is PENDING by name. */
function requireBuildSeams(build, keys, purpose) {
  const missing = keys.filter(key => build.distDeclares[key] !== true);
  if (missing.length === 0) return;
  const where = missing.map(key => {
    const file = build.files[key];
    return `${key} (${file?.source ?? "?"} -> ${file?.dist ?? "?"})`;
  });
  pending(`product seam: the dist under audit does not declare ${where.join(", ")}`
    + ` for ${purpose}; rebuild with npm run build -w @cremator/core and`
    + " npx tsc -p tsconfig.build.json");
}

// --- the audit --------------------------------------------------------------

async function gate(name, body) {
  try {
    const facts = await body();
    return { name, status: "PASS", reason: "", facts: facts ?? {} };
  } catch (error) {
    if (error instanceof PendingSeam) {
      return { name, status: "PENDING", reason: error.message, facts: error.facts };
    }
    return { name, status: "FAIL", reason: error?.message ?? String(error),
      facts: error?.facts ?? {} };
  }
}

/**
 * The perturbation proof: the journal gate's predicate must reject a duplicated
 * `prune-withheld` line, and the durable gate's must reject a pass that was not
 * handed the persisted ids. The restored runs must green again.
 */
async function perturbationProof(build) {
  const cases = [];
  const journal = await withheldJournalCase({ build });
  const journalPerturbed = await withheldJournalCase({ build, duplicateWithheldLine: true });
  cases.push({
    name: "positive: the prune-withheld journal count",
    perturbedRed: !withheldJournalAgrees(journalPerturbed),
    restoredOk: withheldJournalAgrees(journal),
  });

  const durable = await durableCase({ build, useDurable: true, includeChanged: false });
  const durablePerturbed = await durableCase({ build, useDurable: false, includeChanged: false });
  cases.push({
    name: "negative: the durable withheld re-ask",
    perturbedRed: !durableNoReaskAgrees(durablePerturbed),
    restoredOk: durableNoReaskAgrees(durable),
  });

  const caught = cases.every(entry => entry.perturbedRed && entry.restoredOk);
  return { verdict: caught ? "caught" : "not-caught", cases };
}

/**
 * Runs every gate once and the perturbation proof first. `green` means "no gate
 * FAILed and the proof caught every perturbation"; PENDING gates do not make it
 * red, but they are counted and named.
 */
export async function runAudit() {
  const build = buildFacts();
  let selfCheck;
  try {
    selfCheck = await perturbationProof(build);
  } catch (error) {
    selfCheck = { verdict: "error", cases: [], reason: error?.message ?? String(error) };
  }
  const gates = [];
  gates.push(await gate(GATE_NAMES.build, async () => {
    if (build.missingInSource.length > 0) {
      pending(`product seam: the source tree does not declare the mount seam in`
        + ` ${build.missingInSource.join(", ")}; the audit cannot stand on a seam`
        + " that has not landed");
    }
    if (build.stale.length > 0) {
      refuse("audit-build-stale",
        `the dist under audit predates the source tree (source declares ${build.stale.join(", ")};`
        + " the dist does not); run npm run build -w @cremator/core and"
        + " npx tsc -p tsconfig.build.json, then re-run");
    }
    return build;
  }));
  gates.push(await gate(GATE_NAMES.withheldJournal, async () => {
    const facts = await withheldJournalCase({ build });
    requireFact(withheldJournalAgrees(facts), "audit-withheld-journal",
      "the mount did not journal one prune-withheld line per withheld verdict,"
      + ` or the per-kind withheldCount disagrees (lines ${String(facts.lines.length)},`
      + ` expected ${String(facts.expected.length)})`);
    return facts;
  }));
  gates.push(await gate(GATE_NAMES.withheldOnly, async () => {
    const facts = await withheldOnlyCase({ build });
    requireFact(withheldOnlyAgrees(facts), "audit-withheld-only",
      "a pass whose only verdicts are withheld did not skip as no-removals"
      + ` (skip ${String(facts.skipReason)}, engine calls ${String(facts.engineCalls)},`
      + ` ledger rows ${String(facts.ledgerEvents)})`);
    return facts;
  }));
  gates.push(await gate(GATE_NAMES.durable, async () => {
    const facts = await durableCase({ build, useDurable: true, includeChanged: true });
    requireFact(durableNoReaskAgrees(facts), "audit-durable-reask",
      "a second pass over the same snapshot re-asked an unchanged withheld unit,"
      + " or the durable ids did not round-trip");
    requireFact(durableChangedBodyAgrees(facts), "audit-durable-changed",
      "a changed arguments body did not mint a new id and get asked again");
    return facts;
  }));
  gates.push(await gate(GATE_NAMES.mixedApply, async () => {
    const facts = await mixedApplyCase({ build });
    requireFact(mixedApplyAgrees(facts), "audit-mixed-apply",
      "the tool result's removal, receipt or recall was disturbed by the withheld verdicts");
    return facts;
  }));
  gates.push(await gate(GATE_NAMES.rows, async () => {
    const facts = await rowsCase({ build });
    requireFact(rowsAgree(facts), "audit-rows",
      "a row's bytes differ from its kind's rule (arguments one-line quotes,"
      + " reasoning turn/step, or the shipped 100-line result row)");
    return facts;
  }));
  gates.push(await gate(GATE_NAMES.passRows, async () => {
    const facts = await passRowsCase({ build });
    requireFact(passRowsAgree(facts), "audit-pass-rows",
      "planPrunePass's scope rows differ from the builder's declared bytes");
    return facts;
  }));

  const summary = {
    pass: gates.filter(entry => entry.status === "PASS").length,
    pending: gates.filter(entry => entry.status === "PENDING").length,
    fail: gates.filter(entry => entry.status === "FAIL").length,
  };
  const green = summary.fail === 0 && selfCheck.verdict === "caught";
  return {
    audit: AUDIT_NAME,
    offline: true,
    build,
    selfCheck,
    gates,
    summary,
    green,
  };
}

// --- CLI --------------------------------------------------------------------

const USAGE = [
  "usage: expanded-scope-mount-audit.mjs [--self-check] [--json] [--quiet]",
  "       --self-check  print each perturbation: the red run and the restored run",
  "       --json        also print the machine record",
  "       --quiet       print only the summary line",
  "No network, no key, no provider call. Build first:",
  "  npm run build -w @cremator/core && npx tsc -p tsconfig.build.json",
].join("\n");

/** The human report: one line per gate, PENDING with its named reason. */
export function reportLinesOf(record, { quiet = false, selfCheck = false } = {}) {
  const lines = [];
  if (!quiet) {
    lines.push(`[audit] ${record.audit}; offline (no provider call); build`
      + ` stale=${JSON.stringify(record.build.stale)},`
      + ` missingInSource=${JSON.stringify(record.build.missingInSource)},`
      + ` readWithheldExport=${String(record.build.distExportsReadWithheld)}`);
    for (const entry of record.gates) {
      const suffix = entry.status === "PASS" ? "" : `: ${entry.reason}`;
      lines.push(`${entry.status} - ${entry.name}${suffix}`);
    }
    for (const entry of record.selfCheck.cases) {
      lines.push(`PERTURB - ${entry.name}: ${entry.perturbedRed ? "RED (caught)" : "GREEN (not caught)"};`
        + ` restore ${entry.restoredOk ? "OK" : "RED"}`);
    }
    if (record.selfCheck.verdict !== "caught") {
      lines.push(`SELF-CHECK - RED: ${record.selfCheck.reason
        ?? "one perturbation was not caught; the audit may not be green"}`);
    }
    if (selfCheck) {
      for (const entry of record.gates.filter(candidate => candidate.facts !== undefined
        && Object.keys(candidate.facts).length > 0)) {
        lines.push(`[facts] ${entry.name} ${JSON.stringify(entry.facts)}`);
      }
    }
  }
  lines.push(`[summary] pass ${String(record.summary.pass)}, pending ${String(record.summary.pending)},`
    + ` fail ${String(record.summary.fail)}; perturbs caught ${String(record.selfCheck.cases
      .filter(entry => entry.perturbedRed && entry.restoredOk).length)}/${String(record.selfCheck.cases.length)};`
    + ` AUDIT ${record.green ? "GREEN" : "RED"}`);
  return lines;
}

/**
 * The launcher. `io.out` receives every line; the record is returned so the
 * test file can assert without parsing text. Exit code 0 when green (PENDING
 * allowed), 1 otherwise.
 */
export async function main(argv, io = {}) {
  const out = io.out ?? (text => process.stdout.write(text));
  let values;
  try {
    ({ values } = parseDevArgs(argv, {
      options: optionsOf([
        ["--self-check", "boolean"], ["--json", "boolean"], ["--quiet", "boolean"],
      ]),
      refuse: message => refuse("audit-args", message),
      usage: () => USAGE,
      help: USAGE,
      prefix: "expanded-scope-mount-audit.mjs: ",
    }));
  } catch (error) {
    refuse("audit-args", error?.message ?? String(error));
  }
  const record = await runAudit();
  for (const line of reportLinesOf(record, {
    quiet: values.quiet === true, selfCheck: values.selfCheck === true,
  })) out(`${line}\n`);
  if (values.json === true) out(`${JSON.stringify(record, null, 2)}\n`);
  return record.green ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => process.exit(code)).catch(error => {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exit(2);
  });
}
