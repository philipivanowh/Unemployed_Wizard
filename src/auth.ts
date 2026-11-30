import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { config } from "./config.ts";
import { db } from "./db.ts";
import { HttpError } from "./errors.ts";

// Logins. Adding an event, and editing or removing one, needs a login; users can change only the
// events they added, the admin account can change all of them.
//
// - POST /api/auth/login { username, password } logs in, or makes the account if that username
//   is free (there's no separate sign-up). A session cookie (httpOnly) keeps the browser logged in.
// - Accounts are deleted once none of the events they added is still upcoming (all passed or
//   removed), after config.userGraceHours without a login, so someone who just logged in has
//   time to add an event. Their past events stay, with no owner. The admin is never deleted.
// - The admin account is ADMIN_USERNAME (default "admin"). Its password is ADMIN_PASSWORD, or one
//   generated on first start and printed once (set ADMIN_PASSWORD and restart to replace it).

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;
const SESSION_COOKIE = "session";
const SESSION_DAYS = 30;
const HOUR = 3600_000;

export interface User {
  id: string;
  username: string;
  isAdmin: boolean;
}

interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  is_admin: number;
  last_seen_at: string;
}

const stmt = {
  userByName: db.prepare("SELECT * FROM users WHERE username = ?"),
  insertUser: db.prepare(
    "INSERT INTO users (id, username, password_hash, is_admin, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
  ),
  setPassword: db.prepare("UPDATE users SET password_hash = ?, is_admin = 1 WHERE id = ?"),
  makeAdmin: db.prepare("UPDATE users SET is_admin = 1 WHERE id = ?"),
  touchUser: db.prepare("UPDATE users SET last_seen_at = ? WHERE id = ?"),
  insertSession: db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)"),
  sessionUser: db.prepare(`
    SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?`),
  deleteSession: db.prepare("DELETE FROM sessions WHERE token_hash = ?"),
  deleteExpiredSessions: db.prepare("DELETE FROM sessions WHERE expires_at <= ?"),
  // No upcoming event of their own, and no login for a while. Sessions go with them (cascade),
  // and their past events are kept without an owner (ON DELETE SET NULL).
  deleteInactiveUsers: db.prepare(`
    DELETE FROM users
    WHERE is_admin = 0 AND last_seen_at < ?
      AND NOT EXISTS (SELECT 1 FROM events e WHERE e.owner_id = users.id AND e.date >= ?)`),
};

