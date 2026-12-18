import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from '../../../../test/support/cases.mjs';

type Spec = Record<string, any>;
const root = fileURLToPath(new URL('..', import.meta.url));
const gui = join(root, 'gui');
const panel = createRequire(import.meta.url)('../gui/session-panel.js');

function loadPanel(answer: Spec) {
  const pills: Spec[] = [];
  const commands: Spec[] = [];
  const calls: [string, string, Spec][] = [];
  const toasts: Spec[] = [];
  const listeners: ((event: Spec) => void)[] = [];
  let state: Spec = { byKey: {} };
  const services: Spec = {
    Server: {
      RpcAsync: async (rpc: string, method: string, input: Spec) => {
        calls.push([rpc, method, input]);
        return { ok: true, status: 200, json: answer, text: '' };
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
    I18n: { Locale: () => 'en' },
    Store: {
      Value: (_name: string, initial: Spec) => ({
        Get: () => state,
        Set: (value: Spec) => { state = value; },
      }),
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
  const ui = new Proxy({}, { get: (_target, kind: string) => (props: Spec, children: unknown) => ({ kind, props, children }) });
  const require = (id: string) =>
    id === '@opencode/plugin' ? plugin : id === '@opencode/ui' ? ui : createRequire(import.meta.url)(resolve(gui, id));
  const source = readFileSync(join(gui, 'init.js'), 'utf8');
  new Function('require', 'module', source)(require, { exports: {} });
  const fire = (type: string, data: Spec) => { for (const listener of [...listeners]) listener({ type, data, serverId: 'local' }); };
  const show = () => pills[0]?.show({ sessionId: 's1', directory: root }) as Spec;
  return { pills, commands, calls, toasts, fire, show };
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
  assert.equal(show().label, '2 units · ~0 B');
  assert.equal(show().tone, 'success');
  fire(panel.EVENTS[1], { sessionID: 's1', fired: true, rows: 2 });
  assert.deepEqual(toasts, [{ title: 'CREMATOR', description: 'Cremation asked 2 row(s); removals apply at the next step.', variant: 'success' }]);
});

test('the cremate row calls the cremator-opencode server plugin for the open chat', async () => {
  const { calls, show } = loadPanel({ ok: true, fired: true, rows: 1 });
  const view = show();
  const row = view.rows[0] as Spec;
  assert.equal(row.id, 'cremate');
  const done = row.run() as Promise<undefined>;
  assert.equal(show().label, 'Cremating…');
  await done;
  assert.deepEqual(calls, [['cremator-opencode', 'cremate', { sessionID: 's1' }]]);
});
