import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SimulatedPlcControllerAdapter } from '../src/controller/controllerAdapter.js';
import { JunctionCoordinator } from '../src/controller/junctionActor.js';
import { TimingConfig } from '../src/domain/types.js';
import { SqliteJunctionRepository } from '../src/persistence/sqliteRepository.js';

const FAST_TIMING: TimingConfig = {
  yellowDurationMs: 120,
  allRedDurationMs: 80,
  minGreenDurationMs: 200,
  controllerAckTimeoutMs: 1500,
  manualOverrideTtlMs: 2000,
  starvationThresholdMs: 5000,
};

function tempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'interlock-test-'));
  return path.join(dir, 'test.db');
}

test('Idempotent deduplication, out-of-order sequences, and non-negative queues', async () => {
  const dbPath = tempDbPath();
  const repo = new SqliteJunctionRepository(dbPath);
  const plc = new SimulatedPlcControllerAdapter();
  const coord = new JunctionCoordinator(repo, plc, FAST_TIMING);
  await coord.bootstrap();

  try {
    // 1. Out-of-order VEHICLE_CLEARED (seq 2) arrives BEFORE VEHICLE_ARRIVED (seq 1)
    const clearedFirst = await coord.ingestTelemetry({
      event_id: 'evt-clear-early',
      junction_id: 'junction-a',
      event_type: 'VEHICLE_CLEARED',
      vehicle_id: 'FRK-99',
      vehicle_type: 'FORKLIFT',
      direction: 'NORTH',
      sequence_no: 2,
      timestamp: Date.now(),
    });
    assert.ok(!('notFound' in clearedFirst));
    assert.equal(clearedFirst.state.queues.NORTH.length, 0);

    // 2. Late VEHICLE_ARRIVED (seq 1) arrives -> ignored as out-of-order, queue stays 0
    const lateArrive = await coord.ingestTelemetry({
      event_id: 'evt-arrive-late',
      junction_id: 'junction-a',
      event_type: 'VEHICLE_ARRIVED',
      vehicle_id: 'FRK-99',
      vehicle_type: 'FORKLIFT',
      direction: 'NORTH',
      sequence_no: 1,
      timestamp: Date.now(),
    });
    assert.ok(!('notFound' in lateArrive));
    assert.equal(lateArrive.outOfOrder, true);
    assert.equal(lateArrive.state.queues.NORTH.length, 0);

    // 3. Normal arrival + duplicate event_id replay
    const arriveEvt = {
      event_id: 'evt-dup-1',
      junction_id: 'junction-a',
      event_type: 'VEHICLE_ARRIVED' as const,
      vehicle_id: 'TRK-50',
      vehicle_type: 'TRUCK' as const,
      direction: 'EAST' as const,
      sequence_no: 1,
      timestamp: Date.now(),
    };
    const first = await coord.ingestTelemetry(arriveEvt);
    const second = await coord.ingestTelemetry(arriveEvt);
    assert.ok(!('notFound' in first) && !('notFound' in second));
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    assert.equal(second.state.queues.EAST.length, 1);
  } finally {
    coord.shutdown();
    repo.close();
  }
});

test('Concurrent stress burst serializes safely per junction without corrupting invariants', async () => {
  const dbPath = tempDbPath();
  const repo = new SqliteJunctionRepository(dbPath);
  const plc = new SimulatedPlcControllerAdapter();
  const coord = new JunctionCoordinator(repo, plc, FAST_TIMING);
  await coord.bootstrap();

  try {
    const now = Date.now();
    const tasks = [
      coord.ingestTelemetry({
        event_id: 'burst-1',
        junction_id: 'junction-a',
        event_type: 'VEHICLE_ARRIVED',
        vehicle_id: 'TRK-1',
        vehicle_type: 'TRUCK',
        direction: 'EAST',
        sequence_no: 1,
        timestamp: now,
      }),
      coord.ingestTelemetry({
        event_id: 'burst-2',
        junction_id: 'junction-a',
        event_type: 'VEHICLE_ARRIVED',
        vehicle_id: 'FRK-1',
        vehicle_type: 'FORKLIFT',
        direction: 'NORTH',
        sequence_no: 1,
        timestamp: now + 1,
      }),
      coord.submitOperatorCommand('junction-a', {
        command_type: 'MANUAL_GREEN_REQUEST',
        corridor: 'EW',
        operator_id: 'op-burst',
      }),
      coord.ingestTelemetry({
        event_id: 'burst-3',
        junction_id: 'junction-a',
        event_type: 'VEHICLE_ARRIVED',
        vehicle_id: 'AMB-1',
        vehicle_type: 'EMERGENCY',
        direction: 'SOUTH',
        sequence_no: 1,
        timestamp: now + 2,
      }),
      coord.ingestTelemetry({
        event_id: 'burst-1', // duplicate
        junction_id: 'junction-a',
        event_type: 'VEHICLE_ARRIVED',
        vehicle_id: 'TRK-1',
        vehicle_type: 'TRUCK',
        direction: 'EAST',
        sequence_no: 1,
        timestamp: now,
      }),
    ];

    await Promise.all(tasks);
    const finalState = coord.getJunction('junction-a');
    assert.ok(finalState);
    assert.equal(finalState.mode, 'EMERGENCY');
    assert.equal(finalState.queues.EAST.length, 1);
    assert.equal(finalState.queues.NORTH.length, 1);
    assert.equal(finalState.queues.SOUTH.length, 1);
    // Invariant 1 holds at all times
    assert.ok(
      finalState.desired_signals.NS === 'RED' || finalState.desired_signals.EW === 'RED',
    );
  } finally {
    coord.shutdown();
    repo.close();
  }
});

