import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { runSuite, test } from './support/cases.mjs';
import type { DshLlmChunk, DshLlmService, DshLlmStreamOptions } from '../src/plugin.js';
import { resolveSessionStorage } from '../src/plugin.js';
import { withTriggerScale, writePruneRound } from '../src/prune-round-store.js';
import type { JournalLine } from './support/fake-session.js';
import { ESTIMATE_MESSAGE, ROUTE, fakeSession, oversizedBody, step, text }
  from './support/fake-session.js';
import { cleanup, kinds } from './support/fake-mount.js';
import { dispatchOrdered, follow, orderedMount } from './support/ordered-mount.js';

test('a queued tier-2 fold runs when the forced tier-1 pass drops below the host point', async () => {
  await issue1189Case(false);
});

test('a probe below the host point lets the host compact without running the ladder',
  async () => {
    await issue1189Case(true);
  });

function issue1189Llm(window = 200_000): DshLlmService {
  return {
    async *stream(options: DshLlmStreamOptions): AsyncIterable<DshLlmChunk> {
      if (options['purpose'] === 'compaction') {
        yield { type: 'text-delta', index: 0, text: 'checkpoint body' };
        yield { type: 'finish', reason: 'stop' };
        return;
      }
      const messages = options.messages as readonly Readonly<Record<string, unknown>>[];
      const last = messages[messages.length - 1];
      const content = Array.isArray(last?.['content'])
        ? last['content'] as readonly Readonly<Record<string, unknown>>[] : [];
      const ask = content.map(block => typeof block['text'] === 'string' ? block['text'] : '').join('\n');
      const indices = [...ask.matchAll(/(?:^|\n)(\d+)\. \[/gu)].map(match => match[1]!);
      const forget = [...ask.matchAll(/(?:^|\n)(\d+)\. \[[^\]]*\] ?forget-me\.txt/gu)]
        .map(match => match[1]!);
      yield { type: 'text-delta', index: 0,
        text: `{${indices.map(index => forget.includes(index)
          ? `"${index}":{"forgetall":"early read"}`
          : `"${index}":{"keepall":true}`).join(',')}}` };
      yield { type: 'finish', reason: 'stop' };
    },
    async resolveModelInfo() {
      return { context: { contextWindow: window }, defaultMaxTokens: 0 };
    },
  };
}

