#!/usr/bin/env node
/**
 * The expanded-scope THREE-TURN ask audit (ISSUE-656; ADR-0081, Branch B).
 *
 * The A mount audit drives one anti-clockwise pass: one ask, one answer. This
 * lane drives the same product seams with `turns: "per-kind"`: one fork, three
 * asks (tool results, reasoning, arguments), three answers, and the pass's one
 * correction after the final answer. It reuses A's fixture scenes and its real
 * guard/ledger/revert helper (`applyDocumentAndRecall`), so the apply path is
 * measured by the same code the A audit already proves.
 *
 * Gates:
 *
 *   build        the dist under audit declares `tableAskTurns`, `pruneAskTurns`
 *                and `turnCounts`; a stale build is a FAIL asking for a rebuild
 *   turns        three asks and three answers, in the fixed kind order, with
 *                each send naming only its own rows and global indices
 *   prefix       request k+1 is request k plus exactly [prior answer, next ask];
 *                system and tool bytes are frozen per fork
 *   anchor       only the last ask carries `ENTRY_ASK_END_ANCHOR`
 *   correction   one correction after the final answer, over the refused row's
 *                global index; it recovers the row on the same fork
 *   apply        the tool-result verdict still reaches `removals`, receipts and
 *                recall; the arguments and reasoning verdicts are withheld
 *   halt         a failed first send stops the pass; the remaining turns are
 *                deferred and no ask is appended over the missing answer
 *   single       the control arm composes today's message byte for byte, and the
 *                product default resolves to `single` (owner ruling 2026-11-30)
 *
 * Non-vacuity: `runAudit` runs the perturbation proof first. Every gate's own
 * predicate must go RED on a mutated copy of its facts and green on the facts
 * the pass produced. The audit cannot be green without that proof.
 *
 * Offline by construction: the model seam is a local async generator, the
 * ledger and host are temp files and a fake surface. No socket, no key.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CONFIG, ENTRY_ASK_END_ANCHOR, bulkTableAskMessage, bulkTableRowsOf,
} from "@cremator/core";
import * as dsh from "cremator-dsh";
import { optionsOf, parseDevArgs } from "../shared/args.mjs";
import {
  applyDocumentAndRecall, expandedScene, journalCollector, rowScene,
} from "./expanded-scope-mount-audit.mjs";

/** The audit's own name; every record carries it. */
export const AUDIT_NAME = "expanded-scope-3turn-asks";
/** The three statuses a gate may report. */
export const GATE_STATUSES = Object.freeze(["PASS", "PENDING", "FAIL"]);
/** Every gate's stable name, so a report can be diffed between runs. */
export const GATE_NAMES = Object.freeze({
  build: "build: the dist declares tableAskTurns, pruneAskTurns and turnCounts",
  turns: "turns: three asks, three answers, results -> reasoning -> arguments",
  prefix: "prefix: each request is the previous plus the prior answer and the next ask",
  anchor: "anchor: only the last ask carries the entry ask end anchor",
  correction: "correction: one correction after the final answer, over the refused index",
  apply: "apply: the tool result applies; arguments and reasoning stay withheld",
  halt: "halt: a failed send stops the pass and defers the remaining turns",
  single: "single: the control arm is today's bytes and the product default is single",
});

const BAR_BYTES = 8;
const ROUND = Object.freeze({
  turns: 51, correction: 52, apply: 53, halt: 54, single: 55,
});
const KINDS = Object.freeze(["tool-result", "assistant-reasoning", "tool-call-arguments"]);

/** A refusal of this lane's own vocabulary, not a product failure. */
export class AuditRefusal extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = "AuditRefusal";
    this.code = code;
  }
}

/** A gate that cannot run because the product seam it needs is not landed yet. */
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

/** One dsh export, or PENDING naming the missing function. */
function requireDshFunction(name, purpose) {
  const value = dsh[name];
  if (typeof value !== "function") {
    pending(`product seam: cremator-dsh exports no ${name} (${purpose});`
      + " src/index.ts must export it before the three-turn seam can be audited");
  }
  return value;
}

// --- the fake model ---------------------------------------------------------

/** The text of the last message a fake model seam was handed: the appended ask. */
function lastMessageText(messages) {
  const last = messages[messages.length - 1];
  const content = last?.content;
  if (!Array.isArray(content)) return "";
  return content.map(block => (block?.type === "text" ? String(block.text) : "")).join("");
}

