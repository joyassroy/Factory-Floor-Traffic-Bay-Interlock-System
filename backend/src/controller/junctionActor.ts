import { EventEmitter } from 'node:events';
import {
  applyControllerAck,
  applyOperatorCommand,
  applyTelemetryEvent,
  createInitialJunctionState,
  tickJunction,
} from '../domain/junctionEngine.js';
import { computeAllPhaseScores } from '../domain/scheduler.js';
import {
  AuditLogEntry,
  ControllerAckInput,
  DomainEffect,
  DomainResult,
  JunctionState,
  OperatorCommandInput,
  TelemetryEventInput,
  TimingConfig,
} from '../domain/types.js';
import { HistoryQuery, JunctionRepository } from '../persistence/repository.js';
import {
  ControllerSimConfig,
  SimulatedPlcControllerAdapter,
  SimulationProfile,
} from './controllerAdapter.js';

export interface TelemetryIngestionOutcome {
  duplicate: boolean;
  outOfOrder: boolean;
  state: JunctionState;
  auditEntries: AuditLogEntry[];
}

export interface JunctionWithSimState extends JunctionState {
  simulation: ControllerSimConfig;
}

/**
 * Coordinates per-junction serial execution (Actor pattern) so concurrent requests
 * arriving milliseconds apart cannot corrupt state transitions, and manages
 * non-blocking domain timers + startup crash recovery.
 */
export class JunctionCoordinator extends EventEmitter {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly nowFn: () => number;
  private isShutDown = false;

  constructor(
    private readonly repo: JunctionRepository,
    private readonly plc: SimulatedPlcControllerAdapter,
    private readonly timing: TimingConfig,
    nowFn: () => number = () => Date.now(),
  ) {
    super();
    this.nowFn = nowFn;
    this.plc.bindAckReceiver(async (ack) => this.handleControllerAck(ack));
  }

  /**
   * Hydrates persisted junctions on boot, seeds Junction A if database is empty,
   * and executes Crash Recovery protocol for any junction killed mid-transition.
   */
  async bootstrap(): Promise<void> {
    this.repo.initialize();
    const existing = this.repo.listJunctions();
    const now = this.nowFn();

    if (existing.length === 0) {
      const junctionA = createInitialJunctionState(
        'junction-a',
        'Junction A — Main Assembly Corridor',
        'Primary N/S forklift & AGV corridor intersecting E/W delivery truck bay.',
        now,
        this.timing,
      );
      this.repo.createJunction(junctionA, [
        {
          junction_id: junctionA.junction_id,
          event_type: 'JUNCTION_CREATED',
          direction: 'ALL',
          mode: junctionA.mode,
          actor: 'system-bootstrap',
          details: { name: junctionA.name },
          created_at: now,
        },
      ]);
      this.scheduleNextWakeup(junctionA);
      return;
    }

    for (const junction of existing) {
      await this.enqueue(junction.junction_id, async () => {
        const current = this.repo.getJunction(junction.junction_id);
        if (!current) return;

        // Log restart detection and safely resume or fail-safe mid-transition states
        const recoveryLogs: AuditLogEntry[] = [
          {
            junction_id: current.junction_id,
            event_type: 'SYSTEM_RECOVERY_CHECK',
            direction: 'ALL',
            mode: current.mode,
            actor: 'crash-recovery',
            details: {
              recovered_mode: current.mode,
              desired_signals: current.desired_signals,
              actual_signals: current.actual_signals,
              had_pending_transition: Boolean(current.transition),
              had_pending_command: Boolean(current.pending_command),
            },
            created_at: now,
          },
        ];
        this.repo.appendAuditLogs(recoveryLogs);

        // If killed mid-transition or while waiting on PLC ACK, run tick to advance or fail-safe
        const tickRes = tickJunction(current, now, this.timing);
        if (tickRes.auditEntries.length > 0 || tickRes.effects.length > 0 || tickRes.state.version !== current.version) {
          this.repo.saveTransition(tickRes.state, current.version, tickRes.auditEntries);
          this.dispatchEffects(tickRes.state.junction_id, tickRes.effects);
          this.scheduleNextWakeup(tickRes.state);
          this.emitUpdate(tickRes.state, tickRes.auditEntries);
        } else {
          this.scheduleNextWakeup(current);
        }
      });
    }
  }

  listJunctions(): JunctionWithSimState[] {
    const now = this.nowFn();
    return this.repo.listJunctions().map((state) => this.enrichState(state, now));
  }

