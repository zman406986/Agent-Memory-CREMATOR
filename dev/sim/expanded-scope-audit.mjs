#!/usr/bin/env node
/**
 * The expanded-scope product-seam audit (ISSUE-656; ADR-0079, ADR-0080, ADR-0081).
 *
 * This lane exists because the shipped experiment lane cannot fail: it never
 * reaches the guard, the ledger or the host (`docs/plans/2026-11-28-expanded-scope-dsh/
 * design.md` §Top risks 7). Every case here drives the real seam and nothing else:
 *
 *   tracker  = the shipped `UnitTracker` over a real `SessionSnapshot`
 *   table    = `planPrunePass` numbering the ask rows
 *   answers  = `applyPruneAnswers` reading one wire answer text
 *   verdicts = `VerdictTracker` + `planVerdictApplication`
 *   guard    = the shipped `Guard`
 *   store    = `SqliteLedger` + `FileBlobStore` in a temp directory
 *   apply    = `applyValidatedRevert` on a fake `DshRevertSession`
 *   recall   = `SqliteLedger.recall(id)`, compared byte for byte
 *
 * The three gate classes:
 *
 * 1. Baseline, must pass today: an above-bar tool result is forgotten whole or
 *    partially kept, and its receipt bytes, kept-line re-emit and recall round
 *    trip are all compared to independently derived values. This proves the
 *    harness can turn green honestly.
 * 2. New kinds, expected RED until the parallel implementer lands the
 *    withheld pipeline: a tool-call-arguments and an assistant-reasoning unit
 *    are enumerated, tabled and judged, then their verdicts must be WITHHELD —
 *    never in `removals`, no receipt, no recall id, no ledger row. Until
 *    `PrunePassApplication.withheld` exists these gates report PENDING with a
 *    named missing seam, never PASS and never a silent skip.
 * 3. Negatives, each refused by name by the shipped seam: an arguments node
 *    named as a removal source is `unknown-source`; two removals on one result
 *    node are `conflicting-operations`; an assistant-message span is refused
 *    `assistant-replacement`/`unsupported-content`; a withheld verdict forced
 *    into `removals` is refused by the guard; a changed body mints a new unit
 *    id; a stale answer for an old id is `unknown-unit`.
 *
 * Non-vacuity: `runAudit` always runs the perturbation proof first. One
 * positive case is tampered at the host append and one negative case is given a
 * legitimate source node; the same predicates that green the gates must red on
 * those perturbed runs, then the unperturbed runs must green again. The audit
 * cannot report green without that proof (`--self-check` prints each perturb).
 *
 * Offline by construction: no socket, no key, no provider call. A temp sqlite
 * file and blob directory live under the OS temp root and are removed.
 *
 * Precondition: `@cremator/core` and the root package are built from the tree
 * being audited. A stale `dist` is a named FAIL telling you to run
 * `npm run build -w @cremator/core`, because measuring an old build would label
 * a landed product change as a missing seam.
 *
 * Run by hand:
 *
 *   npm run build -w @cremator/core
 *   node dev/sim/expanded-scope-audit.mjs [--self-check] [--json]
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FileBlobStore, Guard, SqliteLedger, UnitTracker, VerdictTracker,
  applyPruneAnswers, fromBytes, planPrunePass, planVerdictApplication, receiptLine,
  sha256Sync, toBytes,
} from "@cremator/core";
import {
  applyValidatedRevert, partialKeepsFromArchives, revertPlanSha256,
} from "cremator-dsh";
import { optionsOf, parseDevArgs } from "../shared/args.mjs";

/** The audit's own name; every record carries it. */
export const AUDIT_NAME = "expanded-scope-dsh-seam";
/** The three statuses a gate may report. */
export const GATE_STATUSES = Object.freeze(["PASS", "PENDING", "FAIL"]);
/** Every gate's stable name, so a report can be diffed between runs. */
export const GATE_NAMES = Object.freeze({
  build: "build: the dist under audit declares the seams the source declares",
  whole: "baseline: a tool result is forgotten whole, receipted, applied and recalled",
  keep: "baseline: a tool result is partially kept, kept lines re-emitted and recalled",
  arguments: "new-kind: tool-call arguments are tabled and their verdict is withheld",
  reasoning: "new-kind: assistant reasoning is tabled and its verdict is withheld",
  argsSource: "negative: an arguments unit named as a removal source is unknown-source",
  twoOnOne: "negative: two removals on one result node are conflicting-operations",
  assistantSpan: "negative: an assistant-message span is refused by the host seam",
  withheldLeak: "negative: a withheld verdict forced into removals is refused by the guard",
  changedBody: "negative: a changed body mints a new unit id",
  staleAnswer: "negative: a stale answer for an old id is unknown-unit",
});

const SESSION = "sim:expanded-scope-audit";
const BAR_BYTES = 8;
const FIXTURE_PATH = "src/sim-fixture.ts";
const WINDOW_TOKENS = 200_000;

/**
 * The product config this audit validates under. Only `protocol.barBytes` is
 * read by the tracker's arithmetic here; the rest keeps the guard's own input
 * check satisfied without turning on any lane that would change the case.
 */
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
 * it cannot rewrite history. The scope kinds' withholding rests on that last
 * false value, so the audit validates under the real declaration.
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

