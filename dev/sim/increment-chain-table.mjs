// increment-chain-table.mjs — ISSUE-805 S1f: the measurement table of plan §6 on the chain
// loop (dev/sim/increment-chain-run.mjs, `runChain` and `readBaseline`). Offline: no key, no
// socket, no provider; the stored logs are read and never written, nothing is copied into
// the repo.
//
// One row per session (v1, v2, v3), per arm (shipped, lane), per cut (c1, c2, c3): the three
// readings in surface and total meter tokens, the bytes removed at the cut by kind and
// cumulative, the bytes added back (the block's receipt, the markers on copied calls, the
// text of replaced tool results), the splice that follows the cut, the rebuild rows, the
// product's gates and standdowns by name, and the pass's outcome at the cut (ISSUE-813):
// `fired`, or the cause it stood down by, with the tool results a fired pass replaced.
// Beside them, one baseline row per cut: the vanilla log with no removal, its meter read on
// an untouched copy through the cut. One line per chain carries the step boundary each
// splice ran after the cut's own reply row, where the product takes its post-pass baseline.
//
//   node --experimental-strip-types --no-warnings --import ./scripts/ts-resolve-hooks.mjs \
//     dev/sim/increment-chain-table.mjs [--sessions v1,v2,v3] [--judge stub-forgetall] [--evidence <dir>] [--no-write]
//
// Prints the table as markdown and writes it as JSON and markdown under the evidence folder
// the caller passes, else a fresh folder under this checkout's scratchpad/launch/. Never
// committed.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CHAIN_CUTS, CHAIN_SESSIONS, chainRunFolderOf, Refusal } from './increment-chain.mjs';
import { runChain, readBaseline } from './increment-chain-run.mjs';

const HERE = import.meta.dirname;
const REPO_ROOT = resolve(HERE, '..', '..');
const refuse = (reason, detail) => { throw new Refusal(reason, detail); };

/** The arms of the table, in its order. */
export const TABLE_ARMS = Object.freeze(['shipped', 'lane']);
/** The table's judge: the stub forgets every row it is asked, so both arms read at their ceiling. */
export const TABLE_JUDGE = 'stub-forgetall';

/**
 * The columns of a table row, in order (plan §6). The splice columns (`suffixRows` to
 * `rowsCitingRemovedResult`) describe the suffix spliced in AFTER the cut named by the row:
 * c1's are the c1..c2 suffix, c2's the c2..c3 suffix, c3's none (null). `gate` and
 * `standdown` are names joined by a comma, or null. `passOutcome` (ISSUE-813) is `fired` or
 * the cause the pass stood down by; `toolResultsReplaced` and `replacedToolResultBytes` are
 * the tool-result work of a fired pass (how many results it replaced, the bytes they held),
 * null when the pass did not fire.
 */
export const COLUMNS = Object.freeze([
  'session', 'arm', 'judge', 'cut',
  'beforeSurfaceTokens', 'beforeTotalTokens',
  'middleSurfaceTokens', 'middleTotalTokens',
  'afterSurfaceTokens', 'afterTotalTokens',
  'baselineSurfaceTokens', 'baselineTotalTokens',
  'removedAtRestBytes', 'removedToolResultBytes', 'removedArgumentBytes', 'removedReasoningBytes',
  'removedBytes', 'removedCumulativeBytes',
  'addedReceiptBytes', 'addedMarkerBytes', 'addedToolReceiptBytes',
  'addedBytes', 'addedCumulativeBytes',
  'unitsRemoved',
  'suffixRows', 'suffixRowsAppended', 'trimsInSuffix', 'trimsAppended', 'trimsDropped', 'rowsCitingRemovedResult',
  'rebuildRows', 'gate', 'standdown',
  'passOutcome', 'toolResultsReplaced', 'replacedToolResultBytes',
]);

/** The columns of a baseline row, in order. */
export const BASELINE_COLUMNS = Object.freeze([
  'session', 'cut', 'vanillaRows', 'billedPrompt', 'surfaceTokens', 'totalTokens', 'surfaceBytes',
]);

