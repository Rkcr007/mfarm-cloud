/**
 * ADR-0078: the `tc` arguments a profile becomes, and the profiles a request becomes. Pure, so the
 * numbers a customer reads in the docs are pinned to the numbers the kernel is given.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NETWORK_PRESETS, parseNetworkProfile, describeNetwork } from '@mfarm/protocol';
import { ifbFor, netemArgs, tapsFor } from '../src/netshape.ts';

test('every interface cvd gives an instance, and an ifb name Linux accepts', () => {
  assert.deepEqual(tapsFor(2), ['cvd-mtap-02', 'cvd-etap-02', 'cvd-wifiap-02']);
  for (const tap of tapsFor(12)) assert.ok(ifbFor(tap).length <= 15, `${ifbFor(tap)} is too long for IFNAMSIZ`);
});

test('latency is round trip: half each way, jitter likewise', () => {
  assert.deepEqual(netemArgs(NETWORK_PRESETS['2g'], 'down'), ['delay', '150ms', '25ms', 'rate', '250kbit']);
  assert.deepEqual(netemArgs(NETWORK_PRESETS['2g'], 'up'), ['delay', '150ms', '25ms', 'rate', '50kbit']);
});

test('loss applies both ways; a 0 rate is unshaped, not stopped; offline is total loss', () => {
  assert.deepEqual(netemArgs(NETWORK_PRESETS.lossy, 'up'), ['delay', '50ms', '20ms', 'loss', '5%', 'rate', '1000kbit']);
  const latencyOnly = { name: 'custom' as const, downKbps: 0, upKbps: 0, latencyMs: 400, jitterMs: 0, lossPercent: 0 };
  assert.deepEqual(netemArgs(latencyOnly, 'down'), ['delay', '200ms']);
  assert.deepEqual(netemArgs(NETWORK_PRESETS.offline, 'down'), ['loss', '100%']);
});

test('a request becomes a full profile: a preset by name, either way it is written, or numbers', () => {
  assert.deepEqual(parseNetworkProfile('3G'), { network: NETWORK_PRESETS['3g'] });
  assert.deepEqual(parseNetworkProfile({ preset: 'offline' }), { network: NETWORK_PRESETS.offline });
  assert.deepEqual(parseNetworkProfile({ downKbps: 500.4, upKbps: 100, lossPercent: 2.25 }),
    { network: { name: 'custom', downKbps: 500, upKbps: 100, latencyMs: 0, jitterMs: 0, lossPercent: 2.3 } });
});

test('refused by name: an unknown preset, a stray field, a percentage over 100', () => {
  assert.match((parseNetworkProfile('5g') as { error: string }).error, /one of none, offline, 2g, 3g, 4g, lossy/);
  assert.match((parseNetworkProfile({ preset: '3g', latencyMs: 5 }) as { error: string }).error, /takes no other fields/);
  assert.match((parseNetworkProfile({ downKbps: 1, upKbps: 1, bandwidth: 3 }) as { error: string }).error, /unknown field "bandwidth"/);
  assert.match((parseNetworkProfile({ downKbps: 1, upKbps: 1, lossPercent: 101 }) as { error: string }).error, /lossPercent/);
});

test('in words', () => {
  assert.equal(describeNetwork(NETWORK_PRESETS['3g']), 'network 3G (1.6 Mbps down, 750 kbps up, 150 ms)');
  assert.equal(describeNetwork(NETWORK_PRESETS.offline), 'network offline');
  assert.equal(describeNetwork({ name: 'custom', downKbps: 0, upKbps: 64, latencyMs: 20, jitterMs: 0, lossPercent: 1 }),
    'network (unlimited down, 64 kbps up, 20 ms, 1% loss)');
});
