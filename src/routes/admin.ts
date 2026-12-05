import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import { requireAuth } from "../lib/auth.js";

const router = Router();

// Admin Dashboard Overview (KPIs + Filtered Audit Log)
router.get("/overview", requireAuth(["ADMIN"]), async (req, res) => {
  try {
    const filter = String(req.query.filter ?? "all");

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const [
      allSessions,
      totalCustomers,
      consoles,
      settings,
      activeCount,
    ] = await Promise.all([
      prisma.gamingSession.findMany({
        orderBy: { checkInTime: "desc" },
        include: {
          customer: {
            select: { id: true, customerCode: true, name: true, phone: true },
          },
          console: { select: { id: true, name: true, type: true } },
          attendant: { select: { id: true, name: true, username: true } },
        },
      }),
      prisma.customer.count(),
      prisma.console.findMany({
        where: { isActive: true },
        orderBy: { id: "asc" },
      }),
      prisma.systemSetting.findMany(),
      prisma.gamingSession.count({ where: { status: "ACTIVE" } }),
    ]);

    const totalRevenue = allSessions.reduce((acc, s) => acc + s.totalPrice, 0);
    const todayRevenue = allSessions
      .filter((s) => s.checkInTime >= startOfToday)
      .reduce((acc, s) => acc + s.totalPrice, 0);

    const ps5Revenue = allSessions
      .filter((s) => s.console.type === "PS5")
      .reduce((acc, s) => acc + s.totalPrice, 0);
    const ps4Revenue = allSessions
      .filter((s) => s.console.type === "PS4")
      .reduce((acc, s) => acc + s.totalPrice, 0);

    const filteredSessions = allSessions.filter((s) => {
      if (filter === "ACTIVE") return s.status === "ACTIVE";
      if (filter === "COMPLETED") return s.status === "COMPLETED";
      if (filter === "PS5") return s.console.type === "PS5";
      if (filter === "PS4") return s.console.type === "PS4";
      return true;
    });

    const settingsMap = Object.fromEntries(
      settings.map((s) => [s.key, s.value])
    );

    res.json({
      kpis: {
        totalRevenue,
        todayRevenue,
        ps5Revenue,
        ps4Revenue,
        totalSessions: allSessions.length,
        activePlayers: activeCount,
        totalCustomers,
        totalConsoles: consoles.length,
      },
      rates: {
        PS5: Number(settingsMap.PS5_HOURLY_RATE ?? 150),
        PS4: Number(settingsMap.PS4_HOURLY_RATE ?? 100),
      },
      warningMinutes: Number(settingsMap.WARNING_MINUTES ?? 5),
      consoles,
      sessions: filteredSessions,
    });
  } catch (err) {
    console.error("GET /admin/overview error:", err);
    res.status(500).json({ error: "Failed to load admin overview" });
  }
});

// Admin: Export complete session log as CSV
router.get("/export-csv", requireAuth(["ADMIN"]), async (_req, res) => {
  try {
    const sessions = await prisma.gamingSession.findMany({
      orderBy: { checkInTime: "desc" },
      include: {
        customer: { select: { customerCode: true, name: true, phone: true } },
        console: { select: { id: true, type: true } },
      },
    });

    const headers = [
      "SessionCode",
      "CustomerCode",
      "CustomerName",
      "Phone",
      "ConsoleID",
      "ConsoleType",
      "CheckInTime",
      "EndTime",
      "DurationMins",
      "Status",
      "RevenueINR",
    ];

    const rows = sessions.map((s) => [
      s.sessionCode,
      s.customer.customerCode,
      `"${s.customer.name.replace(/"/g, '""')}"`,
      s.customer.phone,
      s.console.id,
      s.console.type,
      s.checkInTime.toISOString(),
      s.endTime.toISOString(),
      s.durationMins,
      s.status,
      s.totalPrice,
    ]);

    const csv = [headers.join(","), ...rows.map((r) => r.join(","))].join("\n");

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="trigon_sessions_${new Date()
        .toISOString()
        .slice(0, 10)}.csv"`
    );
    res.send(csv);
  } catch (err) {
    console.error("GET /admin/export-csv error:", err);
    res.status(500).json({ error: "Failed to export CSV" });
  }
});

export default router;
