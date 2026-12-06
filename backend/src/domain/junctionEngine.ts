import { randomUUID } from 'node:crypto';
import { assertSafetyInvariants, isAllRed, signalsEqual } from './invariants.js';
import { computeAllPhaseScores, selectDesiredAutomaticCorridor } from './scheduler.js';
import {
  AuditLogEntry,
  ControllerAckInput,
  Corridor,
  Direction,
  DomainEffect,
  DomainResult,
  JunctionState,
  OperatorCommandInput,
  PendingControllerCommand,
  QueuedVehicle,
  SignalPair,
  TelemetryEventInput,
  TimingConfig,
  directionToCorridor,
} from './types.js';

export function createInitialJunctionState(
  junctionId: string,
  name: string,
  description: string,
  nowMs: number,
  config: TimingConfig,
): JunctionState {
  const initial: JunctionState = {
    junction_id: junctionId,
    name,
    description,
    mode: 'AUTOMATIC',
    controller_status: 'ONLINE',
    desired_signals: { NS: 'GREEN', EW: 'RED' },
    actual_signals: { NS: 'GREEN', EW: 'RED' },
    transition: null,
    pending_command: null,
    active_corridor: 'NS',
    green_since: nowMs,
    manual_target_corridor: null,
    manual_expires_at: null,
    manual_operator_id: null,
    degraded_reason: null,
    queues: {
      NORTH: [],
      SOUTH: [],
      EAST: [],
      WEST: [],
    },
    vehicle_sequences: {},
    last_scores: {
      NS: {
        corridor: 'NS',
        queue_size: 0,
        priority_score: 0,
        max_wait_ms: 0,
        wait_score: 0,
        starvation_boost: 0,
        total_score: 0,
        has_emergency: false,
      },
      EW: {
        corridor: 'EW',
        queue_size: 0,
        priority_score: 0,
        max_wait_ms: 0,
        wait_score: 0,
        starvation_boost: 0,
        total_score: 0,
        has_emergency: false,
      },
    },
    version: 1,
    updated_at: nowMs,
  };

  initial.last_scores = computeAllPhaseScores(initial, nowMs, config);
  assertSafetyInvariants(null, initial);
  return initial;
}

function cloneState(state: JunctionState): JunctionState {
  return {
    ...state,
    desired_signals: { ...state.desired_signals },
    actual_signals: { ...state.actual_signals },
    transition: state.transition ? { ...state.transition } : null,
    pending_command: state.pending_command
      ? {
          ...state.pending_command,
          target_signals: { ...state.pending_command.target_signals },
        }
      : null,
    queues: {
      NORTH: state.queues.NORTH.map((v) => ({ ...v })),
      SOUTH: state.queues.SOUTH.map((v) => ({ ...v })),
      EAST: state.queues.EAST.map((v) => ({ ...v })),
      WEST: state.queues.WEST.map((v) => ({ ...v })),
    },
    vehicle_sequences: { ...state.vehicle_sequences },
    last_scores: {
      NS: { ...state.last_scores.NS },
      EW: { ...state.last_scores.EW },
    },
  };
}

function makeSignalPairForGreen(corridor: Corridor): SignalPair {
  return corridor === 'NS' ? { NS: 'GREEN', EW: 'RED' } : { NS: 'RED', EW: 'GREEN' };
}

function makeSignalPairForYellow(corridor: Corridor): SignalPair {
  return corridor === 'NS' ? { NS: 'YELLOW', EW: 'RED' } : { NS: 'RED', EW: 'YELLOW' };
}

function issuePlcCommand(
  state: JunctionState,
  targetSignals: SignalPair,
  reason: string,
  nowMs: number,
  config: TimingConfig,
): DomainEffect {
  const command: PendingControllerCommand = {
    command_id: `cmd-${randomUUID()}`,
    target_signals: { ...targetSignals },
    issued_at: nowMs,
    deadline_at: nowMs + config.controllerAckTimeoutMs,
    reason,
  };
  state.pending_command = command;
  return { type: 'DISPATCH_PLC_COMMAND', command };
}