const SIX_LINES_BODY = [
  "line 1",
  "line 2 — with a dash",
  "line 3 is kept",
  "line 4 is kept too",
  "line 5 goes",
  "line 6 goes",
].join("\n");

const ARGUMENTS_BODY = '{"path":"src/sim-fixture.ts","pattern":"TODO","limit":40}';
const REASONING_BODY = [
  "the call found the fixture path in the index",
  "the second thought names no tool and no result",
  "a third thought line",
].join("\n");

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
      target: null,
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
  id = "arguments-1", callId = "call-1", parentMessageNodeId = "assistant-1", step = 1,
} = {}) {
  const bytes = toBytes(body);
  return {
    id,
    kind: "tool-call-arguments",
    turnOrdinal: 1,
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
  id = "reasoning-1", parentMessageNodeId = "assistant-1", step = 1,
} = {}) {
  const bytes = toBytes(body);
  return {
    id,
    kind: "assistant-reasoning",
    turnOrdinal: 1,
    stepOrdinal: step,
    bytes,
    sha256: sha256Sync(bytes),
    byteLength: bytes.byteLength,
    parentMessageNodeId,
    blockOrdinals: [0],
  };
}

/** A snapshot with the shipped shape: surface-aligned nodes, optional scope nodes. */
function snapshotOf({ sessionId = SESSION, nodes, scopeNodes = [], revision = "revision-1" }) {
  return {
    sessionId,
    revision,
    currentTurnOrdinal: 2,
    completedThroughTurnOrdinal: 1,
    currentStepOrdinal: 2,
    nodes,
    ...(scopeNodes.length === 0 ? {} : { scopeNodes }),
    cache: { kind: "warm", watermarkNodeIndex: 0 },
    retentionEvidence: [],
  };
}

/** The baseline scene: one assistant call, one above-bar result, no scope nodes. */
function baselineScene({ sessionId = SESSION, body, verdict }) {
  const result = resultNodeOf(body);
  const assistant = assistantNodeOf({ toolCallIds: [result.callId] });
  const snapshot = snapshotOf({ sessionId, nodes: [assistant, result] });
  return { snapshot, result, assistant, surface: surfaceOf(snapshot), nodes: [result] };
}

