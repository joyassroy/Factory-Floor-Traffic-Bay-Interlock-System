import {
  ControllerAckInput,
  Corridor,
  Direction,
  JunctionMode,
  OperatorCommandInput,
  OperatorCommandType,
  SignalColor,
  SignalPair,
  TelemetryEventInput,
  TelemetryEventType,
  VehicleType,
} from '../domain/types.js';
import { SimulationProfile } from '../controller/controllerAdapter.js';

const VALID_EVENT_TYPES = new Set<TelemetryEventType>(['VEHICLE_ARRIVED', 'VEHICLE_CLEARED']);
const VALID_VEHICLE_TYPES = new Set<VehicleType>([
  'EMERGENCY',
  'TRUCK',
  'FORKLIFT',
  'AGV',
  'EMPLOYEE_VEHICLE',
]);
const VALID_DIRECTIONS = new Set<Direction>(['NORTH', 'SOUTH', 'EAST', 'WEST']);
const VALID_CORRIDORS = new Set<Corridor>(['NS', 'EW']);
const VALID_SIGNALS = new Set<SignalColor>(['RED', 'YELLOW', 'GREEN']);
const VALID_OPERATOR_COMMANDS = new Set<OperatorCommandType>([
  'MANUAL_GREEN_REQUEST',
  'RETURN_TO_AUTOMATIC',
  'RESET_DEGRADED',
]);
const VALID_MODES = new Set<JunctionMode>(['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED']);
const VALID_SIM_PROFILES = new Set<SimulationProfile>([
  'AUTO_ACK',
  'MANUAL_ACK',
  'AUTO_NACK',
  'OFFLINE',
  'DELAYED_ACK',
]);

export type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; errors: string[] };

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function nonEmptyString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function validateTelemetryPayload(body: unknown): ValidationResult<TelemetryEventInput> {
  if (!isRecord(body)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }

  const errors: string[] = [];

  const eventId = nonEmptyString(body.event_id);
  if (!eventId) {
    errors.push('event_id is required and must be a non-empty string.');
  }

  let junctionId = 'junction-a';
  if (body.junction_id !== undefined) {
    const parsedJId = nonEmptyString(body.junction_id);
    if (!parsedJId) {
      errors.push('junction_id must be a non-empty string when provided.');
    } else {
      junctionId = parsedJId;
    }
  }

  const eventType = body.event_type as TelemetryEventType;
  if (!VALID_EVENT_TYPES.has(eventType)) {
    errors.push('event_type must be VEHICLE_ARRIVED or VEHICLE_CLEARED.');
  }

  const vehicleId = nonEmptyString(body.vehicle_id);
  if (!vehicleId) {
    errors.push('vehicle_id is required and must be a non-empty string.');
  }

  const vehicleType = body.vehicle_type as VehicleType;
  if (!VALID_VEHICLE_TYPES.has(vehicleType)) {
    errors.push(
      'vehicle_type must be one of EMERGENCY, TRUCK, FORKLIFT, AGV, EMPLOYEE_VEHICLE.',
    );
  }

  let direction: Direction | null = null;
  if (typeof body.direction === 'string' && VALID_DIRECTIONS.has(body.direction as Direction)) {
    direction = body.direction as Direction;
  } else if (typeof body.corridor === 'string' && VALID_CORRIDORS.has(body.corridor as Corridor)) {
    direction = body.corridor === 'NS' ? 'NORTH' : 'EAST';
  } else {
    errors.push('direction is required and must be one of NORTH, SOUTH, EAST, WEST.');
  }

  const seq = body.sequence_no;
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
    errors.push('sequence_no is required and must be a non-negative integer.');
  }

  let timestampMs = NaN;
  if (typeof body.timestamp === 'number' && Number.isFinite(body.timestamp) && body.timestamp > 0) {
    timestampMs = body.timestamp;
  } else if (typeof body.timestamp === 'string') {
    const parsed = Date.parse(body.timestamp);
    if (Number.isFinite(parsed) && parsed > 0) {
      timestampMs = parsed;
    }
  }
  if (!Number.isFinite(timestampMs)) {
    errors.push('timestamp is required and must be a valid ISO-8601 string or epoch milliseconds.');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    data: {
      event_id: eventId!,
      junction_id: junctionId,
      event_type: eventType,
      vehicle_id: vehicleId!,
      vehicle_type: vehicleType,
      direction: direction!,
      sequence_no: seq as number,
      timestamp: timestampMs,
    },
  };
}