/**
 * The rows the ask's own table names, with the `L` each row states. A row line
 * is `N. [label] … [L lines]`; the quotes may contain brackets, so the count is
 * read from the line's END.
 */
function rowsOfAsk(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    const head = /^(\d+)\. \[/u.exec(line);
    if (head === null) continue;
    const count = /\[(\d+) lines?\]$/u.exec(line);
    rows.push({ index: Number(head[1]), lines: count === null ? 1 : Number(count[1]) });
  }
  return rows;
}

/** The indices the ask's own table names, in row order. */
function tableIndicesOf(text) {
  return rowsOfAsk(text).map(row => row.index);
}

/**
 * The refusal the correction case buys: a `keeplines` pair whose end is before
 * its start (`bad-range`). The arithmetic refusals are the ones that still
 * re-ask — `bad-range`, `malformed-row`, an unreadable answer line — so the
 * correction turn has a row to settle. A span past the row's own `L` is not one
 * of them any more: ADR-0127 keeps that row whole and spends no turn on it.
 */
const SABOTAGE_CODE = "bad-range";

/**
 * A fake model that answers exactly the rows the current ask names, in the
 * `jsonl-20-nokeepall` line shape. `sabotage` names one row that gets a
 * `keeplines` pair with its end before its start on every non-correction ask (a
 * refusal that waits for the correction); `silentAt` names one send ordinal
 * that returns no text.
 */
function fakeModel({ sabotage = null, silentAt = null } = {}) {
  const calls = [];
  const llm = {
    stream(options) {
      calls.push(options);
      const text = lastMessageText(options.messages ?? []);
      const correction = text.includes("Your previous answer could not be applied");
      if (silentAt !== null && calls.length === silentAt && !correction) {
        return (async function* silent() {
          yield { type: "finish", reason: "stop" };
        })();
      }
      const answer = rowsOfAsk(text).map(row => {
        if (row.index === sabotage && !correction) {
          // ADR-0127 keeps a span past the row whole, so the sabotage is a pair
          // that no reading can take as a span: its end comes before its start.
          return `{"${String(row.index)}":{"keeplines":[[2,1]],`
            + '"forgotten":"audit bad range"}}';
        }
        return `{"${String(row.index)}":{"forgetall":true,"forgotten":"audit forget"}}`;
      }).join("\n");
      return (async function* emit() {
        yield { type: "text-delta", index: 0, text: answer };
        yield { type: "finish", reason: "stop" };
      })();
    },
  };
  return { llm, calls };
}

/** The captured main request the audit's fork is seeded from. */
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

/** One mount pass under the named turn layout. */
async function runPass({
  scene, round, journal, turns = "per-kind", sabotage = null, silentAt = null,
}) {
  const run = requireDshFunction("runRecordOnlyPrune", "the record-only prune pass");
  const model = fakeModel({ sabotage, silentAt });
  const outcome = await run({
    sessionId: scene.snapshot.sessionId,
    snapshot: scene.snapshot,
    transcript: [],
    round,
    barBytes: BAR_BYTES,
    episodeNoNewPathSteps: null,
    llm: model.llm,
    route: () => ({ provider: "audit", model: "audit-model" }),
    seed: () => seedOf(),
    journal,
    askScope: "expanded",
    grammar: "jsonl-20-nokeepall",
    turns,
    firstTrigger: true,
  });
  return { outcome, calls: model.calls };
}

// --- gates ------------------------------------------------------------------

const buildFacts = () => {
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
  const checks = [
    { key: "askTurns", root: "core", token: "tableAskTurns",
      source: "packages/core/src/prune/ask-turns.ts", dist: ["prune", "ask-turns.js"] },
    { key: "turnConfig", root: "core", token: "pruneAskTurns",
      source: "packages/core/src/config.ts", dist: ["config.js"] },
    { key: "turnResolver", root: "root", token: "pruneAskTurns",
      source: "src/plugin.ts", dist: ["plugin.js"] },
    { key: "turnCounts", root: "root", token: "turnCounts",
      source: "src/judge-tables.ts", dist: ["judge-tables.js"] },
  ];
  const sourceDeclares = {};
  const distDeclares = {};
  const files = {};
  for (const check of checks) {
    const distPath = imported(join(check.root === "core" ? coreRoot : packageRoot, ...check.dist));
    sourceDeclares[check.key] = read(fileURLToPath(
      new URL(`../../${check.source}`, import.meta.url))).includes(check.token);
    distDeclares[check.key] = read(distPath).includes(check.token);
    files[check.key] = { source: check.source, dist: distPath };
  }
  return { sourceDeclares, distDeclares, files,
    missingInSource: checks.filter(check => sourceDeclares[check.key] !== true)
      .map(check => check.source),
    stale: checks.filter(check => sourceDeclares[check.key] === true
      && distDeclares[check.key] !== true).map(check => check.key) };
};

