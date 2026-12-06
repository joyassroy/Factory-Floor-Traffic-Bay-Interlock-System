import { ControllerAckInput, PendingControllerCommand } from '../domain/types.js';

export type SimulationProfile = 'AUTO_ACK' | 'MANUAL_ACK' | 'AUTO_NACK' | 'OFFLINE' | 'DELAYED_ACK';

export interface ControllerSimConfig {
  profile: SimulationProfile;
  delayMs: number;
}

export type AckReceiver = (ack: ControllerAckInput) => Promise<unknown>;

/**
 * Simulates physical PLC / signal hardware controllers per junction.
 * Commands are dispatched asynchronously and never block the HTTP or domain thread.
 */
export class SimulatedPlcControllerAdapter {
  private readonly simConfigs = new Map<string, ControllerSimConfig>();
  private readonly pendingTimers = new Map<string, NodeJS.Timeout>();
  private receiver: AckReceiver | null = null;

  bindAckReceiver(receiver: AckReceiver): void {
    this.receiver = receiver;
  }

  getSimConfig(junctionId: string): ControllerSimConfig {
    return this.simConfigs.get(junctionId) ?? { profile: 'AUTO_ACK', delayMs: 40 };
  }

  setSimConfig(junctionId: string, config: ControllerSimConfig): void {
    this.simConfigs.set(junctionId, config);
  }

  dispatchCommand(junctionId: string, command: PendingControllerCommand): void {
    const existing = this.pendingTimers.get(junctionId);
    if (existing) {
      clearTimeout(existing);
      this.pendingTimers.delete(junctionId);
    }

    const cfg = this.getSimConfig(junctionId);
    if (cfg.profile === 'MANUAL_ACK') {
      // Wait for explicit POST /api/controller/ack or watchdog timeout
      return;
    }

    if (cfg.profile === 'OFFLINE') {
      const timer = setTimeout(() => {
        this.pendingTimers.delete(junctionId);
        void this.receiver?.({
          junction_id: junctionId,
          command_id: command.command_id,
          status: 'OFFLINE',
          reason: 'Simulated PLC is OFFLINE',
        });
      }, 30);
      timer.unref?.();
      this.pendingTimers.set(junctionId, timer);
      return;
    }

    if (cfg.profile === 'AUTO_NACK') {
      const timer = setTimeout(() => {
        this.pendingTimers.delete(junctionId);
        void this.receiver?.({
          junction_id: junctionId,
          command_id: command.command_id,
          status: 'NACK',
          reason: 'Simulated PLC rejected command (NACK)',
        });
      }, 30);
      timer.unref?.();
      this.pendingTimers.set(junctionId, timer);
      return;
    }

    const delayMs = cfg.profile === 'DELAYED_ACK' ? Math.max(0, cfg.delayMs) : 35;
    const timer = setTimeout(() => {
      this.pendingTimers.delete(junctionId);
      void this.receiver?.({
        junction_id: junctionId,
        command_id: command.command_id,
        status: 'ACK',
        actual_signals: { ...command.target_signals },
      });
    }, delayMs);
    timer.unref?.();
    this.pendingTimers.set(junctionId, timer);
  }

  shutdown(): void {
    for (const timer of this.pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();
  }
}
