import { AuditLogEntry, JunctionMode, JunctionState } from '../domain/types.js';

export interface HistoryQuery {
  junctionId: string;
  eventType?: string;
  direction?: string;
  mode?: JunctionMode;
  limit?: number;
  offset?: number;
}

export interface ProcessedEventRecord {
  event_id: string;
  junction_id: string;
  result_json: string;
  created_at: number;
}

export interface JunctionRepository {
  initialize(): void;
  close(): void;
  listJunctions(): JunctionState[];
  getJunction(junctionId: string): JunctionState | null;
  createJunction(state: JunctionState, auditEntries: AuditLogEntry[]): void;
  saveTransition(
    state: JunctionState,
    expectedVersion: number,
    auditEntries: AuditLogEntry[],
    processedEvent?: { event_id: string; result: unknown },
  ): void;
  getProcessedEvent(junctionId: string, eventId: string): ProcessedEventRecord | null;
  appendAuditLogs(entries: AuditLogEntry[]): void;
  queryHistory(query: HistoryQuery): AuditLogEntry[];
}
