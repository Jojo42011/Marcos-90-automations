import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
const root = mkdtempSync(join(tmpdir(), "dialer-check-"));
Object.assign(process.env, {
  TENANT_DATA_ROOT: root,
  TENANT_OWNER_ID: "marco",
  ACCOUNT_ISOLATION: "true",
  SHARED_DIALER_DB_PATH: join(root, "dialer.db"),
  USERS_JSON_PATH: join(root, "users.json"),
  QUO_API_KEY: "",
  OPENPHONE_API_KEY: "",
  DOTENV_CONFIG_PATH: join(root, ".empty"),
});
writeFileSync(join(root, ".empty"), "");
writeFileSync(
  join(root, "users.json"),
  JSON.stringify(
    ["Marco", "Carlos", "Wesley"].map((name) => ({
      id: name.toLowerCase(),
      name,
      email: name + "@example.com",
      active: true,
      role: "agent",
    })),
  ),
);
const require = createRequire(import.meta.url),
  express = require("express");
const { dialerStore } = require("../dist/src/dialer/store.js"),
  { syncDialer } = require("../dist/src/dialer/sync.js"),
  { registerDialer } = require("../dist/src/dialer/routes.js"),
  { getAccountUserById, getUsers } = require("../dist/src/core/users.js"),
  { getLeadById } = require("../dist/src/core/db.js"),
  { getTasks, updateTask } = require("../dist/src/core/tasks.js");
const store = dialerStore(),
  actor = getAccountUserById("marco");
