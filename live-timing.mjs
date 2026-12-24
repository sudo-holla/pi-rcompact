import assert from 'node:assert/strict';

export function assertLiveTiming(record) {
  function requireMs(field) {
    const value = record[field];
    assert.ok(Number.isFinite(value) && value >= 0,
      `${record.provider}: expected a finite nonnegative ${field}`);
  }
  requireMs('providerGenerationMs');
  // Sushi's timings report prefill and decode. Only the client measures
  // first-token latency on that route. Prefill is not equivalent to TTFT.
  if (record.provider === 'sushi' && record.providerTtftMs === undefined) {
    requireMs('providerPrefillMs');
    requireMs('clientTtftMs');
  } else {
    requireMs('providerTtftMs');
  }
}