function enterDegraded(
  state: JunctionState,
  reason: string,
  nowMs: number,
  auditEntries: AuditLogEntry[],
  effects: DomainEffect[],
  config: TimingConfig,
  actor = 'safety-interlock',
  issueFailSafeCommand = true,
): void {
  const prevMode = state.mode;
  state.mode = 'DEGRADED';
  state.degraded_reason = reason;
  state.transition = null;
  state.manual_target_corridor = null;
  state.manual_expires_at = null;
  state.desired_signals = { NS: 'RED', EW: 'RED' };
  state.active_corridor = null;
  state.green_since = null;

  if (issueFailSafeCommand && !signalsEqual(state.actual_signals, { NS: 'RED', EW: 'RED' })) {
    effects.push(issuePlcCommand(state, { NS: 'RED', EW: 'RED' }, `FAIL_SAFE: ${reason}`, nowMs, config));
  } else {
    state.pending_command = null;
  }

  auditEntries.push({
    junction_id: state.junction_id,
    event_type: 'ENTERED_DEGRADED',
    direction: 'ALL',
    mode: 'DEGRADED',
    actor,
    details: {
      previous_mode: prevMode,
      reason,
      desired_signals: state.desired_signals,
      actual_signals: state.actual_signals,
    },
    created_at: nowMs,
  });
}

function startSafeTransitionTo(
  state: JunctionState,
  targetCorridor: Corridor,
  reason: string,
  nowMs: number,
  config: TimingConfig,
  auditEntries: AuditLogEntry[],
  effects: DomainEffect[],
): void {
  // Already green on target corridor and not transitioning away
  if (state.desired_signals[targetCorridor] === 'GREEN' && !state.transition) {
    return;
  }

  // Currently in YELLOW phase: update final destination corridor safely without skipping ALL_RED
  if (state.transition?.phase === 'YELLOW') {
    state.transition.to = targetCorridor;
    state.transition.reason = reason;
    return;
  }

  // Currently in ALL_RED phase: update target corridor safely
  if (state.transition?.phase === 'ALL_RED') {
    state.transition.to = targetCorridor;
    state.transition.reason = reason;
    return;
  }

  // Both corridors currently RED (e.g. startup or after fault clear):
  // If actual_signals are also ALL_RED, enter short ALL_RED clearance or grant GREEN immediately if already settled
  if (isAllRed(state.desired_signals)) {
    if (!isAllRed(state.actual_signals)) {
      // Wait for ALL_RED confirmation via ALL_RED phase before going GREEN
      state.transition = {
        phase: 'ALL_RED',
        from: null,
        to: targetCorridor,
        started_at: nowMs,
        ends_at: nowMs + config.allRedDurationMs,
        reason,
      };
      return;
    }
    const targetSignals = makeSignalPairForGreen(targetCorridor);
    state.desired_signals = targetSignals;
    state.active_corridor = targetCorridor;
    state.green_since = nowMs;
    effects.push(issuePlcCommand(state, targetSignals, reason, nowMs, config));
    auditEntries.push({
      junction_id: state.junction_id,
      event_type: 'SIGNAL_GREEN_GRANTED',
      direction: targetCorridor,
      mode: state.mode,
      actor: 'domain-engine',
      details: { target_corridor: targetCorridor, reason, desired_signals: targetSignals },
      created_at: nowMs,
    });
    return;
  }

  // Otherwise, the opposite corridor (or current corridor) is GREEN -> MUST go YELLOW (5s) -> ALL_RED (2s) -> GREEN
  const currentGreen: Corridor = state.desired_signals.NS === 'GREEN' ? 'NS' : 'EW';
  if (currentGreen === targetCorridor) {
    return;
  }

  const yellowSignals = makeSignalPairForYellow(currentGreen);
  state.desired_signals = yellowSignals;
  state.active_corridor = null;
  state.green_since = null;
  state.transition = {
    phase: 'YELLOW',
    from: currentGreen,
    to: targetCorridor,
    started_at: nowMs,
    ends_at: nowMs + config.yellowDurationMs,
    reason,
  };

  effects.push(
    issuePlcCommand(state, yellowSignals, `CLEARANCE_YELLOW (${currentGreen}->${targetCorridor}): ${reason}`, nowMs, config),
  );

  auditEntries.push({
    junction_id: state.junction_id,
    event_type: 'CLEARANCE_YELLOW_STARTED',
    direction: currentGreen,
    mode: state.mode,
    actor: 'domain-engine',
    details: {
      from: currentGreen,
      to: targetCorridor,
      duration_ms: config.yellowDurationMs,
      reason,
    },
    created_at: nowMs,
  });
}

