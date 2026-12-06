import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AuditLogEntry, JunctionMode, JunctionState } from '../domain/types.js';
import { HistoryQuery, JunctionRepository, ProcessedEventRecord } from './repository.js';

export class OptimisticConcurrencyError extends Error {
  constructor(junctionId: string, expectedVersion: number) {
    super(`Optimistic lock conflict on junction ${junctionId} (expected version ${expectedVersion}).`);
    this.name = 'OptimisticConcurrencyError';
  }
}

export class SqliteJunctionRepository implements JunctionRepository {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
  }

  initialize(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS junctions (
        junction_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        state_json TEXT NOT NULL,
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS processed_events (
        junction_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (junction_id, event_id)
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        junction_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        direction TEXT,
        mode TEXT NOT NULL,
        actor TEXT NOT NULL,
        details_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_junction_time
        ON audit_logs (junction_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_filters
        ON audit_logs (junction_id, event_type, direction, mode);

      -- Enforce immutability of audit_logs at the SQLite layer
      CREATE TRIGGER IF NOT EXISTS prevent_audit_update
        BEFORE UPDATE ON audit_logs
        BEGIN
          SELECT RAISE(ABORT, 'audit_logs is append-only and immutable');
        END;

      CREATE TRIGGER IF NOT EXISTS prevent_audit_delete
        BEFORE DELETE ON audit_logs
        BEGIN
          SELECT RAISE(ABORT, 'audit_logs is append-only and immutable');
        END;
    `);
  }

  close(): void {
    this.db.close();
  }

  listJunctions(): JunctionState[] {
    const stmt = this.db.prepare('SELECT state_json FROM junctions ORDER BY junction_id ASC');
    const rows = stmt.all() as Array<{ state_json: string }>;
    return rows.map((row) => JSON.parse(row.state_json) as JunctionState);
  }

  getJunction(junctionId: string): JunctionState | null {
    const stmt = this.db.prepare('SELECT state_json FROM junctions WHERE junction_id = ?');
    const row = stmt.get(junctionId) as { state_json: string } | undefined;
    return row ? (JSON.parse(row.state_json) as JunctionState) : null;
  }

  createJunction(state: JunctionState, auditEntries: AuditLogEntry[]): void {
    this.runImmediateTx(() => {
      this.db
        .prepare(
          `INSERT INTO junctions (junction_id, name, description, state_json, version, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          state.junction_id,
          state.name,
          state.description,
          JSON.stringify(state),
          state.version,
          state.updated_at,
        );
      this.insertAuditRows(auditEntries);
    });
  }

  saveTransition(
    state: JunctionState,
    expectedVersion: number,
    auditEntries: AuditLogEntry[],
    processedEvent?: { event_id: string; result: unknown },
  ): void {
    this.runImmediateTx(() => {
      const updateResult = this.db
        .prepare(
          `UPDATE junctions
           SET name = ?, description = ?, state_json = ?, version = ?, updated_at = ?
           WHERE junction_id = ? AND version = ?`,
        )
        .run(
          state.name,
          state.description,
          JSON.stringify(state),
          state.version,
          state.updated_at,
          state.junction_id,
          expectedVersion,
        );

      if (updateResult.changes === 0) {
        throw new OptimisticConcurrencyError(state.junction_id, expectedVersion);
      }

      if (processedEvent) {
        this.db
          .prepare(
            `INSERT INTO processed_events (junction_id, event_id, result_json, created_at)
             VALUES (?, ?, ?, ?)`,
          )
          .run(
            state.junction_id,
            processedEvent.event_id,
            JSON.stringify(processedEvent.result),
            state.updated_at,
          );
      }

      this.insertAuditRows(auditEntries);
    });
  }

  getProcessedEvent(junctionId: string, eventId: string): ProcessedEventRecord | null {
    const row = this.db
      .prepare(
        `SELECT event_id, junction_id, result_json, created_at
         FROM processed_events
         WHERE junction_id = ? AND event_id = ?`,
      )
      .get(junctionId, eventId) as ProcessedEventRecord | undefined;
    return row ?? null;
  }

  appendAuditLogs(entries: AuditLogEntry[]): void {
    if (entries.length === 0) return;
    this.runImmediateTx(() => {
      this.insertAuditRows(entries);
    });
  }

  queryHistory(query: HistoryQuery): AuditLogEntry[] {
    const clauses: string[] = ['junction_id = ?'];
    const params: Array<string | number> = [query.junctionId];

    if (query.eventType) {
      clauses.push('event_type = ?');
      params.push(query.eventType);
    }
    if (query.direction) {
      clauses.push('direction = ?');
      params.push(query.direction);
    }
    if (query.mode) {
      clauses.push('mode = ?');
      params.push(query.mode);
    }

    const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
    const offset = Math.max(query.offset ?? 0, 0);
    params.push(limit, offset);

    const sql = `
      SELECT id, junction_id, event_type, direction, mode, actor, details_json, created_at
      FROM audit_logs
      WHERE ${clauses.join(' AND ')}
      ORDER BY id DESC
      LIMIT ? OFFSET ?
    `;

    const rows = this.db.prepare(sql).all(...params) as Array<{
      id: number;
      junction_id: string;
      event_type: string;
      direction: string | null;
      mode: JunctionMode;
      actor: string;
      details_json: string;
      created_at: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      junction_id: row.junction_id,
      event_type: row.event_type,
      direction: (row.direction as AuditLogEntry['direction']) ?? null,
      mode: row.mode,
      actor: row.actor,
      details: JSON.parse(row.details_json) as Record<string, unknown>,
      created_at: row.created_at,
    }));
  }

  private insertAuditRows(entries: AuditLogEntry[]): void {
    if (entries.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO audit_logs (junction_id, event_type, direction, mode, actor, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const entry of entries) {
      stmt.run(
        entry.junction_id,
        entry.event_type,
        entry.direction,
        entry.mode,
        entry.actor,
        JSON.stringify(entry.details),
        entry.created_at,
      );
    }
  }

  private runImmediateTx(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
