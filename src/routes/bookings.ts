import { Router } from "express";
import crypto from "node:crypto";
import { prisma } from "../lib/prisma.js";
import {
  AuthenticatedRequest,
  extractBearerOrQueryToken,
  hashPassword,
  requireAuth,
  signToken,
  verifyPassword,
  verifyToken,
} from "../lib/auth.js";
import { broadcastSseEvent } from "../lib/sse.js";

const router = Router();

function generateBookingCode(): string {
  return `BK-${Math.floor(10000 + Math.random() * 90000)}`;
}

function generateSessionCode(): string {
  return `SES-${Math.floor(10000 + Math.random() * 90000)}`;
}

function formatDurationText(mins: number): string {
  if (mins === 60) return "1 hour";
  if (mins % 60 === 0) return `${mins / 60} hours`;
  return `${mins} mins`;
}

function buildWhatsAppConfirmation(params: {
  phone: string;
  customerName: string;
  bookingCode: string;
  consoleId: string;
  consoleName: string;
  durationMins: number;
  slotTime?: Date | null;
}): { whatsappUrl: string; whatsappMessage: string } {
  const digitsOnly = params.phone.replace(/\D/g, "");
  const normalizedPhone =
    digitsOnly.length === 10 ? `91${digitsOnly}` : digitsOnly;

  const timeText = params.slotTime
    ? params.slotTime.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      })
    : "today";

  const whatsappMessage = `Hi ${params.customerName}, your slot booking (${params.bookingCode}) is confirmed today at ${timeText} with ${params.consoleId} (${params.consoleName}) for ${formatDurationText(params.durationMins)}. Please arrive on time at Trigon Gaming!`;
  const whatsappUrl = `https://wa.me/${normalizedPhone}?text=${encodeURIComponent(
    whatsappMessage
  )}`;

  return { whatsappUrl, whatsappMessage };
}

// Customer: Create a pre-booking (supports logged-in Customer JWT OR inline Name/Phone/Password)
router.post("/", async (req, res) => {
  try {
    const consoleId = String(req.body?.consoleId ?? "").trim();
    const durationMins = Number(req.body?.durationMins);
    const notes = req.body?.notes
      ? String(req.body.notes).trim().slice(0, 250)
      : null;
    const preferredTimeRaw = req.body?.preferredTime
      ? new Date(req.body.preferredTime)
      : null;
    const preferredTime =
      preferredTimeRaw && !Number.isNaN(preferredTimeRaw.getTime())
        ? preferredTimeRaw
        : null;

    if (!consoleId || !Number.isFinite(durationMins) || durationMins <= 0) {
      res.status(400).json({
        error: "Please select a console station and valid duration.",
      });
      return;
    }

    const consoleObj = await prisma.console.findUnique({
      where: { id: consoleId },
    });
    if (!consoleObj || !consoleObj.isActive) {
      res.status(404).json({ error: "Selected console station not found." });
      return;
    }
    if (consoleObj.status === "MAINTENANCE") {
      res.status(409).json({
        error: `${consoleObj.id} is currently under maintenance.`,
      });
      return;
    }

    let customerId: number | null = null;
    let issuedToken: string | null = null;

    const bearer = extractBearerOrQueryToken(req);
    if (bearer) {
      const decoded = verifyToken(bearer);
      if (decoded && decoded.kind === "CUSTOMER") {
        customerId = decoded.sub;
      }
    }

    if (!customerId) {
      const name = String(req.body?.name ?? "").trim();
      const phone = String(req.body?.phone ?? "").trim();
      const password = String(req.body?.password ?? "").trim();

      if (!phone || password.length < 4) {
        res.status(400).json({
          error:
            "Phone number and password (min 4 characters) are required to book.",
        });
        return;
      }

      const existing = await prisma.customer.findFirst({
        where: {
          OR: [{ phone }, { customerCode: phone.toUpperCase() }],
        },
      });

      if (existing) {
        const valid = await verifyPassword(password, existing.passwordHash);
        if (!valid) {
          res.status(401).json({
            error:
              "An account with this phone exists, but the password is incorrect.",
          });
          return;
        }
        customerId = existing.id;
        issuedToken = signToken({
          sub: existing.id,
          kind: "CUSTOMER",
          role: "CUSTOMER",
          name: existing.name,
          customerCode: existing.customerCode,
        });
      } else {
        if (!name) {
          res.status(400).json({
            error: "Please enter your full name to register and book.",
          });
          return;
        }
        const count = await prisma.customer.count();
        const customerCode = `CUST-${1001 + count}`;
        const qrToken = crypto.randomBytes(12).toString("hex");
        const passwordHash = await hashPassword(password);

        const created = await prisma.customer.create({
          data: {
            customerCode,
            name,
            phone,
            passwordHash,
            qrToken,
          },
        });
        customerId = created.id;
        issuedToken = signToken({
          sub: created.id,
          kind: "CUSTOMER",
          role: "CUSTOMER",
          name: created.name,
          customerCode: created.customerCode,
        });
      }
    }

    const customer = await prisma.customer.findUnique({
      where: { id: customerId },
      select: {
        id: true,
        customerCode: true,
        name: true,
        phone: true,
        qrToken: true,
      },
    });
    if (!customer) {
      res.status(404).json({ error: "Customer account not found." });
      return;
    }

    const existingPending = await prisma.preBooking.findFirst({
      where: { customerId: customer.id, status: "PENDING" },
    });
    if (existingPending) {
      res.status(409).json({
        error: `You already have a pending booking (${existingPending.bookingCode} on ${existingPending.consoleId}).`,
      });
      return;
    }

    const estimatedPrice = Math.round(
      (durationMins / 60) * consoleObj.hourlyRate
    );

    const booking = await prisma.preBooking.create({
      data: {
        bookingCode: generateBookingCode(),
        customerId: customer.id,
        consoleId: consoleObj.id,
        durationMins,
        estimatedPrice,
        preferredTime,
        notes,
        status: "PENDING",
      },
      include: {
        customer: {
          select: { id: true, customerCode: true, name: true, phone: true },
        },
        console: {
          select: { id: true, name: true, type: true, hourlyRate: true },
        },
      },
    });

    broadcastSseEvent(
      "booking_created",
      {
        bookingId: booking.id,
        bookingCode: booking.bookingCode,
        consoleId: booking.consoleId,
        customerId: booking.customerId,
        customerName: booking.customer.name,
        durationMins: booking.durationMins,
      },
      booking.customerId
    );

    res.status(201).json({
      booking,
      ...(issuedToken ? { token: issuedToken } : {}),
      customer,
    });
  } catch (err) {
    console.error("POST /bookings error:", err);
    res.status(500).json({ error: "Failed to submit pre-booking" });
  }
});

