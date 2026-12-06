import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createInterlockApp } from '../src/app.js';
import { AppConfig } from '../src/config.js';

function makeTestConfig(): AppConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    corsOrigin: '*',
    sqlitePath: ':memory:',
    timing: {
      yellowDurationMs: 120,
      allRedDurationMs: 80,
      minGreenDurationMs: 200,
      controllerAckTimeoutMs: 1000,
      manualOverrideTtlMs: 3000,
      starvationThresholdMs: 5000,
    },
  };
}

async function apiRequest(
  baseUrl: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

test('REST API validates payloads, creates junctions dynamically, and filters audit history', async () => {
  const ctx = await createInterlockApp(makeTestConfig());
  const server = http.createServer(ctx.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1. Reject malformed telemetry payload
    const badTelemetry = await apiRequest(baseUrl, 'POST', '/api/telemetry/events', {
      event_id: '',
      vehicle_type: 'SPACESHIP',
      sequence_no: -5,
    });
    assert.equal(badTelemetry.status, 400);
    assert.equal(badTelemetry.json.error, 'VALIDATION_ERROR');

    // 2. Reject direct raw signal state writes
    const rawWrite = await apiRequest(baseUrl, 'POST', '/api/junctions/junction-a/commands', {
      command_type: 'MANUAL_GREEN_REQUEST',
      desired_signals: { NS: 'GREEN', EW: 'GREEN' },
    });
    assert.equal(rawWrite.status, 400);

    // 3. Create Junction B dynamically
    const createB = await apiRequest(baseUrl, 'POST', '/api/junctions', {
      junction_id: 'junction-b',
      name: 'Junction B — Cold Storage Bay',
      description: 'Dock B automated AGV crossing',
    });
    assert.equal(createB.status, 201);

    // 4. Ingest telemetry on Junction B
    const arriveB = await apiRequest(baseUrl, 'POST', '/api/telemetry/events', {
      event_id: 'jb-evt-1',
      junction_id: 'junction-b',
      event_type: 'VEHICLE_ARRIVED',
      vehicle_id: 'AGV-202',
      vehicle_type: 'AGV',
      direction: 'WEST',
      sequence_no: 1,
      timestamp: new Date().toISOString(),
    });
    assert.equal(arriveB.status, 202);

    // 5. Non-blocking delayed ACK returns 202 immediately
    const delayedAck = await apiRequest(baseUrl, 'POST', '/api/controller/ack', {
      junction_id: 'junction-b',
      status: 'ACK',
      delay_ms: 40,
    });
    assert.equal(delayedAck.status, 202);
    assert.equal(delayedAck.json.status, 'scheduled_delayed_ack');

    // 6. Query filterable audit history
    const history = await apiRequest(
      baseUrl,
      'GET',
      '/api/junctions/junction-b/history?event_type=VEHICLE_ARRIVED&direction=WEST',
    );
    assert.equal(history.status, 200);
    assert.equal(history.json.count, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ctx.close();
  }
});
