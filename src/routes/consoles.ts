import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import { requireAuth } from "../lib/auth.js";
import { broadcastSseEvent } from "../lib/sse.js";

const router = Router();

// Get all active consoles + active session details + rates
router.get("/", requireAuth(["ATTENDANT", "ADMIN"]), async (_req, res) => {
  try {
    const [consoles, activeSessions, settings] = await Promise.all([
      prisma.console.findMany({
        where: { isActive: true },
        orderBy: { id: "asc" },
      }),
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

// Admin: Add a new console station (or reactivate an archived station ID)
router.post("/", requireAuth(["ADMIN"]), async (req, res) => {
  try {
    const rawType = String(req.body?.type ?? "").trim().toUpperCase();
    if (rawType !== "PS5" && rawType !== "PS4") {
      res.status(400).json({ error: "Console type must be PS5 or PS4." });
      return;
    }
    const type = rawType as "PS5" | "PS4";

    const rawId = String(req.body?.id ?? "")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, "");

    let id = rawId;
    if (!id) {
      const existingSameType = await prisma.console.findMany({
        where: { type },
        select: { id: true },
      });
      let nextNum = existingSameType.length + 1;
      const used = new Set(existingSameType.map((c) => c.id));
      while (used.has(`${type}-${String(nextNum).padStart(2, "0")}`)) {
        nextNum += 1;
      }
      id = `${type}-${String(nextNum).padStart(2, "0")}`;
    }

    const nameInput = String(req.body?.name ?? "").trim();
    const name = nameInput || `${type} Station ${id.replace(`${type}-`, "")}`;

    const settingKey =
      type === "PS5" ? "PS5_HOURLY_RATE" : "PS4_HOURLY_RATE";
    const defaultRateSetting = await prisma.systemSetting.findUnique({
      where: { key: settingKey },
    });
    const fallbackRate = Number(
      defaultRateSetting?.value ?? (type === "PS5" ? 150 : 100)
    );
    const rateInput = Number(req.body?.hourlyRate);
    const hourlyRate =
      Number.isFinite(rateInput) && rateInput > 0
        ? Math.round(rateInput)
        : fallbackRate;

    const existing = await prisma.console.findUnique({ where: { id } });
    if (existing && existing.isActive) {
      res.status(409).json({ error: `Console ${id} already exists.` });
      return;
    }

    const consoleObj = existing
      ? await prisma.console.update({
          where: { id },
          data: {
            name,
            type,
            hourlyRate,
            status: "AVAILABLE",
            isActive: true,
          },
        })
      : await prisma.console.create({
          data: {
            id,
            name,
            type,
            hourlyRate,
            status: "AVAILABLE",
            isActive: true,
          },
        });

    broadcastSseEvent("console_updated", {
      consoleId: consoleObj.id,
      status: consoleObj.status,
      action: "added",
    });

    res.status(201).json({ console: consoleObj });
  } catch (err) {
    console.error("POST /consoles error:", err);
    res.status(500).json({ error: "Failed to add console" });
  }
});

// Admin: Remove a console station (hard deletes if unused; archives if it has historical logs)
router.delete("/:id", requireAuth(["ADMIN"]), async (req, res) => {
  try {
    const id = String(req.params.id).trim();
    const consoleObj = await prisma.console.findUnique({ where: { id } });
    if (!consoleObj || !consoleObj.isActive) {
      res.status(404).json({ error: "Console not found." });
      return;
    }

    if (consoleObj.status === "OCCUPIED") {
      res.status(409).json({
        error: "Cannot remove an occupied console. End the active session first.",
      });
      return;
    }

    const [activeSessions, pendingBookings, totalSessions, totalBookings] =
      await Promise.all([
        prisma.gamingSession.count({
          where: { consoleId: id, status: "ACTIVE" },
        }),
        prisma.preBooking.count({
          where: { consoleId: id, status: { in: ["PENDING", "CONFIRMED"] } },
        }),
        prisma.gamingSession.count({ where: { consoleId: id } }),
        prisma.preBooking.count({ where: { consoleId: id } }),
      ]);

    if (activeSessions > 0) {
      res.status(409).json({
        error: "Cannot remove console while a session is active.",
      });
      return;
    }

    if (pendingBookings > 0) {
      res.status(409).json({
        error:
          "Cannot remove console with pending or confirmed pre-bookings. Cancel or reassign them first.",
      });
      return;
    }

    if (totalSessions === 0 && totalBookings === 0) {
      await prisma.console.delete({ where: { id } });
    } else {
      await prisma.console.update({
        where: { id },
        data: { isActive: false, status: "MAINTENANCE" },
      });
    }

    broadcastSseEvent("console_updated", {
      consoleId: id,
      action: "removed",
    });

    res.json({
      removed: true,
      id,
      archived: totalSessions > 0 || totalBookings > 0,
    });
  } catch (err) {
    console.error("DELETE /consoles/:id error:", err);
    res.status(500).json({ error: "Failed to remove console" });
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
        where: { type: "PS5", isActive: true },
        data: { hourlyRate: Math.round(ps5Rate) },
      });
      await tx.console.updateMany({
        where: { type: "PS4", isActive: true },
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
      if (!consoleObj || !consoleObj.isActive) {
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
