import { dataPath } from "./tenantData.js";
import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "fs";
import path from "path";
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "crypto";
import type { Request } from "express";

function resolveAuthDbPath(): string {
  const env = process.env.AUTH_DB_PATH?.trim();
  if (env) return env;
  if (existsSync(dataPath(""))) return dataPath("auth.db");
  const localDir = dataPath();
  mkdirSync(localDir, { recursive: true });
  return path.join(localDir, "auth.db");
}

let db: Database.Database | null = null;

function initSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      ip TEXT,
      user_agent TEXT
    );
    CREATE TABLE IF NOT EXISTS login_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      email TEXT NOT NULL,
      success INTEGER NOT NULL,
      reason TEXT,
      ip TEXT,
      user_agent TEXT,
      at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      user_name TEXT,
      action TEXT NOT NULL,
      detail TEXT,
      ip TEXT,
      at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS security_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_login_history_at ON login_history(at);
    CREATE INDEX IF NOT EXISTS idx_audit_log_at ON audit_log(at);
  `);
}

function getDb(): Database.Database {
  if (!db) {
    db = new Database(resolveAuthDbPath());
    initSchema(db);
    const database = db;
    database.transaction(() => {
      const rows = database.prepare("SELECT token FROM sessions WHERE length(token)=64 AND token NOT GLOB '*[^0-9a-f]*'").all() as {token:string}[];
      const update = database.prepare("UPDATE sessions SET token=? WHERE token=?");
      for (const row of rows) update.run(sessionKey(row.token), row.token);
    }).immediate();
  }
  return db;
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/** Password hashing — Node's built-in scrypt, no extra dependency. */
export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string | undefined): boolean {
  if (!stored || !stored.includes(":")) return false;
  const [salt, hashHex] = stored.split(":");
  if (!salt || !hashHex) return false;
  try {
    const candidate = scryptSync(password, salt, 64);
    const expected = Buffer.from(hashHex, "hex");
    if (candidate.length !== expected.length) return false;
    return timingSafeEqual(candidate, expected);
  } catch {
    return false;
  }
}

export function genTempPassword(): string {
  return randomBytes(20).toString("base64url");
}

function sessionKey(token: string): string {
  return "sha256:" + createHash("sha256").update(token).digest("hex");
}

function reqIp(req: Request): string {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) return fwd.split(",")[0].trim();
  return req.socket?.remoteAddress || "";
}

function reqUa(req: Request): string {
  return String(req.headers["user-agent"] || "").slice(0, 200);
}

export function createSession(userId: string, req: Request): string {
  const token = randomBytes(32).toString("hex");
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_TTL_MS);
  getDb()
    .prepare(
      `INSERT INTO sessions (token, user_id, created_at, expires_at, ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(sessionKey(token), userId, now.toISOString(), expires.toISOString(), reqIp(req), reqUa(req));
  return token;
}

export interface SessionRow {
  token: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
}

export function getSession(token: string): SessionRow | null {
  if (!token) return null;
  const row = getDb()
    .prepare(`SELECT token, user_id as userId, created_at as createdAt, expires_at as expiresAt FROM sessions WHERE token = ?`)
    .get(sessionKey(token)) as SessionRow | undefined;
  if (!row) return null;
  if (new Date(row.expiresAt).getTime() < Date.now()) {
    getDb().prepare(`DELETE FROM sessions WHERE token = ?`).run(sessionKey(token));
    return null;
  }
  return row;
}

export function destroySession(token: string): void {
  if (!token) return;
  getDb().prepare(`DELETE FROM sessions WHERE token = ?`).run(sessionKey(token));
}

export function destroyAllSessionsForUser(userId: string): void {
  getDb().prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
}

export function pruneExpiredSessions(): void {
  getDb().prepare(`DELETE FROM sessions WHERE expires_at < ?`).run(new Date().toISOString());
}

export function recordLogin(opts: {
  userId: string | null;
  email: string;
  success: boolean;
  reason?: string;
  req: Request;
}): void {
  getDb()
    .prepare(
      `INSERT INTO login_history (user_id, email, success, reason, ip, user_agent, at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.userId,
      opts.email,
      opts.success ? 1 : 0,
      opts.reason || null,
      reqIp(opts.req),
      reqUa(opts.req),
      new Date().toISOString(),
    );
}

export interface LoginHistoryRow {
  id: number;
  userId: string | null;
  email: string;
  success: number;
  reason: string | null;
  ip: string | null;
  userAgent: string | null;
  at: string;
}

export function getLoginHistory(limit = 100): LoginHistoryRow[] {
  return getDb()
    .prepare(
      `SELECT id, user_id as userId, email, success, reason, ip, user_agent as userAgent, at
       FROM login_history ORDER BY at DESC LIMIT ?`,
    )
    .all(Math.max(1, Math.min(500, limit))) as LoginHistoryRow[];
}

export function recordAudit(opts: {
  userId?: string | null;
  userName?: string | null;
  action: string;
  detail?: string;
  req?: Request;
}): void {
  getDb()
    .prepare(`INSERT INTO audit_log (user_id, user_name, action, detail, ip, at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(
      opts.userId || null,
      opts.userName || null,
      opts.action,
      opts.detail || null,
      opts.req ? reqIp(opts.req) : null,
      new Date().toISOString(),
    );
}

export interface AuditRow {
  id: number;
  userId: string | null;
  userName: string | null;
  action: string;
  detail: string | null;
  ip: string | null;
  at: string;
}

export function getAuditLog(limit = 200): AuditRow[] {
  return getDb()
    .prepare(
      `SELECT id, user_id as userId, user_name as userName, action, detail, ip, at
       FROM audit_log ORDER BY at DESC LIMIT ?`,
    )
    .all(Math.max(1, Math.min(1000, limit))) as AuditRow[];
}


/* ────────────────────────── security state ──────────────────────────
   A tiny key/value table used to make a security action happen exactly ONCE
   per deploy rather than on every restart.

   The problem it solves: revoking every session and resetting the admin
   password has to happen when a lockdown ships, but Fly restarts machines for
   its own reasons, and a reset that ran on every boot would silently undo the
   operator's own password whenever the VM bounced.
   ──────────────────────────────────────────────────────────────────── */

export function getSecurityState(key: string): string | null {
  const row = getDb().prepare(`SELECT value FROM security_state WHERE key = ?`).get(key) as
    | { value: string }
    | undefined;
  return row ? row.value : null;
}

export function setSecurityState(key: string, value: string): void {
  getDb()
    .prepare(
      `INSERT INTO security_state (key, value, at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, at = excluded.at`,
    )
    .run(key, value, new Date().toISOString());
}

/** Sign everybody out, everywhere. Returns how many sessions were killed. */
export function destroyAllSessions(): number {
  const info = getDb().prepare(`DELETE FROM sessions`).run();
  return info.changes;
}
