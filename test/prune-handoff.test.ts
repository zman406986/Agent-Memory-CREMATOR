import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CaseContext } from './support/cases.mjs';
import { runSuite, test } from './support/cases.mjs';
import { cleanup, kinds } from './support/fake-mount.js';
import type { JournalLine } from './support/fake-session.js';
import { ESTIMATE_MESSAGE, REQUEST_TOOLS, ROUTE, fakeLlm, fakeSession,
  oversizedBody, step, text } from './support/fake-session.js';
import { dispatchOrdered, follow, orderedMount } from './support/ordered-mount.js';

type Cancellation = 'requested' | 'failed' | 'unavailable';
type Outcome = 'enter' | 'reject' | 'throw';

function gate() {
  let open!: () => void;
  const done = new Promise<void>(resolve => { open = resolve; });
  return { open, done };
}

async function prepareHandoff(t: CaseContext, cancellation: Cancellation = 'requested') {
  const root = mkdtempSync(join(tmpdir(), 'cremator-handoff-'));
  t.after(() => cleanup(root));
  const journal: JournalLine[] = [];
  const session = fakeSession('handoff', ROUTE);
  const abort = new AbortController();
  const inbox = ['follow-up'];
  const warnings: string[] = [];
  const cancellations: { cause: { kind: string; reason: string }; options: unknown }[] = [];
  const agent = {
    session, status: 'running',
    ...(cancellation === 'unavailable' ? {} : {
      cancel(cause: { kind: string; reason: string }, options?: { keepInbox?: boolean }) {
        cancellations.push({ cause, options });
        if (cancellation === 'failed') throw new Error('could not cancel');
        if (options?.keepInbox !== true) inbox.length = 0;
      },
    }),
  };
  const agents = new Map([[session.id, agent]]);
  let reading = 50_000;
  const share = () => {
    const mount = orderedMount(root, journal, {
      agents, onWarning: message => { warnings.push(message); },
      estimateMessage: ESTIMATE_MESSAGE,
      llm: { ...fakeLlm(['{"1":{"forgetall":"early read"}}']),
        async resolveModelInfo() {
          return { context: { contextWindow: 1_048_576 }, defaultMaxTokens: 0 };
        } },
      config: { contextWindowTokens: 1_048_576, tieredCompaction: true,
        pruneAskScope: 'results', pruneAskGrammar: '3option' },
      services: name => name === 'tokenMeter'
        ? { measure: () => ({ totalTokens: reading }) }
        : name === 'compaction'
          ? { config: { thresholdRatio: 0.8, headroomTokens: 65_536 } }
          : undefined,
    });
    t.after(mount.close);
    return mount;
  };
  const mount = share();
  const payload = { agent, messages: [], turn: 2, step: 2, signal: abort.signal };
  const decision = { kind: 'enter', messages: [] };
  const phaseRows = () => kinds(journal, 'prune-handoff');
  const phases = () => phaseRows().map(row => row['phase']);
  const stalled = () => phaseRows().filter(row => row['phase'] === 'stalled');
  await mount.apply();
  follow(mount, session);
  step(session, oversizedBody(18_104), 'forget-me', 'forget-me.txt', 1);
  session.append('turn/end', { turn: 1 });
  await dispatchOrdered(mount.events, 'llm/stream', {
    sessionId: session.id, ...ROUTE, system: 'System', tools: REQUEST_TOOLS,
    messages: [{ role: 'user', content: [text('read forget-me.txt')] }],
  }, () => (async function* empty() {})());
  await dispatchOrdered(mount.events, 'agent/pre-step', { ...payload, step: 1 }, () => decision);
  assert.deepEqual(phases(), []);
  reading = 530_000;

  async function hold(outcome: Outcome) {
    const entered = gate();
    const release = gate();
    const result = { ...decision, kind: outcome };
    const failure = new Error('downstream error');
    let finished = false;
    let calls = 0;
    const boundary = dispatchOrdered(mount.events, 'agent/pre-step', payload, async () => {
      calls += 1;
      entered.open();
      await release.done;
      if (outcome === 'throw') throw failure;
      return result;
    });
    const settled = boundary.then(() => { finished = true; }, () => { finished = true; });
    t.after(async () => { release.open(); await settled; });
    await Promise.race([entered.done, settled.then(() => assert.fail('downstream did not enter'))]);
    assert.equal(kinds(journal, 'prune-apply').at(-1)?.['status'], 'applied', JSON.stringify(journal));
    assert.equal(kinds(journal, 'tier-hijack-t1').length, 0);
    assert.deepEqual(phases(), ['next']);
    return { finished: () => finished, release: async () => {
      release.open();
      if (outcome === 'throw') await assert.rejects(boundary, error => error === failure);
      else {
        assert.equal(await boundary, result);
        assert.equal(phaseRows().at(-1)?.['decision'], outcome);
      }
      assert.equal(calls, 1);
    } };
  }

  return { abort, agents, cancellations, decision, hold, inbox, journal, mount, payload,
    phases, session, share, stalled, warnings };
}

