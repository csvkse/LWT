'use strict';

/**
 * Lifecycle & Anti-Flapping Finite State Machine (FSM) for reference-rag.
 *
 * States:
 *   UNCONFIGURED -> PROBING -> STARTING_GRACE -> HEALTHY <-> DEGRADED
 *   HEALTHY/DEGRADED -> RECOVERING -> STARTING_GRACE | COOLING_DOWN -> FAILED
 *   * -> STOPPING -> STOPPED
 *
 * Anti-flapping guarantees:
 * - Consecutive failure threshold (default 3) before leaving HEALTHY/DEGRADED
 * - Startup grace period so initial indexing/JIT warmup does not trigger false kills
 * - Exponential backoff with full jitter during COOLING_DOWN
 * - Circuit breaker trips to FAILED after maxCircuitTrips
 */

const STATES = Object.freeze({
  UNCONFIGURED: 'UNCONFIGURED',
  PROBING: 'PROBING',
  PROVISIONING: 'PROVISIONING',
  STARTING_GRACE: 'STARTING_GRACE',
  HEALTHY: 'HEALTHY',
  DEGRADED: 'DEGRADED',
  RECOVERING: 'RECOVERING',
  COOLING_DOWN: 'COOLING_DOWN',
  STOPPING: 'STOPPING',
  STOPPED: 'STOPPED',
  FAILED: 'FAILED'
});

const TRANSITIONS = Object.freeze({
  [STATES.UNCONFIGURED]: {
    CONFIG_SAVED: STATES.PROBING
  },
  [STATES.STOPPED]: {
    START_REQUESTED: STATES.PROBING,
    CONFIG_SAVED: STATES.PROBING
  },
  [STATES.PROBING]: {
    ARTIFACT_MISSING: STATES.PROVISIONING,
    BINARY_READY: STATES.STARTING_GRACE,
    PROBE_FATAL: STATES.FAILED,
    STOP_REQUESTED: STATES.STOPPING
  },
  [STATES.PROVISIONING]: {
    PROVISION_SUCCEEDED: STATES.STARTING_GRACE,
    PROVISION_FAILED: STATES.FAILED,
    STOP_REQUESTED: STATES.STOPPING
  },
  [STATES.STARTING_GRACE]: {
    READY_PROBE_OK: STATES.HEALTHY,
    GRACE_TIMEOUT: STATES.COOLING_DOWN,
    EARLY_CRASH: STATES.COOLING_DOWN,
    STOP_REQUESTED: STATES.STOPPING
  },
  [STATES.HEALTHY]: {
    REMOTE_API_TIMEOUT: STATES.DEGRADED,
    LIVENESS_FAIL_THRESHOLD: STATES.RECOVERING,
    STOP_REQUESTED: STATES.STOPPING
  },
  [STATES.DEGRADED]: {
    REMOTE_API_RECOVERED: STATES.HEALTHY,
    LIVENESS_FAIL_THRESHOLD: STATES.RECOVERING,
    STOP_REQUESTED: STATES.STOPPING
  },
  [STATES.RECOVERING]: {
    READY_PROBE_OK: STATES.HEALTHY,
    RESTART_ALLOWED: STATES.STARTING_GRACE,
    FLAPPING_THRESHOLD_HIT: STATES.COOLING_DOWN,
    STOP_REQUESTED: STATES.STOPPING
  },
  [STATES.COOLING_DOWN]: {
    BACKOFF_EXPIRED: STATES.PROBING,
    MANUAL_RETRY: STATES.PROBING,
    MAX_CIRCUIT_TRIPS: STATES.FAILED,
    STOP_REQUESTED: STATES.STOPPING
  },
  [STATES.STOPPING]: {
    PROCESS_EXITED: STATES.STOPPED
  },
  [STATES.FAILED]: {
    MANUAL_RETRY: STATES.PROBING,
    CONFIG_SAVED: STATES.PROBING,
    STOP_REQUESTED: STATES.STOPPED
  }
});

