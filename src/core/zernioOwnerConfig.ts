/**
 * Per-account Zernio credentials for Marco and Wesley on the shared Command
 * Center host. Account workers do not inherit parent business secrets (see
 * tenantGateway SHARED_ENV), so each owner's key/account id is resolved here
 * and injected into that worker's environment.
 *
 * Marco uses the existing ZERNIO_* names. Wesley uses WESLEY_ZERNIO_* so the
 * two Zernio profiles never share a key by accident.
 */
import { getUsers } from "./users.js";
import { tenantOwner } from "./tenantData.js";

export type ZernioOwnerSlug = "marco" | "wesley";

export interface ZernioOwnerSecrets {
  ownerSlug: ZernioOwnerSlug;
  ownerUserId: string | null;
  apiKey: string;
  webhookSecret: string;
  tiktokAccountId: string;
}

function firstName(user: { name: string }): string {
  return user.name.trim().split(/\s+/)[0].toLowerCase();
}

function findUserId(slug: ZernioOwnerSlug, env: NodeJS.ProcessEnv): string | null {
  const ownerId = env[slug === "marco" ? "MARCO_SOCIAL_OWNER_ID" : "WESLEY_SOCIAL_OWNER_ID"];
  return getUsers().find(u => u.active && u.id === ownerId)?.id || null;
}

export function marcoZernioSecrets(env: NodeJS.ProcessEnv = process.env): ZernioOwnerSecrets {
  return {
    ownerSlug: "marco",
    ownerUserId: findUserId("marco", env),
    apiKey: env.ZERNIO_DM_API_KEY?.trim() || env.ZERNIO_API_KEY?.trim() || "",
    webhookSecret: env.ZERNIO_WEBHOOK_SECRET?.trim() || "",
    tiktokAccountId: env.ZERNIO_TIKTOK_ACCOUNT_ID?.trim() || "",
  };
}

export function wesleyZernioSecrets(env: NodeJS.ProcessEnv = process.env): ZernioOwnerSecrets {
  return {
    ownerSlug: "wesley",
    ownerUserId: findUserId("wesley", env),
    apiKey: env.WESLEY_ZERNIO_DM_API_KEY?.trim() || "",
    webhookSecret: env.WESLEY_ZERNIO_WEBHOOK_SECRET?.trim() || "",
    tiktokAccountId: env.WESLEY_ZERNIO_TIKTOK_ACCOUNT_ID?.trim() || "",
  };
}

export function allZernioOwnerSecrets(env: NodeJS.ProcessEnv = process.env): ZernioOwnerSecrets[] {
  return [marcoZernioSecrets(env), wesleyZernioSecrets(env)].filter((s) => s.apiKey || s.webhookSecret || s.tiktokAccountId);
}

/** Resolve secrets for the current process (account worker or single-tenant). */
export function currentZernioSecrets(env: NodeJS.ProcessEnv = process.env): ZernioOwnerSecrets {
  const owner = tenantOwner();
  if (owner) {
    const slug = ownerSlugFor(owner, env);
    if (slug === "wesley") return wesleyZernioSecrets(env);
    if (slug === "marco") return marcoZernioSecrets(env);
    return {ownerSlug:"marco",ownerUserId:null,apiKey:"",webhookSecret:"",tiktokAccountId:""};
  }
  // Parent / non-isolated: prefer Marco's keys (historical default).
  return marcoZernioSecrets(env);
}

export function zernioSecretsForTikTokAccount(
  accountId: string,
  env: NodeJS.ProcessEnv = process.env,
): ZernioOwnerSecrets | null {
  const id = String(accountId || "").trim();
  if (!id) return null;
  const matches = allZernioOwnerSecrets(env).filter(s => s.ownerUserId && s.tiktokAccountId === id);
  return matches.length === 1 ? matches[0] : null;
}

function ownerSlugFor(ownerUserId: string, env: NodeJS.ProcessEnv): ZernioOwnerSlug | null {
  const matches = (["marco","wesley"] as const).filter(slug => ownerUserId === findUserId(slug, env));
  if(matches.length === 1) return matches[0];
  return null;
}

/** Env overlay injected into an account worker so its Zernio client sees only that owner's keys. */
export function zernioEnvForOwner(ownerUserId: string, parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const slug = ownerSlugFor(ownerUserId, parent);
  if (!slug) return {};
  const secrets = slug === "wesley" ? wesleyZernioSecrets(parent) : marcoZernioSecrets(parent);
  const isWesley = secrets.ownerSlug === "wesley";
  return {
    [isWesley ? "WESLEY_SOCIAL_OWNER_ID" : "MARCO_SOCIAL_OWNER_ID"]: ownerUserId,
    ZERNIO_DM_API_KEY: secrets.apiKey || "",
    ZERNIO_API_KEY: secrets.apiKey || "",
    ZERNIO_WEBHOOK_SECRET: secrets.webhookSecret || "",
    ZERNIO_TIKTOK_ACCOUNT_ID: secrets.tiktokAccountId || "",
    // Prevent Wesley workers from accidentally reading Marco's parent names.
    WESLEY_ZERNIO_DM_API_KEY: isWesley ? secrets.apiKey : "",
    WESLEY_ZERNIO_WEBHOOK_SECRET: isWesley ? secrets.webhookSecret : "",
    WESLEY_ZERNIO_TIKTOK_ACCOUNT_ID: isWesley ? secrets.tiktokAccountId : "",
  };
}
