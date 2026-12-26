import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import { loadGui } from './load-gui.mjs';
import { createOpencodeMount } from '../../opencode/src/plugin.js';

type Spec = Record<string, any>;
const root = fileURLToPath(new URL('..', import.meta.url));
const panel = createRequire(import.meta.url)('../gui/session-panel.js');

function loadPanel(answer: Spec, dispatch?: (method: string, input: Spec) => unknown) {
  const pills: Spec[] = [];
  const commands: Spec[] = [];
  const calls: [string, string, Spec][] = [];
  const toasts: Spec[] = [];
  const listeners: ((event: Spec) => void)[] = [];
  const saved: Record<string, Spec> = {};
  const services: Spec = {
    Server: {
      RpcAsync: async (rpc: string, method: string, input: Spec) => {
        calls.push([rpc, method, input]);
        const json = dispatch === undefined ? answer : await dispatch(method, input);
        return { ok: true, status: 200, json, text: '' };
      },
      OnEvent: (prefix: string) => ({
        Connect: (callback: (event: Spec) => void) => {
          assert.equal(prefix, 'rpc.cremator-opencode.');
          listeners.push(callback);
          return { Connected: true, Disconnect() {} };
        },
      }),
    },
    Servers: { Current: () => 'local' },
    Sessions: {
      Get: (id: string) => ({ id, usage: { input: 100, output: 10, cacheRead: 40 }, providerId: 'p', modelId: 'm' }),
      Routed: () => ({ id: 's1' }),
    },
    Models: { Get: () => ({ contextLimit: 1000 }) },
    Toast: { Show: (spec: Spec) => toasts.push(spec) },
    I18n: { Locale: () => ({ id: 'en', tag: 'en-US', name: 'English' }) },
    Store: {
      Memory: (name: string, initial: Spec) => {
        if (!(name in saved)) saved[name] = initial;
        return {
          Get: () => saved[name],
          Set: (value: Spec) => { saved[name] = value; },
        };
      },
    },
  };
  const plugin = {
    defineWindow: (setup: (ctx: Spec) => void) => {
      setup({
        GetService: (name: string) => services[name],
        AddComposerPill: (spec: Spec) => pills.push(spec),
        AddCommand: (spec: Spec) => commands.push(spec),
      });
      return { setup };
    },
  };
  const ui = new Proxy({}, { get: (_target, kind: string) => (first: Spec, second: unknown) => {
    if (kind === 'text') return { kind, props: { content: first, ...(second !== null && typeof second === 'object' ? second : {}) }, children: [] };
    return { kind, props: first, children: Array.isArray(second) ? second : [] };
  } });
  loadGui('init.js', { '@opencode/plugin': plugin, '@opencode/ui': ui });
  const fire = (type: string, data: Spec) => { for (const listener of [...listeners]) listener({ type, data, serverId: 'local' }); };
  const show = () => pills[0]?.show({ sessionId: 's1', directory: root }) as Spec;
  return { pills, commands, calls, toasts, fire, show, views: saved['cremator-policy'] as Spec };
}

test('setup adds one pill and one command and follows the server events', () => {
  const { pills, commands, toasts, fire, show } = loadPanel({ ok: true });
  assert.equal(pills.length, 1);
  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.id, 'cremate');
  assert.equal(show().label, '15% ctx');
  fire(panel.EVENTS[0], { sessionID: 's1' });
  assert.equal(show().label, 'Cremating…');
  assert.equal(show().tone, 'warning');
  fire(panel.EVENTS[1], { sessionID: 's1', fired: true, rows: 2 });
  assert.equal(show().label, '15% ctx');
  assert.equal(show().tone, undefined);
  fire(panel.EVENTS[1], { sessionID: 's1', fired: true, rows: 2 });
  fire(panel.EVENTS[3], { sessionID: 's1', removals: 2, bytes: 0 });
  assert.equal(show().label, '2 units · ~0 B');
  assert.equal(show().tone, 'success');
  assert.deepEqual(toasts, [{ title: 'CREMATOR', description: 'Cremation asked 2 row(s); removals apply at the next step.', variant: 'success' }]);
});

test('a tier step and a cremate from the menu reach the server with the field names it reads', async () => {
  const { pills, calls, toasts, views } = loadPanel({ ok: true, fired: true, rows: 1 });
  views.byKey.s1 = { ok: true, tiered: true, storedPercent: { t1: 40 }, effectivePercent: { t1: 40 } };
  const nodes: Spec[] = [];
  const walk = (node: unknown) => {
    if (node === null || typeof node !== 'object') return;
    nodes.push(node as Spec);
    for (const child of (node as Spec).children ?? []) walk(child);
  };
  walk(pills[0]?.renderMenu({}, { sessionId: 's1', directory: root }));
  const press = (key: string) => nodes.find((node) => node.props?.key === key)?.props?.onPress() as Promise<undefined>;
  await press('t1-up');
  await press('cremate');
  assert.deepEqual(calls, [
    ['cremator-opencode', 'policy.get', { sessionID: 's1' }],
    ['cremator-opencode', 'policy.set', { sessionID: 's1', t1Percent: 45 }],
    ['cremator-opencode', 'cremate', { sessionID: 's1' }],
  ]);
  assert.deepEqual(toasts, [{ title: 'CREMATOR', description: 'Cremation asked 1 row(s); removals apply at the next step.', variant: 'success' }]);
});

