import { Router } from "express";
import crypto from "node:crypto";
import { prisma } from "../lib/prisma.js";
import {
  AuthenticatedRequest,
  hashPassword,
  requireAuth,
  signToken,
  verifyPassword,
} from "../lib/auth.js";

const router = Router();

// Public list of demo player codes/names for quick testing on login screen
router.get("/customer/demo-list", async (_req, res) => {
  try {
    const customers = await prisma.customer.findMany({
      take: 6,
      orderBy: { id: "asc" },
      select: {
        id: true,
        customerCode: true,
        name: true,
        phone: true,
      },
    });
    res.json({ customers });
  } catch (err) {
    console.error("demo-list error:", err);
    res.status(500).json({ error: "Failed to fetch demo players" });
  }
});

// Customer Self-Registration
router.post("/customer/register", async (req, res) => {
  try {
    const name = String(req.body?.name ?? "").trim();
    const phone = String(req.body?.phone ?? "").trim();
    const password = String(req.body?.password ?? "").trim();

    if (!name || !phone || password.length < 4) {
      res.status(400).json({
        error: "Name, phone number, and password (min 4 chars) are required.",
      });
      return;
    }

    const existing = await prisma.customer.findUnique({ where: { phone } });
    if (existing) {
      res.status(409).json({
        error: "A player with this phone number already exists. Please sign in.",
      });
      return;
    }

    const count = await prisma.customer.count();
    const customerCode = `CUST-${1001 + count}`;
    const qrToken = crypto.randomBytes(12).toString("hex");
    const passwordHash = await hashPassword(password);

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

    const token = signToken({
      sub: customer.id,
      kind: "CUSTOMER",
      role: "CUSTOMER",
      name: customer.name,
      customerCode: customer.customerCode,
    });

    res.status(201).json({ token, customer });
  } catch (err) {
    console.error("customer register error:", err);
    res.status(500).json({ error: "Registration failed" });
  }
});

// Customer Login (phone or customerCode + password)
router.post("/customer/login", async (req, res) => {
  try {
    const identifier = String(req.body?.identifier ?? req.body?.phone ?? "").trim();
    const password = String(req.body?.password ?? "").trim();

    if (!identifier || !password) {
      res
        .status(400)
        .json({ error: "Phone number (or Player ID) and password are required." });
      return;
    }

    const customer = await prisma.customer.findFirst({
      where: {
        OR: [{ phone: identifier }, { customerCode: identifier.toUpperCase() }],
      },
    });

    if (!customer) {
      res.status(401).json({ error: "Invalid credentials." });
      return;
    }

    const valid = await verifyPassword(password, customer.passwordHash);
    if (!valid) {
      res.status(401).json({ error: "Invalid credentials." });
      return;
    }

    const token = signToken({
      sub: customer.id,
      kind: "CUSTOMER",
      role: "CUSTOMER",
      name: customer.name,
      customerCode: customer.customerCode,
    });

    res.json({
      token,
      customer: {
        id: customer.id,
        customerCode: customer.customerCode,
        name: customer.name,
        phone: customer.phone,
        qrToken: customer.qrToken,
        createdAt: customer.createdAt,
      },
    });
  } catch (err) {
    console.error("customer login error:", err);
    res.status(500).json({ error: "Login failed" });
  }
});

// Staff Login (Admin & Attendant)
router.post("/staff/login", async (req, res) => {
  try {
    const username = String(req.body?.username ?? "").trim();
    const password = String(req.body?.password ?? "").trim();

    if (!username || !password) {
      res.status(400).json({ error: "Username and password are required." });
      return;
    }

    const staff = await prisma.staffUser.findUnique({ where: { username } });
    if (!staff) {
      res.status(401).json({ error: "Invalid username or password." });
      return;
    }

    const valid = await verifyPassword(password, staff.passwordHash);
    if (!valid) {
      res.status(401).json({ error: "Invalid username or password." });
      return;
    }

    const token = signToken({
      sub: staff.id,
      kind: "STAFF",
      role: staff.role,
      name: staff.name,
      username: staff.username,
    });

    res.json({
      token,
      staff: {
        id: staff.id,
        username: staff.username,
        name: staff.name,
        role: staff.role,
      },
    });
  } catch (err) {
    console.error("staff login error:", err);
    res.status(500).json({ error: "Staff login failed" });
  }
});

// Current authenticated profile
router.get("/me", requireAuth(), async (req: AuthenticatedRequest, res) => {
  try {
    const user = req.user!;
    if (user.kind === "CUSTOMER") {
      const customer = await prisma.customer.findUnique({
        where: { id: user.sub },
        select: {
          id: true,
          customerCode: true,
          name: true,
          phone: true,
          qrToken: true,
          createdAt: true,
        },
      });
      if (!customer) {
        res.status(404).json({ error: "Customer not found" });
        return;
      }
      res.json({ kind: "CUSTOMER", role: "CUSTOMER", customer });
      return;
    }

    const staff = await prisma.staffUser.findUnique({
      where: { id: user.sub },
      select: { id: true, username: true, name: true, role: true },
    });
    if (!staff) {
      res.status(404).json({ error: "Staff account not found" });
      return;
    }
    res.json({ kind: "STAFF", role: staff.role, staff });
  } catch (err) {
    console.error("me error:", err);
    res.status(500).json({ error: "Failed to verify session" });
  }
});

export default router;