function findOldestEmergencyCorridor(state: JunctionState): Corridor | null {
  const emergencies: QueuedVehicle[] = [];
  for (const dir of ['NORTH', 'SOUTH', 'EAST', 'WEST'] as Direction[]) {
    for (const v of state.queues[dir]) {
      if (v.vehicle_type === 'EMERGENCY') {
        emergencies.push(v);
      }
    }
  }
  if (emergencies.length === 0) return null;
  emergencies.sort((a, b) => a.arrived_at - b.arrived_at);
  return emergencies[0].corridor;
}

function evaluateArbitrationAndSchedule(
  state: JunctionState,
  nowMs: number,
  config: TimingConfig,
  auditEntries: AuditLogEntry[],
  effects: DomainEffect[],
): void {
  state.last_scores = computeAllPhaseScores(state, nowMs, config);

  if (state.mode === 'DEGRADED') {
    return;
  }

  // 1. Check active emergencies
  const emergencyCorridor = findOldestEmergencyCorridor(state);
  if (emergencyCorridor) {
    if (state.mode !== 'EMERGENCY') {
      const prevMode = state.mode;
      state.mode = 'EMERGENCY';
      // Emergency preempts manual override
      state.manual_target_corridor = null;
      state.manual_expires_at = null;
      auditEntries.push({
        junction_id: state.junction_id,
        event_type: 'EMERGENCY_PREEMPTION_ACTIVATED',
        direction: emergencyCorridor,
        mode: 'EMERGENCY',
        actor: 'emergency-arbiter',
        details: {
          previous_mode: prevMode,
          target_corridor: emergencyCorridor,
        },
        created_at: nowMs,
      });
    }
    startSafeTransitionTo(
      state,
      emergencyCorridor,
      `Emergency vehicle priority on ${emergencyCorridor}`,
      nowMs,
      config,
      auditEntries,
      effects,
    );
    return;
  }

  // No emergency left; if we were in EMERGENCY mode, revert cleanly to AUTOMATIC
  if (state.mode === 'EMERGENCY') {
    state.mode = 'AUTOMATIC';
    auditEntries.push({
      junction_id: state.junction_id,
      event_type: 'EMERGENCY_CLEARED_RETURN_AUTO',
      direction: 'ALL',
      mode: 'AUTOMATIC',
      actor: 'emergency-arbiter',
      details: { message: 'All emergency vehicles cleared; returning to AUTOMATIC mode' },
      created_at: nowMs,
    });
  }

  // 2. Manual mode handling
  if (state.mode === 'MANUAL') {
    if (state.manual_expires_at !== null && nowMs >= state.manual_expires_at) {
      state.mode = 'AUTOMATIC';
      state.manual_target_corridor = null;
      state.manual_expires_at = null;
      state.manual_operator_id = null;
      auditEntries.push({
        junction_id: state.junction_id,
        event_type: 'MANUAL_OVERRIDE_EXPIRED',
        direction: 'ALL',
        mode: 'AUTOMATIC',
        actor: 'timer-scheduler',
        details: { message: 'Manual override TTL expired; reverted to AUTOMATIC' },
        created_at: nowMs,
      });
    } else if (state.manual_target_corridor) {
      startSafeTransitionTo(
        state,
        state.manual_target_corridor,
        `Manual override by ${state.manual_operator_id ?? 'operator'}`,
        nowMs,
        config,
        auditEntries,
        effects,
      );
      return;
    }
  }

  // 3. Automatic deterministic scheduling (if not currently mid-transition)
  if (state.mode === 'AUTOMATIC' && !state.transition) {
    const decision = selectDesiredAutomaticCorridor(state, nowMs, config);
    if (decision) {
      startSafeTransitionTo(
        state,
        decision.target,
        decision.reason,
        nowMs,
        config,
        auditEntries,
        effects,
      );
    }
  }
}

