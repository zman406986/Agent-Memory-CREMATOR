
import assert from 'node:assert/strict';
import { runSuite, describe, it } from './support/cases.mjs';
import { DEFAULT_TIERED_COMPACTION, PruneWindowTrigger } from '@cremator/core';
import type { TieredCompactionConfig } from '@cremator/core';
import { applyT2Fold, applyT3Summary } from '../src/tiered-compaction.js';
import { protectedSummaryText } from '../src/t2-fold.js';
import type {
  DshLlmChunk, DshLlmService, DshLlmStreamOptions, DshMountSession, RacoonsJournalRecord,
  RacoonsSessionEntry,
} from '../src/plugin.js';

const TIERED: TieredCompactionConfig = { ...DEFAULT_TIERED_COMPACTION, keepReasoningTurns: 2 };
const NEWEST_TASK = '  Fix the failing test in src/cut.ts.\nKeep the public names.  ';
const EDIT_ARGS = '{"file_path":"src/cut.ts","old_string":"a","new_string":"b"}';

interface Event {
  readonly type: string;
  readonly seq: number;
  readonly data: Record<string, unknown>;
  readonly surfaceOp?: unknown;
  readonly sourceEventSeqs?: readonly number[];
}

function makeSession(newestResult = 'Edited src/cut.ts.'): { readonly session: DshMountSession; readonly log: Event[] } {
  const log: Event[] = [];
  const surfaceNodes: number[] = [];
  const append = (type: string, data: unknown, options?: Record<string, unknown>): { readonly seq: number } => {
    const seq = log.length;
    const surfaceOp = options?.['surfaceOp'];
    if (surfaceOp === 'append') {
      surfaceNodes.push(seq);
    } else if (typeof surfaceOp === 'object' && surfaceOp !== null) {
      const op = surfaceOp as { readonly startSeq: number; readonly endSeq: number };
      const start = surfaceNodes.indexOf(op.startSeq);
      surfaceNodes.splice(start, surfaceNodes.indexOf(op.endSeq) - start + 1, seq);
    }
    const sourceEventSeqs = options?.['sourceEventSeqs'];
    log.push({ type, seq, data: data as Record<string, unknown>, surfaceOp,
      ...(Array.isArray(sourceEventSeqs) ? { sourceEventSeqs } : {}),
    });
    return { seq };
  };
  const onSurface = { surfaceOp: 'append' };
  const user = (text: string): { readonly seq: number } => append('user/message',
    { id: `u-${String(log.length)}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    onSurface);
  const assistant = (text: string, call: readonly unknown[] = []): { readonly seq: number } => append('assistant/message', {
    message: { id: `a-${String(log.length)}`, role: 'assistant', content: [
      { type: 'reasoning', text: `Think about: ${text}` },
      { type: 'text', text },
      ...call,
    ] },
  }, onSurface);
  const result = (callId: string, text: string): { readonly seq: number } => append('tool/result', {
    message: { id: `r-${String(log.length)}`, role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] },
  }, onSurface);

  append('system/message', { message: { id: 'sys-0', role: 'system', content: [{ type: 'text', text: 'System instructions.' }] } }, onSurface);
  user('First task: read a.ts.');
  assistant('Reading a.ts.', [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"a.ts"}' }]);
  result('c1', `Contents of a.ts.\n${'x'.repeat(600)}`);
  user('Second task: read b.ts.');
  assistant('Reading b.ts.');
  user(NEWEST_TASK);
  assistant('Editing cut.ts.', [{ type: 'tool-call', id: 'c2', name: 'edit', arguments: EDIT_ARGS }]);
  result('c2', newestResult);

  const session = {
    id: 'sess-put-tail',
    surface: { nodes: surfaceNodes },
    eventAt: (seq: number) => log[seq],
    deriveEventMessage: (event: Event | undefined) => {
      if (event === undefined) return null;
      const data = event.data;
      if (event.type === 'user/message') return data;
      return data['message'] ?? null;
    },
    requestHeader: () => ({ config: { provider: 'mock', model: 'mock-model' }, tools: [] }),
    append,
  };
  return { session: session as unknown as DshMountSession, log };
}

function makeEntry(tiered: TieredCompactionConfig): RacoonsSessionEntry {
  return {
    sessionId: 'sess-put-tail',
    pruneRounds: 0,
    pruneTrigger: new PruneWindowTrigger(200_000, 100_000, tiered),
    latchBaselineScale: 'host',
    copyOriginBySeq: new Map<number, number>(),
    keptUnits: new Map(),
    compactionGeneration: 0,
    billedPromptTokens: null,
    port: { snapshot: async () => ({ revision: '0' }) },
  } as unknown as RacoonsSessionEntry;
}

function cardTextOf(log: readonly Event[], seq: number): string {
  assert.equal(log[seq]?.type, 'user/message', 'the row is the card');
  const message = (log[seq]!.data['message'] ?? log[seq]!.data) as { readonly content: readonly { readonly text: string }[] };
  return message.content[0]!.text;
}

describe('the tail is put into the fold card and the summary', () => {
  it('a tier 2 fold leaves the surface with the system row and one card holding the tail word for word', async () => {
    const { session, log } = makeSession();
    const records: RacoonsJournalRecord[] = [];
    const journal = (kind: string, fields: Record<string, unknown>): void => {
      records.push({ kind, atMs: 1, ...fields } as unknown as RacoonsJournalRecord);
    };

    const applied = await applyT2Fold({
      session, entry: makeEntry(TIERED), tiered: TIERED, turn: 3, step: 1, journal,
      estimateMessage: (msg: unknown) => Math.ceil((JSON.stringify(msg) ?? '').length / 4),
    });

    assert.equal(applied.applied, true, JSON.stringify(records.filter(record => record.kind.endsWith('-skipped'))));
    assert.deepEqual(session.surface?.nodes, [0, 11], 'the system row and the card are the whole surface; the price and notice rows stay off it');
    const card = cardTextOf(log, 11);
    assert.ok(card.startsWith('[cremator-folded v1] Earlier context folded:'), 'history before the cut is condensed');
    assert.ok(card.includes('[user]\nFirst task: read a.ts.'));
    assert.ok(card.includes('read file: a.ts'), 'the condensed part keeps its one-line tool log');
    const tailAt = card.indexOf('[reasoning]\nThink about: Reading b.ts.');
    assert.ok(tailAt > 0, 'the tail follows the condensed history');
    assert.ok(card.includes(`[user]\n${NEWEST_TASK}`), 'the newest user message is word for word, spaces included');
    assert.ok(card.includes(`[tool call edit]\n${EDIT_ARGS}`), 'the tool call arguments are word for word');
    assert.ok(card.includes('[tool result]\nEdited src/cut.ts.'), 'the tool result is word for word');
    const surface = session.surface!.nodes as readonly number[];
    assert.equal(log.filter(event => event.type === 'user/message' && event.seq !== 11)
      .some(event => surface.includes(event.seq)), false, 'no user row stays outside the card');
    const fold = records.find(record => record.kind === 't2-folded');
    assert.deepEqual(fold?.['shadowedRange'], { start: 1, end: 8 });
    assert.equal(fold?.['putNodes'], 4, 'rows 5 to 8 are put, rows 1 to 4 are condensed');
  });

  it('a tier 3 summary puts the tail after the model-written part and the model never reads the tail', async () => {
    const { session, log } = makeSession();
    const asks: DshLlmStreamOptions[] = [];
    const llm: DshLlmService = {
      async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
        asks.push(options);
        yield { type: 'text-delta', index: 0, text: 'Summary of the earlier work.' };
        yield { type: 'finish', reason: 'stop' };
      },
    };

    const applied = await applyT3Summary({
      session, entry: makeEntry(TIERED), tiered: TIERED, turn: 3, step: 1, llm,
      journal: () => {},
      estimateMessage: (msg: unknown) => Math.ceil((JSON.stringify(msg) ?? '').length / 4),
    });

    assert.equal(applied.applied, true);
    assert.deepEqual(session.surface?.nodes, [0, 10], 'the system row and the summary are the whole surface; the price row stays off it');
    const container = cardTextOf(log, 10);
    const closeAt = container.indexOf('</cremator-summary>');
    assert.ok(container.startsWith('<cremator-summary part="1">\nSummary of the earlier work.\n</cremator-summary>'));
    assert.ok(closeAt > 0 && container.indexOf(`[user]\n${NEWEST_TASK}`) > closeAt,
      'the tail follows the model-written summary, not summarized');
    assert.ok(container.includes(`[tool call edit]\n${EDIT_ARGS}`));
    const asked = JSON.stringify(asks[0]?.messages);
    assert.ok(asked.includes('Second task: read b.ts.'), 'the history before the cut is what the model summarizes');
    assert.equal(asked.includes(NEWEST_TASK), false, 'the tail is not sent to be summarized');
  });

  it('recovers original user text and retained evidence from a legacy fold', async () => {
    const { session } = makeSession();
    const applied = await applyT2Fold({
      session, entry: makeEntry(TIERED), tiered: TIERED, turn: 3, step: 1, journal: () => {},
    });
    assert.equal(applied.applied, true);
    const cardSeq = session.surface!.nodes![1]!;
    const text = protectedSummaryText(session, [cardSeq, cardSeq], new Map(),
      new Set(['dsh:sess-put-tail:result:c1']), 512);
    assert.ok(text);
    assert.ok(text.includes(NEWEST_TASK));
    assert.equal(text.split(NEWEST_TASK).length, 2);
    assert.ok(text.includes('Contents of a.ts.'));
    assert.ok(!text.includes('Edited src/cut.ts.'));
    assert.ok(!text.includes('Think about: Reading a.ts.'));
  });

  it('declines to replace an old attachment with text', () => {
    const { session } = makeSession();
    const { seq } = session.append!('user/message', {
      role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: '看这张图' }, { type: 'image', url: 'mock-image' }],
    }, { surfaceOp: 'append' })!;
    assert.equal(protectedSummaryText(session, [seq], new Map(), new Set(), undefined), null);
  });

  it('a tombstone in the put tail keeps its recall reference in the fold card and in the summary', async () => {
    const tombstone = '[not retained] src/cut.ts lines 1-2 · necromancy recall:sha256:' + 'c'.repeat(64);
    const estimateMessage = (msg: unknown): number => Math.ceil((JSON.stringify(msg) ?? '').length / 4);
    const llm: DshLlmService = {
      async *stream(): AsyncIterable<DshLlmChunk> {
        yield { type: 'text-delta', index: 0, text: 'Summary of the earlier work.' };
        yield { type: 'finish', reason: 'stop' };
      },
    };

    const folded = makeSession(tombstone);
    const fold = await applyT2Fold({
      session: folded.session, entry: makeEntry(TIERED), tiered: TIERED, turn: 3, step: 1,
      journal: () => {}, estimateMessage,
    });
    assert.equal(fold.applied, true);
    assert.ok(cardTextOf(folded.log, 11).includes(`[tool result]\n${tombstone}`),
      'the fold card keeps the reference the model needs to restore the bytes');

    const summarized = makeSession(tombstone);
    const summary = await applyT3Summary({
      session: summarized.session, entry: makeEntry(TIERED), tiered: TIERED, turn: 3, step: 1,
      llm, journal: () => {}, estimateMessage,
    });
    assert.equal(summary.applied, true);
    const container = cardTextOf(summarized.log, 10);
    assert.ok(container.includes(`[tool result]\n${tombstone}`),
      'the summary container keeps the reference after the model-written part');
    assert.ok(container.indexOf(`[tool result]\n${tombstone}`) > container.indexOf('</cremator-summary>'));
  });
});

runSuite('test/tiered-put-tail.test.ts');
