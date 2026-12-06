import { Direction, JunctionState, SignalPair } from './types.js';

export class SafetyInvariantError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SafetyInvariantError';
    this.code = code;
  }
}

/**
 * Enforces Hard Safety Invariants 1, 2, and queue non-negativity.
 * Called before returning any mutated state from the domain engine.
 */
export function assertSafetyInvariants(
  previousDesired: SignalPair | null,
  nextState: JunctionState,
): void {
  const { NS, EW } = nextState.desired_signals;
  const { NS: actualNS, EW: actualEW } = nextState.actual_signals;

  // Invariant 1: NORTH+SOUTH and EAST+WEST must never be GREEN simultaneously.
  // Also prohibit both corridors from holding YELLOW/GREEN simultaneously.
  if (NS !== 'RED' && EW !== 'RED') {
    throw new SafetyInvariantError(
      'CONFLICTING_SIGNALS',
      `Safety violation on ${nextState.junction_id}: desired_signals NS=${NS} and EW=${EW} cannot both be non-RED.`,
    );
  }

  if (actualNS !== 'RED' && actualEW !== 'RED') {
    throw new SafetyInvariantError(
      'CONFLICTING_ACTUAL_SIGNALS',
      `Safety violation on ${nextState.junction_id}: actual_signals NS=${actualNS} and EW=${actualEW} cannot both be non-RED.`,
    );
  }

  // Invariant 2: Mandatory clearance sequence. Direct GREEN -> GREEN transitions are forbidden.
  if (previousDesired) {
    const switchedDirectNsToEw =
      (previousDesired.NS === 'GREEN' || previousDesired.NS === 'YELLOW') &&
      nextState.desired_signals.EW === 'GREEN';
    const switchedDirectEwToNs =
      (previousDesired.EW === 'GREEN' || previousDesired.EW === 'YELLOW') &&
      nextState.desired_signals.NS === 'GREEN';

    if (switchedDirectNsToEw || switchedDirectEwToNs) {
      throw new SafetyInvariantError(
        'DIRECT_GREEN_TRANSITION_FORBIDDEN',
        `Safety violation on ${nextState.junction_id}: direct transition from ${JSON.stringify(previousDesired)} to ${JSON.stringify(nextState.desired_signals)} without ALL_RED clearance is forbidden.`,
      );
    }

    // Also forbid jumping directly from GREEN to ALL_RED without passing through YELLOW
    const skippedYellowNs =
      previousDesired.NS === 'GREEN' &&
      nextState.desired_signals.NS === 'RED' &&
      nextState.mode !== 'DEGRADED';
    const skippedYellowEw =
      previousDesired.EW === 'GREEN' &&
      nextState.desired_signals.EW === 'RED' &&
      nextState.mode !== 'DEGRADED';

    if (skippedYellowNs || skippedYellowEw) {
      throw new SafetyInvariantError(
        'SKIPPED_YELLOW_CLEARANCE',
        `Safety violation on ${nextState.junction_id}: non-degraded clearance must pass through YELLOW before RED.`,
      );
    }
  }

  // Queue counts must never be negative (array lengths are >= 0, also check no invalid entries)
  const directions: Direction[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];
  for (const dir of directions) {
    if (!Array.isArray(nextState.queues[dir]) || nextState.queues[dir].length < 0) {
      throw new SafetyInvariantError(
        'INVALID_QUEUE_STATE',
        `Queue state corrupted for ${nextState.junction_id}:${dir}.`,
      );
    }
  }
}

export function signalsEqual(a: SignalPair, b: SignalPair): boolean {
  return a.NS === b.NS && a.EW === b.EW;
}

export function isAllRed(signals: SignalPair): boolean {
  return signals.NS === 'RED' && signals.EW === 'RED';
}