/** What each number is, in plain words; printed under the table and kept in the JSON. */
export const NOTES = Object.freeze([
  'Readings are the host meter\'s tokens, written surface/total. Surface: the price of what the model would be sent now, without tools. Total: the host\'s anchored number — the last assistant message\'s provider-reported prompt plus the surface\'s growth since that message.',
  'In a chain the anchor is the stand-in usage of a spliced reply row (ISSUE-813: its vanilla billed prompt minus the surface tokens the cuts removed), so from c2 on the total follows the chain the way a provider\'s count would on a reduced session. The surface reading is the one that measures the chain\'s context.',
  'Reading 1 is taken after the splice and its boundary, at the cut. Reading 2 after the pre-step (the at-rest pass and the tool-result work). Reading 3 after the request (the block lands on the lane arm).',
  'judge stub-forgetall answers forgetall to every row it is asked: both arms read at their ceiling, not as a judge would answer.',
  'Bytes removed are the product\'s own numbers, in unit bytes: at-rest (its application event), tool results (the prune-apply line), arguments and reasoning (the bytes of the units the block applied). The cumulative columns add the cuts of one chain up to and including the row\'s cut.',
  'Bytes added back are UTF-8 bytes of text: the block\'s receipt, the marker on each copied call whose arguments the block removed, and the text of every tool result the cut replaced.',
  'The splice columns describe the suffix spliced in after the row\'s cut: how many vanilla rows it holds, how many landed, its host trims (appended, dropped because a removal hid their node), and how many landed rows name a removed node. c3 has no suffix after it.',
  'A standdown is the product\'s own decision that kept work from running at the cut, reported by name with its line; a gate is a block the product refused. Neither is worked around.',
  'The pass column is what the pass rule did at the cut (ISSUE-813): fired, or the cause it stood down by — the first reading after a pass, a reading under the bar, the stop line (70% of the window), the reading the last pass left over 55% of it, or no growth. The two tool-result columns are a fired pass\'s own work: how many results it replaced and the bytes they held; they are empty when the pass did not fire. On both arms that work lands: on the lane arm it applies behind the block\'s copies (ISSUE-812, ISSUE-820 — before those fixes the lane arm\'s apply replaced nothing after c1, and its journal showed it only as an unchanged line).',
  'The boundary table is the one step boundary each splice ran right after the cut\'s own reply row — the next step\'s boundary in a real session. The rule\'s first reading after a pass never fires and becomes the baseline the next cut is judged against; that reading is the stand-in usage of the reply row that just landed. `asked` says whether a pass ran there: it must not, and it does not.',
]);

/** `null` when the chain stopped before the cut; else the names joined by a comma. */
const namesOf = (records) => (records.length === 0 ? null : records.map((record) => record.gate).join(', '));

/** One arm's rows, in cut order, with the cumulative columns filled. */
function armRowsOf({ session, arm, chain, baseline }) {
  const rows = [];
  let removedCumulative = 0;
  let addedCumulative = 0;
  for (const [index, cut] of chain.cuts.entries()) {
    const { readings, bytes } = cut;
    const base = baseline.find((row) => row.cut === cut.cut) ?? null;
    const splice = chain.splices.find((entry) => entry.after === cut.cut) ?? null;
    removedCumulative += bytes.removed.total;
    addedCumulative += bytes.added.total;
    rows.push({
      session, arm, judge: cut.judge, cut: cut.cut,
      beforeSurfaceTokens: readings.before.surfaceTokens, beforeTotalTokens: readings.before.totalTokens,
      middleSurfaceTokens: readings.middle.surfaceTokens, middleTotalTokens: readings.middle.totalTokens,
      afterSurfaceTokens: readings.after.surfaceTokens, afterTotalTokens: readings.after.totalTokens,
      baselineSurfaceTokens: base === null ? null : base.surfaceTokens,
      baselineTotalTokens: base === null ? null : base.totalTokens,
      removedAtRestBytes: bytes.removed.atRest, removedToolResultBytes: bytes.removed.toolResults,
      removedArgumentBytes: bytes.removed.arguments, removedReasoningBytes: bytes.removed.reasoning,
      removedBytes: bytes.removed.total, removedCumulativeBytes: removedCumulative,
      addedReceiptBytes: bytes.added.receipt, addedMarkerBytes: bytes.added.markers,
      addedToolReceiptBytes: bytes.added.toolReceipts,
      addedBytes: bytes.added.total, addedCumulativeBytes: addedCumulative,
      unitsRemoved: cut.removed ?? 0,
      suffixRows: splice === null ? null : splice.suffixRows,
      suffixRowsAppended: splice === null ? null : splice.rowsAppended,
      trimsInSuffix: splice === null ? null : splice.trimsInSuffix,
      trimsAppended: splice === null ? null : splice.plan.trimsAppended,
      trimsDropped: splice === null ? null : splice.plan.trimsDropped,
      rowsCitingRemovedResult: splice === null ? null : splice.plan.citesRemoved,
      rebuildRows: cut.rebuilds.after,
      gate: namesOf(cut.refusals), standdown: namesOf(cut.standdowns),
      // ISSUE-813: the pass's outcome, and a fired pass's tool-result work (empty when it did not fire).
      passOutcome: cut.pass?.outcome ?? null,
      toolResultsReplaced: cut.pass?.outcome === 'fired' ? cut.toolResults.removals : null,
      replacedToolResultBytes: cut.pass?.outcome === 'fired' ? cut.toolResults.removedBytes : null,
    });
  }
  return rows;
}

