import "dotenv/config";
import express from "express";
import cors from "cors";
import authRoutes from "./routes/auth.js";
import consoleRoutes from "./routes/consoles.js";
import customerRoutes from "./routes/customers.js";
import sessionRoutes from "./routes/sessions.js";
import notificationRoutes from "./routes/notifications.js";
import adminRoutes from "./routes/admin.js";
import publicRoutes from "./routes/public.js";
import bookingRoutes from "./routes/bookings.js";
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
      prisma.console.count({ where: { isActive: true } }),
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

// Public Server-Sent Events stream for live station availability on the customer landing page
app.get("/api/public/events", (req, res) => {
  const clientId = registerSseClient(res, "PUBLIC");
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
});

// REST API Modules
app.use("/api/public", publicRoutes);
app.use("/api/bookings", bookingRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/consoles", consoleRoutes);
app.use("/api/customers", customerRoutes);
app.use("/api/sessions", sessionRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/admin", adminRoutes);

async function ensurePreBookingsTable(): Promise<void> {
  try {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS \`pre_bookings\` (
        \`id\` INT NOT NULL AUTO_INCREMENT,
        \`booking_code\` VARCHAR(32) NOT NULL,
        \`customer_id\` INT NOT NULL,
        \`console_id\` VARCHAR(32) NOT NULL,
        \`duration_mins\` DOUBLE NOT NULL,
        \`estimated_price\` INT NOT NULL,
        \`preferred_time\` DATETIME(3) NULL,
        \`notes\` VARCHAR(255) NULL,
        \`status\` ENUM('PENDING', 'CONFIRMED', 'STARTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
        \`confirmed_at\` DATETIME(3) NULL,
        \`session_id\` INT NULL,
        \`created_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`pre_bookings_booking_code_key\` (\`booking_code\`),
        UNIQUE KEY \`pre_bookings_session_id_key\` (\`session_id\`),
        KEY \`pre_bookings_status_created_at_idx\` (\`status\`, \`created_at\`),
        KEY \`pre_bookings_customer_id_idx\` (\`customer_id\`),
        CONSTRAINT \`pre_bookings_customer_id_fkey\` FOREIGN KEY (\`customer_id\`) REFERENCES \`customers\` (\`id\`) ON DELETE CASCADE ON UPDATE CASCADE,
        CONSTRAINT \`pre_bookings_console_id_fkey\` FOREIGN KEY (\`console_id\`) REFERENCES \`consoles\` (\`id\`) ON DELETE RESTRICT ON UPDATE CASCADE,
        CONSTRAINT \`pre_bookings_session_id_fkey\` FOREIGN KEY (\`session_id\`) REFERENCES \`gaming_sessions\` (\`id\`) ON DELETE SET NULL ON UPDATE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE \`pre_bookings\`
      MODIFY COLUMN \`status\` ENUM('PENDING', 'CONFIRMED', 'STARTED', 'CANCELLED') NOT NULL DEFAULT 'PENDING';
    `);
    const colRows = await prisma.$queryRawUnsafe<Array<{ cnt: bigint | number }>>(`
      SELECT COUNT(*) AS cnt
      FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'consoles'
        AND COLUMN_NAME = 'is_active'
    `);
    if (Number(colRows?.[0]?.cnt ?? 0) === 0) {
      await prisma.$executeRawUnsafe(`
        ALTER TABLE \`consoles\`
        ADD COLUMN \`is_active\` BOOLEAN NOT NULL DEFAULT TRUE
      `);
    }
  } catch (err) {
    console.warn(
      "[Bootstrap] Could not auto-create pre_bookings table:",
      err instanceof Error ? err.message : err
    );
  }
}

app.listen(PORT, () => {
  console.log(`NexusPlay Backend running on http://localhost:${PORT}`);
  void ensurePreBookingsTable();
  startSessionMonitor();
});
