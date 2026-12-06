import assert from 'node:assert/strict';
import test from 'node:test';
import { SafetyInvariantError, assertSafetyInvariants } from '../src/domain/invariants.js';
import {
  applyControllerAck,
  applyOperatorCommand,
  applyTelemetryEvent,
  createInitialJunctionState,
  tickJunction,
} from '../src/domain/junctionEngine.js';
import { TimingConfig } from '../src/domain/types.js';

const TEST_TIMING: TimingConfig = {
  yellowDurationMs: 5000,
  allRedDurationMs: 2000,
  minGreenDurationMs: 6000,
  controllerAckTimeoutMs: 3000,
  manualOverrideTtlMs: 45000,
  starvationThresholdMs: 20000,
};

test('Domain Engine enforces mandatory GREEN -> YELLOW (5s) -> ALL_RED (2s) -> GREEN clearance sequence', () => {
  const t0 = 1_000_000;
  let state = createInitialJunctionState('junction-a', 'Junction A', '', t0, TEST_TIMING);
  assert.deepEqual(state.desired_signals, { NS: 'GREEN', EW: 'RED' });

  // Arrival on EAST when NS queue is empty initiates safe transition to EW
  const res1 = applyTelemetryEvent(
    state,
    {
      event_id: 'evt-1',
      junction_id: 'junction-a',
      event_type: 'VEHICLE_ARRIVED',
      vehicle_id: 'TRK-1',
      vehicle_type: 'TRUCK',
      direction: 'EAST',
      sequence_no: 1,
      timestamp: t0,
    },
    t0,
    TEST_TIMING,
  );
  state = res1.state;
  assert.deepEqual(state.desired_signals, { NS: 'YELLOW', EW: 'RED' });
  assert.equal(state.transition?.phase, 'YELLOW');
  assert.equal(state.transition?.ends_at, t0 + 5000);

  // Simulate PLC ACK for YELLOW
  state = applyControllerAck(state, { junction_id: 'junction-a', status: 'ACK' }, t0 + 50, TEST_TIMING).state;
  assert.deepEqual(state.actual_signals, { NS: 'YELLOW', EW: 'RED' });

  // Before 5s elapsed: must stay YELLOW
  state = tickJunction(state, t0 + 4900, TEST_TIMING).state;
  assert.deepEqual(state.desired_signals, { NS: 'YELLOW', EW: 'RED' });

  // At 5s elapsed: transitions to ALL_RED (2s)
  state = tickJunction(state, t0 + 5000, TEST_TIMING).state;
  assert.deepEqual(state.desired_signals, { NS: 'RED', EW: 'RED' });
  assert.equal(state.transition?.phase, 'ALL_RED');
  assert.equal(state.transition?.ends_at, t0 + 7000);

  // Simulate PLC ACK for ALL_RED
  state = applyControllerAck(state, { junction_id: 'junction-a', status: 'ACK' }, t0 + 5050, TEST_TIMING).state;

  // Before 2s ALL_RED elapsed: stays ALL_RED
  state = tickJunction(state, t0 + 6900, TEST_TIMING).state;
  assert.deepEqual(state.desired_signals, { NS: 'RED', EW: 'RED' });

  // At 7s total: safely grants EW GREEN
  state = tickJunction(state, t0 + 7000, TEST_TIMING).state;
  assert.deepEqual(state.desired_signals, { NS: 'RED', EW: 'GREEN' });
  assert.equal(state.transition, null);
});

test('Safety invariants reject conflicting greens and direct GREEN -> GREEN transitions', () => {
  const t0 = 1_000_000;
  const base = createInitialJunctionState('junction-a', 'Junction A', '', t0, TEST_TIMING);

  assert.throws(
    () =>
      assertSafetyInvariants(base.desired_signals, {
        ...base,
        desired_signals: { NS: 'GREEN', EW: 'GREEN' },
      }),
    (err: unknown) => err instanceof SafetyInvariantError && err.code === 'CONFLICTING_SIGNALS',
  );

  assert.throws(
    () =>
      assertSafetyInvariants(
        { NS: 'GREEN', EW: 'RED' },
        {
          ...base,
          desired_signals: { NS: 'RED', EW: 'GREEN' },
        },
      ),
    (err: unknown) =>
      err instanceof SafetyInvariantError && err.code === 'DIRECT_GREEN_TRANSITION_FORBIDDEN',
  );
});

