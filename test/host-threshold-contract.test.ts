import assert from 'node:assert/strict';
import { runSuite, test } from './support/cases.mjs';
import { hostPointOf } from '../src/host-point.js';
import { hostThresholdContractOf } from '../src/host-threshold-contract.js';
import { createHostCompactionProbe } from '../src/plugin.js';

const POLICY = { windowTokens: 400_000, reservedCompletionTokens: 88_000,
  ratio: 0.9, headroomTokens: 32_768 };
const PROBE = { ...POLICY, agent: {}, provider: 'p', model: 'm' };

test('hostPointOf prices the reserved and flat threshold contracts', () => {
  assert.equal(hostPointOf(POLICY), 279_232);
  assert.equal(hostPointOf({ ...POLICY, contract: 'reserved' }), 279_232);
  assert.equal(hostPointOf({ ...POLICY, contract: 'flat' }), 360_000);
});

test('hostThresholdContractOf reads a compactor threshold by its answer', async () => {
  const flat = await hostThresholdContractOf({ ...PROBE,
    compactor: { compactPressure: async () => null } });
  const reserved = await hostThresholdContractOf({ ...PROBE,
    compactor: { compactPressure: async () => ({ compacted: true }) } });
  assert.equal(flat, 'flat');
  assert.equal(reserved, 'reserved');
});

test('hostThresholdContractOf reports an unknown probe and leaves the legacy default', async () => {
  assert.equal(await hostThresholdContractOf({ ...PROBE, compactor: {} }), null);
  assert.equal(await hostThresholdContractOf({ ...PROBE,
    compactor: { compactPressure: async () => {
      throw Object.assign(new Error('not configured'), { name: 'TargetPressureConfigError' });
    } } }), null);
  assert.equal(await hostThresholdContractOf({ ...PROBE,
    windowTokens: 500_000, reservedCompletionTokens: 0, compactor: {} }), null);
  assert.equal(hostPointOf(POLICY), 279_232);
});

test('hostThresholdContractOf stops a compactor before any compaction range', async () => {
  let ranges = 0;
  const compactor = {
    async compactPressure(this: { compactRegion(...args: unknown[]): unknown }): Promise<null> {
      this.compactRegion(0, 1);
      return null;
    },
    compactRegion(): null { ranges += 1; return null; },
  };
  assert.equal(await hostThresholdContractOf({ ...PROBE, compactor }), 'reserved');
  assert.equal(ranges, 0);
});

test('a detected flat contract survives a host-reading fallback', async () => {
  const windowTokens = 500_000;
  const reserved = 88_000;
  const session = { id: 'contract-fallback',
    requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: reserved } }) };
  const agent = { session };
  let measured: { totalTokens: number } | null = { totalTokens: 300_000 };
  const meter = { measure: () => measured ?? {} };
  const compactor = {
    config: { thresholdRatio: 0.9, headroomTokens: 32_768 },
    async compactPressure(this: { ctx: { tokenMeter: { measure(): { totalTokens?: number } } } }) {
      return (this.ctx.tokenMeter.measure().totalTokens ?? 0) < 450_000 ? null : { compacted: true };
    },
  };
  const ctx = { get: (name: string) => name === 'tokenMeter' ? meter
    : name === 'compaction' ? compactor : undefined };
  const probe = createHostCompactionProbe(ctx as never, undefined,
    () => windowTokens, () => reserved, new Map([[session.id, agent]]));
  const first = await probe(session as never, { reading: 300_000, windowTokens });
  assert.ok(first.found);
  assert.equal(first.thresholdTokens, 450_000);
  assert.equal(first.thresholdContract, 'flat');
  assert.equal(first.thresholdRatio, 0.9);
  assert.equal(first.thresholdHeadroomTokens, 32_768);
  measured = null;
  const fallback = await probe(session as never, { reading: 300_000, windowTokens });
  assert.ok(fallback.found);
  assert.equal(fallback.source, 'fallback');
  assert.equal(fallback.thresholdTokens, 450_000);
  assert.equal(fallback.thresholdContract, 'flat');
  assert.equal(fallback.thresholdRatio, 0.9);
  assert.equal(fallback.thresholdHeadroomTokens, 32_768);
});

runSuite(import.meta.url);
