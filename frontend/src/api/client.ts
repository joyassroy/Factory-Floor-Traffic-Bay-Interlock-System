import {
  AuditLogEntry,
  Corridor,
  Direction,
  JunctionMode,
  JunctionState,
  SimulationProfile,
  VehicleType,
} from '../types';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/+$/, '');

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `${API_BASE}${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    });
  } catch {
    throw new ApiError(0, 'BACKEND_OFFLINE', 'Unable to reach Factory Interlock API. Backend may be offline.');
  }

  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const code = typeof data.error === 'string' ? data.error : `HTTP_${response.status}`;
    const details = Array.isArray(data.details) ? data.details.join(' ') : '';
    const message =
      (typeof data.message === 'string' && data.message) ||
      details ||
      `Request failed with status ${response.status}`;
    throw new ApiError(response.status, code, message);
  }
  return data as T;
}

export async function listJunctions(): Promise<JunctionState[]> {
  const res = await requestJson<{ junctions: JunctionState[] }>('/api/junctions');
  return res.junctions;
}

export async function getJunction(junctionId: string): Promise<JunctionState> {
  const res = await requestJson<{ junction: JunctionState }>(
    `/api/junctions/${encodeURIComponent(junctionId)}`,
  );
  return res.junction;
}

export async function createJunction(payload: {
  junction_id?: string;
  name: string;
  description?: string;
}): Promise<JunctionState> {
  const res = await requestJson<{ junction: JunctionState }>('/api/junctions', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.junction;
}

export async function sendTelemetryEvent(payload: {
  event_id: string;
  junction_id: string;
  event_type: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';
  vehicle_id: string;
  vehicle_type: VehicleType;
  direction: Direction;
  sequence_no: number;
  timestamp: string;
}): Promise<{
  status: string;
  idempotent_duplicate: boolean;
  out_of_order: boolean;
  junction: JunctionState;
}> {
  return requestJson('/api/telemetry/events', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function sendOperatorCommand(
  junctionId: string,
  payload: {
    command_type: 'MANUAL_GREEN_REQUEST' | 'RETURN_TO_AUTOMATIC' | 'RESET_DEGRADED';
    corridor?: Corridor;
    direction?: Direction;
    operator_id?: string;
    ttl_ms?: number;
  },
): Promise<{ status: string; junction: JunctionState }> {
  return requestJson(`/api/junctions/${encodeURIComponent(junctionId)}/commands`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function sendControllerAck(payload: {
  junction_id: string;
  status?: 'ACK' | 'NACK' | 'OFFLINE' | 'ONLINE';
  profile?: SimulationProfile;
  delay_ms?: number;
  command_id?: string;
  reason?: string;
}): Promise<{ status: string; junction?: JunctionState }> {
  return requestJson('/api/controller/ack', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function fetchAuditHistory(
  junctionId: string,
  filters: {
    event_type?: string;
    direction?: string;
    mode?: JunctionMode | '';
    limit?: number;
  },
): Promise<AuditLogEntry[]> {
  const params = new URLSearchParams();
  if (filters.event_type) params.set('event_type', filters.event_type);
  if (filters.direction) params.set('direction', filters.direction);
  if (filters.mode) params.set('mode', filters.mode);
  if (filters.limit) params.set('limit', String(filters.limit));
  const qs = params.toString();
  const res = await requestJson<{ history: AuditLogEntry[] }>(
    `/api/junctions/${encodeURIComponent(junctionId)}/history${qs ? `?${qs}` : ''}`,
  );
  return res.history;
}

export function createSseConnection(
  junctionId: string,
  onUpdate: (payload: { junction: JunctionState; auditEntries: AuditLogEntry[] }) => void,
  onConnectionChange: (connected: boolean) => void,
): () => void {
  const url = `${API_BASE}/api/events/stream?junction_id=${encodeURIComponent(junctionId)}`;
  const source = new EventSource(url);

  source.addEventListener('connected', () => {
    onConnectionChange(true);
  });

  source.addEventListener('junction_update', (event: MessageEvent<string>) => {
    onConnectionChange(true);
    try {
      const parsed = JSON.parse(event.data) as {
        junction: JunctionState;
        auditEntries: AuditLogEntry[];
      };
      onUpdate(parsed);
    } catch {
      // Ignore malformed SSE frame
    }
  });

  source.onerror = () => {
    onConnectionChange(false);
  };

  return () => {
    source.close();
  };
}
