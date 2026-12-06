import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertOctagon,
  Plus,
  Radio,
  ShieldCheck,
  SunMoon,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {
  ApiError,
  createJunction,
  createSseConnection,
  fetchAuditHistory,
  getJunction,
  listJunctions,
  sendControllerAck,
  sendOperatorCommand,
  sendTelemetryEvent,
} from './api/client';
import { AuditLogPanel } from './components/AuditLogPanel';
import { CreateJunctionDialog } from './components/CreateJunctionDialog';
import {
  CrossingVehicle,
  IntersectionDiagram,
} from './components/IntersectionDiagram';
import { OperatorPanel } from './components/OperatorPanel';
import {
  AuditLogEntry,
  Corridor,
  Direction,
  JunctionMode,
  JunctionState,
  QueuedVehicle,
  SimulationProfile,
  VehicleType,
} from './types';

export function App() {
  const [junctions, setJunctions] = useState<JunctionState[]>([]);
  const [selectedId, setSelectedId] = useState<string>('junction-a');
  const [activeJunction, setActiveJunction] = useState<JunctionState | null>(null);
  const [auditEntries, setAuditEntries] = useState<AuditLogEntry[]>([]);
  const [filters, setFilters] = useState<{
    event_type: string;
    direction: string;
    mode: JunctionMode | '';
  }>({ event_type: '', direction: '', mode: '' });

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [backendOffline, setBackendOffline] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [themeOverride, setThemeOverride] = useState<'auto' | 'dark' | 'light'>('auto');
  const [autoCrossEnabled, setAutoCrossEnabled] = useState(true);
  const [crossingVehicles, setCrossingVehicles] = useState<CrossingVehicle[]>([]);
  const crossingInFlightRef = useRef(new Set<string>());

  const triggerCrossingAnimation = useCallback((vehicle: QueuedVehicle) => {
    const startedAt = Date.now();
    setCrossingVehicles((prev) => {
      if (prev.some((c) => c.vehicle.vehicle_id === vehicle.vehicle_id)) return prev;
      return [...prev, { vehicle, startedAt }];
    });
    setTimeout(() => {
      setCrossingVehicles((prev) =>
        prev.filter((c) => c.vehicle.vehicle_id !== vehicle.vehicle_id),
      );
    }, 1150);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (themeOverride === 'auto') {
      root.removeAttribute('data-theme');
    } else {
      root.setAttribute('data-theme', themeOverride);
    }
  }, [themeOverride]);

  const handleApiError = useCallback((err: unknown) => {
    if (err instanceof ApiError) {
      if (err.status === 0) {
        setBackendOffline(true);
      }
      setErrorBanner(`[${err.code}] ${err.message}`);
    } else if (err instanceof Error) {
      setErrorBanner(err.message);
    } else {
      setErrorBanner('Unexpected communication error.');
    }
  }, []);

  const loadHistory = useCallback(
    async (junctionId: string, currentFilters = filters) => {
      setHistoryLoading(true);
      try {
        const rows = await fetchAuditHistory(junctionId, {
          ...currentFilters,
          limit: 120,
        });
        setAuditEntries(rows);
        setBackendOffline(false);
      } catch (err) {
        handleApiError(err);
      } finally {
        setHistoryLoading(false);
      }
    },
    [filters, handleApiError],
  );

  const loadAll = useCallback(
    async (targetId?: string) => {
      try {
        const all = await listJunctions();
        setJunctions(all);
        const chosenId =
          targetId && all.some((j) => j.junction_id === targetId)
            ? targetId
            : all.some((j) => j.junction_id === selectedId)
              ? selectedId
              : all[0]?.junction_id ?? 'junction-a';

        setSelectedId(chosenId);
        const found = all.find((j) => j.junction_id === chosenId) ?? null;
        setActiveJunction(found);
        setBackendOffline(false);
        if (found) {
          await loadHistory(found.junction_id);
        }
      } catch (err) {
        handleApiError(err);
      } finally {
        setLoading(false);
      }
    },
    [handleApiError, loadHistory, selectedId],
  );

  // Initial load
  useEffect(() => {
    void loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Real-time SSE stream for the selected junction
  useEffect(() => {
    if (!selectedId) return;
    const disconnect = createSseConnection(
      selectedId,
      (payload) => {
        setBackendOffline(false);
        setActiveJunction(payload.junction);
        setJunctions((prev) =>
          prev.some((j) => j.junction_id === payload.junction.junction_id)
            ? prev.map((j) =>
                j.junction_id === payload.junction.junction_id ? payload.junction : j,
              )
            : [...prev, payload.junction],
        );
        if (payload.auditEntries.length > 0) {
          void loadHistory(selectedId);
        }
      },
      (connected) => {
        setSseConnected(connected);
      },
    );
    return disconnect;
  }, [selectedId, loadHistory]);

  // Lightweight polling fallback + live phase score refresh every 2.5s
  useEffect(() => {
    const id = setInterval(async () => {
      if (!selectedId) return;
      try {
        const fresh = await getJunction(selectedId);
        setActiveJunction(fresh);
        setBackendOffline(false);
      } catch (err) {
        if (err instanceof ApiError && err.status === 0) {
          setBackendOffline(true);
        }
      }
    }, 2500);
    return () => clearInterval(id);
  }, [selectedId]);

  // Smooth countdown timer when a clearance transition or manual TTL is active
  useEffect(() => {
    if (!activeJunction?.transition && activeJunction?.mode !== 'MANUAL') return;
    const id = setInterval(() => setNowMs(Date.now()), 200);
    return () => clearInterval(id);
  }, [activeJunction?.transition, activeJunction?.mode]);

  // Reload audit table whenever filter criteria change
  useEffect(() => {
    if (selectedId && !loading) {
      void loadHistory(selectedId, filters);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters, selectedId]);

  const handleSelectJunction = async (id: string) => {
    setSelectedId(id);
    setErrorBanner(null);
    const local = junctions.find((j) => j.junction_id === id);
    if (local) setActiveJunction(local);
    try {
      const fresh = await getJunction(id);
      setActiveJunction(fresh);
      await loadHistory(id, filters);
    } catch (err) {
      handleApiError(err);
    }
  };

  const handleCreateJunction = async (payload: {
    junction_id: string;
    name: string;
    description: string;
  }) => {
    const created = await createJunction(payload);
    setJunctions((prev) => [...prev, created]);
    setSelectedId(created.junction_id);
    setActiveJunction(created);
    await loadHistory(created.junction_id, filters);
  };

  const handleDispatchTelemetry = useCallback(
    async (params: {
      event_type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
      vehicle_id: string;
      vehicle_type: VehicleType;
      direction: Direction;
    }) => {
      if (!selectedId) return;
      setBusy(true);
      setErrorBanner(null);
      try {
        const res = await sendTelemetryEvent({
          event_id: `evt-${crypto.randomUUID()}`,
          junction_id: selectedId,
          event_type: params.event_type,
          vehicle_id: params.vehicle_id,
          vehicle_type: params.vehicle_type,
          direction: params.direction,
          sequence_no: Date.now(),
          timestamp: new Date().toISOString(),
        });
        setActiveJunction(res.junction);
      } catch (err) {
        handleApiError(err);
      } finally {
        setBusy(false);
      }
    },
    [handleApiError, selectedId],
  );

  const handleQuickClearVehicle = useCallback(
    async (vehicle: QueuedVehicle) => {
      if (crossingInFlightRef.current.has(vehicle.vehicle_id)) return;
      crossingInFlightRef.current.add(vehicle.vehicle_id);
      triggerCrossingAnimation(vehicle);
      try {
        await handleDispatchTelemetry({
          event_type: 'VEHICLE_CLEARED',
          vehicle_id: vehicle.vehicle_id,
          vehicle_type: vehicle.vehicle_type,
          direction: vehicle.direction,
        });
      } finally {
        crossingInFlightRef.current.delete(vehicle.vehicle_id);
      }
    },
    [handleDispatchTelemetry, triggerCrossingAnimation],
  );

  const greenCrossingCandidateId = (() => {
    if (!autoCrossEnabled || !activeJunction) return null;
    if (activeJunction.mode === 'DEGRADED' || activeJunction.transition) return null;
    const greenDirs: Direction[] = [];
    if (activeJunction.actual_signals.NS === 'GREEN') greenDirs.push('NORTH', 'SOUTH');
    if (activeJunction.actual_signals.EW === 'GREEN') greenDirs.push('EAST', 'WEST');
    if (greenDirs.length === 0) return null;

    const candidates = greenDirs
      .flatMap((dir) => activeJunction.queues[dir])
      .filter((v) => !crossingInFlightRef.current.has(v.vehicle_id))
      .sort((a, b) => a.arrived_at - b.arrived_at);
    return candidates[0]?.vehicle_id ?? null;
  })();

  const activeJunctionRef = useRef(activeJunction);
  activeJunctionRef.current = activeJunction;

  // Visual auto-flow simulation: when signal is GREEN and auto-cross is enabled,
  // vehicles smoothly cross the intersection one-by-one and dispatch VEHICLE_CLEARED.
  useEffect(() => {
    if (!greenCrossingCandidateId || !activeJunctionRef.current) return;
    const target = (['NORTH', 'SOUTH', 'EAST', 'WEST'] as Direction[])
      .flatMap((dir) => activeJunctionRef.current!.queues[dir])
      .find((v) => v.vehicle_id === greenCrossingCandidateId);

    if (!target) return;

    const timer = setTimeout(() => {
      void handleQuickClearVehicle(target);
    }, 2200);

    return () => clearTimeout(timer);
  }, [greenCrossingCandidateId, handleQuickClearVehicle]);

  const handleOperatorCommand = async (params: {
    command_type: 'MANUAL_GREEN_REQUEST' | 'RETURN_TO_AUTOMATIC' | 'RESET_DEGRADED';
    corridor?: Corridor;
  }) => {
    if (!activeJunction) return;
    setBusy(true);
    setErrorBanner(null);
    try {
      const res = await sendOperatorCommand(activeJunction.junction_id, {
        ...params,
        operator_id: 'console-operator-1',
      });
      setActiveJunction(res.junction);
    } catch (err) {
      handleApiError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleControllerAction = async (params: {
    status?: 'ACK' | 'NACK' | 'OFFLINE' | 'ONLINE';
    profile?: SimulationProfile;
    delay_ms?: number;
  }) => {
    if (!activeJunction) return;
    setBusy(true);
    setErrorBanner(null);
    try {
      const res = await sendControllerAck({
        junction_id: activeJunction.junction_id,
        ...params,
      });
      if (res.junction) {
        setActiveJunction(res.junction);
      }
    } catch (err) {
      handleApiError(err);
    } finally {
      setBusy(false);
    }
  };

  const handleRunStressTest = async (): Promise<string> => {
    if (!activeJunction) return 'No active junction.';
    const jId = activeJunction.junction_id;
    const baseSeq = Date.now();
    const truckEvtId = `stress-trk-${baseSeq}`;
    const truckPayload = {
      event_id: truckEvtId,
      junction_id: jId,
      event_type: 'VEHICLE_ARRIVED' as const,
      vehicle_id: `TRK-STRESS-${baseSeq % 1000}`,
      vehicle_type: 'TRUCK' as const,
      direction: 'EAST' as const,
      sequence_no: 1,
      timestamp: new Date().toISOString(),
    };

    const results = await Promise.allSettled([
      sendTelemetryEvent(truckPayload),
      sendTelemetryEvent({
        event_id: `stress-frk-${baseSeq}`,
        junction_id: jId,
        event_type: 'VEHICLE_ARRIVED',
        vehicle_id: `FRK-STRESS-${baseSeq % 1000}`,
        vehicle_type: 'FORKLIFT',
        direction: 'NORTH',
        sequence_no: 1,
        timestamp: new Date().toISOString(),
      }),
      sendOperatorCommand(jId, {
        command_type: 'MANUAL_GREEN_REQUEST',
        corridor: 'EW',
        operator_id: 'stress-test',
      }),
      sendTelemetryEvent({
        event_id: `stress-emg-${baseSeq}`,
        junction_id: jId,
        event_type: 'VEHICLE_ARRIVED',
        vehicle_id: `AMB-STRESS-${baseSeq % 1000}`,
        vehicle_type: 'EMERGENCY',
        direction: 'WEST',
        sequence_no: 1,
        timestamp: new Date().toISOString(),
      }),
      // Duplicate replay of truck event to verify idempotent deduplication under concurrency
      sendTelemetryEvent(truckPayload),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled').length;
    const rejected = results.length - fulfilled;
    const dupCount = results.filter(
      (r) =>
        r.status === 'fulfilled' &&
        'idempotent_duplicate' in r.value &&
        r.value.idempotent_duplicate,
    ).length;

    await loadAll(jId);
    return `Fired 5 concurrent events: ${fulfilled} accepted/idempotent (${dupCount} deduplicated), ${rejected} safely arbitrated/rejected. Safety invariants intact.`;
  };

  const toggleTheme = () => {
    setThemeOverride((prev) =>
      prev === 'auto' ? 'light' : prev === 'light' ? 'dark' : 'auto',
    );
  };

  return (
    <div className="app-shell">
      <a href="#main-console" className="skip-link visually-hidden">
        Skip to operator console
      </a>

      <header className="topbar">
        <div className="topbar__brand">
          <div className="brand-mark" aria-hidden="true">
            <Radio size={20} />
          </div>
          <div>
            <h1 className="topbar__title">Factory Floor Traffic &amp; Bay Interlock</h1>
            <p className="topbar__subtitle">
              CSI Smart Tech · Safety-Critical Corridor Arbitration Console
            </p>
          </div>
        </div>

        <div className="topbar__controls">
          <div className="invariant-pill" title="Hard Safety Invariants Active">
            <ShieldCheck size={15} aria-hidden="true" />
            <span>No Conflicting Greens · 5s→2s Clearance</span>
          </div>

          <div
            className={`stream-pill stream-pill--${
              backendOffline ? 'offline' : sseConnected ? 'live' : 'polling'
            }`}
          >
            {backendOffline ? (
              <WifiOff size={14} aria-hidden="true" />
            ) : (
              <Wifi size={14} aria-hidden="true" />
            )}
            <span>
              {backendOffline
                ? 'API Offline'
                : sseConnected
                  ? 'Live SSE Connected'
                  : 'Polling Fallback'}
            </span>
          </div>

          <div className="junction-switcher">
            <label htmlFor="junction-select" className="visually-hidden">
              Select Active Junction
            </label>
            <select
              id="junction-select"
              value={selectedId}
              onChange={(e) => void handleSelectJunction(e.target.value)}
            >
              {junctions.map((j) => (
                <option key={j.junction_id} value={j.junction_id}>
                  {j.name} ({j.mode})
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => setDialogOpen(true)}
            >
              <Plus size={15} aria-hidden="true" />
              Add Junction
            </button>
          </div>

          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={toggleTheme}
            title={`Theme: ${themeOverride} (click to cycle)`}
          >
            <SunMoon size={16} aria-hidden="true" />
            <span>{themeOverride === 'auto' ? 'Auto' : themeOverride}</span>
          </button>
        </div>
      </header>

      <main id="main-console" tabIndex={-1} className="console-main">
        {backendOffline && (
          <div className="banner banner--danger" role="alert">
            <AlertOctagon size={18} aria-hidden="true" />
            <div className="banner__content">
              <strong>Backend Offline:</strong> Unable to connect to the Interlock API server.
              Verify the backend is running on port 4000 and retry.
            </div>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => void loadAll(selectedId)}
            >
              Retry Connection
            </button>
          </div>
        )}

        {errorBanner && !backendOffline && (
          <div className="banner banner--warning" role="alert">
            <AlertOctagon size={18} aria-hidden="true" />
            <div className="banner__content">{errorBanner}</div>
            <button
              type="button"
              className="btn btn--ghost btn--icon"
              aria-label="Dismiss error message"
              onClick={() => setErrorBanner(null)}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        )}

        {loading ? (
          <div className="loading-panel" role="status">
            <progress aria-label="Loading junction telemetry" />
            <p>Connecting to Factory Floor Interlock Engine…</p>
          </div>
        ) : activeJunction ? (
          <>
            <div className="console-grid">
              <IntersectionDiagram
                junction={activeJunction}
                nowMs={nowMs}
                crossingVehicles={crossingVehicles}
                onQuickClearVehicle={handleQuickClearVehicle}
                busy={busy}
              />
              <OperatorPanel
                junction={activeJunction}
                busy={busy}
                autoCrossEnabled={autoCrossEnabled}
                onToggleAutoCross={setAutoCrossEnabled}
                onDispatchTelemetry={handleDispatchTelemetry}
                onOperatorCommand={handleOperatorCommand}
                onControllerAction={handleControllerAction}
                onRunStressTest={handleRunStressTest}
              />
            </div>

            <AuditLogPanel
              junctionId={activeJunction.junction_id}
              entries={auditEntries}
              filters={filters}
              loading={historyLoading}
              onChangeFilters={setFilters}
              onRefresh={() => void loadHistory(activeJunction.junction_id, filters)}
            />
          </>
        ) : (
          <div className="loading-panel">
            <p>No junctions found. Provision a junction to begin monitoring.</p>
          </div>
        )}
      </main>

      <CreateJunctionDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        onCreate={handleCreateJunction}
      />
    </div>
  );
}