async function issue1189Case(control: boolean): Promise<void> {
  mkdirSync('scratchpad', { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), 'scratchpad', 'cremator-prepass-'));
  const root = join(dir, 'racoons');
  const journal: JournalLine[] = [];
  const session = fakeSession('session-prepass', ROUTE);
  const trace = (): string => journal.map(record => record.kind).join(',');
  writePruneRound(resolveSessionStorage(root, session.id), 1, () => {}, session.id,
    withTriggerScale({
      lastFireUsage: 95_000,
      belowSinceFire: false, baselinePending: false, baselineReason: null,
      t1Count: 1, t2Count: 0, t1Failed45: true, t2Queued: true, rebuildBaseline: false,
    }, 'host'));
  const probe = { value: control ? 130_000 : 134_500 };
  const applied = { removal: 0 };
  let boundaryOpen = false;
  let thresholdSeen = false;
  const hostOwn = { value: 134_500 };
  let hostStarts = 0;
  const hostStartsAtJournalLine: number[] = [];
  const mount = orderedMount(root, journal, {
    estimateMessage: ESTIMATE_MESSAGE, llm: issue1189Llm(),
    config: {
      contextWindowTokens: 200_000,
      tieredCompaction: {
        keepReasoningTurns: 4, t2PostPassRatio: 0.45, tierLineRatio: 0.7,
      },
      pruneAskGrammar: '3option',
    },
    services: (name: string): unknown => {
      if (name === 'tokenMeter') {
        return { measure: () => ({ totalTokens: probe.value - applied.removal }) };
      }
      if (name === 'compaction') {
        return { config: { thresholdRatio: 0.8, headroomTokens: 65_536 } };
      }
      return undefined;
    },
    onJournal: (record: JournalLine) => {
      hostStartsAtJournalLine.push(hostStarts);
      if (boundaryOpen && record.kind === 'prune-threshold') thresholdSeen = true;
      if (boundaryOpen && record.kind === 'prune-apply'
        && thresholdSeen && Number(record['removals'] ?? 0) > 0) {
        applied.removal = 4_526;
      }
      if (record.kind === 't2-folded' || record.kind === 't3-summarized') {
        hostOwn.value = Math.max(0, hostOwn.value
          - (Number(record['shadowedTokenCount'] ?? 0) - Number(record['replacementTokenCount'] ?? 0)));
      }
    },
  });
  const hostCompaction = (): { kind: string; messages: never[] } => {
    if (hostOwn.value < 134_464) return { kind: 'enter', messages: [] };
    hostStarts += 1;
    session.append('compaction/start', { cause: 'threshold' });
    session.append('user/message', {
      message: { id: `compact-${String(hostStarts)}`, role: 'user',
        content: [text('host compact-checkpoint')], source: { kind: 'compact-checkpoint' } },
    }, { surfaceOp: 'append' });
    session.append('compaction/end', { cause: 'threshold' });
    return { kind: 'enter', messages: [] };
  };
  try {
    await mount.apply();
    follow(mount, session);
    const distinctBody = (turn: number, path: string, bytes: number): string => {
      const head = `#turn${String(turn)}-read-${path}:`;
      return `${head}${oversizedBody(Math.max(0, bytes - head.length))}`;
    };
    step(session, distinctBody(1, 'forget-me.txt', 18_104), 'forget-me', 'forget-me.txt', 1);
    session.append('turn/end', { turn: 1 });
    for (let turn = 2; turn <= 13; turn += 1) {
      step(session, distinctBody(turn, `early-${String(turn)}.txt`, 35_000 + turn * 500),
        `early-${String(turn)}`, `early-${String(turn)}.txt`, turn);
      session.append('turn/end', { turn });
    }
    step(session, distinctBody(14, 'mid-14.txt', 41_000), 'mid-14', 'mid-14.txt', 14);
    session.append('turn/end', { turn: 14 });
    step(session, distinctBody(15, 'tail-15.txt', 18_104), 'tail-15', 'tail-15.txt', 15);
    session.append('turn/end', { turn: 15 });
    await dispatchOrdered(mount.events, 'llm/stream', {
      sessionId: session.id, provider: ROUTE.provider, model: ROUTE.model,
      system: 'MAIN SYSTEM PROMPT',
      tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'read forget-me.txt' }] }],
    }, () => (async function* empty() {})());
    const boundaryStart = kinds(journal, 'prune-threshold').length;
    boundaryOpen = true;
    await dispatchOrdered(mount.events, 'agent/pre-step', {
      agent: { session }, messages: [], turn: 16, step: 2,
      signal: new AbortController().signal,
    }, hostCompaction);
    const atBoundary = kinds(journal, 'prune-threshold').slice(boundaryStart);
    const boundary = atBoundary.at(-1);
    assert.ok(boundary !== undefined, `the boundary journals its threshold row (journal: ${trace()})`);
    assert.equal(boundary['hostPoint'], 134_464,
      `the host point is the 80%/64KiB line (boundary: ${JSON.stringify(boundary)})`);
    assert.equal(boundary['barReading'], 'host-probe');
    assert.equal(boundary['crossed'], false, 'the boundary fires no ordinary tier-1 pass');
    assert.equal(boundary['tierReason'], 'queued-tier-2');
    assert.equal(boundary['t2Queued'], true, 'the queue armed before the step still waits');
    if (control) {
      assert.equal(kinds(journal, 'prune-apply').length, 0,
        `no tier-1 pass applies on a not-due pre-pass answer (journal: ${trace()})`);
      assert.equal(kinds(journal, 'tier-hijack-t1').length, 0,
        `no forced pass runs either (journal: ${trace()})`);
      assert.equal(kinds(journal, 'tier-hijack').length, 0,
        `no hijack runs on a not-due pre-pass answer (journal: ${trace()})`);
      assert.equal(kinds(journal, 't2-folded').length, 0,
        `no tier-2 row on a not-due pre-pass answer (journal: ${trace()})`);
      assert.equal(kinds(journal, 't3-summarized').length, 0,
        `no spurious tier-3 row (journal: ${trace()})`);
      assert.equal(hostStarts, 1, 'the host still compacts once');
      assert.equal(kinds(journal, 'native-compaction').length, 2,
        `the one host compaction is journaled as its start and end phases (journal: ${trace()})`);
      assert.equal(session.log.filter(event => event.type === 'compaction/start').length, 1,
        'one host compaction/start');
      return;
    }
    const hijack = kinds(journal, 'tier-hijack');
    assert.equal(hijack.length, 1,
      `the gate runs the hijack on the armed queue (journal: ${trace()})`);
    assert.equal(hijack[0]?.['forcedT1'], true, 'the hijack runs the tier-1 pass itself');
    assert.equal('gateReading' in (hijack[0] ?? {}), false,
      'the armed queue entered the gate, so the row carries no pre-pass answer');
    const forcedPass = kinds(journal, 'tier-hijack-t1').at(-1);
    assert.ok(forcedPass !== undefined,
      `the forced tier-1 pass is journaled by name (journal: ${trace()})`);
    assert.equal(forcedPass['reason'], 'hijack-forced');
    assert.equal(forcedPass['postPassReading'], 129_974,
      'the forced pass prices the surface it left');
    const applied = kinds(journal, 'prune-apply').at(-1);
    assert.ok(applied !== undefined && Number(applied['removals'] ?? 0) === 1,
      `the forced tier-1 pass applied its removal (apply: ${JSON.stringify(kinds(journal, 'prune-apply'))}; journal: ${trace()})`);
    assert.equal(applied?.['removedBytes'], 18_104,
      'the removed unit is the 18,104-byte read, 4,526 tokens at the host scale');
    assert.equal(hijack[0]?.['threshold'], 134_464, 'the host point is the gate threshold');
    assert.equal(hijack[0]?.['window'], 200_000, 'the host window stands with the point');
    assert.equal(hijack[0]?.['reading'], 129_974,
      'the fold prices the post-pass surface, not the pre-pass one');
    assert.equal(hijack[0]?.['source'], 'host', 'the post-pass reading carries the host scale');
    assert.equal(hijack[0]?.['softLine'], 90_001, 'the 45% line is the post-pass measurement');
    assert.equal(hijack[0]?.['decision'], 'write-t2');
    const foldRows = kinds(journal, 't2-folded');
    assert.equal(foldRows.length, 1, `one tier-2 fold lands (journal: ${trace()})`);
    assert.equal(hostStartsAtJournalLine[journal.indexOf(foldRows[0]!)], 0,
      'the fold lands before any host compaction');
    assert.equal(kinds(journal, 't3-summarized').length, 0,
      'the post-fold meter stays below the tier-3 line');
    const foldStarts = session.log.filter(event => event.type === 'compaction/start');
    assert.equal(foldStarts.length, foldRows.length,
      'every compaction start is a fold bracket, not a host compaction');
    assert.ok(foldRows.every(row => foldStarts.some(event => event.seq === row['startSeq'])),
      'each start is named by the fold row it opened');
    assert.equal(kinds(journal, 'native-compaction').length, 0,
      `no host compaction row: the ladder landed before the base listener (journal: ${trace()})`);
  } finally {
    await mount.close();
    cleanup(dir);
  }
}