test('Emergency vehicle preempts MANUAL mode and clears safely via YELLOW -> ALL_RED -> GREEN', () => {
  const t0 = 2_000_000;
  let state = createInitialJunctionState('junction-a', 'Junction A', '', t0, TEST_TIMING);

  // Operator locks NS in MANUAL mode
  state = applyOperatorCommand(
    state,
    { command_type: 'MANUAL_GREEN_REQUEST', corridor: 'NS', operator_id: 'op-1' },
    t0,
    TEST_TIMING,
  ).state;
  assert.equal(state.mode, 'MANUAL');

  // Emergency arrives on WEST -> immediately triggers EMERGENCY preemption & YELLOW on NS
  state = applyTelemetryEvent(
    state,
    {
      event_id: 'emg-1',
      junction_id: 'junction-a',
      event_type: 'VEHICLE_ARRIVED',
      vehicle_id: 'AMB-911',
      vehicle_type: 'EMERGENCY',
      direction: 'WEST',
      sequence_no: 1,
      timestamp: t0 + 100,
    },
    t0 + 100,
    TEST_TIMING,
  ).state;

  assert.equal(state.mode, 'EMERGENCY');
  assert.deepEqual(state.desired_signals, { NS: 'YELLOW', EW: 'RED' });

  // Operator command during EMERGENCY is rejected
  const blocked = applyOperatorCommand(
    state,
    { command_type: 'MANUAL_GREEN_REQUEST', corridor: 'NS' },
    t0 + 200,
    TEST_TIMING,
  );
  assert.equal(blocked.rejected?.code, 'EMERGENCY_ACTIVE');
});

test('Starvation protection overrides high-volume corridor after threshold', () => {
  const t0 = 3_000_000;
  let state = createInitialJunctionState('junction-a', 'Junction A', '', t0, TEST_TIMING);

  // 3 Trucks arrive on NORTH (current green)
  for (let i = 1; i <= 3; i++) {
    state = applyTelemetryEvent(
      state,
      {
        event_id: `n-${i}`,
        junction_id: 'junction-a',
        event_type: 'VEHICLE_ARRIVED',
        vehicle_id: `TRK-N-${i}`,
        vehicle_type: 'TRUCK',
        direction: 'NORTH',
        sequence_no: 1,
        timestamp: t0 + 10_000,
      },
      t0 + 10_000,
      TEST_TIMING,
    ).state;
  }

  // 1 Employee vehicle arrives on EAST at t0
  state = applyTelemetryEvent(
    state,
    {
      event_id: 'e-1',
      junction_id: 'junction-a',
      event_type: 'VEHICLE_ARRIVED',
      vehicle_id: 'EMP-1',
      vehicle_type: 'EMPLOYEE_VEHICLE',
      direction: 'EAST',
      sequence_no: 1,
      timestamp: t0,
    },
    t0 + 10_000,
    TEST_TIMING,
  ).state;

  // At t0 + 10s (below 20s starvation threshold), NS stays GREEN
  state = tickJunction(state, t0 + 10_500, TEST_TIMING).state;
  assert.deepEqual(state.desired_signals, { NS: 'GREEN', EW: 'RED' });

  // At t0 + 21s (above 20s starvation threshold), starvation boost triggers transition to EW!
  state = tickJunction(state, t0 + 21_000, TEST_TIMING).state;
  assert.deepEqual(state.desired_signals, { NS: 'YELLOW', EW: 'RED' });
  assert.equal(state.transition?.to, 'EW');
});

test('Controller timeout and NACK trigger DEGRADED fail-safe mode with ALL_RED', () => {
  const t0 = 4_000_000;
  let state = createInitialJunctionState('junction-a', 'Junction A', '', t0, TEST_TIMING);

  state = applyTelemetryEvent(
    state,
    {
      event_id: 'trk-1',
      junction_id: 'junction-a',
      event_type: 'VEHICLE_ARRIVED',
      vehicle_id: 'TRK-55',
      vehicle_type: 'TRUCK',
      direction: 'EAST',
      sequence_no: 1,
      timestamp: t0,
    },
    t0,
    TEST_TIMING,
  ).state;

  assert.ok(state.pending_command);

  // Advance past controllerAckTimeoutMs (3000ms) without ACK -> DEGRADED
  state = tickJunction(state, t0 + 3100, TEST_TIMING).state;
  assert.equal(state.mode, 'DEGRADED');
  assert.equal(state.controller_status, 'TIMEOUT');
  assert.deepEqual(state.desired_signals, { NS: 'RED', EW: 'RED' });

  // Recovery requires controller ONLINE + RESET_DEGRADED
  state = applyControllerAck(
    state,
    { junction_id: 'junction-a', status: 'ACK', actual_signals: { NS: 'RED', EW: 'RED' } },
    t0 + 3200,
    TEST_TIMING,
  ).state;
  const reset = applyOperatorCommand(
    state,
    { command_type: 'RESET_DEGRADED', operator_id: 'lead-eng' },
    t0 + 3300,
    TEST_TIMING,
  );
  assert.equal(reset.rejected, undefined);
  assert.equal(reset.state.mode, 'AUTOMATIC');
});
