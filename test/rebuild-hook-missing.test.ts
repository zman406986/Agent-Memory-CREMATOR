import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runSuite, test } from './support/cases.mjs';
import { sha256Sync, toBytes } from '@cremator/core';
import type { Ledger } from '@cremator/core';
import { createRacoonsPlugin, resolveSessionStorage, resolveStorage } from '../src/plugin.js';
import type { DshMountContext, RacoonsJournalRecord, RebuildHandoff } from '../src/plugin.js';
import { openLedger } from '../src/storage.js';
import type { RebuildPendingVerdict } from '../src/rebuild-plan.js';
import { installedDshTree } from './dsh-tree.js';
import { openDshSession } from './support/dsh-session-fixture.js';


const MODEL_SOURCE = { kind: 'model', provider: 'deepseek', model: 'deepseek-flash' };

interface MissingTestSession {
  readonly id: string;
  readonly seq: number;
  readonly header: unknown;
  append(type: string, data: unknown): void;
}

interface OnContext {
  on(event: string, listener: unknown, options?: unknown): unknown;
  waterfall(scope: unknown, event: string, payload: unknown,
    next: () => Promise<unknown>): Promise<unknown>;
}

const verdictOf = (unitId: string): RebuildPendingVerdict => ({
  unitId, kind: 'assistant-reasoning', action: 'forgetall', nodeSeq: null,
  digest: sha256Sync(toBytes(`reasoning ${unitId}`)),
});