/** One chain line's boundaries: the step boundary each splice ran after the cut's own reply row. */
function boundaryLinesOf(chain) {
  return (chain.boundaries ?? []).filter((boundary) => boundary !== null).map((boundary) => ({
    after: boundary.after, turn: boundary.turn, step: boundary.step,
    beforeSurfaceTokens: boundary.readings.before.surfaceTokens,
    afterSurfaceTokens: boundary.readings.after.surfaceTokens,
    reading: boundary.bar?.reading ?? null, outcome: boundary.pass?.outcome ?? null,
    asked: boundary.asked,
  }));
}

/**
 * The table of chains and baselines that already ran. Pure: every number is read off the
 * results. `{ sessions, judge, rows, baseline, chains, notes }` — `rows` in table order
 * (session, arm, cut) and each row keyed by `COLUMNS`; `baseline` rows by `BASELINE_COLUMNS`;
 * `chains` one line per chain: `ok`, `stopped`, its standdowns with their lines, and its
 * boundaries.
 */
export function tableOf({ judge, chains, baselines }) {
  const sessions = [...new Set(chains.map((entry) => entry.session))];
  const rows = [];
  const baseline = [];
  const chainLines = [];
  for (const session of sessions) {
    for (const base of baselines.filter((row) => row.session === session)) {
      baseline.push(Object.fromEntries(BASELINE_COLUMNS.map((column) => [column, base[column] ?? null])));
    }
    for (const arm of TABLE_ARMS) {
      const entry = chains.find((candidate) => candidate.session === session && candidate.arm === arm);
      if (entry === undefined) continue;
      rows.push(...armRowsOf({ session, arm, chain: entry.chain,
        baseline: baselines.filter((row) => row.session === session) }));
      chainLines.push({ session, arm, judge: entry.chain.judge, ok: entry.chain.ok, stopped: entry.chain.stopped,
        standdowns: entry.chain.standdowns, boundaries: boundaryLinesOf(entry.chain) });
    }
  }
  return { sessions, judge, rows, baseline, chains: chainLines, notes: [...NOTES] };
}

/** A fresh evidence folder under this checkout's scratchpad/launch/: `<date>-increment-chain`. */
export function defaultEvidenceDir(now = new Date()) {
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const root = join(REPO_ROOT, 'scratchpad', 'launch');
  for (let attempt = 1; ; attempt++) {
    const dir = join(root, attempt === 1 ? `${day}-increment-chain` : `${day}-increment-chain-${attempt}`);
    if (!existsSync(dir)) return dir;
  }
}

