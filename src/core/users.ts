import { destroyAllSessionsForUser } from "./authStore.js";
import { dataPath, isTenantGateway } from "./tenantData.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync, constants } from "fs";
import { dirname, join } from "path";

import type { CRMUser, UserPermissions, UserRole } from "./types.js";
import { ROLE_PERMISSIONS } from "./types.js";

function resolveUsersPath(): string {
  const explicit = process.env.USERS_JSON_PATH?.trim();
  if (explicit) return explicit;
  const flyDb = dataPath("db.json");
  const localDb = dataPath("local-dashboard-db.json");
  const dbPath = process.env.DB_JSON_PATH?.trim() || (existsSync(flyDb) ? flyDb : localDb);
  return join(dirname(dbPath), "users.json");
}

const USERS_PATH = resolveUsersPath();

function nowIso(): string {
  return new Date().toISOString();
}

function genId(): string {
  return `user_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function avatarInitialsFromName(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function buildDefaultUsers(): CRMUser[] {
  const ts = nowIso();
  const seeds: Array<{ name: string; email: string; role: UserRole; color: string }> = [
    { name: "Marco Puga", email: "marco@example.com", role: "admin", color: "#0ea5e9" },
    { name: "Carlos", email: "carlos@example.com", role: "agent", color: "#10b981" },
  ];
  return seeds.map((s) => ({
    id: genId(),
    name: s.name,
    email: s.email,
    role: s.role,
    permissions: { ...ROLE_PERMISSIONS[s.role] },
    assignedLeadIds: s.role === "agent" ? [] : undefined,
    active: true,
    createdAt: ts,
    avatarInitials: avatarInitialsFromName(s.name),
    avatarColor: s.color,
  }));
}

function writeUsersFile(users: CRMUser[]): void {
  mkdirSync(dirname(USERS_PATH), { recursive: true });
  writeFileSync(USERS_PATH + ".next", JSON.stringify(users, null, 2), "utf8");
  renameSync(USERS_PATH + ".next", USERS_PATH);
}

export function backupAccountIdentities(): void {
  if (existsSync(USERS_PATH) && !existsSync(USERS_PATH + ".before-team-access"))
    copyFileSync(USERS_PATH, USERS_PATH + ".before-team-access", constants.COPYFILE_EXCL);
}

function normalizeUser(raw: Record<string, unknown>): CRMUser | null {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const email = typeof raw.email === "string" ? raw.email.trim() : "";
  if (!name || !email) return null;
  const role =
    raw.role === "admin" || raw.role === "agent" || raw.role === "isa" || (raw.role === "custom" || raw.role === "assigned")
      ? raw.role
      : "agent";
  const permsRaw = raw.permissions && typeof raw.permissions === "object" ? (raw.permissions as UserPermissions) : null;
  const permissions: UserPermissions = permsRaw
    ? { ...ROLE_PERMISSIONS[role], ...permsRaw }
    : { ...ROLE_PERMISSIONS[role] };
  const assignedLeadIds = Array.isArray(raw.assignedLeadIds)
    ? raw.assignedLeadIds.filter((id): id is string => typeof id === "string")
    : undefined;
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : genId(),
    name,
    email,
    role,
    permissions,
    assignedLeadIds,
    assignedWorkspaceId: typeof raw.assignedWorkspaceId === "string" ? raw.assignedWorkspaceId : undefined,
    active: raw.active !== false,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso(),
    lastLogin: typeof raw.lastLogin === "string" ? raw.lastLogin : undefined,
    avatarInitials:
      typeof raw.avatarInitials === "string" && raw.avatarInitials
        ? raw.avatarInitials
        : avatarInitialsFromName(name),
    avatarColor: typeof raw.avatarColor === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.avatarColor)
      ? raw.avatarColor
      : "#64748b",
    passwordHash: typeof raw.passwordHash === "string" && raw.passwordHash ? raw.passwordHash : undefined,
    mustChangePassword: raw.mustChangePassword === true,
  };
}

function readUsers(allAccounts = false): CRMUser[] {
  try {
    if (!existsSync(USERS_PATH)) {
      if (process.env.TENANT_OWNER_ID) return [];
      const seeded = buildDefaultUsers();
      try {
        writeUsersFile(seeded);
      } catch (err) {
        console.error("[users] seed write failed:", err);
      }
      return seeded;
    }
    const raw = readFileSync(USERS_PATH, "utf8");
    if (!raw.trim()) return [];
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    const out: CRMUser[] = [];
    for (const item of data) {
      if (!item || typeof item !== "object") continue;
      const u = normalizeUser(item as Record<string, unknown>);
      if (u) out.push(u);
    }
    return process.env.TENANT_OWNER_ID && !allAccounts ? out.filter(u => u.id === process.env.TENANT_OWNER_ID) : out;
  } catch (err) {
    console.error("[users] getUsers failed:", err);
    return [];
  }
}

export function canManageAssignedAccount(actor: CRMUser | null, workspaceId: string | undefined): boolean {
  const owner = process.env.ASSIGNED_LEAD_SOURCE_OWNER_ID;
  return isTenantGateway() && !!owner && owner === workspaceId &&
    actor?.id === owner && actor.role === "admin" && actor.active && !actor.mustChangePassword;
}

export function assignedAgentRoster() {
  if (!process.env.TENANT_OWNER_ID || process.env.TENANT_OWNER_ID !== process.env.ASSIGNED_LEAD_SOURCE_OWNER_ID) return [];
  return readUsers(true).filter(user=>user.active && user.role==="assigned" && user.assignedWorkspaceId===process.env.TENANT_OWNER_ID)
    .map(({id,name})=>({id,name,role:"Agent",color:"#64748b"}));
}
export function getUsers(): CRMUser[] { return readUsers(); }
/** Explicit shared Dialer projection; no credentials, permissions or private profile data. */
export function getDialerTeam() {
  return readUsers(true).filter(u=>u.active).map(u=>({id:u.id,name:u.name,quoPhoneNumber:u.quoPhoneNumber,quoPhoneNumberId:u.quoPhoneNumberId}));
}
/** Identity lookup only; never use this to expose a business roster. */
export function getAccountUserById(id: string): CRMUser | null { return readUsers(true).find(u => u.id === id) || null; }

export function saveUsers(users: CRMUser[]): void {
  if (process.env.TENANT_OWNER_ID) throw new Error("Account records are managed by the sign-in service");
  writeUsersFile(users);
}

export function getUserById(id: string): CRMUser | null {
  return getUsers().find((u) => u.id === id) ?? null;
}

export function getUserByEmail(email: string): CRMUser | null {
  const e = email.trim().toLowerCase();
  return getUsers().find((u) => u.email.trim().toLowerCase() === e) ?? null;
}

export function createUser(data: Omit<CRMUser, "id" | "createdAt">): CRMUser {
  const users = getUsers();
  const name = data.name.trim() || "User";
  const role = data.role;
  const created: CRMUser = {
    id: genId(),
    name,
    email: data.email.trim(),
    role,
    permissions: data.permissions ?? { ...ROLE_PERMISSIONS[role] },
    assignedLeadIds: data.assignedLeadIds,
    assignedWorkspaceId: data.assignedWorkspaceId,
    active: data.active !== false,
    createdAt: nowIso(),
    lastLogin: data.lastLogin,
    avatarInitials: data.avatarInitials || avatarInitialsFromName(name),
    avatarColor: data.avatarColor || "#64748b",
    passwordHash: data.passwordHash,
    mustChangePassword: data.mustChangePassword,
  };
  users.push(created);
  saveUsers(users);
  return created;
}

export function updateUser(id: string, updates: Partial<CRMUser>): CRMUser | null {
  const users = getUsers();
  const idx = users.findIndex((u) => u.id === id);
  if (idx === -1) return null;
  const cur = users[idx];
  const name = updates.name !== undefined ? String(updates.name).trim() || cur.name : cur.name;
  const next: CRMUser = {
    ...cur,
    ...updates,
    name,
    email: updates.email !== undefined ? String(updates.email).trim() : cur.email,
    permissions: updates.permissions !== undefined ? updates.permissions : cur.permissions,
    assignedLeadIds: updates.assignedLeadIds !== undefined ? updates.assignedLeadIds : cur.assignedLeadIds,
    avatarInitials:
      updates.avatarInitials !== undefined
        ? updates.avatarInitials
        : avatarInitialsFromName(name),
    avatarColor: updates.avatarColor ?? cur.avatarColor,
  };
  // A failed revocation leaves the user inactive. Retry before reactivation
  // so an old session can never be restored by enabling the account again.
  if (updates.active === true && !cur.active) destroyAllSessionsForUser(id);
  users[idx] = next;
  saveUsers(users);
  if (updates.active === false) destroyAllSessionsForUser(id);
  return next;
}

export function deleteUser(id: string): boolean {
  return updateUser(id, { active: false }) !== null;
}
