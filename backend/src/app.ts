import cors from 'cors';
import express, { Express } from 'express';
import { AppConfig } from './config.js';
import { SimulatedPlcControllerAdapter } from './controller/controllerAdapter.js';
import { JunctionCoordinator } from './controller/junctionActor.js';
import { SqliteJunctionRepository } from './persistence/sqliteRepository.js';
import { createApiRouter } from './transport/routes.js';
import { SseBroker } from './transport/sseBroker.js';

export interface InterlockAppContext {
  app: Express;
  coordinator: JunctionCoordinator;
  repo: SqliteJunctionRepository;
  plc: SimulatedPlcControllerAdapter;
  sse: SseBroker;
  close(): void;
}

export async function createInterlockApp(
  config: AppConfig,
  options?: { nowFn?: () => number },
): Promise<InterlockAppContext> {
  const repo = new SqliteJunctionRepository(config.sqlitePath);
  const plc = new SimulatedPlcControllerAdapter();
  const coordinator = new JunctionCoordinator(repo, plc, config.timing, options?.nowFn);
  const sse = new SseBroker();

  coordinator.on('junction:updated', (payload: { junction: { junction_id: string } }) => {
    sse.broadcast('junction_update', payload.junction.junction_id, payload);
  });

  await coordinator.bootstrap();

  const app = express();

  const corsOriginConfig = (() => {
    const raw = config.corsOrigin.trim();
    if (!raw || raw === '*') return true;
    const allowed = raw
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean);
    return (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      if (!origin) {
        callback(null, true);
        return;
      }
      const normalized = origin.replace(/\/+$/, '');
      const isAllowed = allowed.some((pattern) => {
        if (pattern === '*') return true;
        if (pattern.startsWith('*.')) {
          return normalized.endsWith(pattern.slice(1));
        }
        return normalized === pattern;
      });
      callback(null, isAllowed);
    };
  })();

  app.use(cors({ origin: corsOriginConfig }));
  app.use(express.json({ limit: '256kb' }));

  app.get('/', (_req, res) => {
    res.json({
      service: 'Factory Floor Traffic & Bay Interlock API',
      status: 'ok',
      health: '/api/health',
      junctions: '/api/junctions',
    });
  });

  app.use('/api', createApiRouter(coordinator, sse));

  return {
    app,
    coordinator,
    repo,
    plc,
    sse,
    close() {
      coordinator.shutdown();
      sse.closeAll();
      repo.close();
    },
  };
}
