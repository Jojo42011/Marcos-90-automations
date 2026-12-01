# Dialer owner isolation rollout

Before scheduling a release, verify that master contains the two-shared-CPU Fly configuration from PR 104. Ask operators to finish active manual calls and end sessions using the current UI. A historical session containing a foreign or unresolved contact is hidden by the new view. An unfinished call can still hold the team-wide duplicate-attempt lock.

On a read-only SQLite backup, inventory counts by contact owner, missing owners, lists with members from different owners, and open sessions or calls. Compare stable CRM record IDs against the individual tenant stores. Do not assign ownership using a name, phone match, list creator or assigned agent. Resolve ambiguous records with the originating workspace owner. Keep unresolved rows and their history intact and hidden. This release performs no backfill. Any repair requires a separately reviewed change, backup, dry run and reconciliation of contact, membership, session and history counts.

Operators can continue to assign team tasks and use existing authorized CRM views. A task assignment does not grant access to a private dialer history. Use an authorized task for coordination. The originating owner keeps the calling workflow until a separately approved transfer exists. Team-wide do-not-call, concurrent-attempt and appointment-conflict checks remain active.

After release, compare each owner's queue counts with the inventory and check one known own contact and one denied foreign contact read-only. If access or call locks differ from the inventory, pause the pilot and investigate against the backup. Reverting the isolation change would reopen the prior visibility issue.
