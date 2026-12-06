export type Corridor = 'NS' | 'EW';
export type Direction = 'NORTH' | 'SOUTH' | 'EAST' | 'WEST';
export type SignalColor = 'RED' | 'YELLOW' | 'GREEN';
export type VehicleType = 'EMERGENCY' | 'TRUCK' | 'FORKLIFT' | 'AGV' | 'EMPLOYEE_VEHICLE';
export type JunctionMode = 'AUTOMATIC' | 'MANUAL' | 'EMERGENCY' | 'DEGRADED';
export type ControllerStatus = 'ONLINE' | 'OFFLINE' | 'FAULT' | 'TIMEOUT' | 'DELAYED';
export type SimulationProfile = 'AUTO_ACK' | 'MANUAL_ACK' | 'AUTO_NACK' | 'OFFLINE' | 'DELAYED_ACK';

export interface SignalPair {
  NS: SignalColor;
  EW: SignalColor;
}

export interface QueuedVehicle {
  vehicle_id: string;
  vehicle_type: VehicleType;
  direction: Direction;
  corridor: Corridor;
  arrived_at: number;
  sequence_no: number;
}

export interface TransitionState {
  phase: 'YELLOW' | 'ALL_RED';
  from: Corridor | null;
  to: Corridor;
  started_at: number;
  ends_at: number;
  reason: string;
}

export interface PendingControllerCommand {
  command_id: string;
  target_signals: SignalPair;
  issued_at: number;
  deadline_at: number;
  reason: string;
}

export interface PhaseScoreBreakdown {
  corridor: Corridor;
  queue_size: number;
  priority_score: number;
  max_wait_ms: number;
  wait_score: number;
  starvation_boost: number;
  total_score: number;
  has_emergency: boolean;
}

export interface JunctionState {
  junction_id: string;
  name: string;
  description: string;
  mode: JunctionMode;
  controller_status: ControllerStatus;
  desired_signals: SignalPair;
  actual_signals: SignalPair;
  transition: TransitionState | null;
  pending_command: PendingControllerCommand | null;
  active_corridor: Corridor | null;
  green_since: number | null;
  manual_target_corridor: Corridor | null;
  manual_expires_at: number | null;
  manual_operator_id: string | null;
  degraded_reason: string | null;
  queues: Record<Direction, QueuedVehicle[]>;
  last_scores: Record<Corridor, PhaseScoreBreakdown>;
  version: number;
  updated_at: number;
  simulation: {
    profile: SimulationProfile;
    delayMs: number;
  };
}

export interface AuditLogEntry {
  id: number;
  junction_id: string;
  event_type: string;
  direction: Direction | Corridor | 'ALL' | null;
  mode: JunctionMode;
  actor: string;
  details: Record<string, unknown>;
  created_at: number;
}
