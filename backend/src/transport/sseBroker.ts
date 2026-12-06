import type { Response } from 'express';

export interface SseClient {
  id: string;
  junctionFilter: string | null;
  res: Response;
}

/**
 * Broadcasts real-time junction state updates and audit entries via Server-Sent Events (SSE).
 */
export class SseBroker {
  private readonly clients = new Map<string, SseClient>();
  private counter = 0;

  addClient(res: Response, junctionFilter: string | null): string {
    const id = `sse-${++this.counter}`;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    this.clients.set(id, { id, junctionFilter, res });
    this.sendToClient(res, 'connected', { client_id: id, timestamp: Date.now() });

    const heartbeat = setInterval(() => {
      if (!this.clients.has(id)) {
        clearInterval(heartbeat);
        return;
      }
      res.write(': heartbeat\n\n');
    }, 15000);
    heartbeat.unref?.();

    res.on('close', () => {
      clearInterval(heartbeat);
      this.clients.delete(id);
    });

    return id;
  }

  broadcast(eventName: string, junctionId: string, payload: unknown): void {
    for (const client of this.clients.values()) {
      if (!client.junctionFilter || client.junctionFilter === junctionId) {
        this.sendToClient(client.res, eventName, payload);
      }
    }
  }

  closeAll(): void {
    for (const client of this.clients.values()) {
      client.res.end();
    }
    this.clients.clear();
  }

  private sendToClient(res: Response, eventName: string, payload: unknown): void {
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      // Connection closed; cleanup handled by 'close' listener
    }
  }
}