/** The clean three-turn run, shared by the turns, prefix and anchor gates. */
let cleanCache = null;
const cleanRun = (scene, journal) => {
  cleanCache ??= runPass({ scene, round: ROUND.turns, journal: journal.journal });
  return cleanCache;
};

async function turnsCase(scene, journal) {
  const { outcome, calls } = await cleanRun(scene, journal);
  if (outcome.application === null) {
    refuse("audit-pass-refused", `the three-turn pass sent no ask: ${String(outcome.refusedFor)}`);
  }
  requireFact(calls.length === 3, "audit-send-count",
    `expected three asks, got ${String(calls.length)}`);
  requireFact(outcome.asks === 3, "audit-answer-count",
    `expected three answered asks, got ${String(outcome.asks)}`);
  requireFact(outcome.application.refused.length === 0, "audit-unanswered",
    `the clean replies refused ${String(outcome.application.refused.length)} row(s)`);
  // The per-turn record lives on the journal, not on the pass outcome: one
  // `prune-table` line per send, carrying its turn ordinal and kinds.
  const tables = journal.ofKind("prune-table").filter(entry => entry.retried !== true);
  const kinds = tables.map(entry => entry.kinds?.[0]);
  requireFact(kinds.join(",") === KINDS.join(","), "audit-turn-order",
    `the turn order is ${kinds.join(",")}, expected ${KINDS.join(",")}`);
  const byKind = kind => outcome.plan.askRows
    .filter(row => row.unit.kind === kind).map(row => row.index);
  for (const [at, kind] of KINDS.entries()) {
    const asked = tableIndicesOf(lastMessageText(calls[at]?.messages ?? []));
    const expected = byKind(kind);
    requireFact(asked.join(",") === expected.join(","), "audit-turn-rows",
      `turn ${String(at + 1)} asked [${asked.join(",")}], expected [${expected.join(",")}]`);
  }
  const journalTurns = tables.map(entry => [entry.turn, entry.kinds]);
  requireFact(JSON.stringify(journalTurns) === JSON.stringify(
    KINDS.map((kind, at) => [at + 1, [kind]])), "audit-turn-journal",
  `the prune-table lines are ${JSON.stringify(journalTurns)}`);
  return {
    sends: calls.length,
    answers: outcome.asks,
    kinds,
    kept: outcome.application.kept.length,
    removals: outcome.application.removals.length,
    refused: outcome.application.refused.length,
    deferred: outcome.attempts?.pass?.deferred ?? 0,
    turnCountsOk: tables.every(entry => entry.tableUnits === 1 && entry.answered === 1),
    journalTurnsOk: journalTurns.length === 3,
  };
}

async function prefixCase(scene, journal) {
  const { outcome, calls } = await cleanRun(scene, journal);
  const hops = [];
  for (let at = 1; at < calls.length; at += 1) {
    const previous = calls[at - 1]?.messages ?? [];
    const current = calls[at]?.messages ?? [];
    let prefixOk = current.length === previous.length + 2;
    for (let index = 0; index < Math.min(previous.length, current.length); index += 1) {
      if (JSON.stringify(previous[index]) !== JSON.stringify(current[index])) prefixOk = false;
    }
    const added = current.slice(previous.length);
    hops.push({
      added: added.length,
      roles: added.map(message => message.role).join(","),
      prefixOk,
      systemOk: calls[at]?.system === calls[at - 1]?.system,
      toolsOk: JSON.stringify(calls[at]?.tools ?? []) === JSON.stringify(calls[at - 1]?.tools ?? []),
      lastRole: current[current.length - 1]?.role ?? null,
    });
  }
  requireFact(hops.length === 2, "audit-hop-count",
    `expected two hops between three asks, got ${String(hops.length)}`);
  for (const [at, hop] of hops.entries()) {
    requireFact(hop.prefixOk, "audit-prefix", `hop ${String(at + 1)} is not a byte prefix`);
    requireFact(hop.added === 2 && hop.roles === "assistant,user", "audit-hop-turns",
      `hop ${String(at + 1)} added ${String(hop.added)} message(s): ${hop.roles}`);
    requireFact(hop.systemOk && hop.toolsOk, "audit-hop-manifest",
      `hop ${String(at + 1)} moved the system or tool bytes`);
  }
  requireFact(outcome.asks === 3, "audit-prefix-answers", "three answers back three asks");
  return { hops };
}