export function validateOperatorCommandPayload(body: unknown): ValidationResult<OperatorCommandInput> {
  if (!isRecord(body)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }

  const errors: string[] = [];

  // Guard against direct raw signal writes (Hard Safety Invariant 3)
  if ('desired_signals' in body || 'actual_signals' in body || 'signals' in body || 'signal_state' in body) {
    return {
      ok: false,
      errors: [
        'Direct raw signal state writes are forbidden. Submit intent commands (MANUAL_GREEN_REQUEST, RETURN_TO_AUTOMATIC, RESET_DEGRADED) instead.',
      ],
    };
  }

  const commandType = body.command_type as OperatorCommandType;
  if (!VALID_OPERATOR_COMMANDS.has(commandType)) {
    errors.push(
      'command_type must be one of MANUAL_GREEN_REQUEST, RETURN_TO_AUTOMATIC, RESET_DEGRADED.',
    );
  }

  let corridor: Corridor | undefined;
  let direction: Direction | undefined;

  if (body.corridor !== undefined) {
    if (!VALID_CORRIDORS.has(body.corridor as Corridor)) {
      errors.push('corridor must be NS or EW.');
    } else {
      corridor = body.corridor as Corridor;
    }
  }

  if (body.direction !== undefined) {
    if (!VALID_DIRECTIONS.has(body.direction as Direction)) {
      errors.push('direction must be NORTH, SOUTH, EAST, or WEST.');
    } else {
      direction = body.direction as Direction;
    }
  }

  if (commandType === 'MANUAL_GREEN_REQUEST' && !corridor && !direction) {
    errors.push('MANUAL_GREEN_REQUEST requires corridor (NS|EW) or direction (NORTH|SOUTH|EAST|WEST).');
  }

  let operatorId: string | undefined;
  if (body.operator_id !== undefined) {
    const parsedOp = nonEmptyString(body.operator_id);
    if (!parsedOp) {
      errors.push('operator_id must be a non-empty string when provided.');
    } else {
      operatorId = parsedOp;
    }
  }

  let ttlMs: number | undefined;
  if (body.ttl_ms !== undefined) {
    if (typeof body.ttl_ms !== 'number' || !Number.isFinite(body.ttl_ms) || body.ttl_ms < 0) {
      errors.push('ttl_ms must be a non-negative number when provided.');
    } else {
      ttlMs = body.ttl_ms;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    data: {
      command_type: commandType,
      corridor,
      direction,
      operator_id: operatorId,
      ttl_ms: ttlMs,
    },
  };
}

export interface ValidatedControllerAck {
  ack?: ControllerAckInput;
  junction_id: string;
  profile?: SimulationProfile;
  delay_ms?: number;
}

export function validateControllerAckPayload(body: unknown): ValidationResult<ValidatedControllerAck> {
  if (!isRecord(body)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }

  const errors: string[] = [];
  let junctionId = 'junction-a';
  if (body.junction_id !== undefined) {
    const parsed = nonEmptyString(body.junction_id);
    if (!parsed) {
      errors.push('junction_id must be a non-empty string.');
    } else {
      junctionId = parsed;
    }
  }

  let profile: SimulationProfile | undefined;
  if (body.profile !== undefined) {
    if (!VALID_SIM_PROFILES.has(body.profile as SimulationProfile)) {
      errors.push(
        'profile must be one of AUTO_ACK, MANUAL_ACK, AUTO_NACK, OFFLINE, DELAYED_ACK.',
      );
    } else {
      profile = body.profile as SimulationProfile;
    }
  }

  let delayMs: number | undefined;
  if (body.delay_ms !== undefined) {
    if (typeof body.delay_ms !== 'number' || !Number.isFinite(body.delay_ms) || body.delay_ms < 0 || body.delay_ms > 60000) {
      errors.push('delay_ms must be between 0 and 60000 ms.');
    } else {
      delayMs = body.delay_ms;
    }
  }

  let ack: ControllerAckInput | undefined;
  if (body.status !== undefined) {
    const status = body.status;
    if (status !== 'ACK' && status !== 'NACK' && status !== 'OFFLINE' && status !== 'ONLINE') {
      errors.push('status must be one of ACK, NACK, OFFLINE, ONLINE.');
    } else {
      let actualSignals: SignalPair | undefined;
      if (body.actual_signals !== undefined) {
        if (
          !isRecord(body.actual_signals) ||
          !VALID_SIGNALS.has(body.actual_signals.NS as SignalColor) ||
          !VALID_SIGNALS.has(body.actual_signals.EW as SignalColor)
        ) {
          errors.push('actual_signals must be { NS: RED|YELLOW|GREEN, EW: RED|YELLOW|GREEN }.');
        } else {
          actualSignals = {
            NS: body.actual_signals.NS as SignalColor,
            EW: body.actual_signals.EW as SignalColor,
          };
        }
      }

      ack = {
        junction_id: junctionId,
        command_id: typeof body.command_id === 'string' ? body.command_id.trim() : undefined,
        status,
        actual_signals: actualSignals,
        reason: typeof body.reason === 'string' ? body.reason.trim() : undefined,
      };
    }
  }

  if (!ack && !profile) {
    errors.push('Provide either status (ACK|NACK|OFFLINE|ONLINE) or simulation profile.');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    data: {
      ack,
      junction_id: junctionId,
      profile,
      delay_ms: delayMs,
    },
  };
}

export function validateCreateJunctionPayload(
  body: unknown,
): ValidationResult<{ junction_id: string; name: string; description: string }> {
  if (!isRecord(body)) {
    return { ok: false, errors: ['Request body must be a JSON object.'] };
  }

  const errors: string[] = [];
  const name = nonEmptyString(body.name);
  if (!name) {
    errors.push('name is required and must be a non-empty string.');
  }

  let junctionId = nonEmptyString(body.junction_id);
  if (!junctionId && name) {
    junctionId = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
  }

  if (!junctionId || !/^[a-z0-9][a-z0-9-]{1,39}$/.test(junctionId)) {
    errors.push('junction_id must be 2-40 lowercase alphanumeric characters or hyphens.');
  }

  const description = typeof body.description === 'string' ? body.description.trim() : '';

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    data: {
      junction_id: junctionId!,
      name: name!,
      description,
    },
  };
}

export function isValidModeFilter(mode: string | undefined): mode is JunctionMode {
  return Boolean(mode && VALID_MODES.has(mode as JunctionMode));
}
