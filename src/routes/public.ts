import { Router } from "express";
import { prisma } from "../lib/prisma.js";

const router = Router();

// Public customer landing page status: shows which PS5/PS4 stations are free
// and when occupied stations become free (no private customer details exposed).
router.get("/lounge-status", async (_req, res) => {
  try {
    const [consoles, activeSessions, settings, pendingBookings] =
      await Promise.all([
        prisma.console.findMany({
          where: { isActive: true },
          orderBy: { id: "asc" },
        }),
        prisma.gamingSession.findMany({
          where: { status: "ACTIVE" },
          select: {
            consoleId: true,
            checkInTime: true,
            endTime: true,
            durationMins: true,
          },
        }),
        prisma.systemSetting.findMany(),
        prisma.preBooking
          .groupBy({
            by: ["consoleId"],
            where: { status: { in: ["PENDING", "CONFIRMED"] } },
            _count: { id: true },
          })
          .catch(() => []),
      ]);

    const activeByConsole = new Map(
      activeSessions.map((s) => [s.consoleId, s])
    );
    const pendingCountMap = new Map(
      pendingBookings.map((b) => [b.consoleId, b._count.id])
    );
    const settingsMap = Object.fromEntries(
      settings.map((s) => [s.key, s.value])
    );

    const publicConsoles = consoles.map((c) => {
      const active = activeByConsole.get(c.id);
      return {
        id: c.id,
        name: c.name,
        type: c.type,
        status: c.status,
        hourlyRate: c.hourlyRate,
        pendingBookingsCount: pendingCountMap.get(c.id) ?? 0,
        activeUntil: active ? active.endTime.toISOString() : null,
      };
    });

    res.json({
      serverTime: new Date().toISOString(),
      rates: {
        PS5: Number(settingsMap.PS5_HOURLY_RATE ?? 150),
        PS4: Number(settingsMap.PS4_HOURLY_RATE ?? 100),
      },
      consoles: publicConsoles,
    });
  } catch (err) {
    console.error("GET /public/lounge-status error:", err);
    res.status(500).json({
      error:
        err instanceof Error ? err.message : "Failed to load lounge availability",
    });
  }
});

export default router;