async function anchorCase(scene, journal) {
  const { calls } = await cleanRun(scene, journal);
  const anchors = calls.map(call => lastMessageText(call.messages ?? [])
    .includes(ENTRY_ASK_END_ANCHOR));
  const ends = calls.map(call => lastMessageText(call.messages ?? [])
    .endsWith(ENTRY_ASK_END_ANCHOR));
  requireFact(JSON.stringify(anchors) === JSON.stringify([false, false, true]),
    "audit-anchor-count", `the anchor appears in turns ${JSON.stringify(anchors)}`);
  requireFact(JSON.stringify(ends) === JSON.stringify([false, false, true]),
    "audit-anchor-last", `the anchor ends turns ${JSON.stringify(ends)}`);
  return { anchors, ends };
}

async function applyCase(journal) {
  const scene = expandedScene();
  const { outcome } = await runPass({ scene, round: ROUND.apply, journal: journal.journal });
  if (outcome.application === null) {
    refuse("audit-pass-refused", `the apply pass sent no ask: ${String(outcome.refusedFor)}`);
  }
  const document = outcome.application;
  const resultUnit = outcome.plan.units.find(unit => unit.kind === "tool-result");
  const withheld = document.withheld ?? [];
  requireFact(document.removals.length === 1, "audit-apply-removals",
    `expected one removal, got ${String(document.removals.length)}`);
  requireFact(resultUnit !== undefined && document.removals[0].unitId === resultUnit.id,
    "audit-apply-result", "the removal is not the tool result");
  requireFact(withheld.length === 2, "audit-apply-withheld",
    `expected two withheld verdicts, got ${String(withheld.length)}`);
  const withheldKinds = withheld.map(entry => entry.kind).sort();
  requireFact(JSON.stringify(withheldKinds)
    === JSON.stringify(["assistant-reasoning", "tool-call-arguments"]),
  "audit-withheld-kinds", `the withheld kinds are ${JSON.stringify(withheldKinds)}`);
  const lines = journal.ofKind("prune-withheld");
  requireFact(lines.length === 2, "audit-withheld-lines",
    `expected two prune-withheld lines, got ${String(lines.length)}`);
  const facts = await applyDocumentAndRecall({
    scene, units: outcome.plan.units, document, round: outcome.plan.round,
    eventId: "audit:3turn-apply",
  });
  requireFact(facts.appendType === "tool/result", "audit-apply-append",
    `the append is ${String(facts.appendType)}`);
  requireFact(facts.appendedReceipt === facts.expectedReceipt, "audit-apply-receipt",
    "the receipt bytes differ from the ledger's own line");
  requireFact(facts.recalledText === facts.bodyText, "audit-apply-recall",
    "the recall does not restore the removed result byte for byte");
  requireFact(facts.archiveRemovalIds.length === 1
    && facts.archiveRemovalIds[0] === resultUnit?.id, "audit-apply-archive",
  "the archive is not the tool result alone");
  const withheldIds = withheld.map(entry => entry.unitId);
  requireFact(withheldIds.every(id => !facts.archiveRemovalIds.includes(id)),
    "audit-withheld-archive", "a withheld unit reached the archive list");
  requireFact(document.kept.includes(withheldIds[0]), "audit-withheld-kept",
    "a withheld verdict did not keep its unit");
  return {
    removals: document.removals.length,
    withheld: withheld.length,
    withheldKinds,
    withheldLines: lines.length,
    applyOk: facts.appendType === "tool/result",
    receiptOk: facts.appendedReceipt === facts.expectedReceipt,
    recallOk: facts.recalledText === facts.bodyText,
    withheldArchived: facts.archiveRemovalIds.filter(id => withheldIds.includes(id)).length,
  };
}

