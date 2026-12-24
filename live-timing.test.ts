import {test} from 'bun:test';
import assert from 'node:assert/strict';
import {assertLiveTiming} from './live-timing.mjs';
import {providerMeasurements} from './compaction-telemetry';

const sushi = {
  provider: 'sushi', clientTtftMs: 849,
  ...providerMeasurements({timings: {prompt_ms: 805.952, predicted_ms: 9561.805}}),
};
test('Sushi live checks accept native prefill and decode plus client TTFT', () => {
  assertLiveTiming(sushi);
  assert.equal('providerTtftMs' in sushi, false);
  for (const field of ['providerPrefillMs', 'providerGenerationMs', 'clientTtftMs']) {
    assert.throws(() => assertLiveTiming({...sushi, [field]: undefined}), new RegExp(field));
  }
});
test('Other providers still require native TTFT and generation time', () => {
  assert.throws(() => assertLiveTiming({...sushi, provider: 'omlx'}), /providerTtftMs/);
  assertLiveTiming({provider: 'omlx', providerTtftMs: 0, providerGenerationMs: 10});
  assert.throws(() => assertLiveTiming({provider: 'omlx', providerTtftMs: 10}), /providerGenerationMs/);
});
test('Malformed native timings cannot silently fall back to client timings', () => {
  for (const bad of [NaN, Infinity, -1, null, '1']) {
    assert.throws(() => assertLiveTiming({...sushi, providerTtftMs: bad}), /providerTtftMs/);
    assert.throws(() => assertLiveTiming({...sushi, providerGenerationMs: bad}), /providerGenerationMs/);
  }
});