export function applyTelemetryEvent(
  prevState: JunctionState,
  event: TelemetryEventInput,
  nowMs: number,
  config: TimingConfig,
): DomainResult {
  const prevDesired = { ...prevState.desired_signals };
  const state = cloneState(prevState);
  const auditEntries: AuditLogEntry[] = [];
  const effects: DomainEffect[] = [];
  const corridor = directionToCorridor(event.direction);

  const lastSeq = state.vehicle_sequences[event.vehicle_id];
  if (lastSeq !== undefined && event.sequence_no <= lastSeq) {
    auditEntries.push({
      junction_id: state.junction_id,
      event_type: 'OUT_OF_ORDER_SEQUENCE_IGNORED',
      direction: event.direction,
      mode: state.mode,
      actor: 'telemetry-ingestion',
      details: {
        event_id: event.event_id,
        vehicle_id: event.vehicle_id,
        vehicle_type: event.vehicle_type,
        incoming_sequence_no: event.sequence_no,
        last_sequence_no: lastSeq,
        intended_event_type: event.event_type,
      },
      created_at: nowMs,
    });
    state.version += 1;
    state.updated_at = nowMs;
    assertSafetyInvariants(prevDesired, state);
    return { state, auditEntries, effects, outOfOrder: true };
  }

  state.vehicle_sequences[event.vehicle_id] = event.sequence_no;

  if (event.event_type === 'VEHICLE_ARRIVED') {
    const alreadyQueued = (['NORTH', 'SOUTH', 'EAST', 'WEST'] as Direction[]).some((dir) =>
      state.queues[dir].some((v) => v.vehicle_id === event.vehicle_id),
    );

    if (!alreadyQueued) {
      state.queues[event.direction].push({
        vehicle_id: event.vehicle_id,
        vehicle_type: event.vehicle_type,
        direction: event.direction,
        corridor,
        arrived_at: event.timestamp || nowMs,
        sequence_no: event.sequence_no,
      });
    }

    auditEntries.push({
      junction_id: state.junction_id,
      event_type: 'VEHICLE_ARRIVED',
      direction: event.direction,
      mode: state.mode,
      actor: `vehicle:${event.vehicle_id}`,
      details: {
        event_id: event.event_id,
        vehicle_id: event.vehicle_id,
        vehicle_type: event.vehicle_type,
        sequence_no: event.sequence_no,
        queue_length: state.queues[event.direction].length,
        duplicate_vehicle_in_queue: alreadyQueued,
      },
      created_at: nowMs,
    });
  } else {
    // VEHICLE_CLEARED: ensure queues NEVER drop below 0
    const dirQueue = state.queues[event.direction];
    let removed = false;
    const idx = dirQueue.findIndex((v) => v.vehicle_id === event.vehicle_id);
    if (idx !== -1) {
      dirQueue.splice(idx, 1);
      removed = true;
    } else {
      // Check other directions in case vehicle cleared from a corridor alias
      for (const dir of ['NORTH', 'SOUTH', 'EAST', 'WEST'] as Direction[]) {
        const altIdx = state.queues[dir].findIndex((v) => v.vehicle_id === event.vehicle_id);
        if (altIdx !== -1) {
          state.queues[dir].splice(altIdx, 1);
          removed = true;
          break;
        }
      }
    }

    auditEntries.push({
      junction_id: state.junction_id,
      event_type: removed ? 'VEHICLE_CLEARED' : 'VEHICLE_CLEARED_NOOP',
      direction: event.direction,
      mode: state.mode,
      actor: `vehicle:${event.vehicle_id}`,
      details: {
        event_id: event.event_id,
        vehicle_id: event.vehicle_id,
        vehicle_type: event.vehicle_type,
        sequence_no: event.sequence_no,
        removed_from_queue: removed,
        queue_length: state.queues[event.direction].length,
      },
      created_at: nowMs,
    });
  }

  evaluateArbitrationAndSchedule(state, nowMs, config, auditEntries, effects);

  state.version += 1;
  state.updated_at = nowMs;
  assertSafetyInvariants(prevDesired, state);

  return { state, auditEntries, effects };
}