// Customer: View own pre-bookings
router.get(
  "/my",
  requireAuth(["CUSTOMER"]),
  async (req: AuthenticatedRequest, res) => {
    try {
      const bookings = await prisma.preBooking.findMany({
        where: { customerId: req.user!.sub },
        orderBy: { createdAt: "desc" },
        take: 15,
        include: {
          console: { select: { id: true, name: true, type: true } },
          session: {
            select: {
              id: true,
              sessionCode: true,
              checkInTime: true,
              endTime: true,
              status: true,
            },
          },
        },
      });
      res.json({ bookings });
    } catch (err) {
      console.error("GET /bookings/my error:", err);
      res.status(500).json({ error: "Failed to load your bookings" });
    }
  }
);

// Staff (Attendant / Admin): List all pre-bookings
router.get(
  "/",
  requireAuth(["ATTENDANT", "ADMIN"]),
  async (_req, res) => {
    try {
      const bookings = await prisma.preBooking.findMany({
        orderBy: [{ status: "asc" }, { createdAt: "desc" }],
        take: 60,
        include: {
          customer: {
            select: { id: true, customerCode: true, name: true, phone: true },
          },
          console: {
            select: {
              id: true,
              name: true,
              type: true,
              status: true,
              hourlyRate: true,
            },
          },
          session: {
            select: {
              id: true,
              sessionCode: true,
              checkInTime: true,
              endTime: true,
              status: true,
            },
          },
        },
      });
      res.json({ bookings });
    } catch (err) {
      console.error("GET /bookings error:", err);
      res.status(500).json({ error: "Failed to load pre-bookings" });
    }
  }
);

