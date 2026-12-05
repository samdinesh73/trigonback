import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import { AuthenticatedRequest, requireAuth } from "../lib/auth.js";
import { broadcastSseEvent } from "../lib/sse.js";

const router = Router();

function generateSessionCode(): string {
  return `SES-${Math.floor(10000 + Math.random() * 90000)}`;
}

// Start a new Gaming Session (Attendant or Admin after scanning QR)
router.post(
  "/",
  requireAuth(["ATTENDANT", "ADMIN"]),
  async (req: AuthenticatedRequest, res) => {
    try {
      const customerId = Number(req.body?.customerId);
      const consoleId = String(req.body?.consoleId ?? "").trim();
      const durationMins = Number(req.body?.durationMins);
      const checkInTimeInput = req.body?.checkInTime
        ? new Date(req.body.checkInTime)
        : new Date();

      if (!customerId || !consoleId || !Number.isFinite(durationMins) || durationMins <= 0) {
        res.status(400).json({
          error: "Valid customerId, consoleId, and durationMins (> 0) are required.",
        });
        return;
      }

      const checkInTime = Number.isNaN(checkInTimeInput.getTime())
        ? new Date()
        : checkInTimeInput;
      const endTime = new Date(
        checkInTime.getTime() + Math.round(durationMins * 60 * 1000)
      );

      const result = await prisma.$transaction(async (tx) => {
        const customer = await tx.customer.findUnique({
          where: { id: customerId },
        });
        if (!customer) {
          throw new Error("CUSTOMER_NOT_FOUND");
        }

        const existingActive = await tx.gamingSession.findFirst({
          where: { customerId, status: "ACTIVE" },
        });
        if (existingActive) {
          throw new Error(`CUSTOMER_ACTIVE:${existingActive.consoleId}`);
        }

        const consoleObj = await tx.console.findUnique({
          where: { id: consoleId },
        });
        if (!consoleObj || !consoleObj.isActive) {
          throw new Error("CONSOLE_NOT_FOUND");
        }
        if (consoleObj.status !== "AVAILABLE") {
          throw new Error(`CONSOLE_UNAVAILABLE:${consoleObj.status}`);
        }

        const totalPrice = Math.round(
          (durationMins / 60) * consoleObj.hourlyRate
        );

        const session = await tx.gamingSession.create({
          data: {
            sessionCode: generateSessionCode(),
            customerId: customer.id,
            consoleId: consoleObj.id,
            attendantId: req.user?.sub ?? null,
            checkInTime,
            endTime,
            durationMins,
            hourlyRate: consoleObj.hourlyRate,
            totalPrice,
            status: "ACTIVE",
          },
          include: {
            customer: {
              select: { id: true, customerCode: true, name: true, phone: true },
            },
            console: { select: { id: true, name: true, type: true } },
          },
        });

        await tx.console.update({
          where: { id: consoleObj.id },
          data: { status: "OCCUPIED" },
        });

        await tx.notification.create({
          data: {
            sessionId: session.id,
            customerId: customer.id,
            target: "BOTH",
            type: "SESSION_STARTED",
            title: `Session Started: ${consoleObj.id}`,
            message: `${customer.name} checked in on ${consoleObj.name} for ${durationMins} mins.`,
          },
        });

        return session;
      });

      broadcastSseEvent(
        "session_started",
        {
          sessionId: result.id,
          sessionCode: result.sessionCode,
          consoleId: result.consoleId,
          customerId: result.customerId,
          customerName: result.customer.name,
          endTime: result.endTime.toISOString(),
        },
        result.customerId
      );

      res.status(201).json({ session: result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (msg === "CUSTOMER_NOT_FOUND") {
        res.status(404).json({ error: "Customer not found." });
        return;
      }
      if (msg.startsWith("CUSTOMER_ACTIVE:")) {
        res.status(409).json({
          error: `Customer is already active on ${msg.split(":")[1]}.`,
        });
        return;
      }
      if (msg === "CONSOLE_NOT_FOUND") {
        res.status(404).json({ error: "Selected console does not exist." });
        return;
      }
      if (msg.startsWith("CONSOLE_UNAVAILABLE:")) {
        res.status(409).json({
          error: `Selected console is currently ${msg.split(":")[1]}.`,
        });
        return;
      }
      console.error("POST /sessions error:", err);
      res.status(500).json({ error: "Failed to start gaming session" });
    }
  }
);

// Quick 5m15s Demo Session (triggers 5-min alarm in 15 seconds)
router.post(
  "/quick-demo",
  requireAuth(["ATTENDANT", "ADMIN"]),
  async (req: AuthenticatedRequest, res) => {
    try {
      const availConsole = await prisma.console.findFirst({
        where: { status: "AVAILABLE", isActive: true },
        orderBy: { id: "asc" },
      });

      if (!availConsole) {
        res.status(409).json({
          error: "All consoles are occupied or in maintenance.",
        });
        return;
      }

      const activeCustomerIds = (
        await prisma.gamingSession.findMany({
          where: { status: "ACTIVE" },
          select: { customerId: true },
        })
      ).map((s) => s.customerId);

      const idleCustomer = await prisma.customer.findFirst({
        where: activeCustomerIds.length
          ? { id: { notIn: activeCustomerIds } }
          : undefined,
        orderBy: { id: "asc" },
      });

      if (!idleCustomer) {
        res.status(409).json({
          error: "No idle registered customer available for demo.",
        });
        return;
      }

      const durationMins = 5.25; // 5m 15s
      const checkInTime = new Date();
      const endTime = new Date(
        checkInTime.getTime() + Math.round(durationMins * 60 * 1000)
      );
      const totalPrice = Math.round(
        (durationMins / 60) * availConsole.hourlyRate
      );

      const session = await prisma.$transaction(async (tx) => {
        const created = await tx.gamingSession.create({
          data: {
            sessionCode: generateSessionCode(),
            customerId: idleCustomer.id,
            consoleId: availConsole.id,
            attendantId: req.user?.sub ?? null,
            checkInTime,
            endTime,
            durationMins,
            hourlyRate: availConsole.hourlyRate,
            totalPrice,
            status: "ACTIVE",
          },
          include: {
            customer: {
              select: { id: true, customerCode: true, name: true, phone: true },
            },
            console: { select: { id: true, name: true, type: true } },
          },
        });

        await tx.console.update({
          where: { id: availConsole.id },
          data: { status: "OCCUPIED" },
        });

        await tx.notification.create({
          data: {
            sessionId: created.id,
            customerId: idleCustomer.id,
            target: "BOTH",
            type: "SESSION_STARTED",
            title: `Demo Started: ${availConsole.id}`,
            message: `5m 15s test session started for ${idleCustomer.name}. 5-minute alarm fires in 15 seconds.`,
          },
        });

        return created;
      });

      broadcastSseEvent(
        "session_started",
        {
          sessionId: session.id,
          sessionCode: session.sessionCode,
          consoleId: session.consoleId,
          customerId: session.customerId,
          customerName: session.customer.name,
          endTime: session.endTime.toISOString(),
        },
        session.customerId
      );

      res.status(201).json({ session });
    } catch (err) {
      console.error("POST /sessions/quick-demo error:", err);
      res.status(500).json({ error: "Failed to launch quick demo" });
    }
  }
);

// Extend active session (+30m, +60m, etc.)
router.post(
  "/:id/extend",
  requireAuth(["ATTENDANT", "ADMIN"]),
  async (req, res) => {
    try {
      const id = Number(req.params.id);
      const extraMins = Number(req.body?.extraMins);
      if (!id || !Number.isFinite(extraMins) || extraMins <= 0) {
        res.status(400).json({ error: "Valid extraMins (> 0) is required." });
        return;
      }

      const existing = await prisma.gamingSession.findUnique({
        where: { id },
        include: { customer: true },
      });
      if (!existing || existing.status !== "ACTIVE") {
        res.status(404).json({ error: "Active session not found." });
        return;
      }

      const extraCost = Math.round((extraMins / 60) * existing.hourlyRate);
      const nextEndTime = new Date(
        existing.endTime.getTime() + Math.round(extraMins * 60 * 1000)
      );

      const updated = await prisma.gamingSession.update({
        where: { id },
        data: {
          endTime: nextEndTime,
          durationMins: existing.durationMins + extraMins,
          totalPrice: existing.totalPrice + extraCost,
          warned5Min: false,
          alarmAcknowledged: false,
        },
        include: {
          customer: {
            select: { id: true, customerCode: true, name: true, phone: true },
          },
          console: { select: { id: true, name: true, type: true } },
        },
      });

      broadcastSseEvent(
        "session_updated",
        {
          sessionId: updated.id,
          consoleId: updated.consoleId,
          customerId: updated.customerId,
          extraMins,
          endTime: updated.endTime.toISOString(),
        },
        updated.customerId
      );

      res.json({ session: updated });
    } catch (err) {
      console.error("POST /sessions/:id/extend error:", err);
      res.status(500).json({ error: "Failed to extend session" });
    }
  }
);

// End active session early
router.post(
  "/:id/end",
  requireAuth(["ATTENDANT", "ADMIN"]),
  async (req, res) => {
    try {
      const id = Number(req.params.id);
      const existing = await prisma.gamingSession.findUnique({
        where: { id },
        include: { customer: true },
      });

      if (!existing || existing.status !== "ACTIVE") {
        res.status(404).json({ error: "Active session not found." });
        return;
      }

      const now = new Date();
      const updated = await prisma.$transaction(async (tx) => {
        const s = await tx.gamingSession.update({
          where: { id },
          data: {
            status: "COMPLETED",
            actualEndTime: now,
          },
        });

        await tx.console.update({
          where: { id: existing.consoleId },
          data: { status: "AVAILABLE" },
        });

        return s;
      });

      broadcastSseEvent(
        "session_ended",
        {
          sessionId: updated.id,
          consoleId: updated.consoleId,
          customerId: updated.customerId,
          customerName: existing.customer.name,
        },
        updated.customerId
      );

      res.json({ session: updated });
    } catch (err) {
      console.error("POST /sessions/:id/end error:", err);
      res.status(500).json({ error: "Failed to end session" });
    }
  }
);

// Acknowledge / Silence 5-minute alarm (Allowed for Customer or Staff)
router.post(
  "/:id/acknowledge",
  requireAuth(["CUSTOMER", "ATTENDANT", "ADMIN"]),
  async (req: AuthenticatedRequest, res) => {
    try {
      const id = Number(req.params.id);
      const existing = await prisma.gamingSession.findUnique({ where: { id } });
      if (!existing) {
        res.status(404).json({ error: "Session not found." });
        return;
      }

      if (
        req.user?.role === "CUSTOMER" &&
        existing.customerId !== req.user.sub
      ) {
        res.status(403).json({ error: "Not authorized for this session." });
        return;
      }

      await prisma.$transaction(async (tx) => {
        await tx.gamingSession.update({
          where: { id },
          data: { alarmAcknowledged: true },
        });

        await tx.notification.updateMany({
          where: { sessionId: id },
          data:
            req.user?.role === "CUSTOMER"
              ? { isReadCustomer: true }
              : { isReadAttendant: true },
        });
      });

      broadcastSseEvent(
        "alarm_acknowledged",
        {
          sessionId: id,
          consoleId: existing.consoleId,
          byRole: req.user?.role,
        },
        existing.customerId
      );

      res.json({ acknowledged: true });
    } catch (err) {
      console.error("POST /sessions/:id/acknowledge error:", err);
      res.status(500).json({ error: "Failed to acknowledge alarm" });
    }
  }
);

export default router;
