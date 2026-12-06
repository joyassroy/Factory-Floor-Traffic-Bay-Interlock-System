# API Specification — Factory Floor Traffic & Bay Interlock System

- **Local Base URL:** `http://localhost:4000/api`
- **Live Production Base URL (Render):** `https://factory-floor-traffic-bay-interlock.onrender.com/api`
- **Postman Collection (Importable JSON):** [`docs/api-collection.json`](https://github.com/joyassroy/Factory-Floor-Traffic-Bay-Interlock-System/blob/main/docs/api-collection.json) ([Raw JSON](https://raw.githubusercontent.com/joyassroy/Factory-Floor-Traffic-Bay-Interlock-System/main/docs/api-collection.json))
- **Live Operator Console:** https://factory-floor-traffic-control-syste-snowy.vercel.app/

---

## 1. Health & Live Streaming

### `GET /api/health`
Returns service health and active junction count.

### `GET /api/events/stream?junction_id=junction-a`
Server-Sent Events (SSE) stream pushing `junction_update` events whenever state or audit entries change for the subscribed junction (or all junctions when `junction_id` is omitted).

---

## 2. Junction Management

### `GET /api/junctions`
Lists all provisioned junctions with live `desired_signals`, `actual_signals`, queues, scores, and PLC simulation profile.

### `GET /api/junctions/:id`
Returns a single junction's state. Returns `404` if not found.

### `POST /api/junctions`
Dynamically creates a new junction (e.g., `junction-b`).

**Request Body:**
```json
{
  "junction_id": "junction-b",
  "name": "Junction B — Packaging & Dock Bay",
  "description": "Secondary AGV cross-corridor"
}
```
**Responses:** `201 Created`, `400 Bad Request`, `409 Conflict` (if `junction_id` already exists).

---

## 3. Idempotent Telemetry Ingestion

### `POST /api/telemetry/events`
Ingests `VEHICLE_ARRIVED` and `VEHICLE_CLEARED` events.

**Request Body:**
```json
{
  "event_id": "evt-1001",
  "junction_id": "junction-a",
  "event_type": "VEHICLE_ARRIVED",
  "vehicle_id": "TRK-42",
  "vehicle_type": "TRUCK",
  "direction": "EAST",
  "sequence_no": 1,
  "timestamp": "2026-12-06T12:00:00.000Z"
}
```
- `vehicle_type`: `EMERGENCY` > `TRUCK` > `FORKLIFT` > `AGV` > `EMPLOYEE_VEHICLE`
- `direction`: `NORTH` | `SOUTH` | `EAST` | `WEST`
- **Idempotency**: Duplicate `event_id` for the same junction returns `200 OK` (`idempotent_duplicate: true`) without mutating state.
- **Out-of-order `sequence_no`**: Events with `sequence_no <= last_seen_for_vehicle` are safely logged as `OUT_OF_ORDER_SEQUENCE_IGNORED` and ignored without corrupting queues. Queues never drop below `0`.

---

## 4. Operator Intent Commands

### `POST /api/junctions/:id/commands`
Submits intent commands (never raw signal states — payloads containing `desired_signals`, `actual_signals`, or `signals` are rejected with `400`).

**Manual Green Request:**
```json
{
  "command_type": "MANUAL_GREEN_REQUEST",
  "corridor": "EW",
  "operator_id": "op-1",
  "ttl_ms": 45000
}
```
**Return to Automatic:**
```json
{
  "command_type": "RETURN_TO_AUTOMATIC",
  "operator_id": "op-1"
}
```
**Reset Degraded Mode (after PLC recovery):**
```json
{
  "command_type": "RESET_DEGRADED",
  "operator_id": "op-1"
}
```
**Conflict Responses (`409 Conflict`):**
- `EMERGENCY_ACTIVE`: Operator commands are blocked while an emergency vehicle is active.
- `JUNCTION_DEGRADED`: Junction is locked in fail-safe `ALL_RED` until PLC is `ONLINE` and `RESET_DEGRADED` is issued.
- `TRANSITION_IN_PROGRESS`: Another clearance sequence (`YELLOW -> ALL_RED`) to a conflicting corridor is in flight.

---

## 5. Controller Simulation

### `POST /api/controller/ack`
Simulates physical PLC responses (`ACK`, `NACK`, `OFFLINE`, `ONLINE`, or non-blocking delayed `ACK`) and/or configures the junction's PLC simulation profile (`AUTO_ACK`, `MANUAL_ACK`, `DELAYED_ACK`, `AUTO_NACK`, `OFFLINE`).

```json
{
  "junction_id": "junction-a",
  "status": "ACK",
  "delay_ms": 1500
}
```
When `delay_ms > 0`, returns `202 Accepted` immediately without blocking the HTTP handler.

---

## 6. Immutable Audit Log

### `GET /api/junctions/:id/history`
Query parameters:
- `event_type` (optional, e.g. `VEHICLE_ARRIVED`, `ENTERED_DEGRADED`)
- `direction` (optional: `NORTH`, `SOUTH`, `EAST`, `WEST`, `NS`, `EW`, `ALL`)
- `mode` (optional: `AUTOMATIC`, `MANUAL`, `EMERGENCY`, `DEGRADED`)
- `limit` (default `100`, max `500`)
- `offset` (default `0`)
