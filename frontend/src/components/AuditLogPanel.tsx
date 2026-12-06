import { Filter, RefreshCw } from 'lucide-react';
import { AuditLogEntry, JunctionMode } from '../types';

interface Filters {
  event_type: string;
  direction: string;
  mode: JunctionMode | '';
}

interface Props {
  junctionId: string;
  entries: AuditLogEntry[];
  filters: Filters;
  loading: boolean;
  onChangeFilters: (next: Filters) => void;
  onRefresh: () => void;
}

const KNOWN_EVENT_TYPES = [
  'VEHICLE_ARRIVED',
  'VEHICLE_CLEARED',
  'VEHICLE_CLEARED_NOOP',
  'OUT_OF_ORDER_SEQUENCE_IGNORED',
  'CLEARANCE_YELLOW_STARTED',
  'CLEARANCE_ALL_RED_STARTED',
  'SIGNAL_GREEN_GRANTED',
  'EMERGENCY_PREEMPTION_ACTIVATED',
  'EMERGENCY_CLEARED_RETURN_AUTO',
  'MANUAL_GREEN_REQUEST',
  'MANUAL_OVERRIDE_EXPIRED',
  'RETURN_TO_AUTOMATIC',
  'CONTROLLER_ACK',
  'CONTROLLER_NACK',
  'CONTROLLER_OFFLINE',
  'CONTROLLER_ONLINE',
  'ENTERED_DEGRADED',
  'DEGRADED_RESET_TO_AUTOMATIC',
  'COMMAND_REJECTED_EMERGENCY_ACTIVE',
  'COMMAND_REJECTED_DEGRADED',
  'COMMAND_REJECTED_TRANSITION_IN_PROGRESS',
  'SYSTEM_RECOVERY_CHECK',
  'JUNCTION_CREATED',
];

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
  });
}

export function AuditLogPanel({
  junctionId,
  entries,
  filters,
  loading,
  onChangeFilters,
  onRefresh,
}: Props) {
  return (
    <section className="panel panel--audit" aria-labelledby="audit-heading">
      <div className="panel__header">
        <div>
          <h2 id="audit-heading" className="panel__title">
            Immutable Audit &amp; Event History
          </h2>
          <p className="panel__subtitle">
            Append-only SQLite event stream for <code>{junctionId}</code> ({entries.length} entries shown).
          </p>
        </div>

        <button
          type="button"
          className="btn btn--secondary btn--sm"
          onClick={onRefresh}
          disabled={loading}
        >
          <RefreshCw size={14} className={loading ? 'spin' : ''} aria-hidden="true" />
          Refresh
        </button>
      </div>

      <search>
        <form
          className="filter-bar"
          onSubmit={(e) => {
            e.preventDefault();
            onRefresh();
          }}
        >
          <div className="form-field">
            <label htmlFor="filter-event-type">Event Type</label>
            <select
              id="filter-event-type"
              name="event_type"
              value={filters.event_type}
              onChange={(e) =>
                onChangeFilters({ ...filters, event_type: e.target.value })
              }
            >
              <option value="">All Event Types</option>
              {KNOWN_EVENT_TYPES.map((evt) => (
                <option key={evt} value={evt}>
                  {evt}
                </option>
              ))}
            </select>
          </div>

          <div className="form-field">
            <label htmlFor="filter-direction">Direction / Corridor</label>
            <select
              id="filter-direction"
              name="direction"
              value={filters.direction}
              onChange={(e) =>
                onChangeFilters({ ...filters, direction: e.target.value })
              }
            >
              <option value="">All Directions</option>
              <option value="NORTH">NORTH</option>
              <option value="SOUTH">SOUTH</option>
              <option value="EAST">EAST</option>
              <option value="WEST">WEST</option>
              <option value="NS">NS Corridor</option>
              <option value="EW">EW Corridor</option>
              <option value="ALL">ALL</option>
            </select>
          </div>

          <div className="form-field">
            <label htmlFor="filter-mode">Mode</label>
            <select
              id="filter-mode"
              name="mode"
              value={filters.mode}
              onChange={(e) =>
                onChangeFilters({ ...filters, mode: e.target.value as JunctionMode | '' })
              }
            >
              <option value="">All Modes</option>
              <option value="AUTOMATIC">AUTOMATIC</option>
              <option value="MANUAL">MANUAL</option>
              <option value="EMERGENCY">EMERGENCY</option>
              <option value="DEGRADED">DEGRADED</option>
            </select>
          </div>

          <div className="filter-bar__actions">
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() =>
                onChangeFilters({ event_type: '', direction: '', mode: '' })
              }
            >
              <Filter size={14} aria-hidden="true" />
              Clear Filters
            </button>
          </div>
        </form>
      </search>

      <div
        tabIndex={0}
        role="region"
        aria-labelledby="audit-table-caption"
        className="table-wrapper"
      >
        <table className="audit-table">
          <caption id="audit-table-caption" className="visually-hidden">
            Immutable audit log entries for {junctionId}
          </caption>
          <thead>
            <tr>
              <th scope="col">ID</th>
              <th scope="col">Time</th>
              <th scope="col">Event Type</th>
              <th scope="col">Direction</th>
              <th scope="col">Mode</th>
              <th scope="col">Actor</th>
              <th scope="col">Details</th>
            </tr>
          </thead>
          <tbody>
            {entries.length === 0 ? (
              <tr>
                <td colSpan={7} className="audit-table__empty">
                  No audit entries match the current filters.
                </td>
              </tr>
            ) : (
              entries.map((entry) => (
                <tr key={entry.id}>
                  <th scope="row">#{entry.id}</th>
                  <td data-label="Time" className="mono">
                    {formatTime(entry.created_at)}
                  </td>
                  <td data-label="Event Type">
                    <span className="event-tag">{entry.event_type}</span>
                  </td>
                  <td data-label="Direction" className="mono">
                    {entry.direction ?? '—'}
                  </td>
                  <td data-label="Mode">
                    <span className={`mode-pill mode-pill--${entry.mode.toLowerCase()}`}>
                      {entry.mode}
                    </span>
                  </td>
                  <td data-label="Actor" className="mono">
                    {entry.actor}
                  </td>
                  <td data-label="Details" className="details-cell">
                    <code>{JSON.stringify(entry.details)}</code>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
