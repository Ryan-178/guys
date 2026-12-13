import type { ChannelSink } from '../agent/router.js';

interface Client {
  write(chunk: string): void;
}

/**
 * 网页端回写通道。
 * 它同时承担 SSE 广播：既推送「结论」这种人类可读消息，也推送内核状态变更。
 */
export class WebSink implements ChannelSink {
  readonly kind = 'http' as const;
  private clients = new Set<Client>();

  attach(client: Client): () => void {
    this.clients.add(client);
    return () => this.clients.delete(client);
  }

  get size(): number {
    return this.clients.size;
  }

  broadcast(event: string, data: unknown): void {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of this.clients) {
      try {
        c.write(payload);
      } catch {
        this.clients.delete(c);
      }
    }
  }

  async send(threadKey: string, text: string): Promise<void> {
    this.broadcast('message', { threadKey, text, at: Date.now() });
  }
}