  getJunction(junctionId: string): JunctionWithSimState | null {
    const state = this.repo.getJunction(junctionId);
    if (!state) return null;
    return this.enrichState(state, this.nowFn());
  }

  async createJunction(input: {
    junction_id: string;
    name: string;
    description?: string;
  }): Promise<{ created?: JunctionWithSimState; conflict?: string }> {
    return this.enqueue(input.junction_id, async () => {
      const existing = this.repo.getJunction(input.junction_id);
      if (existing) {
        return { conflict: `Junction '${input.junction_id}' already exists.` };
      }
      const now = this.nowFn();
      const state = createInitialJunctionState(
        input.junction_id,
        input.name,
        input.description ?? '',
        now,
        this.timing,
      );
      const audit: AuditLogEntry = {
        junction_id: state.junction_id,
        event_type: 'JUNCTION_CREATED',
        direction: 'ALL',
        mode: state.mode,
        actor: 'operator-console',
        details: { name: state.name, description: state.description },
        created_at: now,
      };
      this.repo.createJunction(state, [audit]);
      this.scheduleNextWakeup(state);
      const enriched = this.enrichState(state, now);
      this.emitUpdate(enriched, [audit]);
      return { created: enriched };
    });
  }

  async ingestTelemetry(event: TelemetryEventInput): Promise<TelemetryIngestionOutcome | { notFound: string }> {
    return this.enqueue(event.junction_id, async () => {
      const current = this.repo.getJunction(event.junction_id);
      if (!current) {
        return { notFound: `Junction '${event.junction_id}' does not exist.` };
      }

      // Idempotency check by (junction_id, event_id)
      const duplicate = this.repo.getProcessedEvent(event.junction_id, event.event_id);
      if (duplicate) {
        const refreshed = this.enrichState(current, this.nowFn());
        return {
          duplicate: true,
          outOfOrder: false,
          state: refreshed,
          auditEntries: [],
        };
      }

      const now = this.nowFn();
      const result = applyTelemetryEvent(current, event, now, this.timing);
      const outcomeSummary = {
        event_id: event.event_id,
        outOfOrder: Boolean(result.outOfOrder),
        processed_at: now,
      };

      this.repo.saveTransition(result.state, current.version, result.auditEntries, {
        event_id: event.event_id,
        result: outcomeSummary,
      });

      this.dispatchEffects(event.junction_id, result.effects);
      this.scheduleNextWakeup(result.state);
      const enriched = this.enrichState(result.state, now);
      this.emitUpdate(enriched, result.auditEntries);

      return {
        duplicate: false,
        outOfOrder: Boolean(result.outOfOrder),
        state: enriched,
        auditEntries: result.auditEntries,
      };
    });
  }

  async submitOperatorCommand(
    junctionId: string,
    command: OperatorCommandInput,
  ): Promise<DomainResult | { notFound: string }> {
    return this.enqueue(junctionId, async () => {
      const current = this.repo.getJunction(junctionId);
      if (!current) {
        return { notFound: `Junction '${junctionId}' does not exist.` };
      }

      const now = this.nowFn();
      const result = applyOperatorCommand(current, command, now, this.timing);

      if (result.rejected) {
        if (result.auditEntries.length > 0) {
          this.repo.appendAuditLogs(result.auditEntries);
          this.emitUpdate(this.enrichState(current, now), result.auditEntries);
        }
        return { ...result, state: this.enrichState(current, now) };
      }

      this.repo.saveTransition(result.state, current.version, result.auditEntries);
      this.dispatchEffects(junctionId, result.effects);
      this.scheduleNextWakeup(result.state);
      const enriched = this.enrichState(result.state, now);
      this.emitUpdate(enriched, result.auditEntries);

      return { ...result, state: enriched };
    });
  }

  async handleControllerAck(
    ack: ControllerAckInput,
    options?: { set_profile?: SimulationProfile; delay_ms?: number },
  ): Promise<DomainResult | { notFound: string }> {
    return this.enqueue(ack.junction_id, async () => {
      const current = this.repo.getJunction(ack.junction_id);
      if (!current) {
        return { notFound: `Junction '${ack.junction_id}' does not exist.` };
      }

      if (options?.set_profile) {
        this.plc.setSimConfig(ack.junction_id, {
          profile: options.set_profile,
          delayMs: options.delay_ms ?? this.plc.getSimConfig(ack.junction_id).delayMs,
        });
      }

      const now = this.nowFn();
      const result = applyControllerAck(current, ack, now, this.timing);
      this.repo.saveTransition(result.state, current.version, result.auditEntries);
      this.dispatchEffects(ack.junction_id, result.effects);
      this.scheduleNextWakeup(result.state);
      const enriched = this.enrichState(result.state, now);
      this.emitUpdate(enriched, result.auditEntries);

      return { ...result, state: enriched };
    });
  }

