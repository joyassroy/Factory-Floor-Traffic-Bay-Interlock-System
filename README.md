# Factory Floor Traffic & Bay Interlock System

**CSI Smart Tech — Backend Developer Intern Assessment (V3)**

An event-driven, safety-critical **Factory Logistics & Bay Interlock System** coordinating forklifts, AGVs, delivery trucks, employee vehicles, and emergency vehicles across multi-junction factory floor corridors (`Junction A` seeded by default; `Junction B–D` dynamically provisionable).

---

## Live Deployment & Submission Links

- **Live Operator Console (Vercel):** https://factory-floor-traffic-control-syste-snowy.vercel.app/
- **Live Backend API (Render):** https://factory-floor-traffic-bay-interlock.onrender.com/api/health
- **API Documentation:** [docs/API.md](https://github.com/joyassroy/Factory-Floor-Traffic-Bay-Interlock-System/blob/main/docs/API.md)
- **Postman Collection (v2.1 JSON):** [docs/api-collection.json](https://github.com/joyassroy/Factory-Floor-Traffic-Bay-Interlock-System/blob/main/docs/api-collection.json)

> *Note: The backend is hosted on Render's free tier; initial request after idle sleep may take ~30–50 seconds to cold-start.*

---

## Quick Start

### Prerequisites
- **Node.js v22+** (built with Node.js v26.10.0 utilizing built-in `node:sqlite` — zero external DB server or native compilation required)
- **npm 10+**

### 1. Environment Setup
Copy `.env.example` to `.env` (already pre-configured for local SQLite execution):
```bash
cp .env.example .env
```

### 2. Install & Run
```bash
npm install
npm --prefix backend install
npm --prefix frontend install

# Run Backend (port 4000) + Frontend Operator Console (port 5173) together
npm run dev
```
Open **http://localhost:5173** in your browser.

### 3. Run Automated Tests
```bash
npm test
```
Runs:
- `backend/tests/domain.test.ts` — Pure domain engine & invariant tests (no HTTP, no DB, no browser).
- `backend/tests/concurrency.test.ts` — Concurrency race-condition burst, idempotency, out-of-order sequences, crash recovery, and immutable SQLite audit log triggers.
- `backend/tests/api.test.ts` — Full REST API validation and integration tests.

### 4. Production Deployment (Render Backend + Vercel Frontend)
- **Backend (`backend/`) on Render:** Deploy via `render.yaml` (Blueprint) or manually with Root Directory `backend`, Build Command `npm install && npm run build`, Start Command `npm start`, Node `24` (`node:sqlite`), Health Check `/api/health`, and `CORS_ORIGIN` set to your Vercel URL (comma-separated origins supported).
- **Frontend (`frontend/`) on Vercel:** Import the repository with Root Directory `frontend` (Vite preset, Output `dist`, SPA rewrites via `frontend/vercel.json`), and set `VITE_API_BASE_URL` to your Render backend URL.

---

## Mandatory Assessment Documentation

### 1. Architecture & Concurrency Strategy

#### Strict Architectural Separation
The codebase enforces four isolated layers inside `backend/src/`:

1. **Domain Engine (`backend/src/domain/`)**:
   - 100% framework-agnostic pure TypeScript (`types.ts`, `invariants.ts`, `scheduler.ts`, `junctionEngine.ts`).
   - Zero dependencies on Express, HTTP, SQLite, or browser APIs. Time advances deterministically via `nowMs` parameters and `tickJunction(state, nowMs, config)`.
   - Every state transition passes through `assertSafetyInvariants(previousDesired, nextState)` before returning, guaranteeing:
     - **No Conflicting Greens**: `NS` and `EW` can never simultaneously be non-`RED`.
     - **Mandatory Clearance Sequence**: `GREEN -> YELLOW (5s) -> ALL_RED (2s) -> GREEN`; direct `GREEN -> GREEN` or `GREEN -> RED` (outside `DEGRADED` fail-safe) throws `SafetyInvariantError`.
     - **No Direct State Writes**: Clients only submit telemetry or intent commands (`MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC`, `RESET_DEGRADED`).
     - **Desired vs. Actual Divergence Tracking**: Commands emit `DISPATCH_PLC_COMMAND` effects with an ACK deadline (`CONTROLLER_ACK_TIMEOUT_MS`); `NACK`, `OFFLINE`, mismatch, or timeout forces `DEGRADED` fail-safe (`ALL_RED`).
2. **Persistence Layer (`backend/src/persistence/`)**:
   - `JunctionRepository` interface implemented by `SqliteJunctionRepository` using Node's native `node:sqlite` in **WAL mode**.
   - Stores junction snapshots (`junctions`), idempotency deduplication keys (`processed_events`), and an append-only `audit_logs` table protected by SQLite `BEFORE UPDATE` and `BEFORE DELETE` triggers that raise `ABORT` on tampering attempts.
3. **Controller Adapter & Actor Coordinator (`backend/src/controller/`)**:
   - `SimulatedPlcControllerAdapter` simulates physical PLC hardware (`AUTO_ACK`, `MANUAL_ACK`, `DELAYED_ACK`, `AUTO_NACK`, `OFFLINE`) completely asynchronously.
   - `JunctionCoordinator` manages non-blocking `setTimeout` wakeups (`transition.ends_at`, `pending_command.deadline_at`, `manual_expires_at`).
4. **Transport Layer (`backend/src/transport/`)**:
   - Express REST API (`routes.ts`, `validation.ts`) + Server-Sent Events (`sseBroker.ts`) for real-time Operator Console updates without polling delays.

#### Race-Condition & Concurrency Prevention
To guarantee events arriving milliseconds apart never corrupt the state machine:
- **Per-Junction Actor / Serial Promise Queue (`JunctionCoordinator.enqueue`)**: Each `junction_id` has its own FIFO async mutex chain. Concurrent HTTP requests (`Promise.all`) targeting Junction A are serialized strictly in order without blocking Junction B or C.
- **Transactional Optimistic Locking**: Every mutation executes inside a SQLite `BEGIN IMMEDIATE` transaction checking `WHERE junction_id = ? AND version = ?`. If a version mismatch ever occurred, `OptimisticConcurrencyError` aborts the transaction cleanly.
- **Non-Blocking HTTP Handlers**: HTTP handlers never call `sleep()`. Delayed ACKs and clearance timers schedule non-blocking `setTimeout` callbacks that re-enter the junction's actor queue.

---

### 2. Scheduling & State Machine

#### Deterministic Phase Scoring Formula
In `AUTOMATIC` mode, `backend/src/domain/scheduler.ts` evaluates both `NS` (`NORTH + SOUTH`) and `EW` (`EAST + WEST`) corridors using:

```
Score(corridor) =
    (QueueSize * 10)
  + Sum(VehiclePriorityWeight)
  + (MaxWaitSeconds * 1.5)
  + StarvationBoost
```

Where:
- **Vehicle Priority Weights**: `EMERGENCY = 1000`, `TRUCK = 15`, `FORKLIFT = 8`, `AGV = 6`, `EMPLOYEE_VEHICLE = 2`.
- **Wait Time**: `MaxWaitSeconds` is `(nowMs - earliestVehicleArrivedAt) / 1000` for that corridor.
- **Starvation Protection**: When `queueSize > 0` and `maxWaitMs >= STARVATION_THRESHOLD_MS` (default `20,000ms`), `StarvationBoost = 500 + ((maxWaitMs - STARVATION_THRESHOLD_MS) / 1000) * 10`. This guarantees a low-priority forklift or employee vehicle cannot be starved indefinitely by continuous truck traffic on the perpendicular corridor.
- **Anti-Thrashing Minimum Green**: Non-emergency switches respect `MIN_GREEN_DURATION_MS` (`6,000ms`) while the active corridor still has queued vehicles (unless starvation protection triggers on the opposite corridor).

#### State Machine & Arbitration Policies
- **Transition Rules**:
  - Switching active green `NS -> EW` always traverses: `{ NS: GREEN, EW: RED } -> { NS: YELLOW, EW: RED } (5s) -> { NS: RED, EW: RED } (2s) -> { NS: RED, EW: GREEN }`.
  - Before granting `GREEN` at the end of `ALL_RED`, the engine verifies `actual_signals` equals `ALL_RED`; if the PLC failed to confirm `ALL_RED`, it enters `DEGRADED`.
- **Emergency During Manual Mode**:
  - `EMERGENCY` unconditionally preempts `MANUAL` and `AUTOMATIC` modes, cancels any active manual TTL, and immediately initiates `YELLOW -> ALL_RED -> GREEN` toward the emergency corridor.
  - If emergencies arrive in both corridors simultaneously, they are served FIFO by arrival timestamp.
- **Conflicting Operator Commands**:
  - Any operator command during `EMERGENCY` or `DEGRADED` is rejected with `409 Conflict` (`EMERGENCY_ACTIVE` / `JUNCTION_DEGRADED`).
  - A `MANUAL_GREEN_REQUEST` targeting corridor `A` while a clearance transition (`YELLOW` or `ALL_RED`) is actively switching to conflicting corridor `B` is rejected with `409 Conflict` (`TRANSITION_IN_PROGRESS`) to prevent clearance thrashing.
- **Manual Override Expiration**:
  - `MANUAL_GREEN_REQUEST` attaches `manual_expires_at = now + MANUAL_OVERRIDE_TTL_MS` (default `45,000ms`). A non-blocking timer automatically emits `MANUAL_OVERRIDE_EXPIRED` and returns the junction to `AUTOMATIC` scheduling when the TTL elapses.

---

### 3. Crash Recovery Protocol

1. **Write-Ahead Persistence**:
   - Every accepted telemetry event, operator command, PLC ACK, and timer transition atomically persists `JunctionState` (`mode`, `desired_signals`, `actual_signals`, `transition`, `pending_command`, `queues`, `vehicle_sequences`, `version`) alongside `audit_logs` and `processed_events` in SQLite WAL before acknowledging callers.
2. **Startup Hydration & Mid-Transition Recovery (`JunctionCoordinator.bootstrap`)**:
   - On process restart, all persisted junctions are loaded and an immutable `SYSTEM_RECOVERY_CHECK` audit record is written.
   - **Killed during `YELLOW`**: Because `transition.ends_at` is persisted as an absolute epoch timestamp:
     - If `now >= ends_at`, `tickJunction()` immediately advances to `ALL_RED` (never skipping to `GREEN`) and dispatches an `ALL_RED` command to the PLC.
     - If `now < ends_at`, the actor re-arms the non-blocking timer for the remaining milliseconds.
   - **Killed during `ALL_RED`**: Re-arms remaining `ALL_RED` timer or, if `now >= ends_at`, verifies `actual_signals` is `ALL_RED` before granting `GREEN`. If `actual_signals` cannot be verified or `pending_command` exceeded `deadline_at` while down, the junction enters `DEGRADED` fail-safe (`ALL_RED`) awaiting PLC `ACK` + operator `RESET_DEGRADED`.
   - **Killed during `MANUAL` mode**: Restores `manual_expires_at` and either re-arms the remaining TTL or immediately expires back to `AUTOMATIC`.

---

### 4. Assumptions / Questions / Requirement Issues

1. **Vehicle Types (`AGV` vs. Core 4)**: Section 1 mentions "material-handling AGVs" while Section 3A specifies `EMERGENCY > TRUCK > FORKLIFT > EMPLOYEE_VEHICLE`. Both the 4 required types and `AGV` (weighted `6`, between `FORKLIFT` and `EMPLOYEE_VEHICLE`) are accepted, while invalid types (e.g., `BIKE`) are rejected with `400`.
2. **Per-Vehicle vs. Global `sequence_no`**: The spec does not define whether `sequence_no` is monotonic per-junction or per-vehicle. Tracking `vehicle_sequences` per `(junction_id, vehicle_id)` prevents out-of-order `VEHICLE_CLEARED` / `VEHICLE_ARRIVED` packet inversion for any vehicle while allowing independent vehicles/sensors to start at `sequence_no: 1`.
3. **Optional `junction_id` in Telemetry**: Section 3A lists `POST /api/telemetry/events` fields without explicitly naming `junction_id`. If omitted, the API defaults to `junction-a` while validating non-empty strings when provided so multi-junction routing (`junction-b`, `junction-c`, etc.) works seamlessly.
4. **Direction vs. Corridor Mapping**: Telemetry events specify `direction` (`NORTH`, `SOUTH`, `EAST`, `WEST`), which map cleanly to corridors `NS` and `EW`. Opposing directions within the same corridor (`NORTH` and `SOUTH`) share a synchronized green phase.
5. **SQLite Default vs. PostgreSQL**: Embedded `node:sqlite` was chosen so evaluators can run the full system with zero external database setup; `Repository` is abstracted behind `JunctionRepository` (`backend/src/persistence/repository.ts`) for drop-in PostgreSQL/MySQL replacement.

---

### 5. Implementation Status & Next Steps

#### Completed
- Framework-agnostic Domain Engine (`domain/`) with hard safety invariants, deterministic phase scoring, starvation protection, emergency preemption, manual override arbitration + TTL, and desired-vs-actual divergence detection.
- SQLite WAL persistence (`persistence/`) with optimistic locking, `event_id` idempotency table, and SQL-trigger-enforced immutable `audit_logs`.
- Per-junction Actor queue (`controller/junctionActor.ts`), non-blocking timers, PLC simulator (`ACK`, `NACK`, `OFFLINE`, `DELAYED_ACK`), and startup crash recovery.
- Full REST + SSE API (`transport/`) with strict validation and dynamic junction creation (`POST /api/junctions`).
- Modern, accessible React + TypeScript Operator Console (`frontend/`) featuring live 4-way intersection state (`desired` vs `actual`), PLC simulator controls, 1-click Concurrent Stress Test, filterable audit table, dynamic junction creation modal, and adaptive light/dark theme.
- Automated unit, concurrency, crash-recovery, and API integration tests (`backend/tests/`), plus Postman collection (`docs/api-collection.json`) and API reference (`docs/API.md`).

#### Next Steps (Production Hardening)
- **MQTT Transport Adapter**: Add an `mqtt` subscriber/publisher adapter alongside REST for physical floor loop detectors and PLC gateways.
- **PostgreSQL Repository**: Implement `PostgresJunctionRepository` behind `JunctionRepository` with `SELECT ... FOR UPDATE` row locking for multi-instance horizontal scaling.
- **Role-Based Operator Auth**: Require signed JWT/mTLS operator identity for `MANUAL_GREEN_REQUEST` and `RESET_DEGRADED`.

---

### 6. AI / Tool Usage

- **AI Assistant**: Built using **Google Antigravity** (Gemini 4 Hydrogen) for architectural scaffolding, TypeScript domain engine implementation, test generation, frontend Operator Console design/CSS, and documentation.
- **Verification**: All domain invariants, concurrency tests, crash recovery simulations, and API integration tests were verified locally via `node --test` and TypeScript/Vite production builds.
