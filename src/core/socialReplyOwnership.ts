/** Wesley social automation is owned by wesley-dm-ai; this CRM only reads its inbox. */
export function sharedCrmOwnsSocialReplies(accountId?: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.TENANT_MEMBER?.trim().toLowerCase() === "wesley") return false;
  const wesleyAccount = env.WESLEY_ZERNIO_TIKTOK_ACCOUNT_ID?.trim();
  return !(wesleyAccount && typeof accountId === "string" && accountId.trim() === wesleyAccount);
}
