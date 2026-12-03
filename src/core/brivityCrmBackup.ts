import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Run synchronously inside the CRM writer before applying a reviewed batch.
export function verifyCrmMigrationBackup(activePath: string, privateDirectory: string) {
  const source = readFileSync(activePath);
  const validate = (bytes: Buffer) => {
    const data = JSON.parse(bytes.toString("utf8"));
    for (const field of ["leadsById", "leadKeyToId", "conversationsByLeadId"]) {
      if (!data[field] || typeof data[field] !== "object" || Array.isArray(data[field])) {
        throw Error("Invalid CRM snapshot");
      }
    }
    if (!Array.isArray(data.commandTasks) || !Number.isSafeInteger(data.idCounter)) {
      throw Error("Incomplete CRM snapshot");
    }
  };
  validate(source);
  const fingerprint = createHash("sha256").update(source).digest("hex");
  mkdirSync(privateDirectory, { recursive: true, mode: 0o700 });
  const backupPath = join(privateDirectory, fingerprint + ".json");
  if (!existsSync(backupPath)) writeFileSync(backupPath, source, { flag: "wx", mode: 0o600, flush: true });
  const restored = readFileSync(backupPath);
  validate(restored);
  if (!restored.equals(source)) throw Error("CRM backup verification failed");
  return { fingerprint, backupPath };
}
