import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { STATES, LifecycleFsm } = require('../lib/fsm');

test('FSM happy path: UNCONFIGURED -> PROBING -> STARTING_GRACE -> HEALTHY -> STOPPED', () => {
  const fsm = new LifecycleFsm();
  assert.equal(fsm.state, STATES.UNCONFIGURED);
  assert.equal(fsm.dispatch('CONFIG_SAVED').to, STATES.PROBING);
  assert.equal(fsm.dispatch('BINARY_READY').to, STATES.STARTING_GRACE);
  assert.equal(fsm.dispatch('READY_PROBE_OK').to, STATES.HEALTHY);
  assert.equal(fsm.dispatch('STOP_REQUESTED').to, STATES.STOPPING);
  assert.equal(fsm.dispatch('PROCESS_EXITED').to, STATES.STOPPED);
});

test('FSM rejects invalid transitions without mutating state', () => {
  const fsm = new LifecycleFsm({ initialState: STATES.STOPPED });
  const res = fsm.dispatch('READY_PROBE_OK');
  assert.equal(res.ok, false);
  assert.equal(fsm.state, STATES.STOPPED);
});

test('Anti-flapping: requires N consecutive liveness failures before leaving HEALTHY', () => {
  const fsm = new LifecycleFsm({ initialState: STATES.HEALTHY, failureThreshold: 3 });
  assert.equal(fsm.recordLivenessResult(false, 'timeout 1').tripped, false);
  assert.equal(fsm.state, STATES.HEALTHY);
  assert.equal(fsm.recordLivenessResult(false, 'timeout 2').tripped, false);
  assert.equal(fsm.state, STATES.HEALTHY);
  // A single success resets consecutive failure counter
  fsm.recordLivenessResult(true);
  assert.equal(fsm.consecutiveLivenessFailures, 0);
  // 3 consecutive failures trip to RECOVERING
  fsm.recordLivenessResult(false, 'err1');
  fsm.recordLivenessResult(false, 'err2');
  const third = fsm.recordLivenessResult(false, 'err3');
  assert.equal(third.tripped, true);
  assert.equal(fsm.state, STATES.RECOVERING);
});

test('Circuit breaker & jittered backoff during COOLING_DOWN', () => {
  const fsm = new LifecycleFsm({
    initialState: STATES.STARTING_GRACE,
    maxCircuitTrips: 2,
    baseBackoffMs: 2000,
    randomFn: () => 0.5
  });
  fsm.dispatch('EARLY_CRASH', { error: 'boom' });
  assert.equal(fsm.state, STATES.COOLING_DOWN);
  assert.equal(fsm.shouldTripCircuitBreaker(), false);
  assert.equal(fsm.computeNextBackoffMs(), 1000);

  fsm.dispatch('BACKOFF_EXPIRED');
  fsm.dispatch('BINARY_READY');
  fsm.dispatch('EARLY_CRASH', { error: 'boom2' });
  assert.equal(fsm.shouldTripCircuitBreaker(), true);
  assert.equal(fsm.computeNextBackoffMs(), 2000);
});

test('recovered HTTP probe restores the running instance without restarting it', () => {
  const fsm = new LifecycleFsm({ initialState: STATES.HEALTHY });
  for (let i = 0; i < 3; i++) fsm.recordLivenessResult(false, 'busy');
  assert.equal(fsm.state, STATES.RECOVERING);
  assert.equal(fsm.dispatch('READY_PROBE_OK').to, STATES.HEALTHY);
  assert.equal(fsm.consecutiveLivenessFailures, 0);
  assert.equal(fsm.lastError, '');
});
