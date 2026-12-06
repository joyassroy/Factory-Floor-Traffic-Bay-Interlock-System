import express, { Router } from 'express';
import { JunctionCoordinator } from '../controller/junctionActor.js';
import { SafetyInvariantError } from '../domain/invariants.js';
import { JunctionMode } from '../domain/types.js';
import { SseBroker } from './sseBroker.js';
import {
  isValidModeFilter,
  validateControllerAckPayload,
  validateCreateJunctionPayload,
  validateOperatorCommandPayload,
  validateTelemetryPayload,
} from './validation.js';

export function createApiRouter(coordinator: JunctionCoordinator, sse: SseBroker): Router {
  const router = express.Router();

  router.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'factory-floor-interlock-backend',
      timestamp: Date.now(),
      junctions_count: coordinator.listJunctions().length,
    });
  });

  // Real-time SSE stream for Operator Console
  router.get('/events/stream', (req, res) => {
    const junctionId =
      typeof req.query.junction_id === 'string' && req.query.junction_id.trim().length > 0
        ? req.query.junction_id.trim()
        : null;
    sse.addClient(res, junctionId);
  });

  // List all junctions
  router.get('/junctions', (_req, res) => {
    res.json({ junctions: coordinator.listJunctions() });
  });

  // Get single junction live state
  router.get('/junctions/:id', (req, res) => {
    const junction = coordinator.getJunction(req.params.id);
    if (!junction) {
      res.status(404).json({ error: 'JUNCTION_NOT_FOUND', message: `Junction '${req.params.id}' not found.` });
      return;
    }
    res.json({ junction });
  });

  // Dynamically create a new junction (e.g., Junction B, C, D)
  router.post('/junctions', async (req, res, next) => {
    try {
      const validation = validateCreateJunctionPayload(req.body);
      if (!validation.ok) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: validation.errors });
        return;
      }

      const result = await coordinator.createJunction(validation.data);
      if (result.conflict) {
        res.status(409).json({ error: 'JUNCTION_EXISTS', message: result.conflict });
        return;
      }

      res.status(201).json({ junction: result.created });
    } catch (err) {
      next(err);
    }
  });

  // Filterable immutable audit log
  router.get('/junctions/:id/history', (req, res) => {
    const junction = coordinator.getJunction(req.params.id);
    if (!junction) {
      res.status(404).json({ error: 'JUNCTION_NOT_FOUND', message: `Junction '${req.params.id}' not found.` });
      return;
    }

    const eventType =
      typeof req.query.event_type === 'string' && req.query.event_type.trim()
        ? req.query.event_type.trim()
        : undefined;
    const direction =
      typeof req.query.direction === 'string' && req.query.direction.trim()
        ? req.query.direction.trim().toUpperCase()
        : undefined;
    const rawMode =
      typeof req.query.mode === 'string' && req.query.mode.trim()
        ? req.query.mode.trim().toUpperCase()
        : undefined;

    let modeFilter: JunctionMode | undefined;
    if (rawMode) {
      if (!isValidModeFilter(rawMode)) {
        res.status(400).json({
          error: 'VALIDATION_ERROR',
          details: ['mode filter must be one of AUTOMATIC, MANUAL, EMERGENCY, DEGRADED.'],
        });
        return;
      }
      modeFilter = rawMode;
    }

    const limit = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : 100;
    const offset = typeof req.query.offset === 'string' ? Number.parseInt(req.query.offset, 10) : 0;

    const history = coordinator.queryHistory({
      junctionId: req.params.id,
      eventType,
      direction,
      mode: modeFilter,
      limit: Number.isFinite(limit) ? limit : 100,
      offset: Number.isFinite(offset) ? offset : 0,
    });

    res.json({ junction_id: req.params.id, count: history.length, history });
  });

  // Idempotent telemetry ingestion
  router.post('/telemetry/events', async (req, res, next) => {
    try {
      const validation = validateTelemetryPayload(req.body);
      if (!validation.ok) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: validation.errors });
        return;
      }

      const outcome = await coordinator.ingestTelemetry(validation.data);
      if ('notFound' in outcome) {
        res.status(404).json({ error: 'JUNCTION_NOT_FOUND', message: outcome.notFound });
        return;
      }

      res.status(outcome.duplicate ? 200 : 202).json({
        status: outcome.duplicate
          ? 'duplicate'
          : outcome.outOfOrder
            ? 'ignored_out_of_order'
            : 'accepted',
        idempotent_duplicate: outcome.duplicate,
        out_of_order: outcome.outOfOrder,
        junction: outcome.state,
        audit_entries: outcome.auditEntries,
      });
    } catch (err) {
      next(err);
    }
  });

  // Operator intent commands (MANUAL_GREEN_REQUEST, RETURN_TO_AUTOMATIC, RESET_DEGRADED)
  router.post('/junctions/:id/commands', async (req, res, next) => {
    try {
      const validation = validateOperatorCommandPayload(req.body);
      if (!validation.ok) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: validation.errors });
        return;
      }

      const result = await coordinator.submitOperatorCommand(req.params.id, validation.data);
      if ('notFound' in result) {
        res.status(404).json({ error: 'JUNCTION_NOT_FOUND', message: result.notFound });
        return;
      }

      if (result.rejected) {
        res.status(result.rejected.statusCode).json({
          error: result.rejected.code,
          message: result.rejected.message,
          junction: result.state,
        });
        return;
      }

      res.status(202).json({
        status: 'accepted',
        junction: result.state,
        audit_entries: result.auditEntries,
      });
    } catch (err) {
      next(err);
    }
  });

  // Simulate physical PLC controller ACK / NACK / OFFLINE / ONLINE / DELAYED ACK
  router.post('/controller/ack', async (req, res, next) => {
    try {
      const validation = validateControllerAckPayload(req.body);
      if (!validation.ok) {
        res.status(400).json({ error: 'VALIDATION_ERROR', details: validation.errors });
        return;
      }

      const { ack, junction_id, profile, delay_ms } = validation.data;

      if (!coordinator.getJunction(junction_id)) {
        res.status(404).json({
          error: 'JUNCTION_NOT_FOUND',
          message: `Junction '${junction_id}' not found.`,
        });
        return;
      }

      // Non-blocking delayed ACK simulation (never blocks HTTP handler with sleep)
      if (ack && delay_ms && delay_ms > 0) {
        if (profile) {
          await coordinator.setControllerProfile(junction_id, profile, delay_ms);
        }
        const timer = setTimeout(() => {
          void coordinator.handleControllerAck(ack);
        }, delay_ms);
        timer.unref?.();

        res.status(202).json({
          status: 'scheduled_delayed_ack',
          junction_id,
          delay_ms,
          ack_status: ack.status,
        });
        return;
      }

      if (ack) {
        const result = await coordinator.handleControllerAck(ack, {
          set_profile: profile,
          delay_ms,
        });
        if ('notFound' in result) {
          res.status(404).json({ error: 'JUNCTION_NOT_FOUND', message: result.notFound });
          return;
        }
        res.status(200).json({
          status: 'processed',
          junction: result.state,
          audit_entries: result.auditEntries,
        });
        return;
      }

      // Profile-only update
      const updated = await coordinator.setControllerProfile(junction_id, profile!, delay_ms ?? 40);
      res.status(200).json({
        status: 'simulation_profile_updated',
        junction: updated,
      });
    } catch (err) {
      next(err);
    }
  });

  // Reject raw direct state writes explicitly if attempted
  router.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof SafetyInvariantError) {
      res.status(409).json({ error: err.code, message: err.message });
      return;
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: 'INVALID_JSON', message: 'Malformed JSON request body.' });
      return;
    }
    const message = err instanceof Error ? err.message : 'Internal server error';
    res.status(500).json({ error: 'INTERNAL_ERROR', message });
  });

  return router;
}
