import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import { requireAuth } from "../lib/auth.js";
import { broadcastSseEvent } from "../lib/sse.js";

const router = Router();

// Get all consoles (2 PS5 + 4 PS4) + active session details + rates
router.get("/", requireAuth(["ATTENDANT", "ADMIN"]), async (_req, res) => {
  try {
    const [consoles, activeSessions, settings] = await Promise.all([
      prisma.console.findMany({ orderBy: { id: "asc" } }),
      prisma.gamingSession.findMany({
        where: { status: "ACTIVE" },
        include: {
          customer: {
            select: {
              id: true,
              customerCode: true,
              name: true,
              phone: true,
            },
          },
        },
      }),
      prisma.systemSetting.findMany(),
    ]);

    const settingsMap = Object.fromEntries(
      settings.map((s) => [s.key, s.value])
    );

    const activeByConsole = new Map(
      activeSessions.map((s) => [s.consoleId, s])
    );

    const enrichedConsoles = consoles.map((c) => ({
      ...c,
      activeSession: activeByConsole.get(c.id) ?? null,
    }));

    res.json({
      serverTime: new Date().toISOString(),
      rates: {
        PS5: Number(settingsMap.PS5_HOURLY_RATE ?? 150),
        PS4: Number(settingsMap.PS4_HOURLY_RATE ?? 100),
      },
      warningMinutes: Number(settingsMap.WARNING_MINUTES ?? 5),
      consoles: enrichedConsoles,
    });
  } catch (err) {
    console.error("GET /consoles error:", err);
    res.status(500).json({ error: "Failed to fetch consoles" });
  }
});

// Admin: Update PS5 & PS4 hourly rates and warning threshold
router.put("/rates", requireAuth(["ADMIN"]), async (req, res) => {
  try {
    const ps5Rate = Number(req.body?.ps5Rate);
    const ps4Rate = Number(req.body?.ps4Rate);
    const warningMinutes = req.body?.warningMinutes
      ? Number(req.body.warningMinutes)
      : undefined;

    if (!Number.isFinite(ps5Rate) || ps5Rate <= 0) {
      res.status(400).json({ error: "Valid PS5 hourly rate is required." });
      return;
    }
    if (!Number.isFinite(ps4Rate) || ps4Rate <= 0) {
      res.status(400).json({ error: "Valid PS4 hourly rate is required." });
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.systemSetting.upsert({
        where: { key: "PS5_HOURLY_RATE" },
        update: { value: String(Math.round(ps5Rate)) },
        create: { key: "PS5_HOURLY_RATE", value: String(Math.round(ps5Rate)) },
      });

      await tx.systemSetting.upsert({
        where: { key: "PS4_HOURLY_RATE" },
        update: { value: String(Math.round(ps4Rate)) },
        create: { key: "PS4_HOURLY_RATE", value: String(Math.round(ps4Rate)) },
      });

      if (warningMinutes && warningMinutes >= 1 && warningMinutes <= 30) {
        await tx.systemSetting.upsert({
          where: { key: "WARNING_MINUTES" },
          update: { value: String(Math.round(warningMinutes)) },
          create: {
            key: "WARNING_MINUTES",
            value: String(Math.round(warningMinutes)),
          },
        });
      }

      await tx.console.updateMany({
        where: { type: "PS5" },
        data: { hourlyRate: Math.round(ps5Rate) },
      });
      await tx.console.updateMany({
        where: { type: "PS4" },
        data: { hourlyRate: Math.round(ps4Rate) },
      });
    });

    broadcastSseEvent("rates_updated", {
      ps5Rate: Math.round(ps5Rate),
      ps4Rate: Math.round(ps4Rate),
    });

    res.json({
      message: "Pricing updated successfully",
      rates: { PS5: Math.round(ps5Rate), PS4: Math.round(ps4Rate) },
    });
  } catch (err) {
    console.error("PUT /consoles/rates error:", err);
    res.status(500).json({ error: "Failed to update rates" });
  }
});

// Admin: Toggle console maintenance status
router.patch(
  "/:id/maintenance",
  requireAuth(["ADMIN"]),
  async (req, res) => {
    try {
      const id = String(req.params.id);
      const consoleObj = await prisma.console.findUnique({ where: { id } });
      if (!consoleObj) {
        res.status(404).json({ error: "Console not found" });
        return;
      }
      if (consoleObj.status === "OCCUPIED") {
        res.status(409).json({
          error: "Cannot put an occupied console into maintenance. End the session first.",
        });
        return;
      }

      const nextStatus =
        consoleObj.status === "MAINTENANCE" ? "AVAILABLE" : "MAINTENANCE";

      const updated = await prisma.console.update({
        where: { id },
        data: { status: nextStatus },
      });

      broadcastSseEvent("console_updated", {
        consoleId: updated.id,
        status: updated.status,
      });

      res.json({ console: updated });
    } catch (err) {
      console.error("PATCH /consoles/:id/maintenance error:", err);
      res.status(500).json({ error: "Failed to update console status" });
    }
  }
);

export default router;