test('an ordinary tier-1 pass records the DSH handoff and disarms on completion', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  for (const outcome of ['enter', 'reject', 'throw'] as const) {
    const { cancellations, hold, mount, payload, phases, session } = await prepareHandoff(t);
    const downstream = await hold(outcome);
    await downstream.release();
    t.mock.timers.tick(180_000);
    assert.equal(cancellations.length, 0);
    if (outcome === 'enter') {
      session.append('step/start', { turn: 2, step: 2 });
      await dispatchOrdered(mount.events, 'agent/request', payload, () => ({}));
    }
    session.append('turn/end', { turn: 2 });
    assert.deepEqual(phases(), outcome === 'enter' ? ['next', 'returned', 'step/start', 'agent/request']
      : ['next', outcome === 'throw' ? 'threw' : 'returned', 'turn/end']);
  }
});

test('a held tier-1 handoff warns once at three minutes and keeps waiting for DSH', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  for (const cancellation of ['requested', 'failed', 'unavailable'] as const) {
    const { cancellations, hold, inbox, journal, payload, phases, session, share, stalled, mount, warnings }
      = await prepareHandoff(t, cancellation);
    const sharedHolder = cancellation === 'requested' ? share() : undefined;
    if (sharedHolder !== undefined) {
      await sharedHolder.apply();
      assert.equal(kinds(journal, 'mount-shared').at(-1)?.['shares'], 2);
    }
    const downstream = await hold(cancellation === 'failed' ? 'throw' : 'enter');
    if (sharedHolder !== undefined) await mount.close();
    const warningsBeforeDeadline = warnings.length;
    t.mock.timers.tick(179_999);
    assert.deepEqual(phases(), ['next']);
    assert.equal(cancellations.length, 0);
    assert.equal(warnings.length, warningsBeforeDeadline);
    t.mock.timers.tick(1);
    assert.deepEqual(stalled().map(row => ({ sessionId: row['sessionId'], turn: row['turn'],
      step: row['step'], elapsedMs: row['elapsedMs'], cancellation: row['cancellation'] })),
    [{ sessionId: session.id, turn: payload.turn, step: payload.step, elapsedMs: 180_000, cancellation }],
    cancellation);
    assert.equal(cancellations.length, cancellation === 'unavailable' ? 0 : 1);
    assert.equal(warnings.length, warningsBeforeDeadline + 1);
    assert.match(warnings.at(-1) ?? '', /three minutes/u);
    for (const { cause, options } of cancellations) {
      assert.equal(cause.kind, 'hook');
      assert.ok(cause.reason.trim());
      assert.deepEqual(options, { keepInbox: true });
    }
    assert.deepEqual(inbox, ['follow-up']);
    t.mock.timers.tick(360_000);
    await new Promise<void>(resolve => { setImmediate(resolve); });
    assert.deepEqual(phases(), ['next', 'stalled']);
    assert.equal(cancellations.length, cancellation === 'unavailable' ? 0 : 1);
    assert.equal(warnings.length, warningsBeforeDeadline + 1);
    assert.equal(downstream.finished(), false);
    await downstream.release();
    assert.deepEqual(phases(), ['next', 'stalled', cancellation === 'failed' ? 'threw' : 'returned']);
  }
});

test('an ended or replaced DSH handoff cannot cancel the agent', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const scenarios: Record<string, (fixture: Awaited<ReturnType<typeof prepareHandoff>>) => unknown> = {
    abort: ({ abort }) => abort.abort(),
    'turn end': ({ session, payload }) => session.append('turn/end', { turn: payload.turn }),
    'turn start': ({ session, payload }) => session.append('turn/start', { turn: payload.turn + 1 }),
    'session end': ({ session }) => session.append('session/end', {}),
    'next turn': ({ mount, payload, decision }) => dispatchOrdered(mount.events, 'agent/pre-step',
      { ...payload, turn: payload.turn + 1, step: 1 }, () => decision),
    'agent replacement': ({ mount, payload, decision }) => dispatchOrdered(mount.events, 'agent/pre-step',
      { ...payload, agent: { ...payload.agent } }, () => decision),
    'agent registry replacement': ({ agents, payload, session }) => {
      agents.set(session.id, { ...payload.agent });
    },
    'session replacement': ({ mount, payload, session, decision }) => dispatchOrdered(mount.events,
      'agent/pre-step', { ...payload, agent: { ...payload.agent, session: fakeSession(session.id, ROUTE) } },
      () => decision),
    'agent disposal': ({ mount, payload }) => dispatchOrdered(mount.events, 'agent/disposed', payload, () => {}),
    'session disposal': ({ mount, session }) => dispatchOrdered(mount.events, 'session/disposed', session, () => {}),
    'final holder close': async ({ mount, share }) => {
      const holder = share();
      await holder.apply();
      await mount.close();
      await holder.close();
    },
  };
  for (const [name, end] of Object.entries(scenarios)) {
    const fixture = await prepareHandoff(t);
    const downstream = await fixture.hold('enter');
    await end(fixture);
    t.mock.timers.tick(180_000);
    await new Promise<void>(resolve => { setImmediate(resolve); });
    assert.deepEqual(fixture.stalled(), [], name);
    assert.deepEqual(fixture.cancellations, [], name);
    assert.equal(downstream.finished(), false, name);
    await downstream.release();
  }
});

runSuite('test/prune-handoff.test.ts');
