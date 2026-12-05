import type { Response } from "express";

export type SseChannel = "STAFF" | "CUSTOMER" | "PUBLIC";

interface SseClient {
  id: string;
  res: Response;
  channel: SseChannel;
  customerId?: number;
}

const clients = new Map<string, SseClient>();

export function registerSseClient(
  res: Response,
  channel: SseChannel,
  customerId?: number
): string {
  const id = `${channel}-${customerId ?? "staff"}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  clients.set(id, { id, res, channel, customerId });

  // Send initial handshake event
  res.write(
    `event: connected\ndata: ${JSON.stringify({ id, channel, customerId })}\n\n`
  );

  return id;
}

export function removeSseClient(id: string): void {
  clients.delete(id);
}

const PUBLIC_SAFE_EVENTS = new Set([
  "session_started",
  "session_updated",
  "session_ended",
  "session_expired",
  "console_updated",
  "rates_updated",
  "booking_created",
  "booking_confirmed",
  "booking_started",
  "booking_cancelled",
]);

export function broadcastSseEvent(
  eventName: string,
  payload: Record<string, unknown>,
  targetCustomerId?: number
): void {
  const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;

  for (const client of clients.values()) {
    try {
      if (client.channel === "STAFF") {
        client.res.write(serialized);
      } else if (
        client.channel === "CUSTOMER" &&
        (!targetCustomerId || client.customerId === targetCustomerId)
      ) {
        client.res.write(serialized);
      } else if (
        client.channel === "PUBLIC" &&
        PUBLIC_SAFE_EVENTS.has(eventName)
      ) {
        const publicPayload = `event: ${eventName}\ndata: ${JSON.stringify({
          consoleId: payload.consoleId,
          status: payload.status,
        })}\n\n`;
        client.res.write(publicPayload);
      }
    } catch {
      clients.delete(client.id);
    }
  }
}