// Staff (Attendant / Admin): Step 1 — Confirm booking & generate WhatsApp message (does NOT start timer yet)
router.post(
  "/:id/confirm",
  requireAuth(["ATTENDANT", "ADMIN"]),
  async (req: AuthenticatedRequest, res) => {
    try {
      const bookingId = Number(req.params.id);
      if (!bookingId) {
        res.status(400).json({ error: "Invalid booking ID." });
        return;
      }

      const overrideConsoleId = req.body?.consoleId
        ? String(req.body.consoleId).trim()
        : undefined;
      const overrideDuration = req.body?.durationMins
        ? Number(req.body.durationMins)
        : undefined;
      const overrideSlotTimeRaw = req.body?.preferredTime
        ? new Date(req.body.preferredTime)
        : undefined;

      const existing = await prisma.preBooking.findUnique({
        where: { id: bookingId },
        include: {
          customer: {
            select: { id: true, customerCode: true, name: true, phone: true },
          },
        },
      });

      if (!existing) {
        res.status(404).json({ error: "Pre-booking not found." });
        return;
      }
      if (existing.status !== "PENDING") {
        res.status(409).json({
          error: `Booking is already ${existing.status}.`,
        });
        return;
      }

      const targetConsoleId = overrideConsoleId || existing.consoleId;
      const consoleObj = await prisma.console.findUnique({
        where: { id: targetConsoleId },
      });
      if (!consoleObj || !consoleObj.isActive) {
        res.status(404).json({ error: "Selected console not found." });
        return;
      }
      if (consoleObj.status === "MAINTENANCE") {
        res.status(409).json({
          error: `${consoleObj.id} is currently under maintenance.`,
        });
        return;
      }

      const durationMins =
        overrideDuration &&
        Number.isFinite(overrideDuration) &&
        overrideDuration > 0
          ? overrideDuration
          : existing.durationMins;

      const preferredTime =
        overrideSlotTimeRaw && !Number.isNaN(overrideSlotTimeRaw.getTime())
          ? overrideSlotTimeRaw
          : existing.preferredTime;

      const estimatedPrice = Math.round(
        (durationMins / 60) * consoleObj.hourlyRate
      );
      const confirmTime = new Date();

      const updated = await prisma.preBooking.update({
        where: { id: existing.id },
        data: {
          status: "CONFIRMED",
          confirmedAt: confirmTime,
          consoleId: consoleObj.id,
          durationMins,
          estimatedPrice,
          preferredTime,
        },
        include: {
          customer: {
            select: { id: true, customerCode: true, name: true, phone: true },
          },
          console: {
            select: {
              id: true,
              name: true,
              type: true,
              status: true,
              hourlyRate: true,
            },
          },
        },
      });

      const { whatsappUrl, whatsappMessage } = buildWhatsAppConfirmation({
        phone: updated.customer.phone,
        customerName: updated.customer.name,
        bookingCode: updated.bookingCode,
        consoleId: updated.console.id,
        consoleName: updated.console.name,
        durationMins: updated.durationMins,
        slotTime: updated.preferredTime ?? confirmTime,
      });

      broadcastSseEvent(
        "booking_confirmed",
        {
          bookingId: updated.id,
          bookingCode: updated.bookingCode,
          consoleId: updated.consoleId,
          customerId: updated.customerId,
          customerName: updated.customer.name,
        },
        updated.customerId
      );

      res.json({ booking: updated, whatsappUrl, whatsappMessage });
    } catch (err) {
      console.error("POST /bookings/:id/confirm error:", err);
      res.status(500).json({ error: "Failed to confirm booking" });
    }
  }
);