async function haltCase(journal) {
  const scene = rowScene();
  const { outcome, calls } = await runPass({
    scene, round: ROUND.halt, journal: journal.journal, silentAt: 2,
  });
  requireFact(calls.length === 2, "audit-halt-sends",
    `expected two sends (the second failed), got ${String(calls.length)}`);
  requireFact(outcome.asks === 1, "audit-halt-answers",
    `expected one answered ask, got ${String(outcome.asks)}`);
  requireFact(outcome.application?.refused.length === 0, "audit-halt-refusals",
    "a missing answer was reported as a refusal");
  const deferred = outcome.attempts?.pass?.deferred ?? 0;
  requireFact(deferred === 2, "audit-halt-deferred",
    `expected two deferred rows, got ${String(deferred)}`);
  const second = calls[1]?.messages ?? [];
  requireFact(second[second.length - 1]?.role === "user", "audit-halt-tail",
    "the failed ask is not the last turn of its request");
  requireFact(!lastMessageText(second).includes(ENTRY_ASK_END_ANCHOR), "audit-halt-anchor",
    "the failed non-final turn carried the end anchor");
  const skip = journal.ofKind("prune-skip").find(entry => entry.reason === "no-text");
  requireFact(skip !== undefined, "audit-halt-skip", "no prune-skip named the failed send");
  requireFact(skip.turn === 2 && Array.isArray(skip.kinds)
    && skip.kinds.join(",") === "assistant-reasoning", "audit-halt-turn",
  `the failed turn is ${String(skip.turn)}:${JSON.stringify(skip.kinds)}`);
  return {
    sends: calls.length,
    answers: outcome.asks,
    halted: outcome.application !== null,
    refused: outcome.application?.refused.length ?? -1,
    deferred,
    lastRole: second[second.length - 1]?.role ?? null,
    skipTurn: skip.turn,
    skipKinds: skip.kinds,
  };
}

async function singleCase(journal) {
  const scene = rowScene();
  const { outcome, calls } = await runPass({
    scene, round: ROUND.single, journal: journal.journal, turns: "single",
  });
  requireFact(calls.length === 1, "audit-single-sends",
    `expected one ask, got ${String(calls.length)}`);
  requireFact(outcome.asks === 1, "audit-single-answers",
    `expected one answer, got ${String(outcome.asks)}`);
  const sent = lastMessageText(calls[0]?.messages ?? []);
  const expected = bulkTableAskMessage(bulkTableRowsOf(outcome.plan.askRows), true);
  requireFact(sent === expected, "audit-single-bytes",
    "the single arm's text is not the shipped entry message over every row");
  requireFact(sent.endsWith(ENTRY_ASK_END_ANCHOR), "audit-single-anchor",
    "the single arm lost the end anchor");
  const singleIndices = tableIndicesOf(sent);
  const allIndices = outcome.plan.askRows.map(row => row.index);
  requireFact(singleIndices.join(",") === allIndices.join(","), "audit-single-rows",
    `the single ask names [${singleIndices.join(",")}], expected [${allIndices.join(",")}]`);
  const defaults = {
    resolved: dsh.resolvePluginConfig({}).pruneAskTurns,
    resolvedExpanded: dsh.resolvePluginConfig({ pruneAskScope: "expanded" }).pruneAskTurns,
    explicitSingle: dsh.resolvePluginConfig({ pruneAskTurns: "single" }).pruneAskTurns,
    config: DEFAULT_CONFIG.pruneAskTurns,
  };
  requireFact(defaults.resolved === "single", "audit-default",
    `the mount resolves ${String(defaults.resolved)} when the knob is absent`);
  requireFact(defaults.resolvedExpanded === "single", "audit-default-expanded",
    `the expanded lane resolves ${String(defaults.resolvedExpanded)}`);
  requireFact(defaults.explicitSingle === "single", "audit-explicit-single",
    `an explicit single resolves ${String(defaults.explicitSingle)}`);
  requireFact(defaults.config === "single", "audit-config-default",
    `DEFAULT_CONFIG carries ${String(defaults.config)}`);
  let declaredRefused = false;
  try {
    // ADR-0081 Decision 10 refuses a declared per-kind unless the scope is
    // expanded. Tiered mode is the product default shape since ADR-0095 and
    // resolves an absent scope to `expanded`, so the single-tier scope is
    // named here: the refusal is about `results`, not about absence.
    dsh.resolvePluginConfig({ pruneAskTurns: "per-kind", pruneAskScope: "results" });
  } catch {
    declaredRefused = true;
  }
  requireFact(declaredRefused, "audit-declared-refusal",
    "a declared per-kind over the results scope was not refused");
  return {
    sends: calls.length,
    textEqualsEntry: sent === expected,
    singleRows: singleIndices.length,
    allRows: allIndices.length,
    defaultSingle: defaults.resolved === "single" && defaults.config === "single",
    defaultExpandedSingle: defaults.resolvedExpanded === "single",
    explicitSingle: defaults.explicitSingle,
    declaredPerKindOverResults: declaredRefused ? "refused" : "accepted",
  };
}

