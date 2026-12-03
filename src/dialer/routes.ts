import express, { Express, Request } from "express";
import {
  dialerStore as sharedStore,
  type DialerStore,
  fail,
  text,
  uid,
  now,
  phoneKey,
  Contact,
  Session,
  type DialerList,
} from "./store.js";
import { DEFAULT_PROPERTY_FIELDS, PROPERTY_CATALOG, isPropertyField } from "./property.js";
import { BUYER_STAGES, SELLER_STAGES } from "../core/types.js";
import { syncDialer } from "./sync.js";
import {
  isCallable,
  parseQueueId,
  queueContacts,
  queueSummaries,
} from "./queues.js";
import { getUsers, getDialerTeam, updateUser } from "../core/users.js";
import { tenantOwner } from "../core/tenantData.js";
import type { CRMUser } from "../core/types.js";
import {
  searchListings,
  listingCounts,
  lastSuccessfulSync,
} from "../core/listingsStore.js";
import { upsertLeadQuiet } from "../core/db.js";
import { FunnelStage } from "../core/state.js";
import {
  createTrackerRecord,
  getTrackerRecordByLead,
} from "../core/trackerStore.js";
import { AsyncLocalStorage } from "node:async_hooks";
const requestStores = new AsyncLocalStorage<DialerStore>();
const dialerStore = () => requestStores.getStore()!;
export function registerDialer(
  app: Express,
  auth: (r: Request) => boolean,
  user: (r: Request) => CRMUser | null,
) {
  const register = (
    method: string,
    path: string,
    fn: (req: Request, actor: CRMUser) => any,
  ) =>
    app[method](
      "/api/dialer" + path,
      express.json({ limit: "8mb" }),
      async (req, res) => {
        try {
          if (!auth(req))
            return res
              .status(401)
              .json({ error: "Sign in to use the dialer." });
          const actor =
            user(req) || getUsers().find((u) => u.id === tenantOwner());
          if (!actor?.active)
            return res
              .status(403)
              .json({ error: "An active team identity is required." });
          if (tenantOwner() && tenantOwner() !== actor.id) return res.status(403).json({error:"Open your own dialer."});
          res.json(await requestStores.run(sharedStore().forOwner(actor.id), () => fn(req, actor)));
        } catch (e) {
          const err = e as Error & {
            status?: number;
            contactId?: string;
            crmId?: string;
          };
          res.status(Number(err.status) || 500).json({
            error: err.message,
            ...(err.contactId ? { contactId: err.contactId } : {}),
            ...(err.crmId ? { crmId: err.crmId } : {}),
          });
        }
      },
    );
  const roster = () => getDialerTeam().map((u) => ({ id: u.id, name: u.name }));
  const assignee = (id: string) => {
    if (!roster().some((u) => u.id === id))
      fail("Choose an active team member.");
    return id;
  };
  register("get", "/overview", async (req, actor) => {
    await syncDialer();
    const s = dialerStore(),
      contacts = s.contacts(),
      candidates = s.queueCandidates(actor.id, contacts),
      candidateIds = new Set(candidates.map(c=>c.id)),
      sessions = s.all<Session>("session"),
      calls = s.all("call"),
      pending = s.db
        .prepare("SELECT COUNT(*) AS count FROM outbox WHERE done=0 AND owner=?")
        .get(actor.id) as any;
    return {
      actor: { id: actor.id, name: actor.name },
      members: roster(),
      lists: s
        .visibleLists(actor.id)
        .map((l) => ({ ...l, count: s.members(l.id).filter(id=>l.system==="appointments" || candidateIds.has(id)).length })),
      sessionCounts: Object.fromEntries(
        sessions.map((s) => [
          s.id,
          {
            attempts: calls.filter((c) => c.sessionId === s.id).length,
            reached: calls.filter(
              (c) =>
                c.sessionId === s.id &&
                ["talked", "appointment_set"].includes(c.outcome),
            ).length,
          },
        ]),
      ),
      recentCalls: calls.filter(
        (c) => Date.parse(c.startedAt) > Date.now() - 8 * 86400000,
      ),
      sessions: sessions
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        .filter((s,i)=>s.status!=="ended"||i<100),
      calls: calls
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        .slice(0, 500),
      appointments: s
        .all("appointment")
        .sort((a, b) => a.startAt.localeCompare(b.startAt)),
      totals: {
        contacts: contacts.length,
        callable: candidates.filter(isCallable).length,
        calls: calls.length,
        connected: calls.filter((c) =>
          ["talked", "appointment_set"].includes(c.outcome),
        ).length,
      },
      sync: s.all("sync"),
      pendingSync: pending.count,
      queues: queueSummaries(candidates, s.bookedAppointmentIds()),
      capabilities: {
        callMode: "external_phone",
        automaticDialing: false,
        numberPurchase: false,
        calendar: "CRM appointments",
        leadData: "Connected MLS, CRM smart queues, and imported files",
      },
      help: "GET /api/dialer/guide for operation schemas and provider limits.",
    };
  });
  register("get", "/guide", () => ({
    navigation: { tab: "dialer", url: "/dialer" },
    scope:
      "Contacts, queues and history belong to the signed-in owner. Team scheduling and suppression safeguards remain shared.",
    operations: {
      contacts:
        "GET /contacts?q=&listId=&assignedTo=&duplicates=true&page=1; GET /contacts/:id includes owner-scoped notes, calls, groups and property (listing details)",
      import:
        "POST /import {csv,source,listId,apply:false} preview, then apply:true. Mojo/MLS columns (status, expired date, list price, DOM, MLS #, property type, beds, baths, sqft, year built, subdivision, MLS area, listing agent/office, owner name, tax ID) fill contact.property",
      lists:
        "POST /lists {name,kind:list|group}; POST /lists/:id/members {contactIds,remove?:true}",
      handoff:
        "POST /handoff {crmIds,label} turns a CRM selection (plain or combined-view acct.* ids) into a private calling list for 24 hours; open /dialer?view=contacts&list=<id>",
      appointmentsGroup:
        "POST /appointments-group/members {contactIds,fromListId?} moves contacts into the team Appointments group and off fromListId. Saving appointment_set does this automatically for the session's list",
      promote:
        "POST /contacts/:id/promote {side:seller|buyer|both,sellerStage?,buyerStage?} queues a forward-only Tracker update in the contact owner's CRM",
      prefs:
        "GET /prefs returns {fields,catalog,trackerStages}; PUT /prefs {fields} chooses the listing details shown on your session card",
      assign:
        "PATCH /contacts/:id {assignedTo,dnc}; POST /assign {contactIds,assignedTo}",
      notes: "POST /contacts/:id/notes {text}",
      session:
        "POST /sessions {listId?,queueId?,lineId?,contactIds?}; POST /sessions/:id/action {action:pause|resume|skip|end}; POST /sessions/:id/calls starts a manual attempt; POST /calls/:id/outcome {outcome:talked|no_answer|voicemail|wrong_number|do_not_call|appointment_set|interrupted,notes}",
      queues:
        "GET /queues returns Due today, Mojo expired, New, Nurture, Everyone with callable counts; GET /contacts?queue=due|mojo|new|nurture|everyone filters the same smart queues formerly in the CRM Dialer",
      contactsCreate:
        "POST /contacts {name,phone,source?,intent?,tags?,trackSide?:seller|buyer|both} creates a Dialer contact, quiet CRM lead, optional Tracker row",
      appointments:
        "POST /appointments {contactId,title,startAt,endAt,timeZone,assignedTo,location,notes,kind:appointment|follow_up}; PATCH /appointments/:id same fields or status:scheduled|completed|cancelled",
      numbers:
        "GET /numbers; POST /numbers/default {lineId} sets your CRM default; buying numbers stays in Quo",
      discovery:
        "GET /discovery?q=&city=&status=Expired uses connected MLS only; no homeowner phones are inferred",
      export: "GET /export?listId= returns CSV text",
    },
    limits:
      "Quo has no documented call initiation or number purchase endpoint. Never claim a call connected from opening a phone link. No external calendar invitations are sent. Dates must include timezone offset. All mutations use the signed-in actor.",
  }));
  register("get", "/queues", async (_req, actor) => {
    await syncDialer();
    const s = dialerStore();
    return { queues: queueSummaries(s.queueCandidates(actor.id), s.bookedAppointmentIds()) };
  });
  register("get", "/contacts", (req, actor) => {
    const s = dialerStore();
    let rows = s.contacts();
    const booked = s.bookedAppointmentIds();
    const q = text(req.query.q).toLowerCase(),
      listId = text(req.query.listId),
      assigned = text(req.query.assignedTo),
      queueId = parseQueueId(req.query.queue);
    if (req.query.queue && !queueId) fail("Choose a valid calling queue.");
    if (queueId || (listId && s.get("list",listId)?.system!=="appointments")) rows=s.queueCandidates(actor.id,rows);
    if (queueId) rows = queueContacts(rows, queueId, booked);
    if (listId) {
      const ids = new Set(s.members(listId));
      rows = rows.filter((c) => ids.has(c.id));
    }
    if (q)
      rows = rows.filter((c) =>
        [c.name, c.phone, c.email, c.address, c.city, c.source]
          .join(" ")
          .toLowerCase()
          .includes(q),
      );
    if (assigned) rows = rows.filter((c) => c.assignedTo === assigned);
    if (req.query.duplicates === "true") {
      const count = new Map<string, number>();
      for (const c of s.contacts()) {
        for (const k of [
          phoneKey(c.phone) && "p:" + phoneKey(c.phone),
          c.email && "e:" + c.email.toLowerCase(),
        ].filter(Boolean))
          count.set(k, (count.get(k) || 0) + 1);
      }
      rows = rows.filter(
        (c) =>
          (count.get("p:" + phoneKey(c.phone)) || 0) > 1 ||
          (count.get("e:" + c.email.toLowerCase()) || 0) > 1,
      );
    }
    const page = Math.max(1, Math.floor(Number(req.query.page) || 1)),
      limit = 100;
    return {
      contacts: rows.slice((page - 1) * limit, page * limit),
      total: rows.length,
      callableTotal:s.queueCandidates(actor.id,rows).filter(isCallable).length,
      page,
      limit,
    };
  });
  register("get", "/contacts/:id", (req) => {
    const s = dialerStore(),
      contact = s.get("contact", String(req.params.id));
    if (!contact) fail("Contact not found", 404);
    const viewer = user(req);
    const groups = s
      .all<DialerList>("list")
      .filter((l) => l.kind !== "handoff" && s.members(l.id).includes(contact.id))
      .map((l) => ({ id: l.id, name: l.name, kind: l.kind, system: l.system }));
    return {
      contact,
      // A team Dialer contact can belong to another tenant with a colliding CRM id.
      localTimeline: !!contact.crmLinked && !!viewer?.active &&
        viewer.id === tenantOwner() && contact.ownerId === tenantOwner(),
      groups,
      notes: s.all("note").filter((n) => n.contactId === contact.id),
      calls: s
        .all("call")
        .filter((c) => c.contactId === contact.id)
        .slice(-50),
      appointments: s
        .all("appointment")
        .filter((a) => a.contactId === contact.id),
    };
  });
  register("post", "/import", (req, a) =>
    dialerStore().import(
      text(req.body.csv, 8000000),
      a.id,
      text(req.body.source) || "CSV import",
      text(req.body.listId),
      req.body.apply === true,
    ),
  );
  register("post", "/contacts", async (req, a) => {
    const name = text(req.body.name, 120);
    const phone = text(req.body.phone, 40);
    const source = text(req.body.source, 80) || "Manual";
    const intentRaw = text(req.body.intent || req.body.crmIntent, 40);
    const intent =
      intentRaw === "buyer" || intentRaw === "buyer_seller"
        ? intentRaw
        : "seller";
    const tags = Array.isArray(req.body.tags)
      ? req.body.tags.map((t: unknown) => text(t, 40)).filter(Boolean)
      : [];
    if (req.body.expired === true && !tags.some((t) => /expired/i.test(t)))
      tags.push("Expired");
    const existing = dialerStore()
      .contacts()
      .find((c) => c.ownerId === a.id && phoneKey(c.phone) === phoneKey(phone));
    if (existing) {
      const err: any = new Error("That phone number is already in your dialer.");
      err.status = 409;
      err.contactId = existing.id;
      err.crmId = existing.crmId;
      throw err;
    }
    const leadPhone = phoneKey(phone);
    const lead = upsertLeadQuiet({
      platform: "dialer",
      userId: "dialer:" + leadPhone,
      username: null,
      name,
      phone,
      email: text(req.body.email, 120) || null,
      state: FunnelStage.New,
      source,
      adCampaign: null,
      propertyInquired: null,
      address: text(req.body.address, 200) || null,
      criteria: null,
      brivityId: null,
      crmStatus: "new",
      crmStage: "new",
      crmPriority: "normal",
      crmIntent: intent === "buyer_seller" ? "buyer_seller" : intent,
      crmCallQueue: "urgent",
      crmNotes: null,
      assignedUserId: a.id,
      assignedUserName: a.name,
      tags,
    });
    const trackSide = text(req.body.trackSide, 20).toLowerCase();
    const sides =
      trackSide === "buyer"
        ? (["buyer"] as const)
        : trackSide === "both" || trackSide === "buyer_seller"
          ? (["buyer", "seller"] as const)
          : req.body.track === false
            ? []
            : (["seller"] as const);
    let tracker = getTrackerRecordByLead(lead.id);
    if (!tracker && sides.length) {
      tracker = createTrackerRecord({
        leadId: lead.id,
        name: lead.name || name,
        phone: lead.phone || phone,
        email: lead.email || undefined,
        source: lead.source || source,
        assignedTo: a.id,
        sides: [...sides],
      });
    }
    const contact = dialerStore().createContact(a.id, {
      name,
      phone,
      email: lead.email || "",
      source,
      intent,
      tags,
      crmCallQueue: "urgent",
      crmStatus: "new",
      crmId: lead.id,
      address: lead.address || "",
    });
    return { contact, leadId: lead.id, trackerId: tracker?.id || null };
  });
  register("get", "/prefs", (_req, a) => {
    const saved = dialerStore().get<{ fields?: string[] }>("prefs", a.id);
    const fields = (saved?.fields || DEFAULT_PROPERTY_FIELDS).filter(isPropertyField);
    const stages = (list: ReadonlyArray<{ key: string; label: string }>) =>
      list.map(({ key, label }) => ({ key, label }));
    return {
      fields,
      catalog: PROPERTY_CATALOG,
      trackerStages: { buyer: stages(BUYER_STAGES), seller: stages(SELLER_STAGES) },
    };
  });
  register("put", "/prefs", (req, a) => {
    if (!Array.isArray(req.body.fields)) fail("Choose the fields to show.");
    const fields = [...new Set(req.body.fields.filter(isPropertyField))];
    dialerStore().put("prefs", { id: a.id, fields, updatedAt: now() });
    return { fields };
  });
  register("post", "/handoff", async (req, a) => {
    const ids = req.body.crmIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 2000)
      fail("Send 1–2,000 CRM contacts.");
    await syncDialer();
    return dialerStore().handoff(a.id, ids, text(req.body.label, 80), tenantOwner() || a.id);
  });
  register("post", "/appointments-group/members", (req, a) => {
    const s = dialerStore(),
      ids = req.body.contactIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 1000)
      fail("Select 1–1,000 contacts.");
    return { group: s.moveToAppointments(a.id, ids.map((x: unknown) => text(x, 200)), text(req.body.fromListId)) };
  });
  register("post", "/contacts/:id/promote", (req, a) => {
    const s = dialerStore(),
      c = s.get<Contact>("contact", String(req.params.id));
    if (!c || c.archived) fail("Contact not found", 404);
    const side = text(req.body.side, 10);
    const sides = side === "both" ? ["buyer", "seller"] : side === "buyer" ? ["buyer"] : side === "seller" ? ["seller"] : [];
    if (!sides.length) fail("Choose seller, buyer or both.");
    const pick = (raw: unknown, list: ReadonlyArray<{ key: string }>, label: string) => {
      const v = text(raw, 40);
      if (v && !list.some((x) => x.key === v)) fail("Choose a valid " + label + " stage.");
      return v || undefined;
    };
    const sellerStage = sides.includes("seller") ? pick(req.body.sellerStage, SELLER_STAGES, "seller") : undefined;
    const buyerStage = sides.includes("buyer") ? pick(req.body.buyerStage, BUYER_STAGES, "buyer") : undefined;
    s.tx(() => {
      s.queue(c.ownerId, {
        id: "promote:" + uid(),
        type: "promote",
        contactId: c.id,
        sides,
        sellerStage,
        buyerStage,
        actorId: a.id,
      });
      s.audit(a.id, "promote_queued", { contactId: c.id, sides, sellerStage, buyerStage });
    });
    return {
      queued: true,
      message:
        c.ownerId === (tenantOwner() || a.id)
          ? "Sent to your Tracker. It updates within a minute; stages only move forward."
          : "Sent to the owner's Tracker. It updates when their CRM next syncs; stages only move forward.",
    };
  });
  register("post", "/lists", (req, a) => ({
    list: dialerStore().createList(
      a.id,
      text(req.body.name),
      text(req.body.kind),
    ),
  }));
  register("post", "/lists/:id/members", (req, a) => {
    const s = dialerStore(),
      ids = req.body.contactIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 1000)
      fail("Select 1–1,000 contacts.");
    s.tx(() => {
      if (req.body.remove === true) {
        if (!s.get("list", String(req.params.id))) fail("List not found", 404);
        for (const id of ids) if (!s.get("contact",id)) fail("Contact not found",404);
        for (const id of ids)
          s.db
            .prepare("DELETE FROM membership WHERE list_id=? AND contact_id=?")
            .run(req.params.id, id);
      } else s.addMembers(String(req.params.id), ids);
      s.audit(a.id, "list_members_changed", {
        listId: req.params.id,
        count: ids.length,
        removed: req.body.remove === true,
      });
    });
    return { ok: true };
  });
  register("patch", "/contacts/:id", (req, a) => {
    const s = dialerStore();
    return s.tx(() => {
      const c = s.get<Contact>("contact", String(req.params.id));
      if (!c) fail("Contact not found", 404);
      if (req.body.assignedTo) {
        c.assignedTo = assignee(text(req.body.assignedTo));
        s.queue(c.ownerId, {
          id: uid(),
          type: "assignment",
          assignedTo:c.assignedTo,
          contactId: c.id,
          actorId: a.id,
        });
      }
      if (typeof req.body.dnc === "boolean") {
        c.dnc = req.body.dnc;
        s.queue(c.ownerId, {
          id: uid(),
          type: "dnc",
          dnc:c.dnc,
          contactId: c.id,
          actorId: a.id,
        });
      }
      c.updatedAt = now();
      s.put("contact", c);
      s.audit(a.id, "contact_updated", {
        contactId: c.id,
        assignedTo: c.assignedTo,
        dnc: c.dnc,
      });
      return { contact: c };
    });
  });
  register("post", "/assign", (req, a) => {
    const s = dialerStore(),
      ids = req.body.contactIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 1000)
      fail("Select 1–1,000 contacts.");
    const assignedTo = assignee(text(req.body.assignedTo));
    s.tx(() => {
      for (const id of ids) {
        const c = s.get<Contact>("contact", id);
        if (!c) fail("Contact not found", 404);
        s.put("contact", { ...c, assignedTo, updatedAt: now() });
        s.queue(c.ownerId, {
          id: uid(),
          type: "assignment",
          assignedTo,
          contactId: id,
          actorId: a.id,
        });
      }
      s.audit(a.id, "contacts_assigned", { count: ids.length, assignedTo });
    });
    return { ok: true };
  });
  register("post", "/contacts/:id/notes", (req, a) => {
    const s = dialerStore(),
      c = s.get<Contact>("contact", String(req.params.id)),
      body = text(req.body.text, 4000);
    if (!c || !body) fail("A contact and note are required.");
    return s.tx(() => {
      const n = {
        id: uid(),
        contactId: c.id,
        text: body,
        actorId: a.id,
        actorName: a.name,
        at: now(),
      };
      s.put("note", n);
      s.queue(c.ownerId, {
        id: "note:" + n.id,
        type: "note",
        contactId: c.id,
        actorId: a.id,
        notes: body,
        at: n.at,
      });
      return { note: n };
    });
  });
  register("post", "/sessions", (req, a) => ({
    session: dialerStore().start(
      a.id,
      a.name,
      text(req.body.listId),
      text(req.body.lineId),
      Array.isArray(req.body.contactIds) ? req.body.contactIds : undefined,
      text(req.body.queueId) || undefined,
    ),
  }));
  register("post", "/sessions/:id/action", (req, a) => ({
    session: dialerStore().sessionAction(
      String(req.params.id),
      a.id,
      text(req.body.action),
    ),
  }));
  register("post", "/sessions/:id/calls", (req, a) => ({
    call: dialerStore().beginCall(String(req.params.id), a.id),
  }));
  register("post", "/calls/:id/outcome", (req, a) => ({
    call: dialerStore().finishCall(
      String(req.params.id),
      a.id,
      text(req.body.outcome),
      text(req.body.notes, 4000),
    ),
  }));
  register("post", "/appointments", (req, a) => {
    if (req.body.assignedTo) assignee(text(req.body.assignedTo));
    return { appointment: dialerStore().appointment(a.id, req.body) };
  });
  register("patch", "/appointments/:id", (req, a) => {
    if (req.body.assignedTo) assignee(text(req.body.assignedTo));
    return {
      appointment: dialerStore().appointment(
        a.id,
        req.body,
        String(req.params.id),
      ),
    };
  });
  register("get", "/numbers", (_req,actor) => {
    const sources = dialerStore().all("numbers"),
      numbers = [
        ...new Map(
          sources.flatMap((s) => s.numbers || []).map((n) => [n.id, n]),
        ).values(),
      ];
    return {
      numbers:numbers.map(n=>({...n,selectable:!!sources.find(s=>s.id===actor.id&&!s.error&&Date.now()-Date.parse(s.at)<600000)?.numbers?.some(x=>x.id===n.id)})),
      sources: sources.map((s) => ({
        ownerId: s.id,
        at: s.at,
        error: s.error,
      })),
      assignments: roster().map((u) => ({
        ...u,
        number:
          getDialerTeam().find((x) => x.id === u.id)?.quoPhoneNumber || null,
      })),
      purchaseSupported: false,
      manageUrl: "https://my.quo.com/",
    };
  });
  register("post", "/numbers/default", (req, a) => {
    if (tenantOwner())
      fail(
        "Set your default number through the main Command Center account service.",
        409,
      );
    const numbers = dialerStore()
        .all("numbers")
        .flatMap((s) => s.numbers || []),
      n = numbers.find((n) => n.id === text(req.body.lineId));
    if (!n) fail("Number is not available. Refresh numbers first.");
    updateUser(a.id, { quoPhoneNumberId: n.id, quoPhoneNumber: n.number });
    return { ok: true, number: n };
  });
  register("get", "/discovery", (req) => {
    const result = searchListings({
      q: text(req.query.q),
      city: text(req.query.city),
      status: text(req.query.status),
      limit: 200,
    });
    return {
      ...result,
      coverage: listingCounts(),
      lastSync: lastSuccessfulSync(),
      notice:
        "Connected MLS properties only. Listing agent contact information is not homeowner contact information. Owner phone enrichment is not connected.",
    };
  });
  register("get", "/export", (req) => {
    const s = dialerStore(),
      listId = text(req.query.listId),
      ids = listId ? new Set(s.members(listId)) : null;
    const safe = (x: any) => {
      let v = String(x ?? "");
      if (/^[=+@\-\t\r]/.test(v)) v = "'" + v;
      return '"' + v.replace(/"/g, '""') + '"';
    };
    const rows = s.contacts().filter((c) => !ids || ids.has(c.id));
    return {
      filename: "dialer-contacts.csv",
      csv: [
        ["Name", "Phone", "Email", "Address", "City", "Source", "Do not call"],
        ...rows.map((c) => [
          c.name,
          c.phone,
          c.email,
          c.address,
          c.city,
          c.source,
          c.dnc ? "Yes" : "No",
        ]),
      ]
        .map((r) => r.map(safe).join(","))
        .join("\r\n"),
      count: rows.length,
    };
  });
}