// --- passwords ---------------------------------------------------------------

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 32);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, salt, hash] = stored.split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const actual = await scryptAsync(password, Buffer.from(salt, "base64"), expected.length);
  return timingSafeEqual(actual, expected);
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Today's date on the server's clock (set TZ, e.g. America/Montreal), as YYYY-MM-DD. */
export function localToday(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

// --- who is asking -----------------------------------------------------------

function cookie(req: Request, name: string): string | null {
  for (const part of (req.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

const cache = new WeakMap<Request, User | null>();

/** The logged-in user making the request, or null. */
export function currentUser(req: Request): User | null {
  if (cache.has(req)) return cache.get(req)!;
  const token = cookie(req, SESSION_COOKIE);
  let user: User | null = null;
  if (token) {
    const row = stmt.sessionUser.get(sha256(token), new Date().toISOString()) as UserRow | undefined;
    if (row) {
      user = { id: row.id, username: row.username, isAdmin: row.is_admin === 1 };
      // Being active counts like a login for the cleanup (at most one write an hour).
      if (Date.now() - Date.parse(row.last_seen_at) > HOUR) stmt.touchUser.run(new Date().toISOString(), row.id);
    }
  }
  cache.set(req, user);
  return user;
}

function startSession(req: Request, res: Response, userId: string): void {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_DAYS * 24 * HOUR);
  stmt.insertSession.run(sha256(token), userId, now.toISOString(), expires.toISOString());
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax", // not sent with requests from other sites, so they can't act as the user
    secure: req.secure || req.get("x-forwarded-proto") === "https",
    expires,
    path: "/",
  });
}

// --- the admin account -------------------------------------------------------

export const adminUsername = (process.env.ADMIN_USERNAME ?? "admin").trim().toLowerCase() || "admin";

/** Makes sure the admin account exists. Returns its password if one was just generated (it
 *  can't be shown again), otherwise null. */
export async function ensureAdminAccount(): Promise<string | null> {
  const wanted = process.env.ADMIN_PASSWORD ?? "";
  const row = stmt.userByName.get(adminUsername) as UserRow | undefined;
  const now = new Date().toISOString();
  if (row) {
    if (wanted && !(await verifyPassword(wanted, row.password_hash))) {
      stmt.setPassword.run(await hashPassword(wanted), row.id);
    } else if (row.is_admin !== 1) {
      stmt.makeAdmin.run(row.id);
    }
    return null;
  }
  const password = wanted || randomBytes(12).toString("base64url");
  stmt.insertUser.run(randomUUID(), adminUsername, await hashPassword(password), 1, now, now);
  return wanted ? null : password;
}

// --- cleanup -----------------------------------------------------------------

/** Deletes accounts with no upcoming events (see the top of this file). Returns how many. */
export function deleteInactiveUsers(): number {
  const cutoff = new Date(Date.now() - config.userGraceHours * HOUR).toISOString();
  stmt.deleteExpiredSessions.run(new Date().toISOString());
  return Number(stmt.deleteInactiveUsers.run(cutoff, localToday()).changes);
}

export function startUserCleanup(): void {
  const run = () => {
    try {
      const n = deleteInactiveUsers();
      if (n) console.log(`Deleted ${n} login(s) with no upcoming events.`);
    } catch (err) {
      console.error("User cleanup failed", err);
    }
  };
  run();
  setInterval(run, HOUR).unref();
}

// --- guessing limits ---------------------------------------------------------
// In memory: a restart resets them, which is fine for slowing down password guessing.

const failures = new Map<string, number[]>();
const signups = new Map<string, number[]>();

function recent(map: Map<string, number[]>, key: string, windowMs: number): number[] {
  const list = (map.get(key) ?? []).filter((t) => t > Date.now() - windowMs);
  if (list.length) map.set(key, list);
  else map.delete(key);
  return list;
}

function note(map: Map<string, number[]>, key: string): void {
  map.set(key, [...(map.get(key) ?? []), Date.now()]);
}

// --- routes ------------------------------------------------------------------

const loginSchema = z.object({
  username: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9._-]{3,30}$/, "3–30 letters, numbers, dots, dashes or underscores"),
  password: z.string().min(6, "At least 6 characters").max(200),
});

export function publicUser(user: User | null) {
  return user ? { username: user.username, isAdmin: user.isAdmin } : null;
}

export const authRouter = Router();

// GET /api/auth/me -> { user: { username, isAdmin } | null }
authRouter.get("/me", (req, res) => {
  res.set("Cache-Control", "no-store").json({ user: publicUser(currentUser(req)) });
});

// POST /api/auth/login { username, password } -> { user, created }
authRouter.post("/login", async (req, res) => {
  const { username, password } = loginSchema.parse(req.body ?? {});
  const ip = req.ip ?? "?";
  if (recent(failures, `u:${username}`, 15 * 60_000).length >= 10) {
    throw new HttpError(429, "Too many wrong passwords for this username. Try again in 15 minutes.");
  }

  let row = stmt.userByName.get(username) as UserRow | undefined;
  let created = false;
  if (row) {
    if (!(await verifyPassword(password, row.password_hash))) {
      note(failures, `u:${username}`);
      throw new HttpError(401, "Wrong password for this username. (New here? Pick a different username.)", [
        { path: "password", message: "Wrong password" },
      ]);
    }
    stmt.touchUser.run(new Date().toISOString(), row.id);
  } else {
    if (recent(signups, ip, HOUR).length >= 30) {
      throw new HttpError(429, "Too many new accounts from here. Try again later.");
    }
    const now = new Date().toISOString();
    const id = randomUUID();
    try {
      stmt.insertUser.run(id, username, await hashPassword(password), 0, now, now);
    } catch {
      // Someone took the name a moment ago.
      throw new HttpError(409, "That username was just taken. Try again.");
    }
    note(signups, ip);
    created = true;
    row = stmt.userByName.get(username) as unknown as UserRow;
  }

  startSession(req, res, row.id);
  res.json({ user: { username: row.username, isAdmin: row.is_admin === 1 }, created });
});

// POST /api/auth/logout
authRouter.post("/logout", (req, res) => {
  const token = cookie(req, SESSION_COOKIE);
  if (token) stmt.deleteSession.run(sha256(token));
  res.clearCookie(SESSION_COOKIE, { path: "/" });
  res.status(204).end();
});