// --- gate predicates (the perturbation proof uses these) --------------------

/** The clean three-turn facts. */
export function turnsAgree(facts) {
  return facts?.sends === 3 && facts.answers === 3
    && Array.isArray(facts.kinds) && facts.kinds.join(",") === KINDS.join(",")
    // The result answered forgetall (one removal); the two scope units kept.
    && facts.kept === 2 && facts.removals === 1 && facts.refused === 0 && facts.deferred === 0
    && facts.turnCountsOk === true && facts.journalTurnsOk === true;
}

/** The hop facts: two hops, each one answer and one ask, byte-identical prefix. */
export function prefixAgree(facts) {
  const hops = facts?.hops ?? [];
  return hops.length === 2 && hops.every(hop => hop.added === 2
    && hop.roles === "assistant,user" && hop.prefixOk === true
    && hop.systemOk === true && hop.toolsOk === true);
}

/** The anchor facts: [false, false, true] in both readings. */
export function anchorAgree(facts) {
  return JSON.stringify(facts?.anchors) === JSON.stringify([false, false, true])
    && JSON.stringify(facts?.ends) === JSON.stringify([false, false, true]);
}

/** The correction facts. */
export function correctionAgree(facts) {
  return facts?.sends === 4 && facts.correctionAfterFinal === true
    && facts.recovered === true && facts.corrected === 1
    && facts.reasons === `${String(facts.sabotage)}:${SABOTAGE_CODE}`;
}

/** The apply facts: one removal, two withheld verdicts, exact receipt and recall. */
export function applyAgree(facts) {
  return facts?.removals === 1 && facts.withheld === 2
    && facts.withheldLines === 2
    && JSON.stringify(facts.withheldKinds) === JSON.stringify(
      ["assistant-reasoning", "tool-call-arguments"])
    && facts.applyOk === true && facts.receiptOk === true && facts.recallOk === true
    && facts.withheldArchived === 0;
}

/** The halt facts: two sends, one answer, two deferred, no refusal. */
export function haltAgree(facts) {
  return facts?.sends === 2 && facts.answers === 1 && facts.halted === true
    && facts.refused === 0 && facts.deferred === 2
    && facts.lastRole === "user" && facts.skipTurn === 2
    && Array.isArray(facts.skipKinds) && facts.skipKinds.join(",") === "assistant-reasoning";
}

