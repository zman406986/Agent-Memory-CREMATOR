import assert from 'node:assert/strict';
import { runSuite, test } from '../../../../test/support/cases.mjs';
import type { OpencodeContentPart, OpencodeMessage, OpencodeSessionContext } from '../src/host.js';
import { estimateRequestDepth, requestPartsOf } from '../src/meter.js';
import { createOpencodeMount } from '../src/plugin.js';
import type { OpencodeJournalRecord } from '../src/plugin.js';
import {
  assistantMessage, compactionPart, effortPart, jsonResult, reasoning, sessionId, text,
  textResult, toolCall, toolMessage, toolResult, userMessage,
} from './fixtures.js';

const noParts = requestPartsOf({});
const model = { providerID: 'anthropic', id: 'claude' };

test('a reasoning-heavy reply counts its reasoning and nothing per message', () => {
  const messages = [
    userMessage('msg_u1', [text('Go')]),
    assistantMessage('msg_a1', [reasoning('r'.repeat(400)), effortPart(), text('Done.')]),
  ];
  const reading = estimateRequestDepth(noParts, messages, null, null);
  assert.equal(reading.totalTokens, 1 + 100 + 0 + 1);
  assert.equal(reading.prefixTokens, 0);
});

test('Chinese text counts its characters, not its UTF-8 bytes', () => {
  const cjk = '记忆焚化工上下文健康'.repeat(4);
  const reading = estimateRequestDepth(noParts, [userMessage('msg_u1', [text(cjk)])], null, null);
  assert.equal(reading.totalTokens, 40 / 4);
});

test('a mixed message counts each tool call, tool result and recap by the rule', () => {
  const messages = [
    assistantMessage('msg_a1', [toolCall('call_1', 'read', { path: 'a.ts' })]),
    toolMessage('msg_t1', [toolResult('call_1', 'read', textResult('ok'))]),
    toolMessage('msg_t2', [toolResult('call_2', 'grep', jsonResult({ a: 1 }))]),
    userMessage('msg_u2', [compactionPart('Recap: the file was read.')]),
  ];
  const reading = estimateRequestDepth(noParts, messages, null, null);
  assert.equal(reading.totalTokens, 5 + 1 + 2 + 6);
});

test('an image counts a fixed 1,500 beside its text', () => {
  const image = {
    type: 'media', media: { source: { type: 'base64', mediaType: 'image/png', value: 'AAAA' } },
    filename: 'a.png',
  };
  const messages = [userMessage('msg_u1', [text('look'), image])];
  assert.equal(estimateRequestDepth(noParts, messages, null, null).totalTokens, 1 + 1_500);
});

test('a PDF counts a fixed 2,000; audio and video count nothing at 2.4.0', () => {
  const media = (mediaType: string): OpencodeContentPart => ({
    type: 'media', media: { source: { type: 'base64', mediaType, value: 'AAAA' } },
  });
  const pdf = [userMessage('msg_u1', [text('see'), media('application/pdf')])];
  const clip = [userMessage('msg_u2', [text('hear'), media('audio/mpeg')])];
  const film = [userMessage('msg_u3', [text('watch'), media('video/mp4')])];
  assert.equal(estimateRequestDepth(noParts, pdf, null, null).totalTokens, 1 + 2_000);
  assert.equal(estimateRequestDepth(noParts, clip, null, null).totalTokens, 1 + 0);
  assert.equal(estimateRequestDepth(noParts, film, null, null).totalTokens, 1 + 0);
});

test('system text and each tool are estimated once, by their characters', () => {
  const parts = requestPartsOf({
    system: ['You are terse.'],
    tools: { read: { description: 'Read a file', input: { type: 'object' } } },
  });
  const reading = estimateRequestDepth(parts, [userMessage('msg_u1', [text('Go')])], null, null);
  assert.equal(reading.prefixTokens, 4 + 8);
  assert.equal(reading.totalTokens, 4 + 8 + 1);
});

const stepMessages: readonly OpencodeMessage[] = [
  userMessage('msg_u1', [text('Hi')]),
  assistantMessage('msg_a1', [text('Hello')]),
  userMessage('msg_u2', [text('Thanks')]),
];
const lastStep = { messageId: 'msg_a1', tokens: 1_300, provider: 'anthropic' };

test('the depth is the last step\'s usage plus the text added after that step', () => {
  const parts = requestPartsOf({ system: ['x'.repeat(400)] });
  const reading = estimateRequestDepth(parts, stepMessages, lastStep, 'anthropic');
  assert.deepEqual(reading,
    { totalTokens: 1_300 + 2, contentTokens: 1_300 + 2, prefixTokens: 0, stepUsageTokens: 1_300 });
});

test('a usage from another provider, or whose message is gone, is not used', () => {
  const otherProvider = estimateRequestDepth(noParts, stepMessages, { ...lastStep, provider: 'openai' }, 'anthropic');
  const messageGone = estimateRequestDepth(noParts, stepMessages, { ...lastStep, messageId: 'msg_gone' }, 'anthropic');
  const unknownProvider = estimateRequestDepth(noParts, stepMessages, { ...lastStep, provider: null }, null);
  for (const reading of [otherProvider, messageGone, unknownProvider]) {
    assert.equal(reading.totalTokens, 1 + 1 + 2);
    assert.equal(reading.stepUsageTokens, 0);
  }
});

test('the mount reads the step\'s usage plus the new text, and estimates alone after a rewrite', async () => {
  const records: OpencodeJournalRecord[] = [];
  const mount = createOpencodeMount({
    storage: { databasePath: ':memory:' },
    contextWindowTokens: 400_000,
    pruneThresholdTokens: 390_000,
    askGrammar: 'prune-two-option',
    askGenerate: async () => ({ text: '{}' }),
    journal: record => records.push(record),
  });
  const context: Pick<OpencodeSessionContext, 'system' | 'tools' | 'model'> =
    { model, system: ['You are terse.'], tools: {} };
  const lastRow = (): OpencodeJournalRecord | undefined =>
    records.filter(record => record.kind === 'prune-threshold').at(-1);
  try {
    const messages = [userMessage('msg_u1', [text('Hi')]), assistantMessage('msg_a1', [text('Hello')])];
    await mount.transform(sessionId, messages, context);
    assert.equal(lastRow()?.['barReading'], 'local-estimate');
    assert.equal(lastRow()?.['estimatedTokens'], 4 + 1 + 1);
    await mount.event({
      type: 'session.step.ended',
      data: { sessionID: sessionId, assistantMessageID: 'msg_a1', finish: 'stop', cost: 0,
        tokens: { input: 1_000, output: 40, reasoning: 10, cache: { read: 200, write: 50 } } },
    });
    messages.push(userMessage('msg_u2', [text('Thanks')]));
    await mount.transform(sessionId, messages, context);
    assert.equal(lastRow()?.['barReading'], 'step-usage-and-estimate');
    assert.equal(lastRow()?.['estimatedTokens'], 1_000 + 200 + 50 + 40 + 10 + 2);
    assert.equal(lastRow()?.['stepUsageTokens'], 1_300);
    const entry = mount.sessions.get(sessionId);
    assert.ok(entry !== undefined, 'the context hook built the session');
    entry.meterRowStale = true;
    await mount.transform(sessionId, messages, context);
    assert.equal(lastRow()?.['barReading'], 'local-estimate');
    assert.equal(lastRow()?.['estimatedTokens'], 4 + 1 + 1 + 2);
  } finally {
    await mount.close();
  }
});

runSuite('packages/adapters/opencode/test/depth-count.test.ts');
