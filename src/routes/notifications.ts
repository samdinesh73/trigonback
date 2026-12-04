import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import { AuthenticatedRequest, requireAuth } from "../lib/auth.js";

const router = Router();

router.get("/", requireAuth(), async (req: AuthenticatedRequest, res) => {
  try {
    const user = req.user!;
    const notifications = await prisma.notification.findMany({
      where:
        user.role === "CUSTOMER"
          ? { customerId: user.sub, target: { in: ["BOTH", "CUSTOMER"] } }
          : { target: { in: ["BOTH", "ATTENDANT"] } },
      orderBy: { createdAt: "desc" },
      take: 25,
    });

    res.json({ notifications });
  } catch (err) {
    console.error("GET /notifications error:", err);
    res.status(500).json({ error: "Failed to fetch notifications" });
  }
});

router.post(
  "/read-all",
  requireAuth(),
  async (req: AuthenticatedRequest, res) => {
    try {
      const user = req.user!;
      if (user.role === "CUSTOMER") {
        await prisma.notification.updateMany({
          where: { customerId: user.sub, isReadCustomer: false },
          data: { isReadCustomer: true },
        });
      } else {
        await prisma.notification.updateMany({
          where: { isReadAttendant: false },
          data: { isReadAttendant: true },
        });
      }
      res.json({ ok: true });
    } catch (err) {
      console.error("POST /notifications/read-all error:", err);
      res.status(500).json({ error: "Failed to mark notifications read" });
    }
  }
);

export default router;