/** The single control facts. */
export function singleAgree(facts) {
  return facts?.sends === 1 && facts.textEqualsEntry === true
    && facts.singleRows === facts.allRows && facts.singleRows === 3
    && facts.defaultSingle === true && facts.defaultExpandedSingle === true
    && facts.explicitSingle === "single"
    && facts.declaredPerKindOverResults === "refused";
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
 * The perturbation proof: every predicate above must reject one mutated copy of
 * the facts its gate produced, while the produced facts stay green.
 */
function perturbationProof(facts) {
  const cases = [];
  const add = (name, predicate, value, mutate) => {
    if (value === null || value === undefined) return;
    const perturbed = structuredClone(value);
    mutate(perturbed);
    cases.push({ name, perturbedRed: !predicate(perturbed), restoredOk: predicate(value) });
  };
  add("the three-turn order and counts", turnsAgree, facts.turns, copy => {
    copy.kinds = [copy.kinds[1], copy.kinds[0], copy.kinds[2]];
  });
  add("the per-hop prefix", prefixAgree, facts.prefix, copy => {
    copy.hops[0].added = 3;
  });
  add("the end anchor's last turn", anchorAgree, facts.anchor, copy => {
    copy.anchors = [true, false, true];
  });
  add("the one correction", correctionAgree, facts.correction, copy => {
    copy.sends = 3;
  });
  add("the apply/withheld split", applyAgree, facts.apply, copy => {
    copy.withheldArchived = 1;
  });
  add("the halt rule", haltAgree, facts.halt, copy => {
    copy.sends = 3;
  });
  add("the single control", singleAgree, facts.single, copy => {
    copy.defaultSingle = false;
  });
  const caught = cases.length === 7 && cases.every(entry => entry.perturbedRed && entry.restoredOk);
  return { verdict: caught ? "caught" : "not-caught", cases };
}

function summaryOf(gates) {
  return {
    pass: gates.filter(entry => entry.status === "PASS").length,
    pending: gates.filter(entry => entry.status === "PENDING").length,
    fail: gates.filter(entry => entry.status === "FAIL").length,
  };
}

/**
 * Runs every gate once and the perturbation proof first. `green` means "no gate
 * FAILed and the proof caught every perturbation"; PENDING gates do not make it
 * red, but they are counted and named.
 */
export async function runAudit() {
  // The clean run is shared by the turns, prefix and anchor gates WITHIN one
  // audit pass. It must not survive into the next `runAudit()` call (the CLI
  // runs the audit again after a test has already run it), or those gates would
  // read a previous pass's calls and a fresh journal.
  cleanCache = null;
  const build = buildFacts();
  const scenes = { rows: rowScene(), expanded: expandedScene() };
  const journals = {
    turns: journalCollector(), correction: journalCollector(),
    apply: journalCollector(), halt: journalCollector(), single: journalCollector(),
  };
  const gates = [];
  const facts = { turns: null, prefix: null, anchor: null, correction: null,
    apply: null, halt: null, single: null };

  gates.push(await gate(GATE_NAMES.build, async () => {
    if (build.missingInSource.length > 0) {
      pending(`product seam: the source tree does not declare the three-turn seam in`
        + ` ${build.missingInSource.join(", ")}; the audit cannot stand on a seam`
        + " that has not landed");
    }
    if (build.stale.length > 0) {
      refuse("audit-build-stale",
        `the dist under audit predates the source tree (source declares ${build.stale.join(", ")};`
        + " the dist does not); run npm run build before the audit");
    }
    for (const [key, declared] of Object.entries(build.distDeclares)) {
      requireFact(declared === true, "audit-build-missing",
        `the dist does not declare ${key} (${build.files[key].dist})`);
    }
    requireFact(typeof dsh.runRecordOnlyPrune === "function", "audit-build-export",
      "cremator-dsh does not export runRecordOnlyPrune");
    requireFact(typeof dsh.resolvePluginConfig === "function", "audit-build-export",
      "cremator-dsh does not export resolvePluginConfig");
    requireFact(typeof DEFAULT_CONFIG.pruneAskTurns === "string", "audit-build-config",
      "the core dist carries no pruneAskTurns default");
    return { stale: build.stale, missingInSource: build.missingInSource,
      distDeclares: build.distDeclares };
  }));

  gates.push(await gate(GATE_NAMES.turns, async () => {
    facts.turns = await turnsCase(scenes.rows, journals.turns);
    return facts.turns;
  }));
  gates.push(await gate(GATE_NAMES.prefix, async () => {
    facts.prefix = await prefixCase(scenes.rows, journals.turns);
    return facts.prefix;
  }));
  gates.push(await gate(GATE_NAMES.anchor, async () => {
    facts.anchor = await anchorCase(scenes.rows, journals.turns);
    return facts.anchor;
  }));
  gates.push(await gate(GATE_NAMES.correction, async () => {
    facts.correction = await correctionCaseWithCalls(scenes.rows, journals.correction);
    return facts.correction;
  }));
  gates.push(await gate(GATE_NAMES.apply, async () => {
    facts.apply = await applyCase(journals.apply);
    return facts.apply;
  }));
  gates.push(await gate(GATE_NAMES.halt, async () => {
    facts.halt = await haltCase(journals.halt);
    return facts.halt;
  }));
  gates.push(await gate(GATE_NAMES.single, async () => {
    facts.single = await singleCase(journals.single);
    return facts.single;
  }));

  let selfCheck;
  try {
    selfCheck = perturbationProof(facts);
  } catch (error) {
    selfCheck = { verdict: "error", cases: [], reason: error?.message ?? String(error) };
  }
  const summary = summaryOf(gates);
  return {
    audit: AUDIT_NAME,
    offline: true,
    build: { stale: build.stale, missingInSource: build.missingInSource,
      distDeclares: build.distDeclares },
    gates,
    selfCheck,
    summary,
    green: summary.fail === 0 && selfCheck.verdict === "caught",
  };
}

/**
 * The correction case: the reasoning turn's row is refused once, so the pass
 * owes its one correction. The fake model's calls are returned by the run, not
 * read off the product outcome.
 */
async function correctionCaseWithCalls(scene, journal) {
  const { outcome: clean } = await cleanRun(scene, journal);
  const sabotage = clean.plan.askRows
    .find(row => row.unit.kind === "assistant-reasoning")?.index;
  if (sabotage === undefined) {
    refuse("audit-fixture-missing", "the scene carries no reasoning row to refuse");
  }
  const run = await runPass({ scene, round: ROUND.correction, journal: journal.journal, sabotage });
  return correctionFacts({ outcome: run.outcome, calls: run.calls, sabotage, journal });
}

/** The correction claims, read from the product outcome and the fake calls. */
function correctionFacts({ outcome, calls, sabotage, journal }) {
  requireFact(calls.length === 4, "audit-correction-sends",
    `expected three asks and one correction, got ${String(calls.length)}`);
  requireFact(outcome.application?.refused.length === 0, "audit-correction-recovered",
    `the correction left ${String(outcome.application?.refused.length)} row(s) refused`);
  requireFact(outcome.asks === 4, "audit-correction-answered",
    `expected four answered sends, got ${String(outcome.asks)}`);
  const correctionLines = journal.ofKind("prune-correction");
  requireFact(correctionLines.length === 1, "audit-correction-line-count",
    `expected one prune-correction line, got ${String(correctionLines.length)}`);
  const line = correctionLines[0];
  requireFact(line.corrected === 1, "audit-correction-count",
    `the correction settled ${String(line.corrected)} row(s)`);
  const reason = `${String(sabotage)}:${SABOTAGE_CODE}`;
  requireFact(Array.isArray(line.reasons) && line.reasons.join(",") === reason,
    "audit-correction-reason", `the reasons are ${JSON.stringify(line.reasons)}`);
  const correctionText = lastMessageText(calls[3]?.messages ?? []);
  requireFact(correctionText.includes("Your previous answer could not be applied"),
    "audit-correction-message", "the fourth send is not the correction turn");
  requireFact(tableIndicesOf(correctionText).join(",") === String(sabotage),
    "audit-correction-index", `the correction asked ${tableIndicesOf(correctionText).join(",")}`);
  const final = calls[2]?.messages ?? [];
  const fourth = calls[3]?.messages ?? [];
  requireFact(fourth.length === final.length + 2, "audit-correction-tail",
    "the correction is not one answer after the final per-kind ask");
  const added = fourth.slice(final.length).map(message => message.role).join(",");
  requireFact(added === "assistant,user", "audit-correction-roles",
    `the correction appended ${added}`);
  return {
    sends: calls.length,
    sabotage,
    correctionAfterFinal: fourth.length === final.length + 2,
    recovered: outcome.application?.refused.length === 0,
    corrected: line.corrected,
    reasons: Array.isArray(line.reasons) ? line.reasons.join(",") : String(line.reasons),
  };
}

const USAGE = "usage: expanded-scope-3turn-audit.mjs [--self-check] [--json] [--quiet]";

/** The human lines for one record; the JSON record is separate. */
export function reportLinesOf(record, { quiet = false, selfCheck = false } = {}) {
  const lines = [];
  if (selfCheck) {
    for (const entry of record.selfCheck.cases ?? []) {
      lines.push(`PERTURB - ${entry.name}: ${entry.perturbedRed ? "RED (caught)" : "GREEN (missed)"};`
        + ` restore ${entry.restoredOk ? "OK" : "BROKEN"}`);
    }
    if (record.selfCheck.reason !== undefined) {
      lines.push(`PERTURB - proof error: ${record.selfCheck.reason}`);
    }
  }
  for (const entry of record.gates) {
    if (quiet && entry.status === "PASS") continue;
    lines.push(entry.status === "PASS" ? `PASS - ${entry.name}`
      : `${entry.status} - ${entry.name}: ${entry.reason}`);
  }
  lines.push(`[summary] ${String(record.summary.pass)} pass,`
    + ` ${String(record.summary.pending)} pending, ${String(record.summary.fail)} fail;`
    + ` perturbation ${record.selfCheck.verdict}; AUDIT ${record.green ? "GREEN" : "RED"}`);
  return lines;
}

/**
 * The launcher. `io.out` receives every line; the record is returned so the test
 * file can assert without parsing text. Exit code 0 when green (PENDING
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
      prefix: "expanded-scope-3turn-audit.mjs: ",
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