test('rebuild-hook-missing: one silent step raises the line once per pass round', async () => {
  const tree = installedDshTree();
  const load = (path: string): Promise<unknown> =>
    import(pathToFileURL(join(tree.packages, path)).href);
  const { Context } = await load('cordis/lib/index.js') as { Context: new () => OnContext };
  const { scopeTarget } = await load('dsh-scope/lib/index.js') as {
    scopeTarget: (target: unknown, agent: unknown) => unknown;
  };

  const scratch = join(process.cwd(), 'scratchpad');
  mkdirSync(scratch, { recursive: true });
  const home = mkdtempSync(join(scratch, 'dsh-rebuild-missing-'));
  const outerHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const ledgers: Ledger[] = [];
  try {
    const ctx = new Context();
    const { sessions: store, live } = await openDshSession<MissingTestSession>(ctx, {
      id: 'rebuild-missing-session', cwd: join(home, 'work'), packages: tree.packages,
    });

    const agent = { session: live, options: {} };
    const preStep = (turn: number, step: number, messages: readonly unknown[] = [],
      decision: 'enter' | 'reject' = 'enter'):
      Promise<unknown> => (ctx as OnContext).waterfall(
        scopeTarget(agent, agent), 'agent/pre-step',
        { agent, messages, turn, step, signal: new AbortController().signal },
        async () => ({ kind: decision }));
    const startTurn = (turn: number): void => live.append('turn/start', { turn });
    const endTurn = (turn: number, kind: 'blocked' | 'completed' = 'completed'): void =>
      live.append('turn/end', { turn, reason: { kind } });
    const startStep = (turn: number, step: number): void => live.append('step/start', { turn, step });
    const endStep = (turn: number, step: number): void => live.append('step/end', { turn, step });
    const silentStep = (turn: number, step: number): void => {
      startStep(turn, step);
      endStep(turn, step);
    };

    const root = join(home, 'storages', 'missing');
    const sink: RacoonsJournalRecord[] = [];
    const kindsOf = (records: readonly RacoonsJournalRecord[], kind: string):
      readonly Record<string, unknown>[] =>
      records.filter((record) => record.kind === kind) as readonly Record<string, unknown>[];
    const handoffs = new Map<string, RebuildHandoff>();
    await createRacoonsPlugin({
      storage: { root },
      openLedger: async (sessionId: string): Promise<Ledger> => {
        const ledger = await openLedger(
          resolveSessionStorage(resolveStorage({ root }, undefined).root ?? root, sessionId),
          { nowMs: () => Date.now() });
        ledgers.push(ledger);
        return ledger;
      },
      journal: (record) => sink.push(record),
      rebuildHostBase: tree.packages,
      rebuildHandoffs: handoffs,
    }).apply(ctx as DshMountContext, {});

    handoffs.set(live.id, { verdicts: [verdictOf('unit-missing-1')], removedUnits: new Map() });
    const marker = { id: 'marker-missing', source: { kind: 'cremator' } };
    startTurn(1);
    const rejected = await preStep(1, 1, [marker]);
    assert.deepEqual(rejected, { kind: 'reject' }, 'the marker step was rejected');
    endTurn(1, 'blocked');
    startTurn(2);
    assert.deepEqual(await preStep(2, 1, [], 'reject'), { kind: 'reject' });
    assert.equal(kindsOf(sink, 'rebuild-hook-missing').length, 0,
      'a marker rejection raises nothing');
    endTurn(2, 'blocked');
    startTurn(3);
    await preStep(3, 1);
    silentStep(3, 1);
    await preStep(3, 2);
    silentStep(3, 2);
    await preStep(3, 3);
    endTurn(3);

    handoffs.set(live.id, { verdicts: [verdictOf('unit-replaced')], removedUnits: new Map() });
    startTurn(4);
    await preStep(4, 1);
    silentStep(4, 1);
    handoffs.set(live.id, { verdicts: [verdictOf('unit-missing-2')], removedUnits: new Map() });
    await preStep(4, 2);
    silentStep(4, 2);
    await preStep(4, 3);
    endTurn(4);

    const seed = { provider: MODEL_SOURCE.provider, model: MODEL_SOURCE.model };
    handoffs.set(live.id, { verdicts: [verdictOf('unit-missing-3')], removedUnits: new Map() });
    startTurn(5);
    await preStep(5, 1);
    startStep(5, 1);
    const abortedRequest = new AbortController();
    abortedRequest.abort();
    await (ctx as OnContext).waterfall(
      scopeTarget(agent, agent), 'agent/request',
      { agent, turn: 5, step: 1, signal: abortedRequest.signal },
      async () => seed);
    const abortedSkips = kindsOf(sink, 'rebuild-skipped')
      .filter((record) => record['reason'] === 'aborted');
    assert.equal(abortedSkips.length, 1,
      'the dispatch reached the listener and the aborted request landed no block');
    endStep(5, 1);
    endTurn(5);
    startTurn(6);
    assert.deepEqual(await preStep(6, 1, [], 'reject'), { kind: 'reject' });
    endTurn(6, 'blocked');
    startTurn(7);
    await preStep(7, 1);
    silentStep(7, 1);
    await preStep(7, 2);
    endTurn(7);

    assert.deepEqual(kindsOf(sink, 'rebuild-hook-missing').map(record => [
      record['sessionId'], record['turn'], record['step'],
    ]), [[live.id, 3, 2], [live.id, 4, 3], [live.id, 7, 2]],
    'only a step opened for the current batch without a dispatch raises the line, once per batch');

    handoffs.clear();
    const memorySink: RacoonsJournalRecord[] = [];
    const memoryHandoffs = new Map<string, RebuildHandoff>();
    await createRacoonsPlugin({
      storage: { databasePath: ':memory:' },
      journal: (record) => memorySink.push(record),
      rebuildHostBase: tree.packages,
      rebuildHandoffs: memoryHandoffs,
    }).apply(ctx as DshMountContext, {});
    memoryHandoffs.set(live.id, { verdicts: [verdictOf('unit-missing-4')], removedUnits: new Map() });
    startTurn(8);
    await preStep(8, 1);
    startStep(8, 1);
    await (ctx as OnContext).waterfall(
      scopeTarget(agent, agent), 'agent/request',
      { agent, turn: 8, step: 1, signal: new AbortController().signal },
      async () => seed);
    const refused = memorySink.filter(
      (record) => record.kind === 'rebuild-refused') as readonly Record<string, unknown>[];
    assert.equal(refused.length, 1, 'the dispatch reached the listener and was refused by name');
    assert.equal(refused[0]?.['reason'], 'no-storage-root');
    const withheld = memorySink.filter(
      (record) => record.kind === 'rebuild-withheld') as readonly Record<string, unknown>[];
    assert.equal(withheld.length, 1, 'the final refusal wrote one withheld line per verdict');
    assert.equal(withheld[0]?.['reason'], 'no-storage-root');
    assert.equal(memoryHandoffs.has(live.id), false, 'the final refusal spent the batch');
    endStep(8, 1);
    await preStep(8, 2);
    silentStep(8, 2);
    await preStep(8, 3);
    endTurn(8);
    assert.equal(kindsOf(memorySink, 'rebuild-hook-missing').length, 0,
      'a spent batch leaves nothing for the watch to report');

    await store.flush(live);
  } finally {
    for (const ledger of ledgers) {
      try { await ledger.close(); } catch {  }
    }
    if (outerHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = outerHome;
    rmSync(home, { recursive: true, force: true });
  }
});

runSuite("test/rebuild-hook-missing.test.ts");