test('an ordinary tier-1 pass records where the proposed step reaches DSH', async () => {
  mkdirSync('scratchpad', { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), 'scratchpad', 'cremator-handoff-'));
  try {
    for (const outcome of ['enter', 'reject', 'throw'] as const) {
      const journal: JournalLine[] = [];
      const session = fakeSession(`handoff-${outcome}`, ROUTE);
      const phaseRows = () => kinds(journal, 'prune-handoff');
      const phases = () => phaseRows().map(row => row['phase']);
      let reading = 50_000;
      const mount = orderedMount(join(dir, outcome), journal, {
        estimateMessage: ESTIMATE_MESSAGE,
        llm: issue1189Llm(1_048_576),
        config: { contextWindowTokens: 1_048_576, tieredCompaction: true,
          pruneAskScope: 'results', pruneAskGrammar: '3option' },
        services: name => name === 'tokenMeter'
          ? { measure: () => ({ totalTokens: reading }) }
          : name === 'compaction'
            ? { config: { thresholdRatio: 0.8, headroomTokens: 65_536 } }
            : undefined,
      });
      const payload = { agent: { session }, messages: [], turn: 2, step: 2,
        signal: new AbortController().signal };
      let enterDownstream!: () => void;
      const entered = new Promise<void>(resolve => { enterDownstream = resolve; });
      let releaseDownstream!: () => void;
      const pending = new Promise<void>(resolve => { releaseDownstream = resolve; });
      try {
        await mount.apply();
        follow(mount, session);
        step(session, oversizedBody(18_104), 'forget-me', 'forget-me.txt', 1);
        session.append('turn/end', { turn: 1 });
        await dispatchOrdered(mount.events, 'llm/stream', {
          sessionId: session.id, ...ROUTE, system: 'System',
          tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
          messages: [{ role: 'user', content: [text('read forget-me.txt')] }],
        }, () => (async function* empty() {})());
        const decision = { kind: 'enter', messages: [] };
        await dispatchOrdered(mount.events, 'agent/pre-step', { ...payload, step: 1 }, () => decision);
        assert.deepEqual(phases(), []);

        reading = 530_000;
        const result = { ...decision, kind: outcome };
        const failure = new Error('downstream error');
        const boundary = dispatchOrdered(mount.events, 'agent/pre-step', payload, async () => {
          enterDownstream();
          await pending;
          if (outcome === 'throw') throw failure;
          return result;
        });
        const failed = outcome === 'throw' ? assert.rejects(boundary, error => error === failure)
          : undefined;
        await entered;
        assert.equal(kinds(journal, 'prune-apply').at(-1)?.['status'], 'applied',
          JSON.stringify(journal));
        assert.equal(kinds(journal, 'tier-hijack-t1').length, 0);
        assert.deepEqual(phases(), ['next']);

        releaseDownstream();
        if (failed !== undefined) await failed;
        else {
          assert.equal(await boundary, result);
          assert.equal(phaseRows().at(-1)?.['decision'], outcome);
        }
        if (outcome === 'enter') {
          session.append('step/start', { turn: 2, step: 2 });
          await dispatchOrdered(mount.events, 'agent/request', payload, () => ({}));
        }
        session.append('turn/end', { turn: 2 });
        assert.deepEqual(phases(), outcome === 'enter' ? ['next', 'returned', 'step/start', 'agent/request']
          : ['next', outcome === 'throw' ? 'threw' : 'returned', 'turn/end']);
      } finally {
        releaseDownstream();
        await mount.close();
      }
    }
  } finally {
    cleanup(dir);
  }
});

runSuite("test/prepass-answer.test.ts");

