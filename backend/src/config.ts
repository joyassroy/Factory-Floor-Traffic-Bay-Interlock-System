import path from 'node:path';
import dotenv from 'dotenv';
import { TimingConfig } from './domain/types.js';

// Load root .env if present
dotenv.config({ path: path.resolve(process.cwd(), '../.env') });
dotenv.config({ path: path.resolve(process.cwd(), '.env') });

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export interface AppConfig {
  port: number;
  host: string;
  corsOrigin: string;
  sqlitePath: string;
  timing: TimingConfig;
}

export function loadConfig(): AppConfig {
  const defaultDbPath = path.resolve(process.cwd(), '../data/interlock.db');
  const rawDbPath = process.env.SQLITE_PATH;
  const sqlitePath = rawDbPath
    ? path.isAbsolute(rawDbPath)
      ? rawDbPath
      : path.resolve(process.cwd(), '..', rawDbPath)
    : defaultDbPath;

  return {
    port: intEnv('PORT', 4000),
    host: process.env.HOST || '0.0.0.0',
    corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:5173',
    sqlitePath,
    timing: {
      yellowDurationMs: intEnv('YELLOW_DURATION_MS', 5000),
      allRedDurationMs: intEnv('ALL_RED_DURATION_MS', 2000),
      minGreenDurationMs: intEnv('MIN_GREEN_DURATION_MS', 6000),
      controllerAckTimeoutMs: intEnv('CONTROLLER_ACK_TIMEOUT_MS', 3000),
      manualOverrideTtlMs: intEnv('MANUAL_OVERRIDE_TTL_MS', 45000),
      starvationThresholdMs: intEnv('STARVATION_THRESHOLD_MS', 20000),
    },
  };
}