export function applyOperatorCommand(
  prevState: JunctionState,
  command: OperatorCommandInput,
  nowMs: number,
  config: TimingConfig,
): DomainResult {
  const prevDesired = { ...prevState.desired_signals };
  const state = cloneState(prevState);
  const auditEntries: AuditLogEntry[] = [];
  const effects: DomainEffect[] = [];
  const operatorId = command.operator_id?.trim() || 'operator-console';

  if (command.command_type === 'RESET_DEGRADED') {
    if (state.mode !== 'DEGRADED') {
      return {
        state: prevState,
        auditEntries: [],
        effects: [],
        rejected: {
          statusCode: 409,
          code: 'NOT_IN_DEGRADED_MODE',
          message: `Junction ${state.junction_id} is currently in ${state.mode} mode, not DEGRADED.`,
        },
      };
    }

    if (state.controller_status === 'OFFLINE') {
      return {
        state: prevState,
        auditEntries: [],
        effects: [],
        rejected: {
          statusCode: 409,
          code: 'CONTROLLER_STILL_OFFLINE',
          message: 'Controller is still OFFLINE. Restore controller to ONLINE / ACK before resetting DEGRADED mode.',
        },
      };
    }

    // Require ALL_RED verification before returning to AUTOMATIC
    state.mode = 'AUTOMATIC';
    state.degraded_reason = null;
    state.desired_signals = { NS: 'RED', EW: 'RED' };
    state.transition = null;
    state.controller_status = 'ONLINE';
    if (!isAllRed(state.actual_signals)) {
      effects.push(issuePlcCommand(state, { NS: 'RED', EW: 'RED' }, 'RECOVERY_ALL_RED', nowMs, config));
    }

    auditEntries.push({
      junction_id: state.junction_id,
      event_type: 'DEGRADED_RESET_TO_AUTOMATIC',
      direction: 'ALL',
      mode: 'AUTOMATIC',
      actor: operatorId,
      details: { message: 'Operator reset DEGRADED fault state after controller recovery' },
      created_at: nowMs,
    });

    evaluateArbitrationAndSchedule(state, nowMs, config, auditEntries, effects);
    state.version += 1;
    state.updated_at = nowMs;
    assertSafetyInvariants(prevDesired, state);
    return { state, auditEntries, effects };
  }

  if (state.mode === 'DEGRADED') {
    auditEntries.push({
      junction_id: state.junction_id,
      event_type: 'COMMAND_REJECTED_DEGRADED',
      direction: command.corridor ?? command.direction ?? 'ALL',
      mode: state.mode,
      actor: operatorId,
      details: { command_type: command.command_type, reason: state.degraded_reason },
      created_at: nowMs,
    });
    return {
      state: prevState,
      auditEntries,
      effects: [],
      rejected: {
        statusCode: 409,
        code: 'JUNCTION_DEGRADED',
        message: `Junction ${state.junction_id} is in DEGRADED fail-safe mode (${state.degraded_reason ?? 'controller divergence'}). Recover controller and issue RESET_DEGRADED first.`,
      },
    };
  }

  if (state.mode === 'EMERGENCY') {
    auditEntries.push({
      junction_id: state.junction_id,
      event_type: 'COMMAND_REJECTED_EMERGENCY_ACTIVE',
      direction: command.corridor ?? command.direction ?? 'ALL',
      mode: state.mode,
      actor: operatorId,
      details: { command_type: command.command_type },
      created_at: nowMs,
    });
    return {
      state: prevState,
      auditEntries,
      effects: [],
      rejected: {
        statusCode: 409,
        code: 'EMERGENCY_ACTIVE',
        message: 'Operator commands are blocked while EMERGENCY preemption is active.',
      },
    };
  }

  if (command.command_type === 'RETURN_TO_AUTOMATIC') {
    state.mode = 'AUTOMATIC';
    state.manual_target_corridor = null;
    state.manual_expires_at = null;
    state.manual_operator_id = null;

    auditEntries.push({
      junction_id: state.junction_id,
      event_type: 'RETURN_TO_AUTOMATIC',
      direction: 'ALL',
      mode: 'AUTOMATIC',
      actor: operatorId,
      details: { message: 'Operator returned junction to AUTOMATIC scheduling' },
      created_at: nowMs,
    });

    evaluateArbitrationAndSchedule(state, nowMs, config, auditEntries, effects);
    state.version += 1;
    state.updated_at = nowMs;
    assertSafetyInvariants(prevDesired, state);
    return { state, auditEntries, effects };
  }

  // MANUAL_GREEN_REQUEST
  const targetCorridor: Corridor | null =
    command.corridor ?? (command.direction ? directionToCorridor(command.direction) : null);
  if (!targetCorridor) {
    return {
      state: prevState,
      auditEntries: [],
      effects: [],
      rejected: {
        statusCode: 400,
        code: 'MISSING_TARGET_CORRIDOR',
        message: 'MANUAL_GREEN_REQUEST requires corridor (NS|EW) or direction (NORTH|SOUTH|EAST|WEST).',
      },
    };
  }

  // Conflicting operator command policy: reject if a clearance transition is actively switching to a DIFFERENT target
  if (state.transition && state.transition.to !== targetCorridor) {
    auditEntries.push({
      junction_id: state.junction_id,
      event_type: 'COMMAND_REJECTED_TRANSITION_IN_PROGRESS',
      direction: targetCorridor,
      mode: state.mode,
      actor: operatorId,
      details: {
        requested_corridor: targetCorridor,
        active_transition: state.transition,
      },
      created_at: nowMs,
    });
    return {
      state: prevState,
      auditEntries,
      effects: [],
      rejected: {
        statusCode: 409,
        code: 'TRANSITION_IN_PROGRESS',
        message: `Clearance sequence (${state.transition.phase} -> ${state.transition.to}) is already in progress. Wait for clearance completion before requesting ${targetCorridor}.`,
      },
    };
  }

  const ttlMs =
    typeof command.ttl_ms === 'number' && command.ttl_ms > 0
      ? command.ttl_ms
      : config.manualOverrideTtlMs;

  state.mode = 'MANUAL';
  state.manual_target_corridor = targetCorridor;
  state.manual_operator_id = operatorId;
  state.manual_expires_at = ttlMs > 0 ? nowMs + ttlMs : null;

  auditEntries.push({
    junction_id: state.junction_id,
    event_type: 'MANUAL_GREEN_REQUEST',
    direction: targetCorridor,
    mode: 'MANUAL',
    actor: operatorId,
    details: {
      target_corridor: targetCorridor,
      expires_at: state.manual_expires_at,
    },
    created_at: nowMs,
  });

  startSafeTransitionTo(
    state,
    targetCorridor,
    `Manual override requested by ${operatorId}`,
    nowMs,
    config,
    auditEntries,
    effects,
  );

  state.last_scores = computeAllPhaseScores(state, nowMs, config);
  state.version += 1;
  state.updated_at = nowMs;
  assertSafetyInvariants(prevDesired, state);

  return { state, auditEntries, effects };
}