/** The expanded scene: the same result plus one arguments and one reasoning node. */
function expandedScene() {
  const result = resultNodeOf(UNICODE_BODY);
  const assistant = assistantNodeOf({ toolCallIds: [result.callId] });
  const args = argumentsNodeOf(ARGUMENTS_BODY, { callId: result.callId });
  const reasoning = reasoningNodeOf(REASONING_BODY);
  const snapshot = snapshotOf({
    nodes: [assistant, result], scopeNodes: [args, reasoning],
  });
  return { snapshot, result, assistant, args, reasoning, surface: surfaceOf(snapshot),
    nodes: [result] };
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

/** One `forgetall` answer over every row of a pass, keyed by its own index. */
function allForgetallAnswer(rows) {
  const answer = {};
  for (const row of rows) {
    answer[row.index] = { forgetall: `audit row ${String(row.index)}` };
  }
  return JSON.stringify(answer);
}

/** One wire answer for a single row, in the shipped parser's shape. */
function singleAnswer(index, verdict) {
  if (verdict.action === "forgetall") {
    return JSON.stringify({ [index]: { forgetall: verdict.summary ?? "" } });
  }
  if (verdict.action === "keeplines") {
    return JSON.stringify({
      [index]: { keeplines: [...verdict.ranges.map(range => [range.from, range.to]), "kept the middle"] },
    });
  }
  refuse("audit-fixture-unsupported", `an answer action ${String(verdict.action)} is not modeled`);
}

/**
 * The kept lines' text, derived from the input body and the kept line span, so
 * the re-emit comparison never reads the archive it is meant to check.
 */
function keptLinesTextOf(body, from, to) {
  const lines = body.split("\n");
  const head = lines.slice(from - 1, to).join("\n");
  return to < lines.length ? `${head}\n` : head;
}

/** A fake dsh host log: splices the surface exactly like the host's replace. */
class RevertHost {
  #surface;
  #nextSeq;
  #tamperReceipt;
  appends = [];

  constructor(surface, { tamperReceipt = false } = {}) {
    this.#surface = surface.map(node => ({ ...node }));
    this.#nextSeq = this.#surface.reduce((max, node) => Math.max(max, node.seq + 1), 0);
    this.#tamperReceipt = tamperReceipt;
  }

  surface() { return this.#surface; }

  nextSeq() { return this.#nextSeq; }

  append(type, data, intent) {
    const seq = this.#nextSeq;
    this.#nextSeq += 1;
    const planned = contentBlocksOf(data);
    const blocks = this.#tamperReceipt && planned.length > 0
      ? planned.map((block, index) => (index === planned.length - 1 && block.type === "text"
        ? { ...block, text: flipFirstCharacter(block.text) }
        : { ...block }))
      : planned.map(block => ({ ...block }));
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

/** One character changed, so a one-byte receipt drift is red and named. */
function flipFirstCharacter(text) {
  if (text.length === 0) return "X";
  return `${text[0] === "x" ? "y" : "x"}${text.slice(1)}`;
}

// --- ledger -----------------------------------------------------------------

/**
 * Opens the real durable pair in a temp directory, runs `body`, and closes and
 * removes the directory whatever the body did. A failure to clean up is
 * reported after the body's own error, never instead of it.
 */
async function withTempLedger(body) {
  const root = mkdtempSync(join(tmpdir(), "racoons-expanded-audit-"));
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

// --- guard helpers ----------------------------------------------------------

/** A fresh guard per case: no case may inherit another case's bound session. */
function freshGuard() {
  return new Guard({
    ledger: NO_LEDGER,
  });
}

/** The guard's receipt for one prune document and one plan set. */
async function validatePrune({ scene, document, plans, eventId }) {
  return freshGuard().validate({
    input: {
      kind: "prune",
      eventId,
      round: 1,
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

// --- the apply + recall path shared by the positive cases -------------------

/**
 * One approved document through the whole apply path: guard, receipt, host
 * append, kept-line re-emit and the real ledger recall. The returned facts are
 * raw observations; the caller's predicate decides green or red.
 */
async function applyDocumentAndRecall({
  scene, units, document, expectedKeptText, round = 1, tamperReceipt = false, eventId,
}) {
  const plan = planOfDocument({ scene, units, document, round });
  const validation = await validatePrune({ scene, document, plans: [plan], eventId });
  requireFact(validation.ok === true, "audit-guard-refused",
    `the guard refused an approved document: ${codesOf(validation).join(", ")}`);
  const application = validation.application;
  requireFact(application.archives.length === 1, "audit-archive-count",
    `expected one archive, got ${String(application.archives.length)}`);
  requireFact(application.appendRecords.length === 1, "audit-receipt-count",
    `expected one receipt, got ${String(application.appendRecords.length)}`);
  requireFact(application.revert !== undefined, "audit-revert-missing",
    "a verdict application must carry its approved revert");

  const partial = partialKeepsFromArchives(application.archives);
  requireFact(partial.status === "derived", "audit-partial-keeps",
    `the archived partial keeps are unusable: ${partial.status === "invalid" ? partial.detail : ""}`);

  const host = new RevertHost(scene.surface, { tamperReceipt });
  const outcome = applyValidatedRevert(host, application.revert,
    application.appendRecords, partial);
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
    return {
      text: fromBytes(record.parts[0].bytes),
      bytes: record.parts[0].bytes,
      spans: record.parts[0].removedRanges.length,
      spanRanges: record.parts[0].removedRanges.map(span => ({ ...span.range })),
      sessionId: record.manifest.sessionId,
    };
  });

  return {
    appendCount: host.appends.length,
    appendType: appended.type,
    archiveCount: application.archives.length,
    archiveRemovalIds: application.archives.map(archive => archive.removalId),
    appendRecords: application.appendRecords.length,
    recallId,
    expectedReceipt,
    appendedReceipt: receiptText,
    keptText,
    expectedKeptText,
    recalledText: recalled.text,
    recalledSpans: recalled.spans,
    recalledSpanRanges: recalled.spanRanges,
    recalledSession: recalled.sessionId,
    bodyText: fromBytes(scene.result.bytes),
  };
}

/**
 * The baseline gate's one predicate. `runAudit`'s self-check tampering feeds a
 * facts object with a one-character receipt drift; the same function must turn
 * red on it.
 */
export function baselineAgrees(facts) {
  return facts.appendCount === 1
    && facts.appendType === "tool/result"
    && facts.archiveCount === 1
    && facts.appendRecords === 1
    && facts.appendedReceipt === facts.expectedReceipt
    && facts.recalledText === facts.bodyText
    && facts.keptText === facts.expectedKeptText
    && typeof facts.recallId === "string"
    && facts.expectedReceipt.includes(facts.recallId);
}

// --- gate 1: the baseline ---------------------------------------------------

/**
 * One tool result through the shipped path. `forgetall` removes the whole
 * body; `keeplines` keeps lines 3-4 and re-emits exactly those bytes before the
 * receipt. The ledger stores the original body either way.
 */
async function baselineCase({ verdict, body, tamperReceipt = false, eventId, assertBytes = true }) {
  const scene = baselineScene({ body, verdict });
  const units = new UnitTracker({ sessionId: SESSION, barBytes: BAR_BYTES }).units(scene.snapshot);
  requireFact(units.length === 1, "audit-baseline-units",
    `the baseline fixture must mint exactly one unit, got ${String(units.length)}`);
  const unit = units[0];
  requireFact(unit.kind === "tool-result", "audit-baseline-kind",
    `the baseline unit must be a tool result, got ${unit.kind}`);
  requireFact(unit.apply === undefined, "audit-baseline-withheld",
    "a tool-result unit must stay removable");

  const pass = planPrunePass({
    units, nodes: scene.nodes, episodes: [], round: 1, classes: {},
  });
  requireFact(pass.askRows.length === 1 && pass.askRows[0].index === 1,
    "audit-baseline-rows", "the baseline pass must number one row starting at 1");

  const document = applyPruneAnswers(pass, [singleAnswer(1, verdict)], {
    indices: [1], stamps: pass.stamps,
  });
  requireFact(document.removals.length === 1, "audit-baseline-removals",
    `the answer must produce one removal, got ${String(document.removals.length)}`);
  requireFact(document.refused.length === 0, "audit-baseline-refused",
    `the answer must be read, not refused: ${document.refused[0]?.code ?? ""}`);

  const expectedKeptText = verdict.action === "keeplines"
    ? keptLinesTextOf(body, verdict.ranges[0].from, verdict.ranges[0].to)
    : "";
  const facts = await applyDocumentAndRecall({
    scene, units, document, expectedKeptText, round: pass.round, tamperReceipt, eventId,
  });
  if (assertBytes) {
    requireFact(baselineAgrees(facts), "audit-baseline-bytes",
      "the baseline receipt, kept lines or recall bytes differ from their independent derivation");
  }
  if (verdict.action === "keeplines") {
    requireFact(facts.recalledSpans === 2, "audit-baseline-spans",
      `keeping lines 3-4 removes two spans, got ${String(facts.recalledSpans)}`);
  } else {
    // A whole removal archives the whole body as one removed span; recall
    // restores it from the part's bytes, and the span's own hash is re-verified.
    requireFact(facts.recalledSpans === 1, "audit-baseline-spans",
      `a whole removal carries one removed span, got ${String(facts.recalledSpans)}`);
    const span = facts.recalledSpanRanges[0];
    requireFact(span?.startByte === 0 && span?.endByteExclusive === toBytes(body).byteLength,
      "audit-baseline-spans",
      `a whole removal's span must cover the whole body, got ${JSON.stringify(span)}`);
  }
  return facts;
}

// --- gate 2: the two new kinds ---------------------------------------------

/**
 * One expanded pass: the result and both scope units are enumerated and tabled;
 * every row is answered `forgetall`. The two scope verdicts must be withheld.
 *
 * Before the withheld pipeline lands this is PENDING and says exactly what is
 * missing and what the leak costs: the scope verdicts land in `removals`, and
 * the guard refuses the whole document because neither scope node is in
 * `snapshot.nodes`, so the tool result's removal is lost too.
 */
async function expandedCase({ scene, kind }) {
  const units = new UnitTracker({ sessionId: SESSION, barBytes: BAR_BYTES }).units(scene.snapshot);
  const kinds = units.map(unit => unit.kind).sort();
  const target = units.find(unit => unit.kind === kind);
  if (target === undefined) {
    pending(`product seam: UnitTracker mints no unit from SessionSnapshot.scopeNodes`
      + ` (units: ${kinds.join(", ") || "none"}); packages/core/src/units/tracker.ts`
      + " must admit the declared scope kinds (ADR-0079 §Decision 1)", { units: units.length });
  }
  requireFact(target.apply === "withheld", "audit-withheld-declared",
    `the ${kind} unit does not declare apply "withheld"`);

  const pass = planPrunePass({
    units,
    nodes: scene.nodes,
    transcriptNodes: [...scene.snapshot.nodes, ...(scene.snapshot.scopeNodes ?? [])],
    episodes: [],
    round: 1,
    classes: {},
  });
  const row = pass.askRows.find(candidate => candidate.unit.id === target.id);
  if (row === undefined) {
    refuse("audit-not-tabled",
      `the ${kind} unit is not an ask row (rows: ${String(pass.askRows.length)})`);
  }

  const document = applyPruneAnswers(pass, [allForgetallAnswer(pass.askRows)], {
    indices: pass.askRows.map(candidate => candidate.index),
    stamps: pass.stamps,
  });
  const refusal = document.refused.find(entry => entry.unitId === target.id);
  requireFact(refusal === undefined, "audit-verdict-refused",
    `the ${kind} verdict was refused ${refusal?.code ?? ""}: ${refusal?.message ?? ""}`);

  const facts = {
    unitKind: kind,
    unitId: target.id,
    tabledAt: row.index,
    askRows: pass.askRows.length,
    unitsSeen: kinds,
  };
  const leaked = document.removals.filter(entry => entry.unitId === target.id);
  if (!hasOwn(document, "withheld") || !Array.isArray(document.withheld)) {
    const leakedPlan = planOfDocument({ scene, units: pass.units, document, round: pass.round });
    const validation = await validatePrune({
      scene, document, plans: [leakedPlan], eventId: `audit:leak:${kind}`,
    });
    const guardCodes = codesOf(validation);
    pending("product seam: PrunePassApplication carries no withheld list"
      + " (packages/core/src/prune/pass-merge.ts; ADR-0079 §Decision 5, design §3)."
      + ` The ${kind} verdict landed in removals (${String(leaked.length)}); the guard`
      + ` then refuses the whole document with ${guardCodes.join(", ") || "no code"}`
      + ` (${String(validation.ok ? 0 : validation.issues.length)} issue(s))`
      + " because a scope node is not in snapshot.nodes, so the tool result's removal"
      + " is lost with it. Nothing was applied.",
    { ...facts, leakedRemovals: leaked.length, guardCodes, guardOk: validation.ok });
  }

  const entry = document.withheld.find(candidate => candidate.unitId === target.id);
  if (entry === undefined) {
    refuse("audit-withheld-lost",
      leaked.length > 0
        ? `the ${kind} verdict reached removals although a withheld list exists`
        : `the ${kind} verdict is in neither removals nor withheld: the answer was lost`);
  }
  requireFact(entry.kind === kind, "audit-withheld-shape",
    `the withheld entry names kind ${String(entry.kind)}, expected ${kind}`);
  requireFact(entry.action === "forgetall", "audit-withheld-shape",
    `the withheld entry names action ${String(entry.action)}, expected forgetall`);
  requireFact(entry.answeredInRound === pass.round, "audit-withheld-shape",
    `the withheld entry answers round ${String(entry.answeredInRound)}, expected ${String(pass.round)}`);
  requireFact(leaked.length === 0, "audit-withheld-leaked",
    `the ${kind} verdict is still in removals`);
  requireFact(document.kept.includes(target.id), "audit-withheld-kept",
    "a withheld unit's bytes stay, so kept must still name it");

  // The removable remainder still travels the whole product path.
  const removable = pass.units.filter(unit => unit.apply !== "withheld");
  const factsOfApply = await applyDocumentAndRecall({
    scene, units: removable, document, expectedKeptText: "",
    round: pass.round, eventId: `audit:withheld:${kind}`,
  });
  requireFact(baselineAgrees(factsOfApply), "audit-withheld-baseline",
    "the tool result's removal was disturbed by the withheld verdicts");
  requireFact(!factsOfApply.archiveRemovalIds.includes(target.id), "audit-withheld-archived",
    `a withheld unit must have no archive, receipt or recall id; found ${target.id} in the archives`);

  return {
    ...facts,
    withheldListed: true,
    withheldEntries: document.withheld.length,
    leakedRemovals: 0,
    guardOk: true,
    recallId: factsOfApply.recallId,
    archives: factsOfApply.archiveCount,
    trustedTheResult: factsOfApply.recalledText === factsOfApply.bodyText,
    receiptBytes: factsOfApply.appendedReceipt.length,
  };
}

// --- gate 3: the negatives --------------------------------------------------

/** A synthetic removal document naming one unit, with a plan over that unit. */
function syntheticDocumentFor(unit) {
  return {
    removals: [{
      unitId: unit.id, origin: "l2", action: "forgetall", summary: null, answeredInRound: 1,
    }],
    kept: [],
    refused: [],
    rejected: [],
    cancellations: [],
  };
}

/**
 * The guard's refusal when a removal names a node the snapshot does not hold.
 * `source` decides which unit is named: `"scope"` is the arguments node (the
 * negative), `"result"` is a legitimate tool result (the self-check perturbation).
 */
async function syntheticSourceCase({ source }) {
  const scene = expandedScene();
  const units = new UnitTracker({ sessionId: SESSION, barBytes: BAR_BYTES }).units(scene.snapshot);
  const scopeUnit = units.find(unit => unit.kind === "tool-call-arguments");
  const resultUnit = units.find(unit => unit.kind === "tool-result");
  if (scopeUnit === undefined) {
    pending("product seam: UnitTracker mints no unit from SessionSnapshot.scopeNodes,"
      + " so a scope node cannot be named as a synthetic removal source");
  }
  requireFact(resultUnit !== undefined, "audit-fixture-missing", "the scene must carry a result unit");
  const target = source === "scope" ? scopeUnit : resultUnit;
  const document = syntheticDocumentFor(target);
  const plan = planOfDocument({ scene, units: [target], document, round: 1 });
  const validation = await validatePrune({ scene, document, plans: [plan], eventId: `audit:source:${source}` });
  return { validation, scopeNodeId: scene.args.id, resultNodeId: scene.result.id, targetId: target.id };
}

/**
 * The unknown-source gate's predicate: refused, and the refusal names the scope
 * node. A known source must not satisfy it.
 */
export function unknownSourceAgrees(caseResult) {
  if (caseResult.validation.ok) return false;
  return caseResult.validation.issues.some(issue =>
    issue.code === "unknown-source" && issue.nodeId === caseResult.scopeNodeId);
}

/** Two removals on one result node, from one plan that the guard must refuse. */
async function twoOnOneNodeCase() {
  const scene = baselineScene({ body: UNICODE_BODY, verdict: { action: "forgetall" } });
  const units = new UnitTracker({ sessionId: SESSION, barBytes: BAR_BYTES }).units(scene.snapshot);
  const pass = planPrunePass({ units, nodes: scene.nodes, episodes: [], round: 1, classes: {} });
  const document = applyPruneAnswers(pass, [singleAnswer(1, { action: "forgetall", summary: "twice" })],
    { indices: [1], stamps: pass.stamps });
  const plan = planOfDocument({ scene, units, document, round: pass.round });
  const first = plan.removals[0];
  const firstNote = plan.notes[0];
  const firstOperation = plan.operations[0];
  requireFact(first !== undefined && firstNote !== undefined && firstOperation !== undefined,
    "audit-fixture-missing", "the baseline plan must carry one removal, note and operation");
  const duplicateRemovalId = `${first.id}:second`;
  const duplicateNoteId = `${firstNote.id}:second`;
  const hostile = {
    ...plan,
    removals: [first, { ...first, id: duplicateRemovalId }],
    notes: [firstNote, { ...firstNote, id: duplicateNoteId, removalId: duplicateRemovalId }],
    operations: [firstOperation,
      { ...firstOperation, removalId: duplicateRemovalId, noteId: duplicateNoteId }],
  };
  const validation = await validatePrune({ scene, document, plans: [hostile], eventId: "audit:two-on-one" });
  return { validation, resultNodeId: scene.result.id };
}

/** A hostile approved revert whose cut lands on the assistant message. */
function assistantSpanCase() {
  const text = (value) => ({ type: "text", text: value });
  const surface = [
    {
      id: "system-1", seq: 0, type: "system/message", blocks: [text("system prompt")],
      data: { message: { role: "system", content: [text("system prompt")] } },
    },
    {
      id: "assistant-1", seq: 1, type: "assistant/message",
      blocks: [text("reading the fixture"), { type: "tool-call", id: "call-1" }],
      data: { message: { role: "assistant", content: [text("reading the fixture")] } },
    },
    {
      id: "result-1", seq: 2, type: "tool/result", blocks: [text(UNICODE_BODY)],
      callId: "call-1",
      data: { message: { role: "tool", toolCallId: "call-1", content: [text(UNICODE_BODY)] } },
    },
  ];
  // The cut is the assistant at index 1; the result stays a survivor after it.
  const sealed = {
    unitIds: ["unit:sha256:" + "0".repeat(64)],
    cutIndex: 1,
    survivors: ["result-1"],
    appends: [{ afterNodeId: "system-1", noteId: "receipt:hostile" }],
    perNode: [{ nodeId: "assistant-1", noteId: "receipt:hostile" }],
    cost: { cutIndex: 1, freedBytes: 10, keptBytes: 0, receiptBytes: 12, netFreedBytes: 10 },
    baseRevision: "revision-1",
  };
  const revert = { ...sealed, planSha256: revertPlanSha256(sealed) };
  const receiptText = "[not retained] hostile span";
  const receipt = {
    recordId: "receipt:hostile", bytes: toBytes(receiptText), sha256: shaText(receiptText),
  };
  const host = new RevertHost(surface);
  const outcome = applyValidatedRevert(host, revert, [receipt]);
  return { outcome, appends: host.appends.length,
    detail: outcome.status === "refused" ? outcome.detail : "" };
}

/**
 * The document the pass produced, with a withheld verdict forced back into
 * `removals`: the exact leak the guard must refuse. When the product already
 * withholds, the entry is moved by hand so the gate still exercises the guard;
 * when it does not, the document is already the leaked shape.
 */
async function withheldLeakCase() {
  const scene = expandedScene();
  const units = new UnitTracker({ sessionId: SESSION, barBytes: BAR_BYTES }).units(scene.snapshot);
  const scopeUnit = units.find(unit => unit.kind === "tool-call-arguments");
  if (scopeUnit === undefined) {
    pending("product seam: UnitTracker mints no unit from SessionSnapshot.scopeNodes,"
      + " so no withheld verdict exists to leak");
  }
  const pass = planPrunePass({
    units,
    nodes: scene.nodes,
    transcriptNodes: [...scene.snapshot.nodes, ...(scene.snapshot.scopeNodes ?? [])],
    episodes: [],
    round: 1,
    classes: {},
  });
  const document = applyPruneAnswers(pass, [allForgetallAnswer(pass.askRows)], {
    indices: pass.askRows.map(candidate => candidate.index),
    stamps: pass.stamps,
  });
  const leakedRemoval = document.removals.find(entry => entry.unitId === scopeUnit.id)
    ?? { unitId: scopeUnit.id, origin: "l2", action: "forgetall", summary: null, answeredInRound: 1 };
  const leakedDocument = {
    ...document,
    removals: [...document.removals.filter(entry => entry.unitId !== scopeUnit.id), leakedRemoval],
    ...(hasOwn(document, "withheld")
      ? { withheld: document.withheld.filter(entry => entry.unitId !== scopeUnit.id) }
      : {}),
  };
  const leakedUnits = [...pass.units];
  const plan = planOfDocument({ scene, units: leakedUnits, document: leakedDocument, round: pass.round });
  const validation = await validatePrune({
    scene, document: leakedDocument, plans: [plan], eventId: "audit:withheld-leak",
  });
  return { validation, scopeNodeId: scene.args.id };
}

/** One changed body, one unchanged body, through the tracker's own id rule. */
function changedBodyCase() {
  const unitsOf = body => new UnitTracker({ sessionId: SESSION, barBytes: BAR_BYTES })
    .units(snapshotOf({ nodes: [assistantNodeOf()], scopeNodes: [argumentsNodeOf(body)] }));
  const before = unitsOf(ARGUMENTS_BODY);
  const again = unitsOf(ARGUMENTS_BODY);
  const changed = unitsOf(`${ARGUMENTS_BODY} `);
  if (before.length !== 1 || again.length !== 1 || changed.length !== 1) {
    pending("product seam: UnitTracker mints no unit from SessionSnapshot.scopeNodes,"
      + " so unit-id stability cannot be audited");
  }
  const reasoningOf = body => new UnitTracker({ sessionId: SESSION, barBytes: BAR_BYTES })
    .units(snapshotOf({ nodes: [assistantNodeOf()], scopeNodes: [reasoningNodeOf(body)] }));
  const reasoningBefore = reasoningOf(REASONING_BODY);
  const reasoningChanged = reasoningOf(`${REASONING_BODY}\nanother line`);
  if (reasoningBefore.length !== 1 || reasoningChanged.length !== 1) {
    pending("product seam: UnitTracker mints no unit from an assistant-reasoning node");
  }
  return {
    arguments: {
      sameId: before[0].id, repeatedId: again[0].id, changedId: changed[0].id,
      stable: before[0].id === again[0].id, changed: before[0].id !== changed[0].id,
    },
    reasoning: {
      originalId: reasoningBefore[0].id, changedId: reasoningChanged[0].id,
      changed: reasoningBefore[0].id !== reasoningChanged[0].id,
    },
  };
}

/** An answer minted against an old body judged in the new body's window. */
function staleAnswerCase() {
  const oldUnits = new UnitTracker({ sessionId: SESSION, barBytes: BAR_BYTES })
    .units(snapshotOf({ nodes: [assistantNodeOf()], scopeNodes: [argumentsNodeOf(ARGUMENTS_BODY)] }));
  const newUnits = new UnitTracker({ sessionId: SESSION, barBytes: BAR_BYTES })
    .units(snapshotOf({ nodes: [assistantNodeOf()],
      scopeNodes: [argumentsNodeOf(`${ARGUMENTS_BODY} changed`)] }));
  if (oldUnits.length !== 1 || newUnits.length !== 1) {
    pending("product seam: UnitTracker mints no unit from SessionSnapshot.scopeNodes,"
      + " so a stale answer has no old id to name");
  }
  const oldUnit = oldUnits[0];
  const newUnit = newUnits[0];
  requireFact(oldUnit.id !== newUnit.id, "audit-id-unchanged",
    "a changed body must mint a new unit id before a stale answer can be tested");
  const stale = new VerdictTracker({ units: newUnits, round: 1 })
    .judge({ unitId: oldUnit.id, action: "forgetall", summary: null, answeredInRound: 1 });
  const fresh = new VerdictTracker({ units: oldUnits, round: 1 })
    .judge({ unitId: oldUnit.id, action: "forgetall", summary: null, answeredInRound: 1 });
  return { staleStatus: stale.status, freshStatus: fresh.status, oldId: oldUnit.id, newId: newUnit.id };
}

// --- build freshness --------------------------------------------------------

/**
 * Whether the imported dist declares the seams the source tree declares. A
 * stale dist would make the new-kind gates report a missing product seam that
 * is in fact present in `packages/core/src`, so the source-declares-dist-does-
 * not direction is a named FAIL. The reverse direction (a dist built from a
 * dirty tree newer than a reverted source) is not claimed here.
 */
function buildFacts() {
  const coreEntry = fileURLToPath(import.meta.resolve("@cremator/core"));
  const importRoot = dirname(coreEntry);
  const read = path => (existsSync(path) ? readFileSync(path, "utf8") : "");
  // The lane's resolve hook maps package names (and their internal `.js` imports)
  // to TypeScript source, so the file that actually ran can be the `.ts` sibling
  // of the dist path. Read whichever exists; in the source lane the imported code
  // is the source tree, and the stale comparison is empty because nothing older
  // than the imported file exists to compare (ISSUE-999).
  const imported = path => {
    if (existsSync(path)) return path;
    const sourceSibling = path.replace(/\.js$/u, ".ts");
    return existsSync(sourceSibling) ? sourceSibling : path;
  };
  const srcTracker = fileURLToPath(new URL("../../packages/core/src/units/tracker.ts", import.meta.url));
  const srcMerge = fileURLToPath(new URL("../../packages/core/src/prune/pass-merge.ts", import.meta.url));
  const srcScope = read(srcTracker).includes("scopeNodes");
  const distScope = read(imported(join(importRoot, "units", "tracker.js"))).includes("scopeNodes");
  const srcWithheld = read(srcMerge).includes("withheld");
  const distWithheld = read(imported(join(importRoot, "prune", "pass-merge.js"))).includes("withheld");
  return {
    srcDeclaresScope: srcScope,
    distDeclaresScope: distScope,
    srcDeclaresWithheld: srcWithheld,
    distDeclaresWithheld: distWithheld,
    stale: (srcScope && !distScope) || (srcWithheld && !distWithheld),
  };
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
 * The perturbation proof. Both cases are driven through the same seam and the
 * same predicates the gates use; each must go red on its perturbed input and
 * green again on the unperturbed one.
 */
async function perturbationProof() {
  const positive = await baselineCase({
    verdict: { action: "forgetall", summary: "notes" }, body: UNICODE_BODY,
    eventId: "audit:perturb:positive", assertBytes: false,
  });
  const positivePerturbed = await baselineCase({
    verdict: { action: "forgetall", summary: "notes" }, body: UNICODE_BODY,
    tamperReceipt: true, eventId: "audit:perturb:positive:tampered", assertBytes: false,
  });
  const negative = await syntheticSourceCase({ source: "scope" });
  const negativePerturbed = await syntheticSourceCase({ source: "result" });
  const cases = [
    {
      name: "positive: the appended receipt text",
      perturbedRed: !baselineAgrees(positivePerturbed),
      restoredOk: baselineAgrees(positive),
    },
    {
      name: "negative: the unknown-source refusal",
      perturbedRed: !unknownSourceAgrees(negativePerturbed),
      restoredOk: unknownSourceAgrees(negative),
    },
  ];
  const caught = cases.every(entry => entry.perturbedRed && entry.restoredOk);
  return { verdict: caught ? "caught" : "not-caught", cases };
}

/**
 * Runs every gate once and the perturbation proof first. `green` means "no gate
 * FAILed and the proof caught both perturbations"; PENDING gates do not make it
 * red, but they are counted and named.
 */
export async function runAudit() {
  let selfCheck;
  try {
    selfCheck = await perturbationProof();
  } catch (error) {
    selfCheck = { verdict: "error", cases: [], reason: error?.message ?? String(error) };
  }
  const gates = [];
  gates.push(await gate(GATE_NAMES.build, async () => {
    const facts = buildFacts();
    if (facts.stale) {
      refuse("audit-build-stale",
        "the dist under audit predates the source tree (source declares the scope or withheld"
        + " seam, dist does not); run npm run build -w @cremator/core and re-run");
    }
    return facts;
  }));
  gates.push(await gate(GATE_NAMES.whole, () => baselineCase({
    verdict: { action: "forgetall", summary: "config defaults" }, body: UNICODE_BODY,
    eventId: "audit:whole",
  })));
  gates.push(await gate(GATE_NAMES.keep, () => baselineCase({
    verdict: { action: "keeplines", ranges: [{ from: 3, to: 4 }] }, body: SIX_LINES_BODY,
    eventId: "audit:keep",
  })));
  const expanded = expandedScene();
  gates.push(await gate(GATE_NAMES.arguments, () => expandedCase({
    scene: expanded, kind: "tool-call-arguments",
  })));
  gates.push(await gate(GATE_NAMES.reasoning, () => expandedCase({
    scene: expanded, kind: "assistant-reasoning",
  })));
  gates.push(await gate(GATE_NAMES.argsSource, async () => {
    const result = await syntheticSourceCase({ source: "scope" });
    requireFact(unknownSourceAgrees(result), "audit-negative-missed",
      "the guard did not refuse the arguments source as unknown-source");
    return { codes: codesOf(result.validation), scopeNodeId: result.scopeNodeId };
  }));
  gates.push(await gate(GATE_NAMES.twoOnOne, async () => {
    const result = await twoOnOneNodeCase();
    const conflict = result.validation.ok
      ? undefined
      : result.validation.issues.find(issue => issue.code === "conflicting-operations");
    requireFact(conflict !== undefined, "audit-negative-missed",
      `two removals on one node were not refused as conflicting-operations: ${codesOf(result.validation).join(", ")}`);
    return { codes: codesOf(result.validation), nodeId: conflict.nodeId };
  }));
  gates.push(await gate(GATE_NAMES.assistantSpan, async () => {
    const result = assistantSpanCase();
    requireFact(result.outcome.status === "refused", "audit-negative-missed",
      `an assistant-message span was not refused: ${result.outcome.status}`);
    const code = result.outcome.code;
    requireFact(code === "assistant-replacement" || code === "unsupported-content",
      "audit-negative-missed",
      `an assistant-message span was refused as ${code} (${result.detail}),`
      + " not assistant-replacement/unsupported-content");
    requireFact(result.appends === 0, "audit-negative-missed",
      "a refused span must not append to the host log");
    return { code, appends: result.appends };
  }));
  gates.push(await gate(GATE_NAMES.withheldLeak, async () => {
    const result = await withheldLeakCase();
    const unknown = result.validation.ok
      ? undefined
      : result.validation.issues.find(issue =>
        issue.code === "unknown-source" && issue.nodeId === result.scopeNodeId);
    requireFact(unknown !== undefined, "audit-negative-missed",
      `a withheld verdict forced into removals was not refused as unknown-source: ${codesOf(result.validation).join(", ")}`);
    return { codes: codesOf(result.validation), nodeId: unknown.nodeId };
  }));
  gates.push(await gate(GATE_NAMES.changedBody, async () => {
    const facts = changedBodyCase();
    requireFact(facts.arguments.stable, "audit-negative-missed",
      "identical bytes under one session minted different unit ids");
    requireFact(facts.arguments.changed, "audit-negative-missed",
      "a changed arguments body kept its unit id");
    requireFact(facts.reasoning.changed, "audit-negative-missed",
      "a changed reasoning body kept its unit id");
    return facts;
  }));
  gates.push(await gate(GATE_NAMES.staleAnswer, async () => {
    const facts = staleAnswerCase();
    requireFact(facts.staleStatus === "unknown-unit", "audit-negative-missed",
      `a stale answer for an old id reported ${facts.staleStatus}, not unknown-unit`);
    requireFact(facts.freshStatus === "accepted", "audit-negative-missed",
      "the same answer in its own window must be accepted");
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
    build: buildFacts(),
    selfCheck,
    gates,
    summary,
    green,
  };
}

// --- CLI --------------------------------------------------------------------

const USAGE = [
  "usage: expanded-scope-audit.mjs [--self-check] [--json] [--quiet]",
  "       --self-check  print each perturbation: the red run and the restored run",
  "       --json        also print the machine record",
  "       --quiet       print only the summary line",
  "No network, no key, no provider call. Build first:",
  "  npm run build -w @cremator/core",
].join("\n");

/** The human report: one line per gate, PENDING with its named reason. */
export function reportLinesOf(record, { quiet = false, selfCheck = false } = {}) {
  const lines = [];
  if (!quiet) {
    lines.push(`[audit] ${record.audit}; offline (no provider call); build`
      + ` source scope=${String(record.build.srcDeclaresScope)},`
      + ` dist scope=${String(record.build.distDeclaresScope)},`
      + ` source withheld=${String(record.build.srcDeclaresWithheld)},`
      + ` dist withheld=${String(record.build.distDeclaresWithheld)},`
      + ` stale=${String(record.build.stale)}`);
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
 * test file can assert without parsing text. Exit code 0 when the audit is
 * green (PENDING allowed), 1 otherwise.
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
      prefix: "expanded-scope-audit.mjs: ",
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