// ---------------------------------------------------------------- markdown
const cell = (value) => (value === null || value === undefined ? '-' : String(value));
const markdownTable = (headers, rows) => [
  `| ${headers.join(' | ')} |`,
  `| ${headers.map(() => '---').join(' | ')} |`,
  ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`),
].join('\n');
const thousands = (value) => (typeof value === 'number' ? value.toLocaleString('en-US') : cell(value));
const pair = (row, name) => `${thousands(row[`${name}SurfaceTokens`])} / ${thousands(row[`${name}TotalTokens`])}`;

/** The table as markdown: the rows in four views, the boundaries, then the notes. */
export function tableMarkdown(table) {
  const rows = table.rows.map((row) => Object.fromEntries(COLUMNS.map((column) => [column, row[column] ?? null])));
  const baseOf = (row) => table.baseline.find((base) => base.session === row.session && base.cut === row.cut) ?? {};
  const readings = markdownTable(
    ['session', 'arm', 'cut', 'judge', '1 before', '2 middle', '3 after', 'baseline (no removal)'],
    rows.map((row) => [row.session, row.arm, row.cut, row.judge, pair(row, 'before'), pair(row, 'middle'), pair(row, 'after'),
      `${thousands(baseOf(row).surfaceTokens)} / ${thousands(baseOf(row).totalTokens)}`]));
  const bytes = markdownTable(
    ['session', 'arm', 'cut', 'units', 'at-rest', 'tool results', 'arguments', 'reasoning', 'removed', 'cumulative',
      'receipt', 'markers', 'tool receipts', 'added', 'cumulative'],
    rows.map((row) => [row.session, row.arm, row.cut, thousands(row.unitsRemoved),
      ...['removedAtRestBytes', 'removedToolResultBytes', 'removedArgumentBytes', 'removedReasoningBytes', 'removedBytes',
        'removedCumulativeBytes', 'addedReceiptBytes', 'addedMarkerBytes', 'addedToolReceiptBytes', 'addedBytes',
        'addedCumulativeBytes'].map((column) => thousands(row[column]))]));
  const splice = markdownTable(
    ['session', 'arm', 'after cut', 'suffix rows', 'appended', 'trims', 'trims appended', 'trims dropped', 'citing a removed result'],
    rows.filter((row) => row.suffixRows !== null).map((row) => [row.session, row.arm, row.cut,
      ...['suffixRows', 'suffixRowsAppended', 'trimsInSuffix', 'trimsAppended', 'trimsDropped', 'rowsCitingRemovedResult']
        .map((column) => thousands(row[column]))]));
  const outcome = markdownTable(
    ['session', 'arm', 'cut', 'rebuild rows', 'pass', 'tool results replaced', 'their bytes', 'gate', 'standdown'],
    rows.map((row) => [row.session, row.arm, row.cut, thousands(row.rebuildRows), cell(row.passOutcome),
      thousands(row.toolResultsReplaced), thousands(row.replacedToolResultBytes), cell(row.gate), cell(row.standdown)]));
  // ISSUE-813: the boundary each splice ran right after the cut's own reply row.
  const boundaries = markdownTable(
    ['session', 'arm', 'after cut', 'step', 'surface before', 'surface after', 'reading', 'pass', 'asked'],
    table.chains.flatMap((chain) => chain.boundaries.map((boundary) => [chain.session, chain.arm, boundary.after,
      `${boundary.turn}:${boundary.step}`, thousands(boundary.beforeSurfaceTokens), thousands(boundary.afterSurfaceTokens),
      thousands(boundary.reading), cell(boundary.outcome), boundary.asked ? 'yes (boundary-asked)' : 'no'])));
  const lines = table.chains.flatMap((chain) => chain.standdowns.map((standdown) =>
    `- ${chain.session} ${chain.arm} ${standdown.cut}: ${standdown.gate} at ${standdown.line} (${standdown.detail})`));
  return [
    '# Increment chain table (ISSUE-805 S1f)',
    '',
    `Sessions: ${table.sessions.join(', ')}. Judge: ${table.judge}. Readings are meter tokens, surface / total.`,
    '',
    '## Readings',
    readings,
    '',
    '## Bytes',
    bytes,
    '',
    '## The splice after each cut',
    splice,
    '',
    '## Outcome at each cut',
    outcome,
    '',
    '## The boundary after each cut\'s reply row',
    boundaries,
    '',
    '## Standdowns, with their lines',
    ...(lines.length === 0 ? ['- none'] : lines),
    '',
    '## Notes',
    ...table.notes.map((note) => `- ${note}`),
    '',
  ].join('\n');
}

/**
 * Write the table under `dir` (made when absent): `chain-table.json` and `chain-table.md`.
 * Returns the two paths. The JSON holds numbers and names only.
 */
export function writeChainTable(table, { dir }) {
  if (typeof dir !== 'string' || dir === '') refuse('argument', 'the evidence folder must be a path');
  mkdirSync(dir, { recursive: true });
  const json = join(dir, 'chain-table.json');
  const markdown = join(dir, 'chain-table.md');
  // `evidence` is set by the caller after this returns, so it never rides in the file.
  const plain = { ...table };
  delete plain.evidence;
  writeFileSync(json, `${JSON.stringify({ ...plain, columns: [...COLUMNS], baselineColumns: [...BASELINE_COLUMNS] }, null, 2)}\n`);
  writeFileSync(markdown, tableMarkdown(table));
  return { json, markdown };
}

/**
 * Run every chain and baseline and build the table. `{ sessions, judge, evidenceDir }`.
 * A session whose frozen run folder is absent on this machine refuses `moment-input` by
 * name before any chain runs. With `evidenceDir` the table is written there (the default is
 * a fresh folder under scratchpad/launch/); `evidenceDir: null` writes nothing.
 */
export async function buildChainTable({ sessions = [...CHAIN_SESSIONS], judge = TABLE_JUDGE, evidenceDir } = {}) {
  for (const session of sessions) {
    if (!CHAIN_SESSIONS.includes(session)) {
      refuse('argument', `session must be one of ${CHAIN_SESSIONS.join(', ')}; got ${String(session)}`);
    }
    if (chainRunFolderOf(CHAIN_CUTS[session].run) === null) {
      refuse('moment-input', `no run folder for ${CHAIN_CUTS[session].run}: ${session} cannot run on this machine`);
    }
  }
  if (judge !== 'stub-forgetall' && judge !== 'stand-in') {
    refuse('argument', `judge must be stub-forgetall or stand-in; got ${String(judge)}`);
  }
  const baselines = [];
  const chains = [];
  for (const session of sessions) {
    const rows = await readBaseline(session);
    baselines.push(...rows);
    for (const arm of TABLE_ARMS) {
      // The shipped arm asks no row of the two kinds, so it always runs the stub judge. The
      // baseline rows are handed in: the spliced reply rows' stand-in usage reads against them.
      const chain = await runChain({ session, arm, judge: arm === 'shipped' ? 'stub-forgetall' : judge,
        baseline: rows });
      chains.push({ session, arm, chain });
    }
  }
  const table = tableOf({ judge, chains, baselines });
  table.evidence = evidenceDir === undefined ? writeChainTable(table, { dir: defaultEvidenceDir() })
    : evidenceDir === null ? null : writeChainTable(table, { dir: resolve(evidenceDir) });
  return table;
}

async function main(argv) {
  const args = { sessions: [...CHAIN_SESSIONS], judge: TABLE_JUDGE, evidenceDir: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--sessions' && argv[i + 1] !== undefined) args.sessions = argv[(i += 1)].split(',').map((name) => name.trim());
    else if (argv[i] === '--judge' && argv[i + 1] !== undefined) args.judge = argv[(i += 1)];
    else if (argv[i] === '--evidence' && argv[i + 1] !== undefined) args.evidenceDir = argv[(i += 1)];
    else if (argv[i] === '--no-write') args.evidenceDir = null;
    else refuse('argument', `unknown argument ${argv[i]}`);
  }
  const table = await buildChainTable(args);
  process.stdout.write(`${tableMarkdown(table)}\n`);
  if (table.evidence !== null) process.stdout.write(`written: ${table.evidence.json} and ${table.evidence.markdown}\n`);
  return 0;
}

if (process.argv[1] !== undefined
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`increment-chain-table failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  });
}
