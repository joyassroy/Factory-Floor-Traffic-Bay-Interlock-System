import {
  Corridor,
  Direction,
  JunctionState,
  PhaseScoreBreakdown,
  QueuedVehicle,
  TimingConfig,
  VehicleType,
} from './types.js';

export const VEHICLE_PRIORITY_WEIGHT: Record<VehicleType, number> = {
  EMERGENCY: 1000,
  TRUCK: 15,
  FORKLIFT: 8,
  AGV: 6,
  EMPLOYEE_VEHICLE: 2,
};

export function getCorridorVehicles(state: JunctionState, corridor: Corridor): QueuedVehicle[] {
  if (corridor === 'NS') {
    return [...state.queues.NORTH, ...state.queues.SOUTH];
  }
  return [...state.queues.EAST, ...state.queues.WEST];
}

export function getCorridorDirections(corridor: Corridor): [Direction, Direction] {
  return corridor === 'NS' ? ['NORTH', 'SOUTH'] : ['EAST', 'WEST'];
}

/**
 * Deterministic Phase Scoring Formula:
 * Score(corridor) =
 *   (QueueSize * 10)
 *   + Sum(VehiclePriorityWeight)
 *   + (MaxWaitSeconds * 1.5)
 *   + StarvationBoost
 *
 * Where StarvationBoost = (maxWaitMs >= starvationThresholdMs && queueSize > 0)
 *   ? 500 + ((maxWaitMs - starvationThresholdMs) / 1000) * 10
 *   : 0
 */
export function scoreCorridor(
  state: JunctionState,
  corridor: Corridor,
  nowMs: number,
  config: TimingConfig,
): PhaseScoreBreakdown {
  const vehicles = getCorridorVehicles(state, corridor);
  const queueSize = vehicles.length;

  let priorityScore = 0;
  let earliestArrival = nowMs;
  let hasEmergency = false;

  for (const v of vehicles) {
    priorityScore += VEHICLE_PRIORITY_WEIGHT[v.vehicle_type] ?? 1;
    if (v.arrived_at < earliestArrival) {
      earliestArrival = v.arrived_at;
    }
    if (v.vehicle_type === 'EMERGENCY') {
      hasEmergency = true;
    }
  }

  const maxWaitMs = queueSize > 0 ? Math.max(0, nowMs - earliestArrival) : 0;
  const maxWaitSeconds = maxWaitMs / 1000;
  const waitScore = Number((maxWaitSeconds * 1.5).toFixed(2));

  let starvationBoost = 0;
  if (queueSize > 0 && maxWaitMs >= config.starvationThresholdMs) {
    const overdueSeconds = (maxWaitMs - config.starvationThresholdMs) / 1000;
    starvationBoost = Number((500 + overdueSeconds * 10).toFixed(2));
  }

  const totalScore = Number(
    (queueSize * 10 + priorityScore + waitScore + starvationBoost).toFixed(2),
  );

  return {
    corridor,
    queue_size: queueSize,
    priority_score: priorityScore,
    max_wait_ms: maxWaitMs,
    wait_score: waitScore,
    starvation_boost: starvationBoost,
    total_score: totalScore,
    has_emergency: hasEmergency,
  };
}

export function computeAllPhaseScores(
  state: JunctionState,
  nowMs: number,
  config: TimingConfig,
): Record<Corridor, PhaseScoreBreakdown> {
  return {
    NS: scoreCorridor(state, 'NS', nowMs, config),
    EW: scoreCorridor(state, 'EW', nowMs, config),
  };
}

/**
 * Selects which corridor should hold GREEN in AUTOMATIC mode, or null if no change needed.
 */
export function selectDesiredAutomaticCorridor(
  state: JunctionState,
  nowMs: number,
  config: TimingConfig,
): { target: Corridor; scores: Record<Corridor, PhaseScoreBreakdown>; reason: string } | null {
  const scores = computeAllPhaseScores(state, nowMs, config);
  const nsScore = scores.NS;
  const ewScore = scores.EW;

  // No vehicles queued anywhere -> keep current active corridor (or NS if idle at ALL_RED? keep ALL_RED until traffic arrives or default NS)
  if (nsScore.queue_size === 0 && ewScore.queue_size === 0) {
    return null;
  }

  // Pick higher-scoring corridor; tie-breaker favors current active corridor to avoid unnecessary clearance
  let winner: Corridor;
  if (nsScore.total_score > ewScore.total_score) {
    winner = 'NS';
  } else if (ewScore.total_score > nsScore.total_score) {
    winner = 'EW';
  } else {
    winner = state.active_corridor ?? 'NS';
  }

  if (state.active_corridor === winner && state.desired_signals[winner] === 'GREEN') {
    return null;
  }

  // Respect minimum green duration unless the current corridor is empty AND the winning corridor has waiting traffic,
  // or starvation protection is active on the winning corridor.
  if (state.active_corridor && state.green_since !== null) {
    const activeElapsed = nowMs - state.green_since;
    const activeQueueSize = scores[state.active_corridor].queue_size;
    const winnerStarving = scores[winner].starvation_boost > 0;
    if (activeElapsed < config.minGreenDurationMs && activeQueueSize > 0 && !winnerStarving) {
      return null;
    }
  }

  return {
    target: winner,
    scores,
    reason: `Automatic scheduler selected ${winner} (NS=${nsScore.total_score}, EW=${ewScore.total_score})`,
  };
}
