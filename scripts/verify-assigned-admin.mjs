import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const require = createRequire(import.meta.url);
const root = mkdtempSync(join(tmpdir(), "assigned-admin-"));
const owner = "fixture-owner";
const admin = { id: owner, active: true, role: "admin" };
Object.assign(process.env, {
  TENANT_DATA_ROOT: root,
  USERS_JSON_PATH: join(root, "users.json"),
  AUTH_DB_PATH: ":memory:",
  ACCOUNT_ISOLATION: "true",
  ASSIGNED_LEAD_SOURCE_OWNER_ID: owner,
});
delete process.env.TENANT_OWNER_ID;

// Keep a handle on the isolated SQLite database to inspect expired fixture rows.
const Database = require("better-sqlite3");
let db;
require.cache[require.resolve("better-sqlite3")].exports = class extends Database {
  constructor(path) {
    assert.equal(path, ":memory:");
    super(path);
    db = this;
  }
};
const auth = require("../dist/src/core/authStore.js");
const users = require("../dist/src/core/users.js");
require.cache[require.resolve("better-sqlite3")].exports = Database;
after(() => {
  db?.close();
  rmSync(root, { recursive: true, force: true });
});

test("assigned administration requires the active bound admin at the gateway", () => {
  const allowed = users.canManageAssignedAccount;
  assert.equal(allowed(admin, owner), true);
  for (const actor of [null, { ...admin, id: "other" }, { ...admin, role: "agent" },
    { ...admin, active: false }, { ...admin, mustChangePassword: true }]) {
    assert.equal(allowed(actor, owner), false);
  }
  assert.equal(allowed(admin, "foreign"), false);
  assert.equal(allowed(admin, undefined), false);
  process.env.TENANT_OWNER_ID = owner;
  assert.equal(allowed(admin, owner), false);
  delete process.env.TENANT_OWNER_ID;
  process.env.ACCOUNT_ISOLATION = "false";
  assert.equal(allowed(admin, owner), false);
  process.env.ACCOUNT_ISOLATION = "true";
  delete process.env.ASSIGNED_LEAD_SOURCE_OWNER_ID;
  assert.equal(allowed(admin, undefined), false);
  process.env.ASSIGNED_LEAD_SOURCE_OWNER_ID = owner;
});

test("deactivation clears all target sessions and leaves unrelated rows alone", () => {
  const records = ["first", "second"].map(id => ({
    id, name: id, email: id + "@example.invalid", role: "assigned",
    assignedWorkspaceId: owner, active: true,
  }));
  writeFileSync(process.env.USERS_JSON_PATH, JSON.stringify(records));
  auth.destroyAllSessionsForUser("absent");
  const insert = db.prepare("INSERT INTO sessions(token,user_id,created_at,expires_at) VALUES (?,?,'2000-01-01','2000-01-02')");
  const remaining = () => db.prepare("SELECT user_id FROM sessions ORDER BY user_id").pluck().all();
  insert.run("expired-one", "first");
  insert.run("expired-two", "first");
  insert.run("expired-other", "second");
  users.updateUser("first", { name: "Updated" });
  assert.deepEqual(remaining(), ["first", "first", "second"]);
  users.updateUser("first", { active: false });
  assert.equal(users.getUserById("first").active, false);
  assert.deepEqual(remaining(), ["second"]);
  users.updateUser("first", { active: false });
  users.updateUser("first", { active: true });
  assert.deepEqual(remaining(), ["second"]);
  users.deleteUser("second");
  assert.deepEqual(remaining(), []);
});

test("a session cleanup failure leaves the account disabled until retry succeeds", () => {
  db.exec("CREATE TRIGGER fail_cleanup BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'cleanup failed'); END");
  db.exec("INSERT INTO sessions(token,user_id,created_at,expires_at) VALUES ('expired','first','2000-01-01','2000-01-02')");
  for (const active of [false, true]) {
    assert.throws(() => users.updateUser("first", { active }), /cleanup failed/);
    assert.equal(users.getUserById("first").active, false);
  }
  db.exec("DROP TRIGGER fail_cleanup");
  users.updateUser("first", { active: true });
  assert.equal(db.prepare("SELECT count(*) FROM sessions").pluck().get(), 0);
});
