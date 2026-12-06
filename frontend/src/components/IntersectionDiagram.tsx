import { AlertTriangle, Cpu, ShieldAlert, ShieldCheck, Siren, Timer } from 'lucide-react';
import { Direction, JunctionState, QueuedVehicle, SignalColor } from '../types';

interface Props {
  junction: JunctionState;
  nowMs: number;
  onQuickClearVehicle: (vehicle: QueuedVehicle) => void;
  busy: boolean;
}

function SignalBeacon({
  label,
  color,
  size = 'md',
}: {
  label: string;
  color: SignalColor;
  size?: 'sm' | 'md';
}) {
  return (
    <div className={`signal-beacon signal-beacon--${color.toLowerCase()} signal-beacon--${size}`}>
      <span className="signal-beacon__dot" aria-hidden="true" />
      <span className="signal-beacon__label">
        {label}: <strong>{color}</strong>
      </span>
    </div>
  );
}

function LaneQueueCard({
  direction,
  vehicles,
  desired,
  actual,
  onClearVehicle,
  busy,
}: {
  direction: Direction;
  vehicles: QueuedVehicle[];
  desired: SignalColor;
  actual: SignalColor;
  onClearVehicle: (v: QueuedVehicle) => void;
  busy: boolean;
}) {
  const hasEmergency = vehicles.some((v) => v.vehicle_type === 'EMERGENCY');
  const diverged = desired !== actual;

  return (
    <article
      className={`lane-card lane-card--${direction.toLowerCase()} ${
        hasEmergency ? 'lane-card--emergency' : ''
      } ${diverged ? 'lane-card--diverged' : ''}`}
      aria-label={`${direction} approach`}
    >
      <header className="lane-card__header">
        <div className="lane-card__title-row">
          <span className="lane-card__dir">{direction}</span>
          <span className="lane-card__count" title="Vehicles currently waiting">
            {vehicles.length} queued
          </span>
        </div>
        <div className="lane-card__signals">
          <SignalBeacon label="Desired" color={desired} size="sm" />
          <SignalBeacon label="Actual" color={actual} size="sm" />
        </div>
      </header>

      <div className="lane-card__vehicles">
        {vehicles.length === 0 ? (
          <p className="lane-card__empty">Corridor clear — 0 vehicles</p>
        ) : (
          <ul className="vehicle-chip-list">
            {vehicles.map((v) => (
              <li key={v.vehicle_id} className={`vehicle-chip vehicle-chip--${v.vehicle_type.toLowerCase()}`}>
                <span className="vehicle-chip__meta">
                  <strong>{v.vehicle_id}</strong>
                  <small>{v.vehicle_type}</small>
                </span>
                <button
                  type="button"
                  className="btn btn--xs btn--ghost"
                  onClick={() => onClearVehicle(v)}
                  disabled={busy}
                  title={`Dispatch VEHICLE_CLEARED for ${v.vehicle_id}`}
                >
                  Clear
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </article>
  );
}

export function IntersectionDiagram({ junction, nowMs, onQuickClearVehicle, busy }: Props) {
  const diverged =
    junction.desired_signals.NS !== junction.actual_signals.NS ||
    junction.desired_signals.EW !== junction.actual_signals.EW;

  const transitionRemainingMs = junction.transition
    ? Math.max(0, junction.transition.ends_at - nowMs)
    : 0;
  const transitionTotalMs = junction.transition
    ? Math.max(1, junction.transition.ends_at - junction.transition.started_at)
    : 1;
  const transitionProgressPct = junction.transition
    ? Math.min(100, Math.max(0, ((transitionTotalMs - transitionRemainingMs) / transitionTotalMs) * 100))
    : 0;

  const manualRemainingSec =
    junction.mode === 'MANUAL' && junction.manual_expires_at
      ? Math.max(0, Math.ceil((junction.manual_expires_at - nowMs) / 1000))
      : null;

  return (
    <section className="panel panel--intersection" aria-labelledby="intersection-heading">
      <div className="panel__header">
        <div>
          <h2 id="intersection-heading" className="panel__title">
            {junction.name}
          </h2>
          <p className="panel__subtitle">
            <code>{junction.junction_id}</code> · {junction.description || 'Factory Bay Corridor Interlock'}
          </p>
        </div>

        <div className="status-cluster">
          <span className={`mode-badge mode-badge--${junction.mode.toLowerCase()}`}>
            {junction.mode === 'EMERGENCY' && <Siren size={14} aria-hidden="true" />}
            {junction.mode === 'DEGRADED' && <ShieldAlert size={14} aria-hidden="true" />}
            {junction.mode === 'AUTOMATIC' && <ShieldCheck size={14} aria-hidden="true" />}
            Mode: {junction.mode}
            {manualRemainingSec !== null ? ` (${manualRemainingSec}s)` : ''}
          </span>

          <span
            className={`plc-badge plc-badge--${
              junction.controller_status === 'ONLINE' ? 'online' : 'fault'
            }`}
          >
            <Cpu size={14} aria-hidden="true" />
            PLC: {junction.controller_status} ({junction.simulation.profile})
          </span>
        </div>
      </div>

      {diverged && (
        <div className="inline-alert inline-alert--warning" role="status">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>
            <strong>Desired vs. Actual Divergence:</strong> Desired{' '}
            <code>
              NS={junction.desired_signals.NS}, EW={junction.desired_signals.EW}
            </code>{' '}
            ≠ Actual{' '}
            <code>
              NS={junction.actual_signals.NS}, EW={junction.actual_signals.EW}
            </code>
            {junction.pending_command ? ' (Awaiting PLC ACK)' : ''}
          </span>
        </div>
      )}

      {junction.mode === 'DEGRADED' && (
        <div className="inline-alert inline-alert--danger" role="alert">
          <ShieldAlert size={16} aria-hidden="true" />
          <span>
            <strong>FAIL-SAFE DEGRADED MODE ACTIVE:</strong>{' '}
            {junction.degraded_reason || 'Controller fault or state divergence detected.'} All signals locked to{' '}
            <code>ALL_RED</code>.
          </span>
        </div>
      )}

      {junction.transition && (
        <div className="transition-bar" role="status" aria-live="polite">
          <div className="transition-bar__top">
            <span className="transition-bar__label">
              <Timer size={14} aria-hidden="true" />
              Mandatory Clearance Sequence: <strong>{junction.transition.phase}</strong> ({junction.transition.from ?? 'ALL_RED'} →{' '}
              {junction.transition.to})
            </span>
            <span className="transition-bar__countdown">{(transitionRemainingMs / 1000).toFixed(1)}s</span>
          </div>
          <div className="transition-bar__track" aria-hidden="true">
            <div className="transition-bar__fill" style={{ width: `${transitionProgressPct}%` }} />
          </div>
        </div>
      )}

      {/* Visual 4-way Junction Grid */}
      <div className="intersection-grid">
        <div className="intersection-grid__north">
          <LaneQueueCard
            direction="NORTH"
            vehicles={junction.queues.NORTH}
            desired={junction.desired_signals.NS}
            actual={junction.actual_signals.NS}
            onClearVehicle={onQuickClearVehicle}
            busy={busy}
          />
        </div>

        <div className="intersection-grid__west">
          <LaneQueueCard
            direction="WEST"
            vehicles={junction.queues.WEST}
            desired={junction.desired_signals.EW}
            actual={junction.actual_signals.EW}
            onClearVehicle={onQuickClearVehicle}
            busy={busy}
          />
        </div>

        <div className="intersection-core" aria-label="Intersection Signal Core">
          <div className="intersection-core__box">
            <span className="intersection-core__eyebrow">INTERLOCK CORE</span>
            <div className="core-signals-grid">
              <div className="core-signal-row">
                <span className="core-signal-row__axis">N+S Corridor</span>
                <div className="core-signal-row__pills">
                  <SignalBeacon label="Des" color={junction.desired_signals.NS} size="sm" />
                  <SignalBeacon label="Act" color={junction.actual_signals.NS} size="sm" />
                </div>
              </div>
              <div className="core-signal-row">
                <span className="core-signal-row__axis">E+W Corridor</span>
                <div className="core-signal-row__pills">
                  <SignalBeacon label="Des" color={junction.desired_signals.EW} size="sm" />
                  <SignalBeacon label="Act" color={junction.actual_signals.EW} size="sm" />
                </div>
              </div>
            </div>
            <div className="core-meta">
              <span>Ver #{junction.version}</span>
              <span>Active: {junction.active_corridor ?? 'ALL_RED'}</span>
            </div>
          </div>
        </div>

        <div className="intersection-grid__east">
          <LaneQueueCard
            direction="EAST"
            vehicles={junction.queues.EAST}
            desired={junction.desired_signals.EW}
            actual={junction.actual_signals.EW}
            onClearVehicle={onQuickClearVehicle}
            busy={busy}
          />
        </div>

        <div className="intersection-grid__south">
          <LaneQueueCard
            direction="SOUTH"
            vehicles={junction.queues.SOUTH}
            desired={junction.desired_signals.NS}
            actual={junction.actual_signals.NS}
            onClearVehicle={onQuickClearVehicle}
            busy={busy}
          />
        </div>
      </div>

      {/* Deterministic Phase Scoring Telemetry */}
      <div className="score-strip" aria-label="Deterministic Phase Scoring Breakdown">
        {(['NS', 'EW'] as const).map((corridor) => {
          const s = junction.last_scores[corridor];
          return (
            <div key={corridor} className="score-card">
              <div className="score-card__head">
                <strong>{corridor === 'NS' ? 'NORTH + SOUTH' : 'EAST + WEST'} Phase Score</strong>
                <span className="score-card__total">{s.total_score} pts</span>
              </div>
              <div className="score-card__metrics">
                <span>Queue: {s.queue_size}</span>
                <span>Priority: +{s.priority_score}</span>
                <span>Wait: {(s.max_wait_ms / 1000).toFixed(1)}s (+{s.wait_score})</span>
                <span>Starvation: +{s.starvation_boost}</span>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
