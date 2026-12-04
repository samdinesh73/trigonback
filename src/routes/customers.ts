import { Router } from "express";
import crypto from "node:crypto";
import { prisma } from "../lib/prisma.js";
import {
  AuthenticatedRequest,
  hashPassword,
  requireAuth,
} from "../lib/auth.js";

const router = Router();

// Customer Portal: Live Dashboard (QR Pass, Active Session Countdown, History, Notifications)
router.get(
  "/my-dashboard",
  requireAuth(["CUSTOMER"]),
  async (req: AuthenticatedRequest, res) => {
    try {
      const customerId = req.user!.sub;

      const [customer, sessions, notifications] = await Promise.all([
        prisma.customer.findUnique({
          where: { id: customerId },
          select: {
            id: true,
            customerCode: true,
            name: true,
            phone: true,
            qrToken: true,
            createdAt: true,
          },
        }),
        prisma.gamingSession.findMany({
          where: { customerId },
          orderBy: { checkInTime: "desc" },
          include: {
            console: { select: { id: true, name: true, type: true } },
          },
        }),
        prisma.notification.findMany({
          where: {
            customerId,
            target: { in: ["BOTH", "CUSTOMER"] },
          },
          orderBy: { createdAt: "desc" },
          take: 15,
        }),
      ]);

      if (!customer) {
        res.status(404).json({ error: "Customer not found" });
        return;
      }

      const activeSession = sessions.find((s) => s.status === "ACTIVE") ?? null;

      res.json({
        serverTime: new Date().toISOString(),
        customer,
        activeSession,
        sessions,
        notifications,
      });
    } catch (err) {
      console.error("GET /customers/my-dashboard error:", err);
      res.status(500).json({ error: "Failed to load player dashboard" });
    }
  }
);

// Staff (Attendant / Admin): List & search customers
router.get("/", requireAuth(["ATTENDANT", "ADMIN"]), async (req, res) => {
  try {
    const q = String(req.query.q ?? "").trim();

    const customers = await prisma.customer.findMany({
      where: q
        ? {
            OR: [
              { name: { contains: q } },
              { customerCode: { contains: q } },
              { phone: { contains: q } },
            ],
          }
        : undefined,
      orderBy: { id: "asc" },
      select: {
        id: true,
        customerCode: true,
        name: true,
        phone: true,
        qrToken: true,
        createdAt: true,
        sessions: {
          where: { status: "ACTIVE" },
          select: { id: true, consoleId: true, endTime: true },
        },
        _count: {
          select: { sessions: true },
        },
      },
    });

    res.json({ customers });
  } catch (err) {
    console.error("GET /customers error:", err);
    res.status(500).json({ error: "Failed to fetch customers" });
  }
});

// Staff (Attendant / Admin): Register walk-in customer
router.post("/", requireAuth(["ATTENDANT", "ADMIN"]), async (req, res) => {
  try {
    const name = String(req.body?.name ?? "").trim();
    const phone = String(req.body?.phone ?? "").trim();
    const password = String(req.body?.password ?? "player123").trim();

    if (!name || !phone) {
      res.status(400).json({ error: "Name and phone number are required." });
      return;
    }

    const existing = await prisma.customer.findUnique({ where: { phone } });
    if (existing) {
      res.status(409).json({
        error: `Phone number already registered under ${existing.name} (${existing.customerCode}).`,
      });
      return;
    }

    const count = await prisma.customer.count();
    const customerCode = `CUST-${1001 + count}`;
    const qrToken = crypto.randomBytes(12).toString("hex");
    const passwordHash = await hashPassword(password || "player123");

    const customer = await prisma.customer.create({
      data: {
        customerCode,
        name,
        phone,
        passwordHash,
        qrToken,
      },
      select: {
        id: true,
        customerCode: true,
        name: true,
        phone: true,
        qrToken: true,
        createdAt: true,
      },
    });

    res.status(201).json({ customer });
  } catch (err) {
    console.error("POST /customers error:", err);
    res.status(500).json({ error: "Failed to register customer" });
  }
});

// Attendant: Scan Customer QR Code -> validates customer & marks check-in timestamp
router.post(
  "/scan-qr",
  requireAuth(["ATTENDANT", "ADMIN"]),
  async (req, res) => {
    try {
      const rawPayload = String(req.body?.payload ?? "").trim();
      if (!rawPayload) {
        res.status(400).json({ error: "QR payload or Customer ID is required." });
        return;
      }

      let customerCode: string | null = null;
      let qrToken: string | null = null;

      try {
        const parsed = JSON.parse(rawPayload) as {
          customerCode?: string;
          customerId?: string;
          qrToken?: string;
        };
        customerCode = parsed.customerCode ?? parsed.customerId ?? null;
        qrToken = parsed.qrToken ?? null;
      } catch {
        // Plain text fallback (CUST-1001 or phone number or qrToken)
        customerCode = rawPayload;
      }

      const customer = await prisma.customer.findFirst({
        where: {
          OR: [
            ...(customerCode
              ? [
                  { customerCode: customerCode.toUpperCase() },
                  { phone: customerCode },
                ]
              : []),
            ...(qrToken ? [{ qrToken }] : [{ qrToken: rawPayload }]),
          ],
        },
        select: {
          id: true,
          customerCode: true,
          name: true,
          phone: true,
          qrToken: true,
        },
      });

      if (!customer) {
        res.status(404).json({
          error: `No registered player found for "${rawPayload}".`,
        });
        return;
      }

      if (qrToken && customer.qrToken !== qrToken) {
        res.status(400).json({
          error: "QR security token mismatch. Ask player to refresh their pass.",
        });
        return;
      }

      const activeSession = await prisma.gamingSession.findFirst({
        where: { customerId: customer.id, status: "ACTIVE" },
      });

      if (activeSession) {
        res.status(409).json({
          error: `${customer.name} already has an active session on ${activeSession.consoleId}.`,
          activeSession,
        });
        return;
      }

      res.json({
        verified: true,
        markedCheckInTime: new Date().toISOString(),
        customer,
      });
    } catch (err) {
      console.error("POST /customers/scan-qr error:", err);
      res.status(500).json({ error: "Failed to verify QR code" });
    }
  }
);

export default router;