test('Crash recovery restores state across restarts and completes mid-transition safely', async () => {
  const dbPath = tempDbPath();
  let fakeNow = 10_000_000;

  // Boot 1: trigger transition to YELLOW and crash before completion
  const repo1 = new SqliteJunctionRepository(dbPath);
  const plc1 = new SimulatedPlcControllerAdapter();
  plc1.setSimConfig('junction-a', { profile: 'MANUAL_ACK', delayMs: 0 });
  const coord1 = new JunctionCoordinator(repo1, plc1, FAST_TIMING, () => fakeNow);
  await coord1.bootstrap();

  await coord1.ingestTelemetry({
    event_id: 'crash-trk',
    junction_id: 'junction-a',
    event_type: 'VEHICLE_ARRIVED',
    vehicle_id: 'TRK-CRASH',
    vehicle_type: 'TRUCK',
    direction: 'EAST',
    sequence_no: 1,
    timestamp: fakeNow,
  });

  // PLC ACKs YELLOW before crash
  await coord1.handleControllerAck({
    junction_id: 'junction-a',
    status: 'ACK',
    actual_signals: { NS: 'YELLOW', EW: 'RED' },
  });

  const beforeCrash = coord1.getJunction('junction-a');
  assert.equal(beforeCrash?.transition?.phase, 'YELLOW');

  // Simulate abrupt process exit
  coord1.shutdown();
  repo1.close();

  // Boot 2: 150ms later (past 120ms YELLOW duration), recover from same SQLite DB
  fakeNow += 150;
  const repo2 = new SqliteJunctionRepository(dbPath);
  const plc2 = new SimulatedPlcControllerAdapter();
  const coord2 = new JunctionCoordinator(repo2, plc2, FAST_TIMING, () => fakeNow);
  await coord2.bootstrap();

  const recovered = coord2.getJunction('junction-a');
  assert.ok(recovered);
  assert.equal(recovered.queues.EAST.length, 1);
  // Mid-transition YELLOW cleanly stepped into ALL_RED rather than jumping directly to GREEN
  assert.deepEqual(recovered.desired_signals, { NS: 'RED', EW: 'RED' });
  assert.equal(recovered.transition?.phase, 'ALL_RED');

  const logs = coord2.queryHistory({ junctionId: 'junction-a', eventType: 'SYSTEM_RECOVERY_CHECK' });
  assert.equal(logs.length, 1);

  coord2.shutdown();
  repo2.close();
});

test('Audit logs are immutable at the SQLite layer', async () => {
  const dbPath = tempDbPath();
  const repo = new SqliteJunctionRepository(dbPath);
  const plc = new SimulatedPlcControllerAdapter();
  const coord = new JunctionCoordinator(repo, plc, FAST_TIMING);
  await coord.bootstrap();

  try {
    // Access internal sqlite handle via a separate DatabaseSync connection to test trigger
    const { DatabaseSync } = await import('node:sqlite');
    const externalConn = new DatabaseSync(dbPath);
    assert.throws(() => {
      externalConn.exec("DELETE FROM audit_logs WHERE junction_id = 'junction-a'");
    }, /immutable/);
    assert.throws(() => {
      externalConn.exec("UPDATE audit_logs SET event_type = 'TAMPERED'");
    }, /immutable/);
    externalConn.close();
  } finally {
    coord.shutdown();
    repo.close();
  }
});
