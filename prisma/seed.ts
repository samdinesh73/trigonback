import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

const prisma = new PrismaClient();

async function main() {
  const adminHash = await bcrypt.hash("admin123", 10);
  const attendantHash = await bcrypt.hash("attendant123", 10);
  const playerHash = await bcrypt.hash("player123", 10);

  // 1. Staff Users (Admin & Attendant)
  await prisma.staffUser.upsert({
    where: { username: "admin" },
    update: {},
    create: {
      username: "admin",
      name: "Lounge Owner (Admin)",
      role: "ADMIN",
      passwordHash: adminHash,
    },
  });

  const attendant = await prisma.staffUser.upsert({
    where: { username: "attendant" },
    update: {},
    create: {
      username: "attendant",
      name: "Counter Attendant",
      role: "ATTENDANT",
      passwordHash: attendantHash,
    },
  });

  // 2. System Settings
  const settings = [
    { key: "PS5_HOURLY_RATE", value: "150" },
    { key: "PS4_HOURLY_RATE", value: "100" },
    { key: "WARNING_MINUTES", value: "5" },
  ];

  for (const s of settings) {
    await prisma.systemSetting.upsert({
      where: { key: s.key },
      update: { value: s.value },
      create: s,
    });
  }

  // 3. Consoles: 2x PS5 + 4x PS4
  const consoles = [
    { id: "PS5-01", name: "PS5 Station 01", type: "PS5" as const, hourlyRate: 150 },
    { id: "PS5-02", name: "PS5 Station 02", type: "PS5" as const, hourlyRate: 150 },
    { id: "PS4-01", name: "PS4 Station 01", type: "PS4" as const, hourlyRate: 100 },
    { id: "PS4-02", name: "PS4 Station 02", type: "PS4" as const, hourlyRate: 100 },
    { id: "PS4-03", name: "PS4 Station 03", type: "PS4" as const, hourlyRate: 100 },
    { id: "PS4-04", name: "PS4 Station 04", type: "PS4" as const, hourlyRate: 100 },
  ];

  for (const c of consoles) {
    await prisma.console.upsert({
      where: { id: c.id },
      update: {},
      create: {
        id: c.id,
        name: c.name,
        type: c.type,
        status: "AVAILABLE",
        hourlyRate: c.hourlyRate,
      },
    });
  }

  // 4. Sample Customers
  const customers = [
    {
      customerCode: "CUST-1001",
      name: "Aarav Sharma",
      phone: "9876543210",
      qrToken: "qr_token_aarav_1001",
    },
    {
      customerCode: "CUST-1002",
      name: "Diya Nair",
      phone: "9840123456",
      qrToken: "qr_token_diya_1002",
    },
    {
      customerCode: "CUST-1003",
      name: "Vikram Menon",
      phone: "9940055667",
      qrToken: "qr_token_vikram_1003",
    },
    {
      customerCode: "CUST-1004",
      name: "Karthik Raj",
      phone: "9790988776",
      qrToken: "qr_token_karthik_1004",
    },
  ];

  for (const cust of customers) {
    await prisma.customer.upsert({
      where: { customerCode: cust.customerCode },
      update: {},
      create: {
        ...cust,
        passwordHash: playerHash,
      },
    });
  }

  // 5. Sample Completed Session
  const aarav = await prisma.customer.findUnique({
    where: { customerCode: "CUST-1001" },
  });

  if (aarav) {
    const existingSes = await prisma.gamingSession.findUnique({
      where: { sessionCode: "SES-90001" },
    });
    if (!existingSes) {
      const start = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const end = new Date(Date.now() - 1 * 60 * 60 * 1000);
      await prisma.gamingSession.create({
        data: {
          sessionCode: "SES-90001",
          customerId: aarav.id,
          consoleId: "PS5-01",
          attendantId: attendant.id,
          checkInTime: start,
          endTime: end,
          actualEndTime: end,
          durationMins: 60,
          hourlyRate: 150,
          totalPrice: 150,
          status: "COMPLETED",
          warned5Min: true,
          alarmAcknowledged: true,
        },
      });
    }
  }

  console.log("Seeded NexusPlay MySQL database successfully.");
}

main()
  .catch((e) => {
    console.error("Seed error:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