  async setControllerProfile(
    junctionId: string,
    profile: SimulationProfile,
    delayMs = 40,
  ): Promise<JunctionWithSimState | null> {
    return this.enqueue(junctionId, async () => {
      const current = this.repo.getJunction(junctionId);
      if (!current) return null;
      this.plc.setSimConfig(junctionId, { profile, delayMs });
      const now = this.nowFn();
      const audit: AuditLogEntry = {
        junction_id: junctionId,
        event_type: 'CONTROLLER_SIM_PROFILE_SET',
        direction: 'ALL',
        mode: current.mode,
        actor: 'controller-simulator',
        details: { profile, delay_ms: delayMs },
        created_at: now,
      };
      this.repo.appendAuditLogs([audit]);
      const enriched = this.enrichState(current, now);
      this.emitUpdate(enriched, [audit]);
      return enriched;
    });
  }

  async runTick(junctionId: string): Promise<JunctionWithSimState | null> {
    return this.enqueue(junctionId, async () => {
      const current = this.repo.getJunction(junctionId);
      if (!current) return null;

      const now = this.nowFn();
      const result = tickJunction(current, now, this.timing);
      if (result.state.version !== current.version || result.auditEntries.length > 0) {
        this.repo.saveTransition(result.state, current.version, result.auditEntries);
        this.dispatchEffects(junctionId, result.effects);
        const enriched = this.enrichState(result.state, now);
        this.emitUpdate(enriched, result.auditEntries);
        this.scheduleNextWakeup(result.state);
        return enriched;
      }

      this.scheduleNextWakeup(current);
      return this.enrichState(current, now);
    });
  }

  queryHistory(query: HistoryQuery): AuditLogEntry[] {
    return this.repo.queryHistory(query);
  }

  shutdown(): void {
    this.isShutDown = true;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.plc.shutdown();
  }

  private enqueue<T>(junctionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(junctionId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    this.queues.set(
      junctionId,
      next.catch(() => {
        // Keep queue chain healthy even if an individual operation throws
      }),
    );
    return next;
  }

  private dispatchEffects(junctionId: string, effects: DomainEffect[]): void {
    for (const effect of effects) {
      if (effect.type === 'DISPATCH_PLC_COMMAND') {
        this.plc.dispatchCommand(junctionId, effect.command);
      }
    }
  }

  private scheduleNextWakeup(state: JunctionState): void {
    if (this.isShutDown) return;

    const existing = this.timers.get(state.junction_id);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(state.junction_id);
    }

    const now = this.nowFn();
    const candidateDeadlines: number[] = [];

    if (state.transition) {
      candidateDeadlines.push(state.transition.ends_at);
    }
    if (state.pending_command) {
      candidateDeadlines.push(state.pending_command.deadline_at);
    }
    if (state.mode === 'MANUAL' && state.manual_expires_at) {
      candidateDeadlines.push(state.manual_expires_at);
    }
    if (state.mode === 'AUTOMATIC' && !state.transition) {
      // Periodic re-evaluation when queues are non-empty (min green expiry or starvation protection)
      const hasQueuedVehicles =
        state.queues.NORTH.length +
          state.queues.SOUTH.length +
          state.queues.EAST.length +
          state.queues.WEST.length >
        0;
      if (hasQueuedVehicles) {
        candidateDeadlines.push(now + 1000);
      }
    }

    if (candidateDeadlines.length === 0) return;

    const earliest = Math.min(...candidateDeadlines);
    const delayMs = Math.max(10, earliest - now);
    const timer = setTimeout(() => {
      this.timers.delete(state.junction_id);
      if (!this.isShutDown) {
        void this.runTick(state.junction_id);
      }
    }, delayMs);
    timer.unref?.();
    this.timers.set(state.junction_id, timer);
  }

  private enrichState(state: JunctionState, nowMs: number): JunctionWithSimState {
    return {
      ...state,
      last_scores: computeAllPhaseScores(state, nowMs, this.timing),
      simulation: this.plc.getSimConfig(state.junction_id),
    };
  }

  private emitUpdate(state: JunctionState, auditEntries: AuditLogEntry[]): void {
    const enriched =
      'simulation' in state ? (state as JunctionWithSimState) : this.enrichState(state, this.nowFn());
    this.emit('junction:updated', {
      junction: enriched,
      auditEntries,
      timestamp: this.nowFn(),
    });
  }
}
