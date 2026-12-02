/** Preview policy. Input grants must come from an administrator-verified inventory.
 * Evaluates inbound delivery only. Never provides outbound provider credentials.
 */
export function inboundOwner(event, grants, activeOwnerIds) {
  if (event.direction !== "incoming" || !event.phoneNumberId || !event.workspaceId) return null;
  const at = Date.parse(event.createdAt);
  if (!Number.isFinite(at)) return null;
  const matches = grants.filter(grant =>
    grant.workspaceId === event.workspaceId && grant.phoneNumberId === event.phoneNumberId &&
    at >= Date.parse(grant.startsAt) && (grant.endsAt === null || at < Date.parse(grant.endsAt))
  );
  if (matches.length !== 1) return null;
  const [grant] = matches;
  return grant.verified === true && activeOwnerIds.has(grant.ownerId) ? grant.ownerId : null;
}
