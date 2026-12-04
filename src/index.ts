import "dotenv/config";
import express from "express";
import cors from "cors";
import authRoutes from "./routes/auth.js";
import consoleRoutes from "./routes/consoles.js";
import customerRoutes from "./routes/customers.js";
import sessionRoutes from "./routes/sessions.js";
import notificationRoutes from "./routes/notifications.js";
import adminRoutes from "./routes/admin.js";
import { prisma } from "./lib/prisma.js";
import { requireAuth, AuthenticatedRequest } from "./lib/auth.js";
import { registerSseClient, removeSseClient } from "./lib/sse.js";
import { startSessionMonitor } from "./lib/monitor.js";

const app = express();
const PORT = Number(process.env.PORT ?? 4000);
const FRONTEND_ORIGINS = (process.env.FRONTEND_URL ?? "http://localhost:3000")
  .split(",")
  .map((u) => u.trim().replace(/\/+$/, ""))
  .filter(Boolean);

const allowedOriginPattern =
  /^https?:\/\/(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?$/;

app.use(
  cors({
    origin: (origin, callback) => {
      const normalized = origin?.replace(/\/+$/, "");
      if (
        !normalized ||
        FRONTEND_ORIGINS.includes(normalized) ||
        allowedOriginPattern.test(normalized)
      ) {
        callback(null, true);
        return;
      }
      callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
  })
);
app.use(express.json());

// Health check (verifies both Express server and MySQL Prisma connection)
app.get("/api/health", async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    const [consoles, customers] = await Promise.all([
      prisma.console.count(),
      prisma.customer.count(),
    ]);
    res.json({
      ok: true,
      service: "nexusplay-backend",
      database: "connected",
      consoles,
      customers,
      serverTime: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      service: "nexusplay-backend",
      database: "disconnected",
      error: err instanceof Error ? err.message : "Database connection failed",
      serverTime: new Date().toISOString(),
    });
  }
});

// Real-time Server-Sent Events stream for BOTH Attendant/Admin & Customer portals
app.get(
  "/api/events",
  requireAuth(["CUSTOMER", "ATTENDANT", "ADMIN"]),
  (req: AuthenticatedRequest, res) => {
    const user = req.user!;
    const channel = user.kind === "CUSTOMER" ? "CUSTOMER" : "STAFF";
    const clientId = registerSseClient(
      res,
      channel,
      user.kind === "CUSTOMER" ? user.sub : undefined
    );

    const heartbeat = setInterval(() => {
      try {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      } catch {
        clearInterval(heartbeat);
      }
    }, 20000);

    req.on("close", () => {
      clearInterval(heartbeat);
      removeSseClient(clientId);
    });
  }
);

// REST API Modules
app.use("/api/auth", authRoutes);
app.use("/api/consoles", consoleRoutes);
app.use("/api/customers", customerRoutes);
app.use("/api/sessions", sessionRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/admin", adminRoutes);

app.listen(PORT, () => {
  console.log(`NexusPlay Backend running on http://localhost:${PORT}`);
  startSessionMonitor();
});