export function applyControllerAck(
  prevState: JunctionState,
  ack: ControllerAckInput,
  nowMs: number,
  config: TimingConfig,
): DomainResult {
  const prevDesired = { ...prevState.desired_signals };
  const state = cloneState(prevState);
  const auditEntries: AuditLogEntry[] = [];
  const effects: DomainEffect[] = [];

  if (ack.status === 'ONLINE') {
    state.controller_status = 'ONLINE';
    auditEntries.push({
      junction_id: state.junction_id,
      event_type: 'CONTROLLER_ONLINE',
      direction: 'ALL',
      mode: state.mode,
      actor: 'controller-adapter',
      details: { reason: ack.reason ?? 'Controller link restored' },
      created_at: nowMs,
    });
    state.version += 1;
    state.updated_at = nowMs;
    assertSafetyInvariants(prevDesired, state);
    return { state, auditEntries, effects };
  }

  if (ack.status === 'NACK' || ack.status === 'OFFLINE') {
    state.controller_status = ack.status === 'OFFLINE' ? 'OFFLINE' : 'FAULT';
    state.pending_command = null;
    const reason =
      ack.reason ||
      (ack.status === 'OFFLINE'
        ? 'Controller reported OFFLINE'
        : 'Controller rejected command with NACK');

    auditEntries.push({
      junction_id: state.junction_id,
      event_type: ack.status === 'OFFLINE' ? 'CONTROLLER_OFFLINE' : 'CONTROLLER_NACK',
      direction: 'ALL',
      mode: state.mode,
      actor: 'controller-adapter',
      details: { command_id: ack.command_id ?? null, reason },
      created_at: nowMs,
    });

    enterDegraded(
      state,
      reason,
      nowMs,
      auditEntries,
      effects,
      config,
      'controller-adapter',
      ack.status !== 'OFFLINE',
    );
    state.version += 1;
    state.updated_at = nowMs;
    assertSafetyInvariants(prevDesired, state);
    return { state, auditEntries, effects };
  }

  // ACK received
  state.controller_status = 'ONLINE';
  if (ack.actual_signals) {
    state.actual_signals = { ...ack.actual_signals };
  } else if (state.pending_command && (!ack.command_id || ack.command_id === state.pending_command.command_id)) {
    state.actual_signals = { ...state.pending_command.target_signals };
  } else {
    state.actual_signals = { ...state.desired_signals };
  }

  if (state.pending_command && (!ack.command_id || ack.command_id === state.pending_command.command_id)) {
    state.pending_command = null;
  }

  auditEntries.push({
    junction_id: state.junction_id,
    event_type: 'CONTROLLER_ACK',
    direction: 'ALL',
    mode: state.mode,
    actor: 'controller-adapter',
    details: {
      command_id: ack.command_id ?? null,
      actual_signals: state.actual_signals,
      desired_signals: state.desired_signals,
    },
    created_at: nowMs,
  });

  // Check if desired vs actual still diverge unexpectedly (e.g. PLC reported conflicting or wrong signals)
  if (!signalsEqual(state.desired_signals, state.actual_signals)) {
    enterDegraded(
      state,
      `Desired/Actual state divergence: desired=${JSON.stringify(state.desired_signals)}, actual=${JSON.stringify(state.actual_signals)}`,
      nowMs,
      auditEntries,
      effects,
      config,
      'safety-interlock',
      true,
    );
  }

  state.version += 1;
  state.updated_at = nowMs;
  assertSafetyInvariants(prevDesired, state);
  return { state, auditEntries, effects };
}