test('an unset tier step uses the policy default for both directions', async () => {
  const pressUnset = async (key: string, expected: number, windowTokens: number | null = 200_000) => {
    const { pills, calls, views } = loadPanel({ ok: true });
    views.byKey.s1 = { ok: true, tiered: true,
      ...(windowTokens === null ? {} : { windowTokens }) };
    const nodes: Spec[] = [];
    const walk = (node: unknown) => {
      if (node === null || typeof node !== 'object') return;
      nodes.push(node as Spec);
      for (const child of (node as Spec).children ?? []) walk(child);
    };
    walk(pills[0]?.renderMenu({}, { sessionId: 's1', directory: root }));
    const button = nodes.find((node) => node.props?.key === key);
    await button?.props?.onPress();
    assert.deepEqual(calls, [
      ['cremator-opencode', 'policy.get', { sessionID: 's1' }],
      ['cremator-opencode', 'policy.set', { sessionID: 's1', t1Percent: expected }],
    ]);
  };

  await pressUnset('t1-up', 55);
  await pressUnset('t1-down', 45);
  await pressUnset('t1-up', 55, null);
});

test('the popover switches change state and write the new state to the server', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cremator-gui-switch-'));
  const mount = createOpencodeMount({
    storage: { crematorStorageRoot: dir },
    journal: () => {},
    tieredCompaction: true,
    contextWindowTokens: 200_000,
    askGenerate: async () => ({ text: '' }),
  });
  try {
    const { pills, calls } = loadPanel({}, (method, input) => {
      if (method === 'policy.get') return mount.policyGet(input['sessionID'] as string);
      if (method === 'policy.set') return mount.policySet(input['sessionID'] as string, input);
      throw new Error(`unexpected method ${method}`);
    });
    const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });
    const render = () => pills[0]?.renderMenu({}, { sessionId: 's1', directory: root });
    const switchNode = (key: string): Spec => {
      const nodes: Spec[] = [];
      const walk = (node: unknown) => {
        if (node === null || typeof node !== 'object') return;
        nodes.push(node as Spec);
        for (const child of (node as Spec).children ?? []) walk(child);
      };
      walk(render());
      const found = nodes.find((node) => node.kind === 'switch' && node.props?.key === key);
      assert.ok(found, `the menu holds the ${key} switch`);
      return found;
    };
    render();
    await settle();
    for (const [key, field] of [['auto', 'autoPrune'], ['stopNear', 'stopAutoTriggerNearCompaction']] as const) {
      const shown = switchNode(key);
      await settle();
      const from = shown.props['checked'] as boolean;
      const to = !from;
      await shown.props['onChange']({ kind: 'change', key, checked: to });
      await settle();
      assert.equal(mount.policyGet('s1')[field], to, `${key} writes its new state to the server`);
      assert.equal(switchNode(key).props['checked'], to, `${key} shows its new state after the change`);
    }
    assert.ok(calls.some(([, method]) => method === 'policy.set'), 'the change reached policy.set');
  } finally {
    await mount.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the popover wraps its text inside the host frame', () => {
  const HOST_FRAME_WIDTH = 320;
  const HOST_FRAME_INSET = 4;
  const HOST_CONTENT_WIDTH = HOST_FRAME_WIDTH - 2 * HOST_FRAME_INSET;
  const { pills, views } = loadPanel({ ok: true, fired: true, rows: 1 });
  views.byKey.s1 = { ok: true, tiered: true, autoPrune: true, stopAutoTriggerNearCompaction: true, effectivePercent: { t1: 40, t2: 30, t3: 20 } };
  const rootNode = pills[0]?.renderMenu({}, { sessionId: 's1', directory: root }) as Spec;
  const rootW = rootNode.props.w;
  assert.ok(
    rootW === 'full' || (typeof rootW === 'number' && rootW <= HOST_CONTENT_WIDTH),
    `the menu fits the host popover content width (${HOST_CONTENT_WIDTH} points), got ${String(rootW)}`,
  );
  const nodes: Spec[] = [];
  const walk = (node: unknown) => {
    if (node === null || typeof node !== 'object') return;
    nodes.push(node as Spec);
    for (const child of (node as Spec).children ?? []) walk(child);
  };
  walk(rootNode);
  for (const node of nodes.filter((item) => item.kind === 'text')) {
    assert.equal(node.props.wrap, true, `the text ${JSON.stringify(node.props.content)} wraps`);
    assert.notEqual(node.props.truncate, true);
  }
});

runSuite('packages/adapters/opencode-gui/test/panel.test.ts');