const app = express();
app.use((req, res, next) => {
  res.cookie("mp_account_id", "marco");
  res.cookie("mp_workspace_id", "marco");
  next();
});
registerDialer(
  app,
  (r) => r.headers["x-denied"] !== "yes",
  () => actor,
);
app.get("/api/account/preferences", (_, r) =>
  r.json({
    preferences: {
      theme: "dark",
      accent: "#23796b",
      density: "comfortable",
      fontSize: 14,
      reducedMotion: false,
    },
  }),
);
app.get("/api/auth/me", (_, r) => r.json({ user: actor }));
app.use(express.static(resolve("public")));
app.get("/dialer", (_, r) => r.sendFile(resolve("public/dialer.html")));
const server = app.listen(
  process.argv.includes("--serve") ? 43707 : 0,
  "127.0.0.1",
);
await new Promise((r) => server.once("listening", r));
const base = "http://127.0.0.1:" + server.address().port + "/api/dialer";
async function api(path, body, method = body ? "POST" : "GET", status = 200) {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  assert.equal(res.status, status, JSON.stringify(data));
  return data;
}
try {
  assert.equal(
    (await fetch(base + "/overview", { headers: { "x-denied": "yes" } }))
      .status,
    401,
  );
  assert.equal(getUsers().length, 1);
  assert.equal((await api("/overview")).members.length, 3);
  const list = (await api("/lists", { name: "Expired listings", kind: "list" }))
    .list;
  const csv =
    "Name,Phone,Email,Address,City,Latitude,Longitude\nOlivia Carter,5125550101,olivia@example.com,1842 Cedar Lane,Austin,30.26,-97.74\nMarcus Reed,5125550102,marcus@example.com,2719 Maple Ridge,Austin,30.28,-97.73\nDuplicate,5125550101,,Same,Austin,,\nBad email,,bademail,,,";
  const preview = await api("/import", { csv, apply: false });
  assert.equal(preview.created, 2);
  assert.equal(preview.duplicates, 1);
  assert.equal(preview.invalid, 1);
  assert.equal(store.contacts().length, 0);
  await api("/import", { csv, apply: true, listId: list.id });
  assert.equal(store.members(list.id).length, 2);
  assert.equal((await api("/import", { csv, apply: true })).created, 0);
  await syncDialer();
  const contacts = store.contacts(),
    c = contacts[0];
  assert(await getLeadById(c.crmId));
  await api("/assign", { contactIds: [c.id], assignedTo: "wesley" });
  await syncDialer();
  assert.equal((await getLeadById(c.crmId)).assignedUserId, "wesley");
  const session = (await api("/sessions", { listId: list.id })).session;
  await api("/sessions", {}, "POST", 409);
  assert.throws(
    () => store.sessionAction(session.id, "carlos", "end"),
    /owner/,
  );
  const call = (await api("/sessions/" + session.id + "/calls", {})).call;
  assert.equal(
    (await api("/sessions/" + session.id + "/calls", {})).call.id,
    call.id,
  );
  const competing = store.start("carlos", "Carlos", list.id, "");
  assert.throws(
    () => store.beginCall(competing.id, "carlos"),
    /already working/,
  );
  await api(
    "/sessions/" + session.id + "/action",
    { action: "skip" },
    "POST",
    409,
  );
  await api("/calls/" + call.id + "/outcome", {
    outcome: "do_not_call",
    notes: "Requested removal",
  });
  await api("/calls/" + call.id + "/outcome", { outcome: "do_not_call" });
  await syncDialer();
  await syncDialer();
  let lead = await getLeadById(c.crmId);
  assert(lead.tags.includes("do-not-call"));
  assert.equal(
    lead.activity.filter((a) => a.meta?.DialerEvent === "call:" + call.id)
      .length,
    1,
  );
  await api("/contacts/" + c.id, { dnc: false }, "PATCH");
  await syncDialer();
  assert(!(await getLeadById(c.crmId)).tags.includes("do-not-call"));
  const a = (
    await api("/appointments", {
      contactId: c.id,
      title: "Listing consultation",
      startAt: "2026-11-11T15:00:00-06:00",
      endAt: "2026-11-11T15:30:00-06:00",
      timeZone: "America/Chicago",
      assignedTo: "marco",
    })
  ).appointment;
  await api(
    "/appointments",
    {
      contactId: c.id,
      startAt: a.startAt,
      endAt: a.endAt,
      assignedTo: "marco",
    },
    "POST",
    409,
  );
  await api(
    "/appointments",
    { contactId: c.id, startAt: "2026-11-12T15:00", endAt: "2026-11-12T15:30" },
    "POST",
    400,
  );
  await syncDialer();
  await syncDialer();
  assert.equal(getTasks().length, 1);
  assert.equal(getTasks()[0].dueTime, "15:00");
  updateTask(getTasks()[0].id, {
    status: "completed",
    appointmentStatus: "completed",
  });
  await syncDialer();
  assert.equal(store.get("appointment", a.id).status, "completed");
  await api(
    "/appointments/" + a.id,
    { contactId: contacts[1].id },
    "PATCH",
    400,
  );
  await api("/sessions/" + session.id + "/action", { action: "end" });
  if(!process.argv.includes('--serve')){
    const legacy = { ...c, id: "fixture-ownerless", ownerId: "", assignedTo: "wesley" };
    store.put("contact", legacy);
    store.put("note", {id:"fixture-ownerless-note",contactId:legacy.id,text:"private fixture"});
    for (const owner of ["marco","wesley"]) {
      const view = store.forOwner(owner);
      assert.equal(view.get("contact",legacy.id),undefined);
      assert.equal(view.get("note","fixture-ownerless-note"),undefined);
      assert(!view.contacts().some(row => row.id === legacy.id));
    }
    assert.deepEqual(store.get("contact",legacy.id),legacy);
    store.import('Name,Phone\nOther owner,5125550199','wesley','Private owner fixture','',true);
    const foreign=store.contacts().find(c=>c.ownerId==='wesley');
    store.queue('wesley',{id:'foreign-note',type:'note',contactId:foreign.id,notes:'Other worker only',actorId:'marco'});
    await syncDialer();assert.equal(await getLeadById(foreign.crmId),null);
    assert.equal(store.db.prepare('SELECT done FROM outbox WHERE id=?').get('foreign-note').done,0);
    const {createTask}=require('../dist/src/core/tasks.js');
    const task=createTask({title:'CRM-created appointment',type:'appointment',dueDate:'2026-11-14',dueTime:'10:00',leadId:c.crmId,assignedUserId:'marco',status:'pending'});
    await syncDialer();const mirrored=store.all('appointment').find(x=>x.crmTaskId===task.id);assert(mirrored);
    await api('/appointments/'+encodeURIComponent(mirrored.id),{title:'Updated from Dialer'},'PATCH');await syncDialer();assert.equal(getTasks().length,2);assert.equal(getTasks().find(t=>t.id===task.id).title,'Updated from Dialer');
  }
  const metrics = await api("/overview");
  assert.equal(metrics.sessionCounts[session.id].attempts, 1);
  assert.equal(metrics.totals.connected, 0);
  assert((await api("/export")).csv.includes("Olivia"));
  assert.equal((await api("/numbers")).purchaseSupported, false);
  assert((await api("/guide")).operations.session.includes("/sessions"));
  assert((await api("/guide")).operations.queues.includes("GET /queues"));

  // Smart queues migrated from the CRM Dialer.
  const { upsertLeadQuiet } = require("../dist/src/core/db.js");
  upsertLeadQuiet({
    id: "lead-due-1",
    platform: "crm",
    userId: "due1",
    username: null,
    name: "Due Today Lead",
    phone: "5125550201",
    email: null,
    state: "new",
    source: "Manual",
    adCampaign: null,
    propertyInquired: null,
    address: null,
    criteria: null,
    brivityId: null,
    crmStatus: "new",
    crmStage: "new",
    crmPriority: "normal",
    crmIntent: "seller",
    crmCallQueue: "urgent",
    crmNotes: null,
    assignedUserId: "marco",
    assignedUserName: "Marco",
    tags: [],
  });
  upsertLeadQuiet({
    id: "lead-mojo-1",
    platform: "crm",
    userId: "mojo1",
    username: null,
    name: "Mojo Expired Lead",
    phone: "5125550202",
    email: null,
    state: "new",
    source: "Mojo",
    adCampaign: null,
    propertyInquired: null,
    address: null,
    criteria: null,
    brivityId: null,
    crmStatus: "nurture",
    crmStage: "new",
    crmPriority: "normal",
    crmIntent: "seller",
    crmCallQueue: "none",
    crmNotes: null,
    assignedUserId: "marco",
    assignedUserName: "Marco",
    tags: ["Expired"],
  });
  await syncDialer();
  const dueContact = store.contacts().find((x) => x.crmId === "lead-due-1");
  const mojoContact = store.contacts().find((x) => x.crmId === "lead-mojo-1");
  assert(dueContact);
  assert.equal(dueContact.crmCallQueue, "urgent");
  assert.equal(dueContact.crmStatus, "new");
  assert(mojoContact);
  assert.deepEqual(mojoContact.tags, ["Expired"]);
  const queues = (await api("/queues")).queues;
  assert.equal(queues.find((q) => q.id === "due").count >= 1, true);
  assert.equal(queues.some((q) => q.id === "overdue"), true);
  assert.equal(queues.find((q) => q.id === "mojo").count >= 1, true);
  assert.equal(queues.find((q) => q.id === "new").count >= 1, true);
  assert.equal(queues.find((q) => q.id === "nurture").count >= 1, true);
  assert.equal(
    (await api("/contacts?queue=mojo")).contacts.some(
      (x) => x.crmId === "lead-mojo-1",
    ),
    true,
  );
  assert.equal(
    (await api("/overview")).queues.some((q) => q.id === "due" && q.count >= 1),
    true,
  );
  const queueSession = (await api("/sessions", { queueId: "due" })).session;
  assert.equal(queueSession.queueId, "due");
  assert(queueSession.queue.includes(dueContact.id));
  await api("/sessions/" + queueSession.id + "/action", { action: "end" });
  const added = await api("/contacts", {
    name: "Fresh Dialer Lead",
    phone: "5125550299",
    source: "Mojo",
    tags: ["Expired"],
    trackSide: "seller",
  });
  assert(added.contact.id);
  assert(added.leadId);
  assert(added.trackerId);
  assert.equal(added.contact.crmCallQueue, "urgent");
  assert.equal(
    (await api("/contacts?queue=mojo")).contacts.some(
      (x) => x.id === added.contact.id,
    ),
    true,
  );
  // Mojo/MLS columns land on contact.property; only present columns fill fields.
  const mojoList = (await api("/lists", { name: "Mojo expireds", kind: "list" })).list;
  const mojoCsv =
    "Owner Name,Phone,Address,Status,Expired Date,List Price,DOM,MLS #,Subdivision,Listing Agent\n" +
    "Pat Owner,5125550301,9 Oak St,Expired,2026-10-30,425000,118,1789001,Stone Oak,Jane Agent";
  const mojoPreview = await api("/import", { csv: mojoCsv, source: "Mojo", listId: mojoList.id, apply: false });
  assert.deepEqual(mojoPreview.propertyFields, ["status", "expireDate", "listPrice", "daysOnMarket", "mlsId", "subdivision", "listAgent", "ownerName"]);
  await api("/import", { csv: mojoCsv, source: "Mojo", listId: mojoList.id, apply: true });
  const pat = store.contacts().find((x) => x.name === "Pat Owner");
  assert.equal(pat.property.listPrice, "425000");
  assert.equal(pat.property.status, "Expired");
  assert.equal(pat.property.beds, undefined);
  await syncDialer();
  assert.equal(store.get("contact", pat.id).property.mlsId, "1789001");

  // Per-caller session card fields.
  const defaults = await api("/prefs");
  assert(defaults.fields.includes("listPrice"));
  assert.equal(defaults.catalog.length, 17);
  assert(defaults.fields.includes("mlsName"));
  assert.equal(defaults.fields.length, 17);
  assert.equal(defaults.trackerStages.buyer[0].key, "not_contacted");
  assert.deepEqual((await api("/prefs", { fields: ["beds", "bogus", "listPrice"] }, "PUT")).fields, ["beds", "listPrice"]);
  assert.deepEqual((await api("/prefs")).fields, ["beds", "listPrice"]);

  // CRM selection → private, short-lived calling list.
  const { accountReference } = require("../dist/src/core/accountFederation.js");
  const handoff = await api("/handoff", {
    crmIds: ["lead-due-1", accountReference("marco", "lead-mojo-1"), "lead-not-in-dialer"],
    label: "Leads · Hot",
  });
  assert.equal(handoff.list.kind, "handoff");
  assert.equal(handoff.list.count, 2);
  assert.equal(handoff.list.missing, 1);
  assert.equal(handoff.callable, 2);
  assert((await api("/overview")).lists.some((l) => l.id === handoff.list.id && l.count === 2));
  assert(!store.visibleLists("wesley").some((l) => l.id === handoff.list.id));
  store.put("list", { ...store.get("list", handoff.list.id), createdAt: new Date(Date.now() - 2 * 86400000).toISOString() });
  assert(!(await api("/overview")).lists.some((l) => l.id === handoff.list.id));
  await api("/handoff", { crmIds: [] }, "POST", 400);

  // Appointment Set moves the contact into Appointments and off the worked list.
  const apptSession = (await api("/sessions", { listId: mojoList.id })).session;
  const apptCall = (await api("/sessions/" + apptSession.id + "/calls", {})).call;
  await api("/calls/" + apptCall.id + "/outcome", { outcome: "appointment_set" });
  const apptGroup = store.all("list").find((l) => l.system === "appointments");
  assert(apptGroup && apptGroup.kind === "group");
  assert(store.members(apptGroup.id).includes(pat.id));
  assert(!store.members(mojoList.id).includes(pat.id));
  await api("/sessions/" + apptSession.id + "/action", { action: "end" });
  const patDetail = await api("/contacts/" + pat.id);
  assert.deepEqual(patDetail.groups.map((g) => g.system), ["appointments"]);
  // After CRM re-sync, Mojo Expired smart queue must still exclude booked Pat.
  await syncDialer();
  assert.equal(
    (await api("/contacts?queue=mojo")).contacts.some((x) => x.id === pat.id),
    false,
  );
  const patLead = await getLeadById(pat.crmId);
  assert(patLead, "imported Mojo CRM lead must persist after Appointment Set");
  assert.equal(String(patLead.phone).replace(/\D/g, "").slice(-10), "5125550301");

  // Smart-queue session (no physical list): Appointment Set leaves Mojo Expired.
  assert.equal(
    (await api("/contacts?queue=mojo")).contacts.some((x) => x.crmId === "lead-mojo-1"),
    true,
  );
  const mojoQueueSession = (await api("/sessions", { queueId: "mojo" })).session;
  assert.equal(mojoQueueSession.queueId, "mojo");
  assert(mojoQueueSession.queue.includes(mojoContact.id));
  const mojoCall = (await api("/sessions/" + mojoQueueSession.id + "/calls", {})).call;
  assert.equal(mojoCall.contactId, mojoQueueSession.queue[0]);
  // Work the queue until lead-mojo-1 is current, then book.
  let currentId = mojoCall.contactId;
  if (currentId !== mojoContact.id) {
    await api("/calls/" + mojoCall.id + "/outcome", { outcome: "no_answer" });
    while (true) {
      const s = store.get("session", mojoQueueSession.id);
      const nextId = s.queue[s.position];
      if (!nextId) break;
      const c = (await api("/sessions/" + mojoQueueSession.id + "/calls", {})).call;
      if (c.contactId === mojoContact.id) {
        await api("/calls/" + c.id + "/outcome", { outcome: "appointment_set" });
        currentId = mojoContact.id;
        break;
      }
      await api("/calls/" + c.id + "/outcome", { outcome: "no_answer" });
    }
  } else {
    await api("/calls/" + mojoCall.id + "/outcome", { outcome: "appointment_set" });
  }
  assert.equal(currentId, mojoContact.id);
  await api("/sessions/" + mojoQueueSession.id + "/action", { action: "end" });
  await syncDialer();
  assert.equal(
    (await api("/contacts?queue=mojo")).contacts.some((x) => x.crmId === "lead-mojo-1"),
    false,
    "Mojo Expired smart queue must drop booked lead after reload/sync",
  );
  assert.equal((await getLeadById("lead-mojo-1")).name, "Mojo Expired Lead");
  assert.equal((await getLeadById("lead-mojo-1")).phone, "5125550202");
  // Booked + explicit open follow-up still appears in Due today / Everyone.
  const { createTask: createFollowTask } = require("../dist/src/core/tasks.js");
  const { centralDateKey } = require("../dist/src/dialer/followUpDue.js");
  createFollowTask({
    title: "Booked lead still due today",
    type: "call",
    priority: "normal",
    source: "manual",
    dueDate: centralDateKey(),
    leadId: "lead-mojo-1",
    assignedUserId: "marco",
    status: "pending",
  });
  await syncDialer();
  assert.equal(
    (await api("/contacts?queue=mojo")).contacts.some((x) => x.crmId === "lead-mojo-1"),
    false,
  );
  assert.equal(
    (await api("/contacts?queue=due")).contacts.some((x) => x.crmId === "lead-mojo-1"),
    true,
    "booked contact with open due-today task stays in Due today",
  );
  assert.equal(
    (await api("/contacts?queue=everyone")).contacts.some((x) => x.crmId === "lead-mojo-1"),
    true,
  );

  await api("/lists/" + mojoList.id + "/members", { contactIds: [dueContact.id] });
  const moved = await api("/appointments-group/members", { contactIds: [dueContact.id], fromListId: mojoList.id });
  assert.equal(moved.group.id, apptGroup.id);
  assert(!store.members(mojoList.id).includes(dueContact.id));
  assert(store.members(apptGroup.id).includes(dueContact.id));
  // CRM record persists after leaving the cold calling list.
  assert.equal((await getLeadById(dueContact.crmId)).name, "Due Today Lead");
  assert.equal((await getLeadById(dueContact.crmId)).phone, "5125550201");

  // Promote queues a forward-only Tracker update in the owner's CRM.
  const { getTrackerRecordByLead } = require("../dist/src/core/trackerStore.js");
  const promoted = await api("/contacts/" + added.contact.id + "/promote", {
    side: "both",
    sellerStage: "contacted",
    buyerStage: "nurture",
  });
  assert.equal(promoted.queued, true);
  await syncDialer();
  let tr = getTrackerRecordByLead(added.leadId);
  assert.deepEqual([...tr.sides].sort(), ["buyer", "seller"]);
  assert.equal(tr.sellerStage, "contacted");
  assert.equal(tr.buyerStage, "nurture");
  assert(tr.stageMeta["buyer:nurture"].enteredAt);
  await api("/contacts/" + added.contact.id + "/promote", { side: "seller", sellerStage: "new" });
  await syncDialer();
  assert.equal(getTrackerRecordByLead(added.leadId).sellerStage, "contacted");
  await api("/contacts/" + added.contact.id + "/promote", { side: "seller", sellerStage: "bogus" }, "POST", 400);
  await api("/contacts/" + pat.id + "/promote", { side: "seller", sellerStage: "listing_appointment_set" });
  await syncDialer();
  tr = getTrackerRecordByLead(pat.crmId);
  assert.equal(tr.sellerStage, "listing_appointment_set");
  const guide = (await api("/guide")).operations;
  assert(guide.handoff && guide.promote && guide.prefs && guide.appointmentsGroup);

  const dialerHtml = await (
    await fetch("http://127.0.0.1:" + server.address().port + "/dialer")
  ).text();
  const dialerJs = await (
    await fetch("http://127.0.0.1:" + server.address().port + "/dialer.js")
  ).text();
  assert(/Calling queues|data-queue|queueId/.test(dialerHtml + dialerJs));
  assert(/mojo-profile|mojo-sheet|mojo-phone/.test(dialerJs), "Mojo calling sheet markup");
  assert(/MLS name/.test(dialerJs));
  assert(/mojo-address/.test(dialerJs));

  console.log(
    "PASS: auth, shared roster/private CRM, CSV preview/dedup, assignment, exclusive sessions, call replay, DNC and activity sync, timezone/conflicts, CRM task replay/completion, metrics, exports, Harvey guide, smart queues, add contact, listing details, field prefs, CRM handoff lists, Appointments group, Tracker promote.",
  );
  if (process.argv.includes("--serve")) {
    const names = [
      "Sophia Bennett",
      "James Wilson",
      "Emma Brooks",
      "Daniel Hayes",
      "Rachel Green",
      "Chris Walker",
      "Alex Morgan",
      "Mia Sullivan",
      "Noah Williams",
      "Ava Robinson",
    ];
    store.import(
      "Name,Phone,Address,City\n" +
        names
          .map(
            (n, i) =>
              n +
              ",512555" +
              String(110 + i).padStart(4, "0") +
              "," +
              (1400 + i * 17) +
              " Lakeview Drive,Austin",
          )
          .join("\n"),
      "marco",
      "Neighborhood",
      list.id,
      true,
    );
    store.createList("marco", "Past conversations", "group");
    store.createList("marco", "Austin homeowners", "list");
    for (let day = 0; day < 7; day++)
      for (let i = 0; i < [12, 18, 15, 26, 22, 34, 24][day]; i++) {
        const d = new Date();
        d.setDate(d.getDate() - 6 + day);
        store.put("call", {
          id: "sample-" + day + "-" + i,
          actorId: "marco",
          sessionId: "sample-session-" + day,
          contactId: c.id,
          startedAt: d.toISOString(),
          endedAt: d.toISOString(),
          outcome: i % 3 ? "no_answer" : "talked",
        });
      }
    store.put("sync", { id: "carlos", at: new Date().toISOString() });
    store.put("sync", { id: "wesley", at: new Date().toISOString() });
    store.start("marco", "Marco", list.id, "");
    await syncDialer();
    console.log("SAMPLE DATA preview at http://127.0.0.1:43707/dialer");
  } else {
    server.close();
    store.db.close();
  }
} catch (e) {
  server.close();
  console.error(e);
  process.exitCode = 1;
}
