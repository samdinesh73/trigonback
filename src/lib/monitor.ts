import { prisma } from "./prisma.js";
import { broadcastSseEvent } from "./sse.js";

let isTickRunning = false;

/**
 * Background monitor running every 2 seconds.
 * - Detects active sessions with <= WARNING_MINUTES (default 5 mins) remaining.
 *   Marks warned5Min = true, inserts a persistent Notification for BOTH ends,
 *   and broadcasts a real-time SSE event to Staff + that specific Customer.
 * - Detects active sessions whose endTime <= now.
 *   Marks session COMPLETED, releases Console back to AVAILABLE, logs Notification,
 *   and broadcasts SSE expiry event.
 */
export async function checkActiveSessionsTick(): Promise<void> {
  if (isTickRunning) return;
  isTickRunning = true;

  try {
    const now = new Date();
    const warningSetting = await prisma.systemSetting.findUnique({
      where: { key: "WARNING_MINUTES" },
    });
    const warningMinutes = Number(warningSetting?.value ?? "5") || 5;
    const warningThresholdMs = warningMinutes * 60 * 1000;

    const activeSessions = await prisma.gamingSession.findMany({
      where: { status: "ACTIVE" },
      include: {
        customer: {
          select: { id: true, customerCode: true, name: true, phone: true },
        },
        console: {
          select: { id: true, name: true, type: true },
        },
      },
    });

    for (const session of activeSessions) {
      const remainingMs = session.endTime.getTime() - now.getTime();

      // 1. Handle Expired Sessions
      if (remainingMs <= 0) {
        await prisma.$transaction(async (tx) => {
          await tx.gamingSession.update({
            where: { id: session.id },
            data: {
              status: "COMPLETED",
              actualEndTime: now,
            },
          });

          await tx.console.update({
            where: { id: session.consoleId },
            data: { status: "AVAILABLE" },
          });

          await tx.notification.create({
            data: {
              sessionId: session.id,
              customerId: session.customerId,
              target: "BOTH",
              type: "SESSION_EXPIRED",
              title: `Session Ended: ${session.consoleId}`,
              message: `${session.customer.name}'s playtime on ${session.console.name} has finished.`,
            },
          });
        });

        broadcastSseEvent(
          "session_expired",
          {
            sessionId: session.id,
            sessionCode: session.sessionCode,
            consoleId: session.consoleId,
            customerId: session.customerId,
            customerName: session.customer.name,
            message: `${session.customer.name}'s session on ${session.consoleId} has ended.`,
          },
          session.customerId
        );
        continue;
      }

      // 2. Handle <= 5-Minute Warning Threshold
      if (remainingMs <= warningThresholdMs && !session.warned5Min) {
        const minsLeft = Math.max(1, Math.ceil(remainingMs / 60000));

        const notification = await prisma.$transaction(async (tx) => {
          await tx.gamingSession.update({
            where: { id: session.id },
            data: { warned5Min: true },
          });

          return tx.notification.create({
            data: {
              sessionId: session.id,
              customerId: session.customerId,
              target: "BOTH",
              type: "FIVE_MINUTE_WARNING",
              title: `${warningMinutes}-Minute Warning: ${session.consoleId}`,
              message: `${session.customer.name} has ${minsLeft} minute(s) remaining on ${session.console.name}.`,
            },
          });
        });

        broadcastSseEvent(
          "five_minute_warning",
          {
            notificationId: notification.id,
            sessionId: session.id,
            sessionCode: session.sessionCode,
            consoleId: session.consoleId,
            consoleName: session.console.name,
            customerId: session.customerId,
            customerCode: session.customer.customerCode,
            customerName: session.customer.name,
            endTime: session.endTime.toISOString(),
            remainingMs,
            title: notification.title,
            message: notification.message,
          },
          session.customerId
        );
      }
    }
  } catch (err) {
    // Avoid crashing server if MySQL is temporarily unavailable at boot
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("Can't reach database server")) {
      console.error("[Monitor] Error in session tick:", msg);
    }
  } finally {
    isTickRunning = false;
  }
}

export function startSessionMonitor(): NodeJS.Timeout {
  // Run immediately once, then every 2 seconds
  void checkActiveSessionsTick();
  return setInterval(() => {
    void checkActiveSessionsTick();
  }, 2000);
}
