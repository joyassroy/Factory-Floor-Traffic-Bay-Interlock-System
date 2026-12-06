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
  app.use(cors({ origin: config.corsOrigin === '*' ? true : config.corsOrigin }));
  app.use(express.json({ limit: '256kb' }));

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
