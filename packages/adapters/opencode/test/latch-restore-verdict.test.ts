
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import { PruneWindowTrigger } from '@cremator/core';
import { readDurableTierState, writeDurableTierState } from '../src/mount-state.js';
import { resolveStorage, sessionStorage } from '../src/storage.js';
import { emptyTierState } from '../src/tier-state.js';
import { createOpencodeMount } from '../src/plugin.js';
import type { OpencodeJournalRecord } from '../src/plugin.js';
import type { OpencodeHostEvent, OpencodeMessage } from '../src/host.js';
import { text, userMessage } from './fixtures.js';

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'racoons-oc-latch-restore-'));
}

function cleanup(dir: string): void {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25); }
  }
}

const RESTART_WINDOW_OLD = 200_000;
const RESTART_WINDOW = 100_000;
const RESTART_BAR = 20_000;
const RESTART_BASELINE = 50_000;
const RESTART_READING = 95_000;
const RESTART_MODEL = 'p|m|';

function stepEvent(sessionId: string, messageId: string, inputTokens: number): OpencodeHostEvent {
  return {
    type: 'session.step.ended',
    data: {
      sessionID: sessionId, assistantMessageID: messageId, finish: 'stop', cost: 0,
      tokens: { input: inputTokens, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  };
}

function restartConversation(): OpencodeMessage[] {
  return [userMessage('msg_restart_turn', [text('a turn below the bar')])];
}

function seedRestartBaseline(
  target: Parameters<typeof writeDurableTierState>[0], windowTokens: number,
): void {
  const written = writeDurableTierState(target, {
    ...emptyTierState(),
    trigger: { lastFireUsage: RESTART_BASELINE, belowSinceFire: false, baselinePending: false },
    windowTokens,
    windowModel: RESTART_MODEL,
  });
  assert.equal(written.ok, true, 'the previous process left a baseline record');
}

interface RestartReading {
  readonly crossed: boolean;
  readonly latch: Readonly<Record<string, unknown>>;
  readonly records: readonly OpencodeJournalRecord[];
  readonly target: Parameters<typeof writeDurableTierState>[0];
}

async function readRestart(
  root: string, id: string, seededWindow: number, liveWindow: number,
): Promise<RestartReading> {
  const target = sessionStorage(resolveStorage({ crematorStorageRoot: root }), id);
  seedRestartBaseline(target, seededWindow);
  const records: OpencodeJournalRecord[] = [];
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: root },
    journal: record => records.push(record),
    contextWindowTokens: liveWindow,
    pruneThresholdTokens: RESTART_BAR,
    askGrammar: 'prune-two-option',
    askGenerate: async () => ({ text: '' }),
  });
  try {
    await mount.requestOnly('compaction', { sessionID: id, messages: [] });
    const entry = mount.sessions.get(id);
    assert.ok(entry !== undefined, 'the session opened before its first boundary');
    entry.pendingEstimates.push({ revision: 'restart-seed', inputTokens: 1 });
    await mount.event(stepEvent(id, 'msg_restart_row', RESTART_READING));
    await mount.transform(id, restartConversation(),
      { model: { providerID: 'p', id: 'm' } });
    const line = records.filter(record => record.kind === 'prune-threshold').at(-1);
    assert.ok(line !== undefined, 'the first boundary took a reading');
    entry.persistTierState();
    return {
      crossed: line['crossed'] === true,
      latch: (line['latch'] ?? {}) as Readonly<Record<string, unknown>>,
      records, target,
    };
  } finally {
    await mount.close();
  }
}

test('a restarted baseline whose window changed is re-armed', async () => {
  const dir = scratch();
  try {
    const run = await readRestart(join(dir, 'changed'), 'ses_restart_1441_changed',
      RESTART_WINDOW_OLD, RESTART_WINDOW);
    assert.equal(run.crossed, false,
      'the 95,000 reading is the new baseline, not a fire on the old scale');
    assert.equal(run.latch['lastFireUsage'] ?? null, null,
      'the re-armed latch carries no baseline into the reading');
    assert.equal(run.latch['baselineReason'] ?? null, 'cold',
      'the reading is the cold baseline the re-arm left to fill');
    const changed = run.records.filter(record => record.kind === 'baseline-window-changed');
    assert.equal(changed.length, 1, 'the restart names the scale it left once');
    assert.equal(changed[0]?.['fromWindow'], RESTART_WINDOW_OLD);
    assert.equal(changed[0]?.['toWindow'], RESTART_WINDOW);
    assert.equal(changed[0]?.['fromModel'], RESTART_MODEL);
    assert.equal(changed[0]?.['toModel'], RESTART_MODEL);
    const stored = readDurableTierState(run.target);
    assert.equal(stored?.windowTokens, RESTART_WINDOW,
      'the restart writes the window it now runs under');
    assert.equal(stored?.windowModel, RESTART_MODEL,
      'and the model that window belongs to');
  } finally {
    cleanup(dir);
  }
});

