import { useState } from 'react';
import {
  Activity,
  Cpu,
  Hand,
  RotateCcw,
  ShieldAlert,
  Siren,
  Truck,
  Zap,
} from 'lucide-react';
import {
  Corridor,
  Direction,
  JunctionState,
  SimulationProfile,
  VehicleType,
} from '../types';

interface Props {
  junction: JunctionState;
  busy: boolean;
  autoCrossEnabled: boolean;
  onToggleAutoCross: (enabled: boolean) => void;
  onDispatchTelemetry: (params: {
    event_type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
    vehicle_id: string;
    vehicle_type: VehicleType;
    direction: Direction;
  }) => Promise<void>;
  onOperatorCommand: (params: {
    command_type: 'MANUAL_GREEN_REQUEST' | 'RETURN_TO_AUTOMATIC' | 'RESET_DEGRADED';
    corridor?: Corridor;
  }) => Promise<void>;
  onControllerAction: (params: {
    status?: 'ACK' | 'NACK' | 'OFFLINE' | 'ONLINE';
    profile?: SimulationProfile;
    delay_ms?: number;
  }) => Promise<void>;
  onRunStressTest: () => Promise<string>;
}

export function OperatorPanel({
  junction,
  busy,
  autoCrossEnabled,
  onToggleAutoCross,
  onDispatchTelemetry,
  onOperatorCommand,
  onControllerAction,
  onRunStressTest,
}: Props) {
  const [direction, setDirection] = useState<Direction>('EAST');
  const [vehicleType, setVehicleType] = useState<VehicleType>('TRUCK');
  const [vehicleCounter, setVehicleCounter] = useState(101);
  const [stressSummary, setStressSummary] = useState<string | null>(null);
  const [stressRunning, setStressRunning] = useState(false);

  const inTransition = Boolean(junction.transition);
  const isEmergency = junction.mode === 'EMERGENCY';
  const isDegraded = junction.mode === 'DEGRADED';

  const handleArrive = async (overrideType?: VehicleType, overrideDir?: Direction) => {
    const vType = overrideType ?? vehicleType;
    const dir = overrideDir ?? direction;
    const prefix = vType === 'EMERGENCY' ? 'AMB' : vType.slice(0, 3);
    const id = `${prefix}-${vehicleCounter}`;
    setVehicleCounter((c) => c + 1);
    await onDispatchTelemetry({
      event_type: 'VEHICLE_ARRIVED',
      vehicle_id: id,
      vehicle_type: vType,
      direction: dir,
    });
  };

  const handleClearOldest = async () => {
    const queued = junction.queues[direction];
    const targetId = queued[0]?.vehicle_id ?? `NOOP-${vehicleCounter}`;
    const targetType = queued[0]?.vehicle_type ?? vehicleType;
    await onDispatchTelemetry({
      event_type: 'VEHICLE_CLEARED',
      vehicle_id: targetId,
      vehicle_type: targetType,
      direction,
    });
  };

  const handleStressClick = async () => {
    setStressRunning(true);
    setStressSummary(null);
    try {
      const summary = await onRunStressTest();
      setStressSummary(summary);
    } finally {
      setStressRunning(false);
    }
  };

  return (
    <aside className="panel panel--controls" aria-labelledby="controls-heading">
      <div className="panel__header">
        <div>
          <h2 id="controls-heading" className="panel__title">
            Operator Control &amp; Simulation
          </h2>
          <p className="panel__subtitle">
            Submit telemetry events, operator intents, and PLC hardware fault simulations.
          </p>
        </div>
      </div>

      {/* 1. Telemetry Simulation */}
      <section className="control-group" aria-labelledby="telemetry-sim-title">
        <h3 id="telemetry-sim-title" className="control-group__title">
          <Truck size={15} aria-hidden="true" />
          Telemetry Event Generator
        </h3>

        <div className="control-row-2">
          <div className="form-field">
            <label htmlFor="sim-direction">Approach Direction</label>
            <select
              id="sim-direction"
              value={direction}
              onChange={(e) => setDirection(e.target.value as Direction)}
            >
              <option value="NORTH">NORTH (N+S Corridor)</option>
              <option value="SOUTH">SOUTH (N+S Corridor)</option>
              <option value="EAST">EAST (E+W Corridor)</option>
              <option value="WEST">WEST (E+W Corridor)</option>
            </select>
          </div>

          <div className="form-field">
            <label htmlFor="sim-vehicle-type">Vehicle Class</label>
            <select
              id="sim-vehicle-type"
              value={vehicleType}
              onChange={(e) => setVehicleType(e.target.value as VehicleType)}
            >
              <option value="TRUCK">TRUCK (Priority 15)</option>
              <option value="FORKLIFT">FORKLIFT (Priority 8)</option>
              <option value="AGV">AGV (Priority 6)</option>
              <option value="EMPLOYEE_VEHICLE">EMPLOYEE_VEHICLE (Priority 2)</option>
              <option value="EMERGENCY">EMERGENCY (Preempt 1000)</option>
            </select>
          </div>
        </div>

        <div className="button-grid">
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy}
            onClick={() => void handleArrive()}
          >
            + Vehicle Arrived
          </button>
          <button
            type="button"
            className="btn btn--secondary"
            disabled={busy}
            onClick={() => void handleClearOldest()}
          >
            - Clear Oldest ({direction})
          </button>
        </div>

        <div className="emergency-strip">
          <button
            type="button"
            className="btn btn--danger btn--full"
            disabled={busy}
            onClick={() => void handleArrive('EMERGENCY', direction)}
          >
            <Siren size={16} aria-hidden="true" />
            Dispatch EMERGENCY Vehicle ({direction})
          </button>
        </div>

        <div className="auto-cross-row">
          <input
            id="auto-cross-toggle"
            type="checkbox"
            checked={autoCrossEnabled}
            onChange={(e) => onToggleAutoCross(e.target.checked)}
          />
          <label htmlFor="auto-cross-toggle">
            Auto-drive &amp; clear vehicles when signal turns GREEN (visual simulation)
          </label>
        </div>
      </section>

      {/* 2. Manual Override & Fault Reset */}
      <section className="control-group" aria-labelledby="override-title">
        <h3 id="override-title" className="control-group__title">
          <Hand size={15} aria-hidden="true" />
          Manual Override Arbitration
        </h3>

        <div className="button-grid">
          <button
            type="button"
            className="btn btn--secondary"
            disabled={busy || inTransition || isEmergency || isDegraded}
            onClick={() =>
              void onOperatorCommand({
                command_type: 'MANUAL_GREEN_REQUEST',
                corridor: 'NS',
              })
            }
          >
            Manual Green: N+S
          </button>
          <button
            type="button"
            className="btn btn--secondary"
            disabled={busy || inTransition || isEmergency || isDegraded}
            onClick={() =>
              void onOperatorCommand({
                command_type: 'MANUAL_GREEN_REQUEST',
                corridor: 'EW',
              })
            }
          >
            Manual Green: E+W
          </button>
        </div>

        <div className="button-grid">
          <button
            type="button"
            className="btn btn--ghost"
            disabled={busy || junction.mode !== 'MANUAL'}
            onClick={() =>
              void onOperatorCommand({ command_type: 'RETURN_TO_AUTOMATIC' })
            }
          >
            <RotateCcw size={14} aria-hidden="true" />
            Return to Automatic
          </button>

          <button
            type="button"
            className="btn btn--warning"
            disabled={busy || !isDegraded}
            onClick={() =>
              void onOperatorCommand({ command_type: 'RESET_DEGRADED' })
            }
          >
            <ShieldAlert size={14} aria-hidden="true" />
            Reset Degraded Fault
          </button>
        </div>
      </section>

      {/* 3. PLC Controller Simulation */}
      <section className="control-group" aria-labelledby="plc-sim-title">
        <h3 id="plc-sim-title" className="control-group__title">
          <Cpu size={15} aria-hidden="true" />
          PLC Controller Simulator
        </h3>

        <div className="form-field">
          <label htmlFor="plc-profile">Controller Response Profile</label>
          <select
            id="plc-profile"
            value={junction.simulation.profile}
            disabled={busy}
            onChange={(e) =>
              void onControllerAction({
                profile: e.target.value as SimulationProfile,
                delay_ms: e.target.value === 'DELAYED_ACK' ? 1500 : 40,
              })
            }
          >
            <option value="AUTO_ACK">AUTO_ACK (Healthy ~35ms)</option>
            <option value="MANUAL_ACK">MANUAL_ACK (Wait for operator ACK)</option>
            <option value="DELAYED_ACK">DELAYED_ACK (1.5s latency)</option>
            <option value="AUTO_NACK">AUTO_NACK (Reject next command)</option>
            <option value="OFFLINE">OFFLINE (PLC Unreachable)</option>
          </select>
        </div>

        <div className="button-grid button-grid--4">
          <button
            type="button"
            className="btn btn--xs btn--success"
            disabled={busy}
            onClick={() => void onControllerAction({ status: 'ACK', profile: 'AUTO_ACK' })}
          >
            Send ACK
          </button>
          <button
            type="button"
            className="btn btn--xs btn--warning"
            disabled={busy}
            onClick={() => void onControllerAction({ status: 'NACK' })}
          >
            Sim NACK
          </button>
          <button
            type="button"
            className="btn btn--xs btn--danger"
            disabled={busy}
            onClick={() => void onControllerAction({ status: 'OFFLINE', profile: 'OFFLINE' })}
          >
            Sim OFFLINE
          </button>
          <button
            type="button"
            className="btn btn--xs btn--secondary"
            disabled={busy}
            onClick={() =>
              void onControllerAction({ status: 'ACK', delay_ms: 1500 })
            }
          >
            Delayed ACK
          </button>
        </div>
      </section>

      {/* 4. 1-Click Concurrent Stress Test */}
      <section className="control-group control-group--stress" aria-labelledby="stress-title">
        <h3 id="stress-title" className="control-group__title">
          <Zap size={15} aria-hidden="true" />
          Concurrency &amp; Race-Condition Verification
        </h3>
        <p className="field-hint">
          Fires 5 simultaneous requests in <code>Promise.allSettled</code> (Truck + Forklift +
          Manual Override + Emergency + Duplicate Replay) to verify actor serialization &amp; safety invariants.
        </p>

        <button
          type="button"
          className="btn btn--accent btn--full"
          disabled={busy || stressRunning}
          onClick={() => void handleStressClick()}
        >
          <Activity size={16} aria-hidden="true" />
          {stressRunning ? 'Running 5 Concurrent Requests…' : 'Run 1-Click Concurrent Stress Test'}
        </button>

        {stressSummary && (
          <div className="stress-result" role="status" aria-live="polite">
            {stressSummary}
          </div>
        )}
      </section>
    </aside>
  );
}
