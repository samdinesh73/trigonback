import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { NextFunction, Request, Response } from "express";

const JWT_SECRET =
  process.env.JWT_SECRET || "nexusplay-super-secret-jwt-key-change-me-2026";

export interface AuthPayload {
  sub: number;
  kind: "CUSTOMER" | "STAFF";
  role: "CUSTOMER" | "ATTENDANT" | "ADMIN";
  name: string;
  customerCode?: string;
  username?: string;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthPayload;
}

export async function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, 10);
}

export async function verifyPassword(
  plain: string,
  hash: string
): Promise<boolean> {
  return bcrypt.compare(plain, hash);
}

export function signToken(payload: AuthPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: "7d" });
}

export function verifyToken(token: string): AuthPayload | null {
  try {
    return jwt.verify(token, JWT_SECRET) as unknown as AuthPayload;
  } catch {
    return null;
  }
}

export function extractBearerOrQueryToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }
  const queryToken = req.query.token;
  if (typeof queryToken === "string" && queryToken.length > 0) {
    return queryToken;
  }
  return null;
}

export function requireAuth(
  roles?: Array<"CUSTOMER" | "ATTENDANT" | "ADMIN">
) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const token = extractBearerOrQueryToken(req);
    if (!token) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const decoded = verifyToken(token);
    if (!decoded) {
      res.status(401).json({ error: "Invalid or expired session token" });
      return;
    }

    if (roles && roles.length > 0 && !roles.includes(decoded.role)) {
      res.status(403).json({
        error: `Access denied. Required role: ${roles.join(" or ")}`,
      });
      return;
    }

    req.user = decoded;
    next();
  };
}