// Staff (Attendant / Admin): Step 2 — Start timer when confirmed customer arrives at the shop
router.post(
  "/:id/start",
  requireAuth(["ATTENDANT", "ADMIN"]),
  async (req: AuthenticatedRequest, res) => {
    try {
      const bookingId = Number(req.params.id);
      if (!bookingId) {
        res.status(400).json({ error: "Invalid booking ID." });
        return;
      }

      const overrideConsoleId = req.body?.consoleId
        ? String(req.body.consoleId).trim()
        : undefined;
      const overrideDuration = req.body?.durationMins
        ? Number(req.body.durationMins)
        : undefined;

      const result = await prisma.$transaction(async (tx) => {
        const booking = await tx.preBooking.findUnique({
          where: { id: bookingId },
          include: { customer: true },
        });
        if (!booking) {
          throw new Error("BOOKING_NOT_FOUND");
        }
        if (booking.status !== "CONFIRMED" && booking.status !== "PENDING") {
          throw new Error(`BOOKING_INVALID_STATE:${booking.status}`);
        }

        const targetConsoleId = overrideConsoleId || booking.consoleId;
        const durationMins =
          overrideDuration &&
          Number.isFinite(overrideDuration) &&
          overrideDuration > 0
            ? overrideDuration
            : booking.durationMins;

        const existingActive = await tx.gamingSession.findFirst({
          where: { customerId: booking.customerId, status: "ACTIVE" },
        });
        if (existingActive) {
          throw new Error(`CUSTOMER_ACTIVE:${existingActive.consoleId}`);
        }

        const consoleObj = await tx.console.findUnique({
          where: { id: targetConsoleId },
        });
        if (!consoleObj || !consoleObj.isActive) {
          throw new Error("CONSOLE_NOT_FOUND");
        }
        if (consoleObj.status !== "AVAILABLE") {
          throw new Error(
            `CONSOLE_UNAVAILABLE:${consoleObj.id}:${consoleObj.status}`
          );
        }

        // Timer starts strictly from the moment the customer appears & attendant starts!
        const startTime = new Date();
        const endTime = new Date(
          startTime.getTime() + Math.round(durationMins * 60 * 1000)
        );
        const totalPrice = Math.round(
          (durationMins / 60) * consoleObj.hourlyRate
        );

        const session = await tx.gamingSession.create({
          data: {
            sessionCode: generateSessionCode(),
            customerId: booking.customerId,
            consoleId: consoleObj.id,
            attendantId: req.user?.sub ?? null,
            checkInTime: startTime,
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

        const updatedBooking = await tx.preBooking.update({
          where: { id: booking.id },
          data: {
            status: "STARTED",
            confirmedAt: booking.confirmedAt ?? startTime,
            consoleId: consoleObj.id,
            durationMins,
            estimatedPrice: totalPrice,
            sessionId: session.id,
          },
        });

        await tx.notification.create({
          data: {
            sessionId: session.id,
            customerId: booking.customerId,
            target: "BOTH",
            type: "SESSION_STARTED",
            title: `Session Started: ${consoleObj.id}`,
            message: `${booking.customer.name} arrived for booking ${booking.bookingCode}. Timer started on ${consoleObj.name}.`,
          },
        });

        return { booking: updatedBooking, session };
      });

      broadcastSseEvent(
        "booking_started",
        {
          bookingId: result.booking.id,
          bookingCode: result.booking.bookingCode,
          consoleId: result.session.consoleId,
          customerId: result.session.customerId,
          sessionId: result.session.id,
        },
        result.session.customerId
      );

      broadcastSseEvent(
        "session_started",
        {
          sessionId: result.session.id,
          sessionCode: result.session.sessionCode,
          consoleId: result.session.consoleId,
          customerId: result.session.customerId,
          customerName: result.session.customer.name,
          endTime: result.session.endTime.toISOString(),
        },
        result.session.customerId
      );

      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (msg === "BOOKING_NOT_FOUND") {
        res.status(404).json({ error: "Pre-booking not found." });
        return;
      }
      if (msg.startsWith("BOOKING_INVALID_STATE:")) {
        res.status(409).json({
          error: `Booking is already ${msg.split(":")[1]}.`,
        });
        return;
      }
      if (msg.startsWith("CUSTOMER_ACTIVE:")) {
        res.status(409).json({
          error: `Player already has an active session on ${msg.split(":")[1]}.`,
        });
        return;
      }
      if (msg === "CONSOLE_NOT_FOUND") {
        res.status(404).json({ error: "Console not found." });
        return;
      }
      if (msg.startsWith("CONSOLE_UNAVAILABLE:")) {
        const [, cId, status] = msg.split(":");
        res.status(409).json({
          error: `${cId} is currently ${status}. Select another available station.`,
        });
        return;
      }
      console.error("POST /bookings/:id/start error:", err);
      res.status(500).json({ error: "Failed to start booking timer" });
    }
  }
);

// Cancel a PENDING or CONFIRMED pre-booking (Customer own, or Staff)
router.post(
  "/:id/cancel",
  requireAuth(["CUSTOMER", "ATTENDANT", "ADMIN"]),
  async (req: AuthenticatedRequest, res) => {
    try {
      const bookingId = Number(req.params.id);
      const booking = await prisma.preBooking.findUnique({
        where: { id: bookingId },
      });
      if (!booking) {
        res.status(404).json({ error: "Booking not found." });
        return;
      }
      if (
        req.user?.role === "CUSTOMER" &&
        booking.customerId !== req.user.sub
      ) {
        res.status(403).json({ error: "Not authorized to cancel this booking." });
        return;
      }
      if (booking.status !== "PENDING" && booking.status !== "CONFIRMED") {
        res.status(409).json({
          error: `Only PENDING or CONFIRMED bookings can be cancelled (current: ${booking.status}).`,
        });
        return;
      }

      const updated = await prisma.preBooking.update({
        where: { id: bookingId },
        data: { status: "CANCELLED" },
      });

      broadcastSseEvent(
        "booking_cancelled",
        {
          bookingId: updated.id,
          bookingCode: updated.bookingCode,
          consoleId: updated.consoleId,
          customerId: updated.customerId,
        },
        updated.customerId
      );

      res.json({ booking: updated });
    } catch (err) {
      console.error("POST /bookings/:id/cancel error:", err);
      res.status(500).json({ error: "Failed to cancel booking" });
    }
  }
);

export default router;