export function tickJunction(
  prevState: JunctionState,
  nowMs: number,
  config: TimingConfig,
): DomainResult {
  const prevDesired = { ...prevState.desired_signals };
  const state = cloneState(prevState);
  const auditEntries: AuditLogEntry[] = [];
  const effects: DomainEffect[] = [];

  // 1. Check pending controller command timeout
  if (state.pending_command && nowMs >= state.pending_command.deadline_at) {
    const expiredCmd = state.pending_command;
    state.controller_status = 'TIMEOUT';
    enterDegraded(
      state,
      `Controller ACK timeout after ${config.controllerAckTimeoutMs}ms for command ${expiredCmd.command_id}`,
      nowMs,
      auditEntries,
      effects,
      config,
      'watchdog-timer',
      true,
    );
    state.version += 1;
    state.updated_at = nowMs;
    assertSafetyInvariants(prevDesired, state);
    return { state, auditEntries, effects };
  }

  // 2. Advance active transition state machine (YELLOW -> ALL_RED -> GREEN)
  if (state.mode !== 'DEGRADED' && state.transition && nowMs >= state.transition.ends_at) {
    if (state.transition.phase === 'YELLOW') {
      const prevTrans = state.transition;
      state.desired_signals = { NS: 'RED', EW: 'RED' };
      state.transition = {
        phase: 'ALL_RED',
        from: prevTrans.from,
        to: prevTrans.to,
        started_at: nowMs,
        ends_at: nowMs + config.allRedDurationMs,
        reason: prevTrans.reason,
      };
      effects.push(
        issuePlcCommand(state, { NS: 'RED', EW: 'RED' }, `CLEARANCE_ALL_RED: ${prevTrans.reason}`, nowMs, config),
      );
      auditEntries.push({
        junction_id: state.junction_id,
        event_type: 'CLEARANCE_ALL_RED_STARTED',
        direction: 'ALL',
        mode: state.mode,
        actor: 'domain-engine',
        details: {
          from: prevTrans.from,
          to: prevTrans.to,
          duration_ms: config.allRedDurationMs,
        },
        created_at: nowMs,
      });
    } else if (state.transition.phase === 'ALL_RED') {
      // Safety check: confirm actual_signals have cleared to ALL_RED before granting GREEN
      if (!isAllRed(state.actual_signals)) {
        enterDegraded(
          state,
          'ALL_RED clearance timer completed, but controller actual_signals did not confirm ALL_RED.',
          nowMs,
          auditEntries,
          effects,
          config,
          'safety-interlock',
          true,
        );
        state.version += 1;
        state.updated_at = nowMs;
        assertSafetyInvariants(prevDesired, state);
        return { state, auditEntries, effects };
      }

      const prevTrans = state.transition;
      // Re-check if an emergency arrived for the other corridor during clearance
      const emergencyCorridor = findOldestEmergencyCorridor(state);
      const finalTarget = emergencyCorridor ?? prevTrans.to;

      const targetSignals = makeSignalPairForGreen(finalTarget);
      state.desired_signals = targetSignals;
      state.transition = null;
      state.active_corridor = finalTarget;
      state.green_since = nowMs;

      effects.push(issuePlcCommand(state, targetSignals, prevTrans.reason, nowMs, config));
      auditEntries.push({
        junction_id: state.junction_id,
        event_type: 'SIGNAL_GREEN_GRANTED',
        direction: finalTarget,
        mode: state.mode,
        actor: 'domain-engine',
        details: {
          from: prevTrans.from,
          to: finalTarget,
          desired_signals: targetSignals,
          reason: prevTrans.reason,
        },
        created_at: nowMs,
      });
    }
  }

  // 3. Re-evaluate manual expiration, emergency preemption, and automatic scheduling
  evaluateArbitrationAndSchedule(state, nowMs, config, auditEntries, effects);

  const changed =
    auditEntries.length > 0 ||
    effects.length > 0 ||
    state.mode !== prevState.mode ||
    !signalsEqual(state.desired_signals, prevState.desired_signals) ||
    state.transition?.phase !== prevState.transition?.phase;

  if (changed) {
    state.version += 1;
  }
  state.updated_at = nowMs;
  assertSafetyInvariants(prevDesired, state);

  return { state, auditEntries, effects };
}
