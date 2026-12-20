export const PTY_TICKET_LIFETIME_MS = 30_000;

interface PtyTicket {
  connectionId: string;
  expiresAt: number;
}

/**
 * Holds single-use tickets that let a browser open one `/pty` websocket. A browser cannot set an
 * `Authorization` header on a websocket, so it sends a ticket in the URL instead of the token.
 */
export class PtyTicketStore {
  private readonly tickets = new Map<string, PtyTicket>();

  create(connectionId: string): string {
    this.pruneExpired();
    const ticket = crypto.randomUUID();
    this.tickets.set(ticket, { connectionId, expiresAt: Date.now() + PTY_TICKET_LIFETIME_MS });
    return ticket;
  }

  isValid(ticket: string, connectionId: string): boolean {
    this.pruneExpired();
    return this.tickets.get(ticket)?.connectionId === connectionId;
  }

  consume(ticket: string): void {
    this.tickets.delete(ticket);
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [ticket, { expiresAt }] of this.tickets) {
      if (expiresAt <= now) {
        this.tickets.delete(ticket);
      }
    }
  }
}