test('a windowless boundary keeps the stamp for the first windowed one', async () => {
  const dir = scratch();
  try {
    const id = 'ses_restart_1441_windowless';
    const target = sessionStorage(resolveStorage({ crematorStorageRoot: dir }), id);
    seedRestartBaseline(target, RESTART_WINDOW_OLD);
    const records: OpencodeJournalRecord[] = [];
    const mount = createOpencodeMount({
      storage: { crematorStorageRoot: dir },
      journal: record => records.push(record),
      pruneThresholdTokens: RESTART_BAR,
      askGrammar: 'prune-two-option',
      askGenerate: async () => ({ text: '' }),
    });
    try {
      await mount.requestOnly('compaction', { sessionID: id, messages: [] });
      const entry = mount.sessions.get(id);
      assert.ok(entry !== undefined, 'the session opened');
      entry.pendingEstimates.push({ revision: 'restart-seed', inputTokens: 1 });
      await mount.event(stepEvent(id, 'msg_restart_row', RESTART_READING));
      await mount.transform(id, restartConversation(),
        { model: { providerID: 'p', id: 'm' } });
      assert.deepEqual(entry.restoredBaselineStamp,
        { windowTokens: RESTART_WINDOW_OLD, model: RESTART_MODEL },
        'a boundary with no window cannot judge the stamp, so it keeps it');
      assert.equal(records.filter(record => record.kind === 'prune-threshold'
        || record.kind === 'baseline-window-changed').length, 0,
      'a windowless boundary prices and re-arms nothing');
      entry.persistTierState();
      const stored = readDurableTierState(target);
      assert.equal(stored?.windowTokens, RESTART_WINDOW_OLD,
        'the record keeps the scale its baseline belongs to');
      assert.equal(stored?.windowModel, RESTART_MODEL);

      entry.windowTokens = RESTART_WINDOW;
      entry.pruneTrigger.setWindowTokens(RESTART_WINDOW);
      await mount.transform(id, restartConversation(),
        { model: { providerID: 'p', id: 'm' } });
      assert.equal(entry.restoredBaselineStamp, null, 'the windowed boundary spends it');
      assert.equal(records.filter(record => record.kind === 'baseline-window-changed').length, 1,
        'and judges the old scale against the new one');
      const threshold = records.filter(record => record.kind === 'prune-threshold').at(-1);
      assert.equal(threshold?.['crossed'], false,
        'the 95,000 reading fills the re-armed baseline instead of firing');
    } finally {
      await mount.close();
    }
  } finally {
    cleanup(dir);
  }
});

test('a trigger the latch refuses seeds no stamp', async (t) => {
  const dir = scratch();
  try {
    const id = 'ses_restart_1441_refused';
    const target = sessionStorage(resolveStorage({ crematorStorageRoot: dir }), id);
    seedRestartBaseline(target, RESTART_WINDOW_OLD);
    const records: OpencodeJournalRecord[] = [];
    const mount = createOpencodeMount({
      storage: { crematorStorageRoot: dir },
      journal: record => records.push(record),
      contextWindowTokens: RESTART_WINDOW,
      pruneThresholdTokens: RESTART_BAR,
      askGrammar: 'prune-two-option',
      askGenerate: async () => ({ text: '' }),
    });
    try {
      t.mock.method(PruneWindowTrigger.prototype, 'restore', () => {
        throw new Error('refused by the test');
      });
      await mount.requestOnly('compaction', { sessionID: id, messages: [] });
      const entry = mount.sessions.get(id);
      assert.ok(entry !== undefined, 'the session opened');
      assert.equal(entry.restoredBaselineStamp, null,
        'a baseline the latch refused carries no stamp');
      entry.pendingEstimates.push({ revision: 'restart-seed', inputTokens: 1 });
      await mount.event(stepEvent(id, 'msg_restart_row', RESTART_READING));
      await mount.transform(id, restartConversation(),
        { model: { providerID: 'p', id: 'm' } });
      assert.equal(records.filter(record => record.kind === 'baseline-window-changed').length, 0,
        'a refused baseline is not judged against the new scale');
      assert.equal(records.filter(record => record.kind === 'mount-state-error'
        && record['fact'] === 'trigger').length, 1,
      'the refusal is named at the open');
    } finally {
      await mount.close();
    }
  } finally {
    cleanup(dir);
  }
});

runSuite('packages/adapters/opencode/test/latch-restore-verdict.test.ts');

