import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import { resolveSessionStorage } from '../src/plugin.js';
import { readCrematedSums, readPruneTriggerState, withTriggerScale, writePruneRound }
  from '../src/prune-round-store.js';
import type { JournalLine } from './support/fake-session.js';
import { ROUTE, fakeSession, oversizedBody, step, text } from './support/fake-session.js';
import { cleanup, kinds } from './support/fake-mount.js';
import { dispatchOrdered, emitIssueUsage, follow, issueOversizedTieredLlm, orderedMount }
  from './support/ordered-mount.js';

async function oversizedRetainedPrefixCase(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'racoons-t3-retained-'));
  const root = join(dir, 'racoons');
  const journal: JournalLine[] = [];
  const session = fakeSession('session-t3-retained', ROUTE);
  const target = resolveSessionStorage(root, session.id);
  const trace = (): string => journal.map(record => record.kind).join(',');
  writePruneRound(target, 1, () => {}, session.id, withTriggerScale({
    lastFireUsage: 40_000, belowSinceFire: false, baselinePending: false,
    baselineReason: null, t1Count: 0, t2Count: 0, t1Failed45: false,
    t2Queued: false, rebuildBaseline: true,
  }, 'host'));
  const hostReading = { value: 130_000 };
  let hostStarts = 0;
  const hostStartsAtJournalLine: number[] = [];
  const baseEntryJournalLens: number[] = [];
  const triggerAtBaseEntries: ReturnType<typeof readPruneTriggerState>[] = [];
  const crematedAtBaseEntries: ReturnType<typeof readCrematedSums>[] = [];
  let hijackReading: number | null = null;
  let postAtSplice: number | null = null;
  const compactionStartSeqs: number[] = [];
  const checkpointSeqs: number[] = [];
  const compactionEndSeqs: number[] = [];
    const mount = orderedMount(root, journal, {
    llm: issueOversizedTieredLlm(600),
    config: {
      contextWindowTokens: 200_000,
      tieredCompaction: { keepReasoningTurns: 4, tierLineRatio: 0.8 },
      pruneAskGrammar: '3option',
    },
    services: (name: string): unknown => {
      if (name === 'tokenMeter') {
        return { measure: () => ({ totalTokens: hostReading.value }) };
      }
      if (name === 'compaction') {
        return { config: { thresholdRatio: 0.8, headroomTokens: 65_536 } };
      }
      return undefined;
    },
    onJournal: (record: JournalLine) => {
      hostStartsAtJournalLine.push(hostStarts);
      if (record.kind === 'tier-hijack' && typeof record['reading'] === 'number') {
        hijackReading = record['reading'];
      }
      if (record.kind === 't3-summarized' && hijackReading !== null) {
        const shadowed = Number(record['shadowedTokenCount']);
        const replacement = Number(record['replacementTokenCount']);
        postAtSplice = Math.max(0, hijackReading - (shadowed - replacement));
        hostReading.value = postAtSplice;
      }
    },
  });
  const hostCompaction = (): { kind: string; messages: never[] } => {
    baseEntryJournalLens.push(journal.length);
    triggerAtBaseEntries.push(readPruneTriggerState(target, () => {}, session.id));
    crematedAtBaseEntries.push(readCrematedSums(target, session.id, () => {}));
    if (hostReading.value < 134_464) return { kind: 'enter', messages: [] };
    hostStarts += 1;
    compactionStartSeqs.push(session.append('compaction/start', { cause: 'threshold' }).seq);
    checkpointSeqs.push(session.append('user/message', {
      message: { id: `compact-c-${String(hostStarts)}`, role: 'user',
        content: [text('host compact-checkpoint')], source: { kind: 'compact-checkpoint' } },
    }, { surfaceOp: 'append' }).seq);
    compactionEndSeqs.push(session.append('compaction/end', { cause: 'threshold' }).seq);
    return { kind: 'enter', messages: [] };
  };
  try {
    await mount.apply();
    follow(mount, session);
    const priorSummarySeq = session.append('user/message', {
      turn: 0, step: 0,
      message: { id: 'prior-summary-1', role: 'user',
        content: [text(oversizedBody(120_000))],
        source: { kind: 'cremator-summary', part: 1 } },
    }, { surfaceOp: 'append' }).seq;
    for (let turn = 1; turn <= 12; turn += 1) {
      step(session, oversizedBody(5_000), `early-${String(turn)}`,
        `early-${String(turn)}.txt`, turn);
      session.append('turn/end', { turn });
    }
    for (let turn = 13; turn <= 15; turn += 1) {
      step(session, oversizedBody(560_000), `big-${String(turn)}`,
        `big-${String(turn)}.txt`, turn);
      session.append('turn/end', { turn });
    }
    await dispatchOrdered(mount.events, 'llm/stream', {
      sessionId: session.id, provider: ROUTE.provider, model: ROUTE.model,
      system: 'MAIN SYSTEM PROMPT',
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read big.txt' }] }],
    }, () => (async function* empty() {})());
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 15, step: 2,
      signal: new AbortController().signal,
    }, hostCompaction);
    emitIssueUsage(session, 130_000, 15, 2);
    step(session, oversizedBody(560_000), 'big-16', 'big-16.txt', 16);
    session.append('turn/end', { turn: 16 });
    hostReading.value = 130_000;
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 16, step: 1,
      signal: new AbortController().signal,
    }, hostCompaction);
    emitIssueUsage(session, 160_000, 16, 1);
    hostReading.value = 190_000;
    const preSurfaceSeqs = [...(session.surface?.nodes ?? [])];
    const boundaryStart = journal.length;
    const baseEntriesBefore = baseEntryJournalLens.length;
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 16, step: 2,
      signal: new AbortController().signal,
    }, hostCompaction);
    const stepRows = journal.slice(boundaryStart);
    assert.equal(baseEntryJournalLens.length, baseEntriesBefore + 1,
      `the host base is the step's one next() (journal: ${trace()})`);
    const baseEntryIndex = baseEntryJournalLens[baseEntriesBefore]! - boundaryStart;
    const beforeBase = stepRows.slice(0, baseEntryIndex);
    const boundary = beforeBase.filter(record => record.kind === 'prune-threshold').at(-1);
    assert.ok(boundary !== undefined,
      `the host-point boundary journals its threshold row (journal: ${trace()})`);
    assert.equal(boundary['estimatedTokens'], 190_000,
      `the boundary prices the host-metered 190,000 reading, not the 160,000 billed row `
      + `(journal: ${trace()})`);
    assert.equal(boundary['crossed'], true,
      `the 190,000 host-scaled surface fires tier 1 at the point (journal: ${trace()})`);
    assert.equal(boundary['tierReason'], 't1',
      `the host point is behind, so the stop line does not stand the fire down `
      + `(journal: ${trace()})`);
    assert.equal(boundary['t2Queued'], false,
      `the 190,000 reading arms no queue (journal: ${trace()})`);
    assert.equal(boundary['t2Armed'], undefined,
      'the row names no arm: the at-line arm was retired');
    const hijack = beforeBase.filter(record => record.kind === 'tier-hijack');
    assert.equal(hijack.length, 1,
      `the point runs the tier 3 alone: no card is written first (journal: ${trace()})`);
    assert.equal(hijack[0]?.['reading'], 190_000,
      `the hijack prices the host-metered 190,000 reading (journal: ${trace()})`);
    assert.equal(hijack[0]?.['decision'], 'run-t3',
      `a card would stand over the tier-3 line, so tier 3 runs (journal: ${trace()})`);
    assert.equal(hijack[0]?.['reason'], 't2-card-over-t3-line',
      'the row names the estimate made before any write as the reason');
    assert.ok(Number(hijack[0]?.['afterCardTokens']) >= 160_001,
      'the estimate of the surface after a card is over the 80% line (160,001)');
    assert.equal(kinds(beforeBase, 't2-folded').length, 0, 'no card is written');
    assert.equal(kinds(beforeBase, 't2-fold-skipped').length, 0, 'and no skip row stands in for it');
    const t3 = beforeBase.filter(record => record.kind === 't3-summarized').at(-1);
    assert.ok(t3 !== undefined,
      `tier 3 replaces every row after the prior summary (journal: ${trace()})`);
    const shadowedRange = t3['shadowedRange'] as { readonly start: number; readonly end: number };
    const shadowed = Number(t3['shadowedTokenCount']);
    const replacement = Number(t3['replacementTokenCount']);
    for (const row of [hijack[0]!, t3]) {
      assert.equal(hostStartsAtJournalLine[journal.indexOf(row)], 0,
        `${row.kind} lands before any host compaction`);
      assert.ok(stepRows.indexOf(row) < baseEntryIndex,
        `${row.kind} lands before next() (journal: ${trace()})`);
    }
    assert.ok(priorSummarySeq < shadowedRange.start,
      `the prior summary is outside the shadowed range `
      + `(prior=${String(priorSummarySeq)}, range=${String(shadowedRange.start)}..${String(shadowedRange.end)})`);
    assert.equal(shadowedRange.start, preSurfaceSeqs[1],
      'the shadowed range starts at turn 1\'s system message');
    assert.equal(shadowedRange.end, preSurfaceSeqs.at(-1),
      'the shadowed range runs to the last surface row: nothing stands after the container');
    assert.equal(preSurfaceSeqs.length, 65, 'the surface before the point: the prior summary and 16 turns of 4 rows');
    assert.equal(t3['shadowedNodes'], 64, 'every row after the prior summary is shadowed');
    assert.equal(t3['putNodes'], 14,
      'the four kept turns are put word for word: 3 rows of turn 13 and 4 rows of each later turn');
    assert.equal(t3['keptTurns'], 4, 'the T3 cut keeps the four kept turns');
    assert.equal(t3['removedWithoutRecall'], 64,
      'the removed span count is journaled, and the cremated sums are its carrier');
    assert.equal(preSurfaceSeqs[0], priorSummarySeq,
      'the prior summary is the surface node before the cut');
    assert.ok(shadowed > replacement,
      `the summary still shrinks the history before the cut `
      + `(${String(shadowed)} shadowed, ${String(replacement)} replacement)`);
    const replacementSeq = Number(t3['replacementSeq']);
    assert.ok(Number.isSafeInteger(replacementSeq), 'the splice names its replacement seq');
    const ask = beforeBase.filter(record => record.kind === 't3-compact-ask').at(-1);
    assert.ok(ask !== undefined, `the T3 ask row is journaled (journal: ${trace()})`);
    assert.equal(ask['t3Seq'], shadowedRange.end,
      't3Seq names the shadowed range end on the ask row');
    assert.equal(t3['part'], 2, 'the new summary is part 2 after the retained part 1');
    const post = Number(hijack[0]?.['reading']) - (shadowed - replacement);
    assert.equal(postAtSplice, post,
      `the splice prices the post reading at ${String(post)} tokens`);
    assert.ok(post >= 160_001,
      `the post-T3 reading ${String(post)} is still over the tier-3 share (160,001), `
      + 'which is what arms the host compaction');
    const replacementEvent = session.eventAt?.(replacementSeq);
    assert.ok(replacementEvent !== undefined, 'the replacement row is on the session log');
    const replacementData = replacementEvent.data as Record<string, unknown>;
    const replacementSource = replacementData['source'] as Record<string, unknown>;
    const replacementText = ((replacementData['content'] as readonly Record<string, unknown>[])[0]?.['text']) as string;
    assert.equal(replacementSource['kind'], 'cremator-summary',
      'the replacement row is a cremator-summary node');
    assert.equal(replacementSource['part'], 2, 'the replacement row is summary part 2');
    assert.ok(replacementText.startsWith('<cremator-summary part="2">'),
      'the container opens with the model-written summary, wrapped as part 2');
    const summaryEnd = replacementText.indexOf('</cremator-summary>');
    assert.ok(summaryEnd >= 600 && summaryEnd < 1_000,
      `the model-written summary is the terse answer (${String(summaryEnd)} chars before its close)`);
    const tailStart = replacementText.indexOf('[tool result]\n', summaryEnd);
    assert.ok(tailStart > summaryEnd, 'the kept turns follow the summary inside the same container');
    assert.ok(replacementText.slice(tailStart).includes(oversizedBody(560_000)),
      'the newest tool result stands in the container word for word');
    const triggerAtBase = triggerAtBaseEntries[baseEntriesBefore];
    const crematedAtBase = crematedAtBaseEntries[baseEntriesBefore];
    assert.ok(triggerAtBase != null && crematedAtBase != null);
    assert.equal(triggerAtBase.lastFireUsage, post,
      `the splice's baseline is the measured post reading (${String(post)} tokens)`);
    assert.equal(triggerAtBase.scale, 'host', 'the host reading remains host scale');
    assert.equal(triggerAtBase.baselinePending, false, 'the splice publishes a baseline');
    assert.ok(crematedAtBase.t3.shadowed > 0 && crematedAtBase.t3.replacement > 0,
      'the cremated T3 sums are published');
    assert.equal(crematedAtBase.t2.shadowed, 0, 'no tier-2 fold ran, so its sums stay empty');
    assert.equal(hostStarts, 1,
      `exactly one host compaction starts, after the T3 ladder, at the post reading `
      + `(${String(post)} tokens)`);
    assert.equal(compactionStartSeqs.length, 1, 'one host compaction/start');
    assert.equal(checkpointSeqs.length, 1, 'one host compact-checkpoint');
    assert.equal(compactionEndSeqs.length, 1, 'one host compaction/end');
    assert.ok(compactionStartSeqs[0]! < checkpointSeqs[0]!
      && checkpointSeqs[0]! < compactionEndSeqs[0]!,
      'the host row order is start, checkpoint, end');
    assert.ok(compactionStartSeqs[0]! > shadowedRange.end,
      'the host compaction starts after the T3 shadowed span');
    assert.ok(compactionStartSeqs[0]! > replacementSeq,
      'the host compaction starts after the T3 replacement row');
    const nativeRows = journal.filter(record => record.kind === 'native-compaction');
    assert.deepEqual(nativeRows.map(record => record['phase']), ['start', 'end'],
      `the one host compaction is journaled as its start and end phases (journal: ${trace()})`);
    assert.equal(nativeRows.filter(record => record['phase'] === 'start').length, 1,
      'one start-phase native-compaction row');
    assert.equal(nativeRows.filter(record => record['phase'] === 'end').length, 1,
      'one end-phase native-compaction row');
    assert.equal(nativeRows[0]?.['seq'], compactionStartSeqs[0],
      'the start phase row names the host compaction/start seq');
    assert.equal(nativeRows[1]?.['seq'], compactionEndSeqs[0],
      'the end phase row names the host compaction/end seq');
    const labeledRows = journal.filter(record =>
      record.kind === 'native-compaction'
      && record['exception'] === 't3-retained-prefix-above-point');
    assert.equal(labeledRows.length, 1,
      `exactly one native-compaction row carries the T3 retained-prefix exception `
      + `(labeled=${String(labeledRows.length)}, post=${String(post)}, journal: ${trace()})`);
    assert.ok(labeledRows[0] !== undefined && nativeRows.includes(labeledRows[0]),
      'the label rides a row of the allowed compaction, not a row of its own');
    assert.ok(journal.indexOf(labeledRows[0]!) > journal.indexOf(t3),
      `the labeled row follows t3-summarized `
      + `(t3=${String(journal.indexOf(t3))}, label=${String(journal.indexOf(labeledRows[0]!))})`);
    assert.equal(labeledRows[0]?.['phase'], 'start',
      'the label rides the start phase, the first native row after the splice');
    assert.equal(kinds(journal, 'native-compaction-deferred').length, 0,
      'no ask window deferred the host compaction');
    assert.equal(kinds(journal, 't3-summarized').length, 1,
      'no second T3 runs after the host row');
    assert.equal(kinds(journal, 't3-compact-ask').length, 1,
      'no second T3 ask runs after the host row');
    const triggerAfter = readPruneTriggerState(target, () => {}, session.id);
    const crematedAfter = readCrematedSums(target, session.id, () => {});
    assert.equal(triggerAfter?.lastFireUsage, null,
      'the host row clears the splice baseline');
    assert.equal(triggerAfter?.baselinePending, true,
      'the host row leaves the baseline pending');
    assert.equal(triggerAfter?.scale, 'host', 'the rebased latch keeps the host scale');
    assert.equal(triggerAfter?.t1Count, 0, 'the host row drops the tier-1 count');
    assert.equal(triggerAfter?.t2Count, 0, 'the host row drops the tier-2 count');
    assert.equal(triggerAfter?.t2Queued, false, 'the host row clears the tier-2 queue');
    assert.deepEqual(crematedAfter?.t3, crematedAtBase.t3,
      'the host row leaves the published cremated T3 sums in place');
    assert.deepEqual(crematedAfter?.t2, crematedAtBase.t2,
      'the host row leaves the cremated T2 sums untouched');
    const surfaceAfter = session.surface?.nodes ?? [];
    assert.equal(surfaceAfter[0], priorSummarySeq,
      'the retained part-1 summary stays at the front of the surface');
    assert.equal(surfaceAfter[1], replacementSeq,
      'the T3 part-2 replacement covers the shadowed span');
    assert.equal(surfaceAfter.at(-1), checkpointSeqs[0],
      'the host checkpoint is the last surface node');
  } finally {
    await mount.close();
    cleanup(dir);
  }
}

test('C: an oversized T3 retained prefix allows exactly one native compaction after the ladder',
  async () => {
    await oversizedRetainedPrefixCase();
  });

runSuite("test/t3-retained-prefix.test.ts");