class LifecycleFsm {
  constructor(options = {}) {
    this.state = options.initialState || STATES.UNCONFIGURED;
    this.consecutiveLivenessFailures = 0;
    this.failureThreshold = options.failureThreshold || 3;
    this.circuitTrips = 0;
    this.maxCircuitTrips = options.maxCircuitTrips || 4;
    this.baseBackoffMs = options.baseBackoffMs || 2000;
    this.maxBackoffMs = options.maxBackoffMs || 30000;
    this.degradedReason = '';
    this.lastError = '';
    this.lastTransitionAt = Date.now();
    this.history = [];
    this.randomFn = options.randomFn || Math.random;
  }

  canTransition(event) {
    const allowed = TRANSITIONS[this.state];
    return Boolean(allowed && allowed[event]);
  }

  dispatch(event, meta = {}) {
    const allowed = TRANSITIONS[this.state];
    const nextState = allowed && allowed[event];
    if (!nextState) {
      return {
        ok: false,
        state: this.state,
        error: `Invalid transition: ${this.state} + ${event}`
      };
    }

    const prevState = this.state;
    this.state = nextState;
    this.lastTransitionAt = Date.now();

    if (nextState === STATES.HEALTHY) {
      this.consecutiveLivenessFailures = 0;
      this.circuitTrips = 0;
      this.degradedReason = '';
      this.lastError = '';
    } else if (nextState === STATES.DEGRADED) {
      this.degradedReason = meta.reason || 'remote-api-degraded';
    } else if (nextState === STATES.COOLING_DOWN) {
      this.circuitTrips += 1;
      if (meta.error) this.lastError = String(meta.error);
    } else if (nextState === STATES.FAILED && meta.error) {
      this.lastError = String(meta.error);
    } else if (nextState === STATES.STOPPED) {
      this.consecutiveLivenessFailures = 0;
      this.degradedReason = '';
    }

    this.history.push({
      at: this.lastTransitionAt,
      from: prevState,
      event,
      to: nextState,
      reason: meta.reason || meta.error || ''
    });
    if (this.history.length > 30) this.history.shift();

    return { ok: true, from: prevState, to: nextState, event };
  }

  /**
   * Anti-flapping liveness probe recorder:
   * Only triggers LIVENESS_FAIL_THRESHOLD after N consecutive failures.
   */
  recordLivenessResult(ok, error = '') {
    if (ok) {
      this.consecutiveLivenessFailures = 0;
      return { tripped: false, state: this.state };
    }
    this.consecutiveLivenessFailures += 1;
    if (error) this.lastError = String(error);
    if (
      (this.state === STATES.HEALTHY || this.state === STATES.DEGRADED)
      && this.consecutiveLivenessFailures >= this.failureThreshold
    ) {
      this.dispatch('LIVENESS_FAIL_THRESHOLD', { error });
      return { tripped: true, state: this.state };
    }
    return { tripped: false, state: this.state, consecutiveFailures: this.consecutiveLivenessFailures };
  }

  /** Full-jitter exponential backoff for COOLING_DOWN state. */
  computeNextBackoffMs() {
    const exp = Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, Math.max(0, this.circuitTrips - 1)));
    return Math.max(500, Math.round(this.randomFn() * exp));
  }

  shouldTripCircuitBreaker() {
    return this.circuitTrips >= this.maxCircuitTrips;
  }

  snapshot() {
    return {
      state: this.state,
      consecutiveLivenessFailures: this.consecutiveLivenessFailures,
      failureThreshold: this.failureThreshold,
      circuitTrips: this.circuitTrips,
      maxCircuitTrips: this.maxCircuitTrips,
      degradedReason: this.degradedReason,
      lastError: this.lastError,
      lastTransitionAt: this.lastTransitionAt,
      recentTransitions: this.history.slice(-10)
    };
  }
}

module.exports = { STATES, TRANSITIONS, LifecycleFsm };
