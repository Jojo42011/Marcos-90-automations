/**
 * Quo SMS credentials for CRM account workers.
 *
 * Account workers do not inherit parent business secrets (see tenantGateway
 * SHARED_ENV). Quo is Marco's business phone system (three lines on one API
 * key), so Marco and Carlos workers receive QUO_* — Wesley does not.
 */
import { getUsers } from "./users.js";

export type QuoOwnerSlug = "marco" | "carlos" | "wesley" | "other";

/** Only approved active roster IDs receive the shared business credential. */
export function ownerMayUseQuo(ownerUserId: string, env = process.env): boolean {
  const allowed = (env.QUO_AUTHORIZED_OWNER_IDS || "").split(",").map(id => id.trim()).filter(Boolean);
  return allowed.includes(ownerUserId) && getUsers().some(u => u.active && u.id === ownerUserId);
}

/** Env overlay so Marco/Carlos workers can send and sync Quo SMS. */
export function quoEnvForOwner(ownerUserId: string, parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!ownerMayUseQuo(ownerUserId,parent)) {
    return {
      QUO_API_KEY: "",
      QUO_PHONE_NUMBER_ID: "",
      QUO_PHONE_NUMBER: "",
      QUO_API_BASE: "",
    };
  }
  return {
    QUO_AUTHORIZED_OWNER_IDS: ownerUserId,
    QUO_API_KEY: parent.QUO_API_KEY?.trim() || "",
    QUO_PHONE_NUMBER_ID: parent.QUO_PHONE_NUMBER_ID?.trim() || "",
    QUO_PHONE_NUMBER: parent.QUO_PHONE_NUMBER?.trim() || "",
    ...(parent.QUO_API_BASE?.trim() ? { QUO_API_BASE: parent.QUO_API_BASE.trim() } : {}),
  };
}
