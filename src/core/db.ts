import { verifyCrmMigrationBackup } from "./brivityCrmBackup.js";
import { createHash } from "node:crypto";
import { atomicJson } from "./atomicJson.js";
import { sharedTasksEnabled, sharedTaskList, sharedTaskCreate, sharedTaskUpdate, sharedTaskDelete } from "./sharedTasks.js";
import { dataPath } from "./tenantData.js";
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname } from "path";
import { channelForLead } from "./messageChannels.js";

import type {
  CommandTask,
  CommandTaskChecklistItem,
  CommandTaskColor,
  CommandTaskColumn,
  CommandTasksSummary,
  CommandTaskStatus,
  Conversation,
  Criteria,
  Lead,
  Message,
  DashboardSnapshot,
  CrmStatus,
  CrmStatusValue,
  LeadDeal,
  LeadActivity,
  LeadActivityType,
  SkipTraceResult,
  ListingStatus,
  LeadAutoPlanEnrollment,
  SigningDocument,
  ShowingAppointment,
  MojoOutreach,
  ConversationEscalationTrigger,
  PreApprovalStatus,
} from "./types.js";
import { CRM_STATUSES, COMMAND_TASK_STATUSES } from "./types.js";
import { getDeals, sumClosedDealGCI } from "./deals.js";
import { getTagTemplates } from "./tagTemplates.js";
import { getUsers } from "./users.js";
import { buildTasksSummary } from "./tasks.js";
import { buildMarcoTasksSummary, getMarcoTasks } from "./marcoTasks.js";
import { sendTwilioMessage } from "../integrations/twilio/index.js";
import { getAutoPlans } from "./autoPlans.js";
import { findTriggeredEnrollment } from "./autoPlanTriggers.js";

const CRM_STATUS_SET = new Set<string>(CRM_STATUSES);

/** Normalize CRM intent; defaults to buyer. */
export function normalizeCrmIntent(raw: unknown): Lead["crmIntent"] {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
  if (s === "seller") return "seller";
  if (s === "buyer_seller" || s === "buyer+seller" || s === "buyer/seller" || s === "buyer-seller") {
    return "buyer_seller";
  }
  return "buyer";
}

/** Normalize tag list — any non-empty strings; deduped. Legacy status-like labels may remain until cleaned up. */
export function normalizeCrmTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const t of raw) {
    if (typeof t === "string") {
      const s = t.trim();
      if (s && !out.includes(s)) out.push(s);
    }
  }
  return out;
}

/** Map legacy / unknown status strings to current CrmStatus without throwing. */
export function normalizeCrmStatus(raw: unknown): CrmStatus {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  const legacy: Record<string, CrmStatus> = {
    not_contacted: "new",
    contacted: "hot",
    warm: "watch",
    cold: "unresponsive",
    nurture: "nurture",
    dead: "dead",
    new: "new",
    hot: "hot",
    watch: "watch",
    unresponsive: "unresponsive",
  };
  if (legacy[s]) return legacy[s];
  if (CRM_STATUS_SET.has(s)) return s as CrmStatus;
  return "new";
}

/**
 * File-backed store: persists to /data/db.json (Fly volume) or DB_JSON_PATH.
 * Local dev default: ./data/local-dashboard-db.json when the Fly path is missing.
 */
function resolveDbPath(): string {
  const explicit = process.env.DB_JSON_PATH?.trim();
  if (explicit) return explicit;
  const flyDefault = dataPath("db.json");
  if (existsSync(flyDefault)) return flyDefault;
  return dataPath("local-dashboard-db.json");
}

const DB_PATH = resolveDbPath();

const leadsById = new Map<string, Lead>();
const leadKeyToId = new Map<string, string>(); // platform + userId -> leadId
const conversationsByLeadId = new Map<string, Conversation>();
let commandTasksStore: CommandTask[] = [];

let idCounter = 1;

function nextLeadId(): string {
  while(leadsById.has(String(idCounter)))idCounter++;
  return String(idCounter++);
}

function nowIso(): string {
  return new Date().toISOString();
}

const COMMAND_COLUMNS = new Set<CommandTaskColumn>([
  "urgent",
  "today",
  "tomorrow",
  "this_week",
  "this_month",
]);
const COMMAND_COLORS = new Set<CommandTaskColor>([
  "red",
  "amber",
  "green",
  "blue",
  "purple",
  "gray",
]);

type PersistedShape = {
  idCounter: number;
  leadsById: Record<string, Lead>;
  leadKeyToId: Record<string, string>;
  conversationsByLeadId: Record<string, Conversation>;
  commandTasks?: CommandTask[];
};

/**
 * Checklist items must survive the disk round trip. The board saves them fine,
 * but this load-path normalizer predates the checklist/dueTime/reminder/sort
 * fields and silently dropped all four on every restart — and the next
 * persistToFile() then wrote the stripped tasks back, so the loss looked like
 * "checklists vanish when the page refreshes" and was permanent.
 */
function normalizeChecklist(raw: unknown): CommandTaskChecklistItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: CommandTaskChecklistItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const text = typeof e.text === "string" ? e.text.trim().slice(0, 500) : "";
    if (!text) continue;
    items.push({
      id: typeof e.id === "string" && e.id.trim() ? e.id.trim().slice(0, 64) : randomUUID(),
      text,
      done: e.done === true,
      taskId: typeof e.taskId === "string" && e.taskId.trim() ? e.taskId.trim().slice(0, 64) : undefined,
    });
    if (items.length >= 100) break;
  }
  return items.length ? items : undefined;
}

function normalizeCommandTask(raw: unknown): CommandTask | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as Record<string, unknown>;
  const title = typeof t.title === "string" ? t.title.trim() : "";
  if (!title) return null;
  const column = COMMAND_COLUMNS.has(t.column as CommandTaskColumn)
    ? (t.column as CommandTaskColumn)
    : "today";
  const status: CommandTaskStatus = COMMAND_TASK_STATUSES.includes(t.status as CommandTaskStatus)
    ? (t.status as CommandTaskStatus)
    : "pending";
  const color = COMMAND_COLORS.has(t.color as CommandTaskColor)
    ? (t.color as CommandTaskColor)
    : "blue";
  return {
    id: typeof t.id === "string" && t.id ? t.id : randomUUID(),
    title,
    description: typeof t.description === "string" ? t.description : undefined,
    checklist: normalizeChecklist(t.checklist),
    column,
    status,
    previousStatus: COMMAND_TASK_STATUSES.includes(t.previousStatus as CommandTaskStatus)
      ? (t.previousStatus as CommandTaskStatus)
      : undefined,
    color,
    recurring: t.recurring === true,
    recurringInterval:
      t.recurringInterval === "daily" ||
      t.recurringInterval === "every_3_days" ||
      t.recurringInterval === "every_5_days" ||
      t.recurringInterval === "weekly" ||
      t.recurringInterval === "monthly" ||
      t.recurringInterval === "biweekly"
        ? t.recurringInterval === "biweekly"
          ? "every_3_days"
          : (t.recurringInterval as CommandTask["recurringInterval"])
        : undefined,
    createdBy: typeof t.createdBy === "string" ? t.createdBy : undefined,
    assignedTo: typeof t.assignedTo === "string" ? t.assignedTo : undefined,
    dueDate: typeof t.dueDate === "string" ? t.dueDate.slice(0, 10) : undefined,
    dueTime: typeof t.dueTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t.dueTime)
      ? t.dueTime
      : undefined,
    reminderMinutes: Array.isArray(t.reminderMinutes)
      ? t.reminderMinutes
          .map((n) => Math.round(Number(n)))
          .filter((n) => Number.isFinite(n) && n >= 0 && n <= 1440)
      : undefined,
    sortOrder: typeof t.sortOrder === "number" && Number.isFinite(t.sortOrder)
      ? t.sortOrder
      : undefined,
    // Round-tripped deliberately. This normalizer rebuilds every task from a
    // fixed field list on each boot, so a field missing HERE is stripped from
    // disk on the next write — which is exactly how checklists were silently
    // lost for weeks. A content link that vanished on deploy would orphan the
    // task from its card with no way to recover the association.
    contentSlotId: typeof t.contentSlotId === "string" && t.contentSlotId ? t.contentSlotId : undefined,
    completedAt: typeof t.completedAt === "string" ? t.completedAt : undefined,
    createdAt: typeof t.createdAt === "string" ? t.createdAt : nowIso(),
    updatedAt: typeof t.updatedAt === "string" ? t.updatedAt : nowIso(),
    tags: Array.isArray(t.tags)
      ? t.tags.filter((x): x is string => typeof x === "string")
      : undefined,
  };
}

let committed = JSON.stringify({idCounter:1,leadsById:{},leadKeyToId:{},conversationsByLeadId:{},commandTasks:[]});
function restoreCommitted(): void {
  const data = JSON.parse(committed);
  idCounter=data.idCounter; commandTasksStore=data.commandTasks || [];
  for (const [map, values] of [[leadsById,data.leadsById],[leadKeyToId,data.leadKeyToId],[conversationsByLeadId,data.conversationsByLeadId]] as [Map<string,any>,Record<string,any>][]) {
    map.clear(); for(const [key,value] of Object.entries(values)) map.set(key,value);
  }
}
function persistToFile(): void {
  try {
    mkdirSync(dirname(DB_PATH), { recursive: true });
    const data: PersistedShape = {
      idCounter,
      leadsById: Object.fromEntries(leadsById),
      leadKeyToId: Object.fromEntries(leadKeyToId),
      conversationsByLeadId: Object.fromEntries(conversationsByLeadId),
      commandTasks: commandTasksStore,
    };
    const serialized=JSON.stringify(data);
    if(serialized===committed && existsSync(DB_PATH))return;
    atomicJson(DB_PATH, data);
    committed = serialized;
  } catch (err) {
    restoreCommitted();
    throw err;
  }
}

function loadFromFile(): void {
  try {
    if (!existsSync(DB_PATH)) {
      return;
    }
    const raw = readFileSync(DB_PATH, "utf8");
    if (!raw.trim()) throw new Error("CRM store is empty; original file preserved for recovery");
    const data = JSON.parse(raw) as Partial<PersistedShape>;
    if (!data || !data.leadsById || Array.isArray(data.leadsById) || typeof data.leadsById !== "object") throw new Error("Invalid CRM store; original file preserved for recovery");

    if (typeof data.idCounter === "number" && data.idCounter >= 1) {
      idCounter = data.idCounter;
    }

    leadsById.clear();
    leadKeyToId.clear();
    conversationsByLeadId.clear();
    commandTasksStore = [];

    if (data.leadsById && typeof data.leadsById === "object") {
      for (const [k, v] of Object.entries(data.leadsById)) {
        if (v && typeof v === "object") {
          leadsById.set(k, v as Lead);
        }
      }
    }

    if (data.leadKeyToId && typeof data.leadKeyToId === "object") {
      for (const [k, v] of Object.entries(data.leadKeyToId)) {
        if (typeof v === "string") {
          leadKeyToId.set(k, v);
        }
      }
    }

    if (data.conversationsByLeadId && typeof data.conversationsByLeadId === "object") {
      for (const [k, v] of Object.entries(data.conversationsByLeadId)) {
        const conv = v as Conversation;
        if (conv && typeof conv === "object" && Array.isArray(conv.messages)) {
          conversationsByLeadId.set(k, conv);
        }
      }
    }

    if (Array.isArray(data.commandTasks)) {
      commandTasksStore = data.commandTasks
        .map(normalizeCommandTask)
        .filter((t): t is CommandTask => t !== null);
    }
  } catch (err) {
    throw new Error("CRM store could not be loaded; refusing to overwrite it", {cause:err});
  }
}

loadFromFile();
committed = JSON.stringify({idCounter,leadsById:Object.fromEntries(leadsById),leadKeyToId:Object.fromEntries(leadKeyToId),conversationsByLeadId:Object.fromEntries(conversationsByLeadId),commandTasks:commandTasksStore});

/** Clear all leads and conversations; persists empty state. */
export function resetMemoryStore(): void {
  leadsById.clear();
  leadKeyToId.clear();
  conversationsByLeadId.clear();
  commandTasksStore = [];
  idCounter = 1;
  persistToFile();
}

export function getCommandTasks(includeCarlos = false): CommandTask[] {
  return sharedTasksEnabled() ? sharedTaskList(includeCarlos) : [...commandTasksStore];
}

/** Background reminders run only in the assignee's process, not every viewer's. */
export function getAssignedCommandTasks(): CommandTask[] {
  const tasks=getCommandTasks();
  return process.env.TENANT_OWNER_ID ? tasks.filter(t => String(t.assignedTo || "").trim().toLowerCase() === process.env.TENANT_MEMBER) : tasks;
}

export function saveCommandTasks(tasks: CommandTask[], previous?: CommandTask[]): void {
  if (sharedTasksEnabled()) {
    if (!previous) throw new Error("Shared bulk task updates require the original snapshot");
    for (const task of tasks) { const old = previous.find(t => t.id === task.id); if (old && old.status !== task.status) sharedTaskUpdate(task.id, {status:task.status,previousStatus:task.previousStatus}, old); }
    return;
  }
  commandTasksStore = tasks;
  persistToFile();
}

export function buildCommandTasksSummary(tasks?: CommandTask[]): CommandTasksSummary {
  const list = tasks ?? getCommandTasks();
  const active = list.filter((t) => t.status !== "done");
  return {
    urgent: active.filter((t) => t.column === "urgent").length,
    today: active.filter((t) => t.column === "today").length,
    totalPending: active.length,
  };
}

export function seedCommandTasksIfEmpty(): CommandTask[] {
  if (sharedTasksEnabled()) return getCommandTasks();
  if (commandTasksStore.length > 0) return commandTasksStore;

  const seeds: Omit<CommandTask, "id" | "createdAt" | "updatedAt" | "status">[] = [
    { title: "Draft weekly email to buyer leads", column: "today", color: "blue", assignedTo: "carlos", recurring: true, recurringInterval: "weekly", createdBy: "carlos" },
    { title: "Add new TikTok leads to Brivity CRM", column: "today", color: "amber", assignedTo: "carlos", createdBy: "carlos" },
    { title: "Confirm tomorrow's consultation appointments", column: "today", color: "green", assignedTo: "carlos", createdBy: "carlos" },
    { title: "Send listing agreement to new seller lead", column: "urgent", color: "red", assignedTo: "carlos", createdBy: "carlos" },
    { title: "Follow up on unsigned buyer rep for Geno Perez", column: "urgent", color: "red", assignedTo: "carlos", createdBy: "carlos" },
    { title: "Weekly check-in on all active transactions", column: "this_week", color: "purple", assignedTo: "carlos", recurring: true, recurringInterval: "weekly", createdBy: "carlos" },
    { title: "Post TikTok videos, 7 per day target", column: "today", color: "blue", assignedTo: "carlos", recurring: true, recurringInterval: "daily", createdBy: "carlos" },
    { title: "Send property options to Canyon Lake inquiry", column: "tomorrow", color: "blue", assignedTo: "carlos", createdBy: "carlos" },
    { title: "Geno Perez, every 3 week check-in re: August closing", column: "this_week", color: "green", assignedTo: "carlos", recurring: true, recurringInterval: "every_3_days", createdBy: "carlos" },
    { title: "Send weekly update to seller leads bucket", column: "this_week", color: "amber", assignedTo: "carlos", recurring: true, recurringInterval: "weekly", createdBy: "carlos" },
  ];

  for (const seed of seeds) {
    createCommandTask({ ...seed, status: "pending" });
  }
  return commandTasksStore;
}

export function createCommandTask(
  data: Omit<CommandTask, "id" | "createdAt" | "updatedAt">,
): CommandTask {
  const task: CommandTask = {
    ...data,
    id: randomUUID(),
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  if (sharedTasksEnabled()) return sharedTaskCreate(task);
  commandTasksStore.push(task);
  persistToFile();
  return task;
}

export function updateCommandTask(id: string, updates: Partial<CommandTask>): CommandTask | null {
  if (sharedTasksEnabled()) return sharedTaskUpdate(id, updates);
  const idx = commandTasksStore.findIndex((t) => t.id === id);
  if (idx === -1) return null;
  commandTasksStore[idx] = {
    ...commandTasksStore[idx],
    ...updates,
    updatedAt: nowIso(),
  };
  if (updates.status === "done" && !commandTasksStore[idx].completedAt) {
    commandTasksStore[idx].completedAt = nowIso();
  }
  persistToFile();
  return commandTasksStore[idx];
}

export function deleteCommandTask(id: string): boolean {
  if (sharedTasksEnabled()) return sharedTaskDelete(id);
  const filtered = commandTasksStore.filter((t) => t.id !== id);
  if (filtered.length === commandTasksStore.length) return false;
  commandTasksStore = filtered;
  persistToFile();
  return true;
}

function leadKey(platform: string, userId: string): string {
  return `${platform}::${userId}`;
}

export async function getLead(platform: string, userId: string): Promise<Lead | null> {
  const id = leadKeyToId.get(leadKey(platform, userId));
  if (!id) return null;
  return leadsById.get(id) ?? null;
}

/** Lookup by internal lead id (CRM / SMS). */
export async function getLeadById(leadId: string): Promise<Lead | null> {
  const id = String(leadId || "").trim();
  if (!id) return null;
  return leadsById.get(id) ?? null;
}

/** Alias for nurture/scoring modules. */
export const findLeadById = getLeadById;

/** Permanently remove a lead, its conversation, and platform key mapping. */
export function deleteLead(id: string): boolean {
  const leadId = String(id || "").trim();
  if (!leadId) return false;
  const lead = leadsById.get(leadId);
  if (!lead) return false;
  leadsById.delete(leadId);
  leadKeyToId.delete(leadKey(lead.platform, lead.userId));
  conversationsByLeadId.delete(leadId);
  return true;
}

/** Delete multiple leads; persists once if any were removed. */
export async function deleteLeads(ids: string[]): Promise<number> {
  let deleted = 0;
  for (const id of ids) {
    if (deleteLead(id)) deleted++;
  }
  if (deleted > 0) persistToFile();
  return deleted;
}

/** Last 10 digits — matches US numbers with or without +1. */
export function phoneMatchKey(phone: string | null | undefined): string | null {
  if (!phone?.trim()) return null;
  const d = phone.replace(/\D/g, "");
  if (d.length < 10) return null;
  return d.slice(-10);
}

/** First lead whose stored phone matches the given E.164 / local number. */
export async function findLeadByPhoneDigits(phone: string): Promise<Lead | null> {
  const key = phoneMatchKey(phone);
  if (!key) return null;
  for (const lead of leadsById.values()) {
    if (phoneMatchKey(lead.phone) === key) {
      return lead;
    }
  }
  return null;
}

function leadHasPhone(phone: string | null | undefined): boolean {
  return Boolean(phone?.trim());
}

function leadHasEmail(email: string | null | undefined): boolean {
  return Boolean(email?.trim());
}

async function triggerEmailMarketingIfNeeded(lead: Lead): Promise<void> {
  if (!leadHasEmail(lead.email)) return;
  const { onLeadEmailCaptured } = await import("../agents/emailMarketing/hooks.js");
  onLeadEmailCaptured(lead);
}

async function notifyNewPhoneCapture(lead: Lead): Promise<void> {
  const marcoNumber = process.env.MARCO_PHONE_NUMBER?.trim();
  const carlosNumber = process.env.CARLOS_PHONE_NUMBER?.trim();
  const message =
    `📱 New phone captured: ${lead.name || lead.username || "Unknown lead"} ` +
    `(${lead.source || "unknown source"}) — ${lead.phone}. Check CRM Leads tab.`;
  const recipients = [marcoNumber, carlosNumber].filter(Boolean) as string[];

  if (recipients.length === 0) {
    console.warn(
      "[PhoneCapture] MARCO_PHONE_NUMBER / CARLOS_PHONE_NUMBER not set — skipping SMS notification",
    );
    return;
  }

  for (const number of recipients) {
    try {
      const result = await sendTwilioMessage({ to: number, content: message });
      if (!result.success) {
        console.error("[PhoneCapture] Notification failed for", number, ":", result.error);
      } else {
        console.log("[PhoneCapture] Notified", number);
      }
    } catch (err) {
      console.error("[PhoneCapture] Notification failed for", number, ":", err);
    }
  }
}

function applyPhoneCaptureTransition(existing: Lead | null, lead: Lead): Lead {
  const hadBefore = existing ? leadHasPhone(existing.phone) : false;
  const hasNow = leadHasPhone(lead.phone);

  if (!hadBefore && hasNow) {
    const enriched: Lead = {
      ...lead,
      phoneCapturedAt: nowIso(),
      phoneNumberSeen: false,
    };
    return enriched;
  }

  if (!existing) {
    return lead;
  }

  return {
    ...lead,
    phoneCapturedAt: lead.phoneCapturedAt ?? existing.phoneCapturedAt,
    phoneNumberSeen:
      lead.phoneNumberSeen !== undefined
        ? lead.phoneNumberSeen
        : existing.phoneNumberSeen ?? (existing.phoneCapturedAt ? false : true),
  };
}

function normalizePreApprovalStatus(raw: unknown): PreApprovalStatus | null {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (s === "approved" || s === "in_progress" || s === "cash" || s === "not_approved") return s;
  return null;
}

async function triggerSourceRoutingIfNeeded(lead: Lead): Promise<Lead> {
  if (lead.sourceRoutingCompletedAt) return lead;

  const routedAt = nowIso();
  const marked: Lead = { ...lead, sourceRoutingCompletedAt: routedAt };
  leadsById.set(lead.id, marked);
  persistToFile();

  const { routeNewLead } = await import("../agents/leadNurture/sourceRouting.js");
  routeNewLead(marked).catch((err) => console.error("[SourceRouting]", err));
  return marked;
}

/**
 * Auto Plan trigger evaluation + status-change auto-pause. Runs on ORGANIC
 * writes only — createLead (a lead actually arriving) and updateLeadCrmFields
 * when one of the four trigger fields changed. The bulk paths (upsertLeadQuiet,
 * importLeadQuiet) deliberately never call this: Brivity's own triggers skip
 * mass imports, and ours enrolling 500 filed contacts into a texting drip would
 * be far worse than a missed nurture. Mutates and returns `next`.
 */
function applyAutoPlanAutomations(prev: Lead | null, next: Lead): Lead {
  try {
    const plans = getAutoPlans();
    const planById = new Map(plans.map((p) => [p.id, p]));

    // Auto-pause: the contact's status changed to a value a plan pauses on.
    if (prev && prev.crmStatus !== next.crmStatus && next.autoPlanEnrollments?.length) {
      next.autoPlanEnrollments = next.autoPlanEnrollments.map((enr) => {
        if (enr.status !== "active") return enr;
        const plan = planById.get(enr.planId);
        if (!plan?.autoPauseOnStatus) return enr;
        /* Brivity's rule has two shapes: pause on ONE named status, or on ANY
           status change at all. The second is the safety valve that matters —
           a contact whose status moved for any reason is one a human just
           touched, and a drip that keeps firing over that is the complaint. */
        const rule = String(plan.autoPauseOnStatus).toLowerCase();
        if (rule !== "any" && rule !== String(next.crmStatus).toLowerCase()) return enr;
        return { ...enr, status: "paused" as const };
      });
    }

    const relevantChanged =
      !prev ||
      prev.crmStatus !== next.crmStatus ||
      prev.crmIntent !== next.crmIntent ||
      (prev.source ?? null) !== (next.source ?? null) ||
      JSON.stringify(prev.tags ?? []) !== JSON.stringify(next.tags ?? []);
    if (!relevantChanged) return next;

    const hit = findTriggeredEnrollment(next, plans);
    if (hit) {
      next.autoPlanEnrollments = [
        ...(next.autoPlanEnrollments || []).filter((e) => e.planId !== hit.plan.id),
        {
          planId: hit.plan.id,
          planName: hit.plan.name,
          enrolledAt: nowIso(),
          currentStepIndex: 0,
          completedSteps: [],
          enrolledVia: hit.trigger.id,
          status: "active" as const,
        },
      ];
      next.activity = [
        ...(next.activity || []),
        {
          type: "auto_plan",
          description: `Auto-enrolled in "${hit.plan.name}" by trigger`,
          timestamp: nowIso(),
        },
      ];
    }
  } catch (err) {
    // A broken trigger store must never block a lead write.
    console.error("[autoPlans] trigger evaluation failed:", err);
  }
  return next;
}

/** Pause every active enrollment whose plan has the reply safety valve on. */
export function pauseAutoPlansOnInboundText(lead: Lead): Lead | null {
  const enrollments = lead.autoPlanEnrollments || [];
  if (!enrollments.some((e) => e.status === "active")) return null;
  let plans: ReturnType<typeof getAutoPlans>;
  try {
    plans = getAutoPlans();
  } catch {
    return null;
  }
  const planById = new Map(plans.map((p) => [p.id, p]));
  let changed = false;
  const next = enrollments.map((enr) => {
    if (enr.status !== "active") return enr;
    if (!planById.get(enr.planId)?.autoPauseOnReply) return enr;
    changed = true;
    return { ...enr, status: "paused" as const };
  });
  return changed ? { ...lead, autoPlanEnrollments: next } : null;
}

export async function createLead(lead: Omit<Lead, "id" | "createdAt" | "updatedAt">): Promise<Lead> {
  const id = nextLeadId();
  const createdAt = nowIso();
  let next = normalizeCrmDefaults({ ...lead, id, createdAt, updatedAt: createdAt });
  next = applyAutoPlanAutomations(null, next);
  if (leadHasPhone(next.phone)) {
    next = {
      ...next,
      phoneCapturedAt: createdAt,
      phoneNumberSeen: false,
    };
  }
  leadsById.set(id, next);
  leadKeyToId.set(leadKey(lead.platform, lead.userId), id);
  conversationsByLeadId.set(id, { messages: [] });
  persistToFile();
  if (leadHasPhone(next.phone)) void notifyNewPhoneCapture(next).catch(err=>console.error("[PhoneCapture]",err));
  const routed = await triggerSourceRoutingIfNeeded(next);
  if (leadHasEmail(routed.email) && !routed.autoReplyEmailSentAt) {
    void triggerEmailMarketingIfNeeded(routed);
  }
  return routed;
}

/**
 * Insert or update a lead with NO outbound side effects.
 *
 * `createLead` deliberately fires automations when a lead arrives: a phone
 * texts Marco and Carlos via Twilio, an email schedules a marketing auto-reply
 * and starts a drip. That is right for a new lead coming out of the DMs, and
 * badly wrong for a bulk import of contacts that already exist elsewhere —
 * filing 500 Brivity contacts through it would send hundreds of texts and email
 * hundreds of cold contacts unprompted.
 *
 * This is the import path: same store, same normalisation, no automations. Use
 * it only for records being filed, never for a lead that has just come in.
 */
export function upsertLeadQuiet(
  input: Omit<Lead, "id" | "createdAt" | "updatedAt"> & { id?: string },
): Lead {
  const lead = stageQuietLead(input);
  persistToFile();
  return lead;
}

function stageQuietLead(input: Parameters<typeof upsertLeadQuiet>[0]): Lead {
  const now = nowIso();
  const existing = input.id ? leadsById.get(input.id) : undefined;
  if (existing) {
    const merged = normalizeCrmDefaults({ ...existing, ...input, id: existing.id, updatedAt: now });
    recordStageChange(existing, merged);
    leadsById.set(existing.id, merged);
    return merged;
  }
  const id = input.id && !leadsById.has(input.id) ? input.id : nextLeadId();
  const created = normalizeCrmDefaults({ ...input, id, createdAt: now, updatedAt: now } as Lead);
  leadsById.set(id, created);
  leadKeyToId.set(leadKey(created.platform, created.userId), id);
  if (!conversationsByLeadId.has(id)) conversationsByLeadId.set(id, { messages: [] });
  return created;
}

// This writer runs synchronously inside one tenant process. No CRM request can
// interleave between the version check, the staged updates and the atomic save.
export function assertWorkbookEmailAllowed(recipients: string[]) {
  const addresses = new Set(recipients.flatMap(value =>
    value.toLowerCase().match(/[\w.%+\-]+@[\w.\-]+\.[a-z]{2,}/g) || []));
  for (const lead of leadsById.values()) {
    if (lead.brivitySuppressedEmails?.some(address => addresses.has(address))) {
      throw Error("Recipient has opted out of email");
    }
  }
}

export function workbookStoreVersion(): string {
  return createHash("sha256").update(committed).digest("hex");
}

export function rehearseWorkbookBackup() {
  const backup = verifyCrmMigrationBackup(DB_PATH,dataPath("brivity-migration","backups"));
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const scratch = fs.mkdtempSync(dataPath("brivity-migration","restore-"));
  const restored = path.join(scratch,"db.json");
  try {
    fs.copyFileSync(backup.backupPath,restored,fs.constants.COPYFILE_EXCL);
    const bytes = fs.readFileSync(restored);
    if (createHash("sha256").update(bytes).digest("hex") !== backup.fingerprint ||
        JSON.stringify(JSON.parse(bytes.toString("utf8"))) !== committed) {
      throw Error("Restored CRM snapshot differs from active store");
    }
    return {backupFingerprint:backup.fingerprint,version:workbookStoreVersion()};
  } finally {
    if (fs.existsSync(restored)) fs.unlinkSync(restored);
    fs.rmdirSync(scratch);
  }
}

export function commitQuietWorkbookBatch(owner: string, expectedVersion: string,
  rows: Parameters<typeof upsertLeadQuiet>[0][]) {
  if (!owner || owner !== process.env.TENANT_OWNER_ID || expectedVersion !== workbookStoreVersion()) {
    throw Error("Account or preview changed");
  }
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row.id || !row.brivityId || row.assignedUserId !== owner || seen.has(row.id)) {
      throw Error("Invalid workbook identity");
    }
    seen.add(row.id);
    const prior = leadsById.get(row.id);
    if (prior && (prior.assignedUserId !== owner || prior.platform !== row.platform ||
      prior.userId !== row.userId || (prior.brivityId && prior.brivityId !== row.brivityId))) {
      throw Error("Existing identity requires review");
    }
    const indexed = leadKeyToId.get(leadKey(row.platform,row.userId));
    if (indexed && indexed !== row.id) throw Error("Conflicting lead identity");
  }
  const backup = verifyCrmMigrationBackup(DB_PATH,dataPath("brivity-migration","backups"));
  const before = committed;
  try {
    for (const row of rows) stageQuietLead(row);
    persistToFile();
    return { count: rows.length, beforeFingerprint: backup.fingerprint, afterVersion: workbookStoreVersion() };
  } catch (error) {
    committed = before;
    restoreCommitted();
    throw error;
  }
}

// Internal rollback consumes the receipt from a successful batch. Refuse to
// overwrite changes made by an operator after that batch committed.
export function rollbackQuietWorkbookBatch(owner: string,
  receipt: ReturnType<typeof commitQuietWorkbookBatch>) {
  if (!owner || owner !== process.env.TENANT_OWNER_ID || receipt.afterVersion !== workbookStoreVersion() ||
      !/^[a-f0-9]{64}$/.test(receipt.beforeFingerprint)) throw Error("Rollback requires reconciliation");
  const saved = readFileSync(dataPath("brivity-migration","backups",receipt.beforeFingerprint + ".json"));
  if (createHash("sha256").update(saved).digest("hex") !== receipt.beforeFingerprint) {
    throw Error("Rollback backup mismatch");
  }
  const prior = JSON.parse(saved.toString("utf8")) as PersistedShape;
  const previous = committed;
  try {
    committed = JSON.stringify(prior);
    restoreCommitted();
    atomicJson(DB_PATH, prior);
  } catch (error) {
    committed = previous;
    restoreCommitted();
    throw error;
  }
}

/** Recover contact context without replaying source routing, campaigns or capture automation. */
export function recoverHistoricalPhone(lead: Lead, phone: string): Lead {
  const existing = leadsById.get(lead.id) ?? lead;
  if (existing.phone) return existing;
  const recovered = { ...existing, phone, updatedAt: nowIso() };
  leadsById.set(lead.id, recovered);
  persistToFile();
  return recovered;
}

function recordStageChange(existing: Lead, next: Lead, actor?: string) {
  next.stageChanges = existing.stageChanges;
  if (existing.crmStage && next.crmStage && existing.crmStage !== next.crmStage) {
    next.stageChanges = [...(existing.stageChanges || []), {
      from: existing.crmStage, to: next.crmStage, at: nowIso(),
      ...(actor ? { actor } : {}),
    }];
  }
}

export async function updateLead(lead: Lead, stageActor?: string): Promise<Lead | undefined> {
  const existing = leadsById.get(lead.id);
  if (!existing) {
    let normalized = normalizeCrmDefaults({ ...lead, createdAt: nowIso(), updatedAt: nowIso() });
    normalized = applyPhoneCaptureTransition(null, normalized);
    leadsById.set(lead.id, normalized);
    persistToFile();
    if (leadHasPhone(normalized.phone)) void notifyNewPhoneCapture(normalized).catch(err=>console.error("[PhoneCapture]",err));
    return leadsById.get(lead.id);
  }
  const normalized = normalizeCrmDefaults({ ...lead, updatedAt: nowIso() });
  recordStageChange(existing, normalized, stageActor);
  const updated = applyPhoneCaptureTransition(existing, normalized);
  leadsById.set(lead.id, updated);
  persistToFile();

  const phoneNewlyCaptured =
    existing && !leadHasPhone(existing.phone) && leadHasPhone(updated.phone);
  if (phoneNewlyCaptured) void notifyNewPhoneCapture(updated).catch(err=>console.error("[PhoneCapture]",err));
  if (phoneNewlyCaptured && !updated.sourceRoutingCompletedAt) {
    return await triggerSourceRoutingIfNeeded(updated);
  }

  const emailNewlyCaptured =
    existing && !leadHasEmail(existing.email) && leadHasEmail(updated.email);
  if (emailNewlyCaptured && !updated.autoReplyEmailSentAt) {
    void triggerEmailMarketingIfNeeded(updated);
  }

  return updated;
}

export async function getConversation(leadId: string): Promise<Conversation> {
  return conversationsByLeadId.get(leadId) ?? { messages: [] };
}

/**
 * How many times this lead has replied over DM.
 *
 * Synchronous on purpose: lead scoring runs this across every lead in one pass
 * and is itself sync. The conversations live in an in-memory Map, so there is
 * nothing to await.
 *
 * A `user` message is a message FROM the lead. This is the DM equivalent of an
 * inbound SMS, and it is the number lead scoring should have been reading all
 * along on a business whose funnel runs on Instagram and TikTok.
 */
export function getInboundDmCount(leadId: string): number {
  const conv = conversationsByLeadId.get(leadId);
  if (!conv) return 0;
  return conv.messages.reduce((n, m) => (m.role === "user" ? n + 1 : n), 0);
}

/**
 * When this lead last said something to us, or null if they never have.
 *
 * Deliberately the last INBOUND message rather than the last message: five
 * unanswered follow-ups we sent yesterday do not make a lead warm, and using
 * "last touched" would let the system mistake its own activity for interest.
 */
export function getLastInboundDmAt(leadId: string): string | null {
  const conv = conversationsByLeadId.get(leadId);
  if (!conv) return null;
  for (let i = conv.messages.length - 1; i >= 0; i--) {
    if (conv.messages[i].role === "user") return conv.messages[i].at;
  }
  return null;
}

export async function mergeConversationHistory(leadId: string, history: import("../integrations/zernio/history.js").HistoryMessage[]): Promise<void> {
  const conversation = conversationsByLeadId.get(leadId) ?? { messages: [] };
  let changed = false;
  for (const item of history) {
    if (conversation.messages.some(m => m.providerMessageId === item.id ||
      (m.role === item.role && m.text === item.text && Math.abs(Date.parse(m.at) - Date.parse(item.at)) < 120000))) continue;
    conversation.messages.push({ role: item.role, text: item.text, at: item.at, providerMessageId: item.id });
    changed = true;
  }
  if (changed) {
    conversation.messages.sort((a, b) => a.at.localeCompare(b.at));
    conversationsByLeadId.set(leadId, conversation);
    persistToFile();
  }
}

export async function appendMessage(
  leadId: string,
  role: Message["role"],
  text: string,
): Promise<void> {
  const conversation = conversationsByLeadId.get(leadId) ?? { messages: [] };
  conversation.messages.push({ role, text, at: nowIso() });
  conversationsByLeadId.set(leadId, conversation);
  persistToFile();
}

const DEAL_STAGES = new Set(["prospect", "active", "under_contract", "closed"]);

/** Normalize an arbitrary deal payload to a LeadDeal or null. */
export function normalizeCrmDeal(raw: unknown): LeadDeal | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  const name = typeof d.name === "string" && d.name.trim() ? d.name.trim() : "";
  if (!name) return null;
  const stageRaw = typeof d.stage === "string" ? d.stage : "prospect";
  const stage = (DEAL_STAGES.has(stageRaw) ? stageRaw : "prospect") as LeadDeal["stage"];
  const valueNum = d.value === null || d.value === undefined || d.value === "" ? null : Number(d.value);
  return {
    name,
    address: typeof d.address === "string" && d.address.trim() ? d.address.trim() : null,
    value: typeof valueNum === "number" && Number.isFinite(valueNum) ? valueNum : null,
    stage,
    closeDate: typeof d.closeDate === "string" && d.closeDate.trim() ? d.closeDate.trim() : null,
    notes: typeof d.notes === "string" && d.notes.trim() ? d.notes.trim() : null,
  };
}

const ACTIVITY_TYPES = new Set([
  "email_logged",
  "text_logged",
  "appointment",
  "note",
  "other",
  "call",
  "call_made",
  "skip_trace",
  "text_sent",
  "text_received",
  "email_sent",
  "web_visit",
  "home_hearted",
  "home_clicked",
  "re_engagement",
  "listing_off_market",
  "listing_active",
  "task",
  "email_pending",
  "auto_plan",
]);

/** Normalize an arbitrary activity payload to a LeadActivity[] (drops invalid entries). */
export function normalizeCrmActivity(raw: unknown): LeadActivity[] {
  if (!Array.isArray(raw)) return [];
  const out: LeadActivity[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    const type = typeof a.type === "string" && ACTIVITY_TYPES.has(a.type) ? (a.type as LeadActivityType) : null;
    if (!type) continue;
    const entry: LeadActivity = {
      type,
      description: typeof a.description === "string" ? a.description : "",
      timestamp: typeof a.timestamp === "string" && a.timestamp ? a.timestamp : nowIso(),
    };
    if (typeof a.notes === "string" && a.notes.trim()) entry.notes = a.notes.trim();
    if (typeof a.subType === "string" && a.subType.trim()) entry.subType = a.subType.trim().slice(0, 60);
    if (typeof a.author === "string" && a.author.trim()) entry.author = a.author.trim().slice(0, 120);
    /* `meta` MUST be round-tripped here. This function rebuilds every activity
       entry from a fixed field list on each write, so a key it does not know
       about is destroyed — the same way normalizeCommandTask silently stripped
       task checklists until one write made the loss permanent (FORAI,
       2026-08-09). Flat scalars only, and capped, because this is display
       detail on a card and not a place to smuggle state. */
    if (a.meta && typeof a.meta === "object" && !Array.isArray(a.meta)) {
      const src = a.meta as Record<string, unknown>;
      const meta: Record<string, string | number | boolean | null> = {};
      for (const key of Object.keys(src)) {
        if (Object.keys(meta).length >= 16) break;
        const k = key.trim().slice(0, 40);
        if (!k) continue;
        const v = src[key];
        if (v === null) meta[k] = null;
        else if (typeof v === "string") meta[k] = v.slice(0, 600);
        else if (typeof v === "number" && Number.isFinite(v)) meta[k] = v;
        else if (typeof v === "boolean") meta[k] = v;
      }
      if (Object.keys(meta).length) entry.meta = meta;
    }
    out.push(entry);
  }
  return out;
}

function normalizeSkipTraceResults(raw: unknown): SkipTraceResult[] {
  if (!Array.isArray(raw)) return [];
  const out: SkipTraceResult[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const runAt = typeof r.runAt === "string" && r.runAt ? r.runAt : nowIso();
    const source = typeof r.source === "string" ? r.source : "manual";
    const confidence =
      r.confidence === "high" || r.confidence === "medium" || r.confidence === "low" ? r.confidence : undefined;
    const ownership: SkipTraceResult["propertyOwnership"] = [];
    if (Array.isArray(r.propertyOwnership)) {
      for (const p of r.propertyOwnership) {
        if (!p || typeof p !== "object") continue;
        const po = p as Record<string, unknown>;
        const address = typeof po.address === "string" ? po.address : "";
        const owner = typeof po.owner === "string" ? po.owner : "";
        if (!address) continue;
        ownership.push({
          address,
          owner,
          estimatedValue: typeof po.estimatedValue === "number" ? po.estimatedValue : undefined,
          lastSaleDate: typeof po.lastSaleDate === "string" ? po.lastSaleDate : undefined,
          lastSalePrice: typeof po.lastSalePrice === "number" ? po.lastSalePrice : undefined,
        });
      }
    }
    const phones: string[] = [];
    if (Array.isArray(r.additionalPhones)) {
      for (const ph of r.additionalPhones) {
        if (typeof ph === "string" && ph.trim()) phones.push(ph.trim());
      }
    }
    out.push({
      runAt,
      source,
      foundName: typeof r.foundName === "string" ? r.foundName : undefined,
      foundEmail: typeof r.foundEmail === "string" ? r.foundEmail : undefined,
      foundAddress: typeof r.foundAddress === "string" ? r.foundAddress : undefined,
      propertyOwnership: ownership.length ? ownership : undefined,
      additionalPhones: phones.length ? phones : undefined,
      confidence,
      raw: r.raw,
    });
  }
  return out;
}

/** Normalize an arbitrary payload to LeadAutoPlanEnrollment[] (drops invalid entries). */
export function normalizeAutoPlanEnrollments(raw: unknown): LeadAutoPlanEnrollment[] {
  if (!Array.isArray(raw)) return [];
  const out: LeadAutoPlanEnrollment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const e = item as Record<string, unknown>;
    const planId = typeof e.planId === "string" ? e.planId : "";
    if (!planId) continue;
    const status =
      e.status === "paused" || e.status === "completed" ? (e.status as "paused" | "completed") : "active";
    const entry: LeadAutoPlanEnrollment = {
      planId,
      planName: typeof e.planName === "string" ? e.planName : "",
      enrolledAt: typeof e.enrolledAt === "string" && e.enrolledAt ? e.enrolledAt : nowIso(),
      currentStepIndex: typeof e.currentStepIndex === "number" && e.currentStepIndex >= 0 ? e.currentStepIndex : 0,
      completedSteps: Array.isArray(e.completedSteps)
        ? e.completedSteps.filter((s): s is string => typeof s === "string")
        : [],
      status,
    };
    /* completedAt drives step chaining; enrolledVia drives trigger enrolled
       counts. Dropping either here would silently break both features. */
    if (e.completedAt && typeof e.completedAt === "object" && !Array.isArray(e.completedAt)) {
      const map: Record<string, string> = {};
      for (const [k, v] of Object.entries(e.completedAt as Record<string, unknown>)) {
        if (typeof v === "string") map[k] = v;
      }
      entry.completedAt = map;
    }
    /* lastRunAt/runCount are the recurring-step clock. Same reasoning as
       completedAt above: a repeating step is never "completed", so dropping
       these here would make it re-fire on every single engine tick. */
    if (e.lastRunAt && typeof e.lastRunAt === "object" && !Array.isArray(e.lastRunAt)) {
      const map: Record<string, string> = {};
      for (const [k, v] of Object.entries(e.lastRunAt as Record<string, unknown>)) {
        if (typeof v === "string") map[k] = v;
      }
      if (Object.keys(map).length) entry.lastRunAt = map;
    }
    if (e.runCount && typeof e.runCount === "object" && !Array.isArray(e.runCount)) {
      const map: Record<string, number> = {};
      for (const [k, v] of Object.entries(e.runCount as Record<string, unknown>)) {
        const n = Number(v);
        if (Number.isFinite(n) && n >= 0) map[k] = Math.trunc(n);
      }
      if (Object.keys(map).length) entry.runCount = map;
    }
    if (typeof e.enrolledVia === "string" && e.enrolledVia) entry.enrolledVia = e.enrolledVia;
    out.push(entry);
  }
  return out;
}

const DOC_STATUSES = new Set(["pending", "sent", "signed", "declined"]);

/** Normalize an arbitrary payload to SigningDocument[] (drops invalid entries). */
export function normalizeDocuments(raw: unknown): SigningDocument[] {
  if (!Array.isArray(raw)) return [];
  const out: SigningDocument[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const d = item as Record<string, unknown>;
    const id = typeof d.id === "string" ? d.id : "";
    if (!id) continue;
    const status = typeof d.status === "string" && DOC_STATUSES.has(d.status)
      ? (d.status as SigningDocument["status"])
      : "pending";
    const doc: SigningDocument = {
      id,
      name: typeof d.name === "string" ? d.name : "Document",
      fileData: typeof d.fileData === "string" ? d.fileData : "",
      status,
    };
    if (typeof d.sentAt === "string") doc.sentAt = d.sentAt;
    if (typeof d.signedAt === "string") doc.signedAt = d.signedAt;
    if (typeof d.signerEmail === "string") doc.signerEmail = d.signerEmail;
    if (typeof d.signerName === "string") doc.signerName = d.signerName;
    out.push(doc);
  }
  return out;
}

function normalizeShowingAppointment(raw: unknown): ShowingAppointment | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  const address = typeof a.address === "string" ? a.address.trim() : "";
  const scheduledAt = typeof a.scheduledAt === "string" ? a.scheduledAt.trim() : "";
  if (!address || !scheduledAt) return null;
  const statusRaw = typeof a.confirmationStatus === "string" ? a.confirmationStatus.trim().toLowerCase() : "pending";
  const confirmationStatus: ShowingAppointment["confirmationStatus"] =
    statusRaw === "confirmed" ||
    statusRaw === "no_response" ||
    statusRaw === "cancelled" ||
    statusRaw === "pending"
      ? statusRaw
      : "pending";
  const out: ShowingAppointment = {
    address,
    scheduledAt,
    confirmationStatus,
  };
  if (typeof a.reminderSentAt === "string" && a.reminderSentAt) out.reminderSentAt = a.reminderSentAt;
  if (typeof a.confirmationReceivedAt === "string" && a.confirmationReceivedAt) {
    out.confirmationReceivedAt = a.confirmationReceivedAt;
  }
  if (typeof a.followUpSentAt === "string" && a.followUpSentAt) out.followUpSentAt = a.followUpSentAt;
  if (typeof a.followUpResponse === "string" && a.followUpResponse) out.followUpResponse = a.followUpResponse;
  const sentimentRaw = typeof a.followUpSentiment === "string" ? a.followUpSentiment.trim().toLowerCase() : "";
  if (sentimentRaw === "positive" || sentimentRaw === "negative" || sentimentRaw === "neutral") {
    out.followUpSentiment = sentimentRaw;
  }
  return out;
}

function normalizeMojoOutreach(raw: unknown): MojoOutreach | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const statusRaw = typeof m.status === "string" ? m.status.trim().toLowerCase() : "active";
  const status: MojoOutreach["status"] =
    statusRaw === "paused" || statusRaw === "replied" || statusRaw === "completed" || statusRaw === "active"
      ? statusRaw
      : "active";
  const textsSent =
    typeof m.textsSent === "number" && Number.isFinite(m.textsSent)
      ? Math.max(0, Math.min(2, Math.floor(m.textsSent)))
      : 0;
  const out: MojoOutreach = {
    sequenceStarted: m.sequenceStarted === true,
    textsSent,
    status,
  };
  if (typeof m.lastTextSentAt === "string" && m.lastTextSentAt) out.lastTextSentAt = m.lastTextSentAt;
  if (typeof m.pausedUntil === "string" && m.pausedUntil) out.pausedUntil = m.pausedUntil;
  return out;
}

function normalizeAutomationPausedReason(raw: unknown): ConversationEscalationTrigger | null {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (s === "ready_to_offer" || s === "angry_client" || s === "legal_question") return s;
  return null;
}

function normalizeCrmDefaults(lead: Lead): Lead {
  const crmStatus = normalizeCrmStatus((lead as Partial<Lead>).crmStatus);
  const crmStage = (lead as Partial<Lead>).crmStage ?? "new";
  const crmPriority = (lead as Partial<Lead>).crmPriority ?? "normal";
  const crmNotes = (lead as Partial<Lead>).crmNotes ?? null;
  const crmIntent = normalizeCrmIntent((lead as Partial<Lead>).crmIntent);
  const rawQ = (lead as Partial<Lead>).crmCallQueue;
  const crmCallQueue: Lead["crmCallQueue"] =
    rawQ === "urgent" || rawQ === "routine" ? rawQ : "none";
  const adCampaign = (lead as Partial<Lead>).adCampaign ?? null;
  const tags = normalizeCrmTags((lead as Partial<Lead>).tags);
  const prevTags = normalizeCrmTags(lead.tags);
  const tagsSame = prevTags.length === tags.length && prevTags.every((t, i) => t === tags[i]);
  const rawAlerts = (lead as Partial<Lead>).alerts;
  const alerts = typeof rawAlerts === "number" && rawAlerts > 0 ? rawAlerts : 0;
  const rawReports = (lead as Partial<Lead>).reports;
  const reports = typeof rawReports === "number" && rawReports > 0 ? rawReports : 0;
  const deal = normalizeCrmDeal((lead as Partial<Lead>).deal);
  const activity = normalizeCrmActivity((lead as Partial<Lead>).activity);
  const rawLast = (lead as Partial<Lead>).lastActivity;
  const lastActivity = typeof rawLast === "string" && rawLast ? rawLast : null;
  const rawListing = (lead as Partial<Lead>).listingStatus;
  const listingStatus = rawListing === "active" || rawListing === "off_market" ? rawListing : null;
  const autoPlanEnrollments = normalizeAutoPlanEnrollments((lead as Partial<Lead>).autoPlanEnrollments);
  const documents = normalizeDocuments((lead as Partial<Lead>).documents);
  const skipTraceResults = normalizeSkipTraceResults((lead as Partial<Lead>).skipTraceResults);
  const rawAssignId = (lead as Partial<Lead>).assignedUserId;
  const assignedUserId = typeof rawAssignId === "string" && rawAssignId.trim() ? rawAssignId.trim() : null;
  const rawAssignName = (lead as Partial<Lead>).assignedUserName;
  const assignedUserName = typeof rawAssignName === "string" && rawAssignName.trim() ? rawAssignName.trim() : null;
  const dealSame = JSON.stringify(lead.deal ?? null) === JSON.stringify(deal);
  const activitySame = JSON.stringify(lead.activity ?? []) === JSON.stringify(activity);
  const enrollmentsSame = JSON.stringify(lead.autoPlanEnrollments ?? []) === JSON.stringify(autoPlanEnrollments);
  const documentsSame = JSON.stringify(lead.documents ?? []) === JSON.stringify(documents);
  const skipSame = JSON.stringify(lead.skipTraceResults ?? []) === JSON.stringify(skipTraceResults);
  const showingAppointment = normalizeShowingAppointment((lead as Partial<Lead>).showingAppointment);
  const prevShowing = normalizeShowingAppointment(lead.showingAppointment);
  const showingSame = JSON.stringify(prevShowing) === JSON.stringify(showingAppointment);
  const mojoOutreach = normalizeMojoOutreach((lead as Partial<Lead>).mojoOutreach);
  const prevMojo = normalizeMojoOutreach(lead.mojoOutreach);
  const mojoSame = JSON.stringify(prevMojo) === JSON.stringify(mojoOutreach);
  const automationPaused = (lead as Partial<Lead>).automationPaused === true;
  const automationPausedReason = normalizeAutomationPausedReason((lead as Partial<Lead>).automationPausedReason);
  const rawPausedAt = (lead as Partial<Lead>).automationPausedAt;
  const automationPausedAt = typeof rawPausedAt === "string" && rawPausedAt ? rawPausedAt : null;
  const preApprovalStatus = normalizePreApprovalStatus((lead as Partial<Lead>).preApprovalStatus);
  const rawViews = (lead as Partial<Lead>).propertyViewsCount;
  const propertyViewsCount =
    typeof rawViews === "number" && Number.isFinite(rawViews) && rawViews > 0 ? Math.floor(rawViews) : 0;
  const rawRoutingAt = (lead as Partial<Lead>).sourceRoutingCompletedAt;
  const sourceRoutingCompletedAt =
    typeof rawRoutingAt === "string" && rawRoutingAt ? rawRoutingAt : null;
  if (
    lead.crmStatus === crmStatus &&
    lead.crmStage === crmStage &&
    lead.crmPriority === crmPriority &&
    lead.crmNotes === crmNotes &&
    lead.crmIntent === crmIntent &&
    lead.crmCallQueue === crmCallQueue &&
    lead.adCampaign === adCampaign &&
    lead.alerts === alerts &&
    lead.reports === reports &&
    (lead.lastActivity ?? null) === lastActivity &&
    (lead.listingStatus ?? null) === listingStatus &&
    tagsSame &&
    dealSame &&
    activitySame &&
    enrollmentsSame &&
    documentsSame &&
    skipSame &&
    showingSame &&
    mojoSame &&
    lead.automationPaused === automationPaused &&
    (lead.automationPausedReason ?? null) === automationPausedReason &&
    (lead.automationPausedAt ?? null) === automationPausedAt &&
    (lead.assignedUserId ?? null) === assignedUserId &&
    (lead.assignedUserName ?? null) === assignedUserName &&
    (lead.preApprovalStatus ?? null) === preApprovalStatus &&
    (lead.propertyViewsCount ?? 0) === propertyViewsCount &&
    (lead.sourceRoutingCompletedAt ?? null) === sourceRoutingCompletedAt
  ) {
    return lead;
  }
  const phoneCapturedAt =
    typeof (lead as Partial<Lead>).phoneCapturedAt === "string"
      ? (lead as Partial<Lead>).phoneCapturedAt
      : undefined;
  const rawSeen = (lead as Partial<Lead>).phoneNumberSeen;
  const phoneNumberSeen = rawSeen === false ? false : rawSeen === true ? true : undefined;
  return {
    ...lead,
    crmStatus,
    crmStage,
    crmPriority,
    crmNotes,
    crmIntent,
    crmCallQueue,
    adCampaign,
    tags,
    alerts,
    reports,
    deal,
    activity,
    lastActivity,
    listingStatus,
    autoPlanEnrollments,
    documents,
    skipTraceResults,
    assignedUserId,
    assignedUserName,
    phoneCapturedAt,
    phoneNumberSeen,
    showingAppointment,
    mojoOutreach,
    automationPaused,
    automationPausedReason,
    automationPausedAt,
    preApprovalStatus,
    propertyViewsCount,
    sourceRoutingCompletedAt,
  };
}

/**
 * Snapshot of all leads + message counts for dashboard UI (read-only).
 * For the DM Agent table, we only SHOW leads that have a phone number on file.
 */
export interface DashboardSnapshotOptions {
  /**
   * Include leads that have no phone number. Default false, which is the
   * behaviour every existing caller was written against.
   *
   * WHY THIS IS AN OPTION AND NOT JUST THE BEHAVIOUR. The phone filter below
   * came from this being an SMS-outreach dashboard, where a contact you cannot
   * text is not actionable. But the CRM builds its ENTIRE lead list from this
   * snapshot, and a DM lead arrives with a platform, a username and a real
   * conversation and no phone number — the phone only appears later, if the
   * person gives one. So every DM lead was invisible in the CRM: not filtered,
   * not greyed out, absent. Marco counted 54 leads in a CRM that held far more.
   *
   * The outreach dashboard's assumption is still valid for the outreach
   * dashboard, so the default is unchanged and the CRM asks for everything.
   */
  includePhoneless?: boolean;
}

export async function getDashboardSnapshot(
  options: DashboardSnapshotOptions = {},
): Promise<DashboardSnapshot> {
  const generatedAt = nowIso();
  const leads: DashboardSnapshot["leads"] = [];
  const byPlatform: Record<string, number> = {};
  const byAdCampaign: Record<string, number> = {};
  const byAdCampaignWithPhone: Record<string, number> = {};

  let withPhone = 0;
  let withEmail = 0;
  let totalUserMessages = 0;
  let totalAssistantMessages = 0;

  for (const raw of leadsById.values()) {
    const lead = normalizeCrmDefaults(raw);
    const conv = conversationsByLeadId.get(lead.id) ?? { messages: [] };
    const msgs = conv.messages;
    let userMessageCount = 0;
    let assistantMessageCount = 0;
    let lastMessageAt: string | null = null;
    for (const m of msgs) {
      if (m.role === "user") userMessageCount++;
      else assistantMessageCount++;
      if (m.at && (!lastMessageAt || m.at > lastMessageAt)) lastMessageAt = m.at;
    }
    totalUserMessages += userMessageCount;
    totalAssistantMessages += assistantMessageCount;

    const hasPhone = Boolean(lead.phone?.trim());
    const hasEmail = Boolean(lead.email?.trim());
    if (hasPhone) withPhone++;
    if (hasEmail) withEmail++;

    const plat = lead.platform || "unknown";
    byPlatform[plat] = (byPlatform[plat] ?? 0) + 1;

    if (lead.adCampaign) {
      byAdCampaign[lead.adCampaign] = (byAdCampaign[lead.adCampaign] ?? 0) + 1;
      if (hasPhone) {
        byAdCampaignWithPhone[lead.adCampaign] = (byAdCampaignWithPhone[lead.adCampaign] ?? 0) + 1;
      }
    }

    /* See DashboardSnapshotOptions.includePhoneless — this one line is why DM
       leads never appeared in the CRM. */
    if (!hasPhone && !options.includePhoneless) continue;

    leads.push({
      id: lead.id,
      platform: lead.platform,
      channel: channelForLead(lead),
      userId: lead.userId,
      username: lead.username,
      name: lead.name,
      phone: lead.phone,
      email: lead.email,
      state: String(lead.state),
      source: lead.source,
      adCampaign: lead.adCampaign,
      propertyInquired: lead.propertyInquired,
      criteria: lead.criteria,
      brivityId: lead.brivityId,
      crmStatus: lead.crmStatus,
      crmStage: lead.crmStage,
      latestStageChange: lead.stageChanges?.at(-1),
      crmPriority: lead.crmPriority,
      crmIntent: lead.crmIntent,
      crmCallQueue: lead.crmCallQueue,
      crmNotes: lead.crmNotes,
      tags: normalizeCrmTags(lead.tags),
      address: typeof lead.address === "string" && lead.address.trim() ? lead.address.trim() : null,
      birthday: normalizeIsoDay(lead.birthday),
      homeAnniversary: normalizeIsoDay(lead.homeAnniversary),
      description: typeof lead.description === "string" && lead.description.trim() ? lead.description : null,
      letterSalutation: typeof lead.letterSalutation === "string" && lead.letterSalutation.trim() ? lead.letterSalutation.trim() : null,
      envelopeSalutation: typeof lead.envelopeSalutation === "string" && lead.envelopeSalutation.trim() ? lead.envelopeSalutation.trim() : null,
      preferredLanguage: typeof lead.preferredLanguage === "string" && lead.preferredLanguage.trim() ? lead.preferredLanguage.trim() : null,
      relationships: normalizeRelationships(lead.relationships),
      alerts: typeof lead.alerts === "number" && lead.alerts > 0 ? lead.alerts : 0,
      reports: typeof lead.reports === "number" && lead.reports > 0 ? lead.reports : 0,
      createdAt: lead.createdAt,
      updatedAt: lead.updatedAt,
      userMessageCount,
      assistantMessageCount,
      totalMessages: msgs.length,
      lastMessageAt,
      messages: msgs,
      activity: normalizeCrmActivity(lead.activity),
      deal: normalizeCrmDeal(lead.deal),
      lastActivity: typeof lead.lastActivity === "string" && lead.lastActivity ? lead.lastActivity : null,
      listingStatus: lead.listingStatus === "active" || lead.listingStatus === "off_market" ? lead.listingStatus : null,
      autoPlanEnrollments: normalizeAutoPlanEnrollments(lead.autoPlanEnrollments),
      documents: normalizeDocuments(lead.documents),
      assignedUserId: lead.assignedUserId ?? null,
      assignedUserName: lead.assignedUserName ?? null,
      skipTraceResults: normalizeSkipTraceResults(lead.skipTraceResults),
      phoneCapturedAt: lead.phoneCapturedAt ?? undefined,
      phoneNumberSeen: lead.phoneNumberSeen ?? (lead.phoneCapturedAt ? false : true),
    });
  }

  leads.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));

  const deals = getDeals();
  const totalGCI = sumClosedDealGCI(deals);
  const tasksSummary = buildTasksSummary();
  const commandTasksSummary = buildCommandTasksSummary();
  const marcoTasksSummary = buildMarcoTasksSummary(getMarcoTasks());

  return {
    generatedAt,
    totals: {
      leads: leadsById.size,
      withPhone,
      withEmail,
      shownLeads: leads.length,
      totalUserMessages,
      totalAssistantMessages,
      totalMessages: totalUserMessages + totalAssistantMessages,
    },
    byPlatform,
    byAdCampaign,
    byAdCampaignWithPhone,
    leads,
    tagTemplates: getTagTemplates(),
    users: getUsers().map(({passwordHash, ...safe}) => safe),
    deals,
    totalGCI,
    tasksSummary,
    commandTasksSummary,
    marcoTasksSummary,
  };
}

export async function listCrmLeads(): Promise<DashboardSnapshot["leads"]> {
  const snap = await getDashboardSnapshot();
  return snap.leads;
}

/** All leads in the store (including without phone) — for Harvey ops perception. */
export async function listAllLeads(): Promise<Lead[]> {
  const out: Lead[] = [];
  for (const raw of leadsById.values()) {
    out.push(normalizeCrmDefaults(raw));
  }
  return out.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
}

const INACTIVE_MS = 30 * 24 * 60 * 60 * 1000;

/** True if no conversation messages and no activity entries in the last 30 days. */
export async function isLeadInactive30Days(leadId: string): Promise<boolean> {
  const lead = await getLeadById(leadId);
  if (!lead) return false;
  const cutoff = Date.now() - INACTIVE_MS;
  const conv = await getConversation(leadId);
  for (const m of conv.messages) {
    if (m.at && new Date(m.at).getTime() >= cutoff) return false;
  }
  const activity = normalizeCrmActivity(lead.activity);
  for (const a of activity) {
    if (a.timestamp && new Date(a.timestamp).getTime() >= cutoff) return false;
  }
  if (lead.lastActivity && new Date(lead.lastActivity).getTime() >= cutoff) return false;
  return true;
}

/** Append one or more activity entries and optionally bump lastActivity. */
export async function appendLeadActivity(
  leadId: string,
  entries: LeadActivity[],
  opts?: { lastActivity?: string },
): Promise<Lead | null> {
  const existing = leadsById.get(leadId);
  if (!existing) return null;
  const lead = normalizeCrmDefaults(existing);
  const merged = [...normalizeCrmActivity(lead.activity), ...entries];
  const stamp = opts?.lastActivity ?? nowIso();
  return updateLeadCrmFields({
    leadId,
    activity: merged,
    lastActivity: stamp,
  });
}

/** Relationships: name+relation required, capped, unknown fields dropped. */
export function normalizeRelationships(raw: unknown): import("./types.js").LeadRelationship[] {
  if (!Array.isArray(raw)) return [];
  const out: import("./types.js").LeadRelationship[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const name = typeof r.name === "string" ? r.name.trim().slice(0, 120) : "";
    const relation = typeof r.relation === "string" ? r.relation.trim().slice(0, 60) : "";
    if (!name || !relation) continue;
    const entry: import("./types.js").LeadRelationship = { name, relation };
    if (typeof r.leadId === "string" && r.leadId.trim()) entry.leadId = r.leadId.trim();
    out.push(entry);
    if (out.length >= 30) break;
  }
  return out;
}

/** A date-only field is either a valid YYYY-MM-DD string or null — junk never sticks. */
export function normalizeIsoDay(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + "T00:00:00Z");
  return Number.isNaN(d.getTime()) ? null : s;
}

export async function updateLeadCrmFields(input: {
  stageActor?: string;
  leadId: string;
  crmStatus?: CrmStatusValue;
  crmStage?: Lead["crmStage"];
  crmPriority?: Lead["crmPriority"];
  crmIntent?: Lead["crmIntent"];
  crmCallQueue?: Lead["crmCallQueue"];
  crmNotes?: string | null;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  source?: string | null;
  propertyInquired?: string | null;
  brivityId?: string | null;
  criteria?: Partial<Criteria> | null;
  tagEdit?: { value:string; remove:boolean };
  tags?: string[] | null;
  address?: string | null;
  birthday?: string | null;
  homeAnniversary?: string | null;
  description?: string | null;
  letterSalutation?: string | null;
  envelopeSalutation?: string | null;
  preferredLanguage?: string | null;
  relationships?: unknown;
  deal?: unknown;
  activity?: unknown;
  lastActivity?: string | null;
  listingStatus?: ListingStatus | null;
  alerts?: number;
  autoPlanEnrollments?: unknown;
  documents?: unknown;
  skipTraceResults?: unknown;
  assignedUserId?: string | null;
  assignedUserName?: string | null;
  phoneNumberSeen?: boolean;
  showingAppointment?: ShowingAppointment | null;
  mojoOutreach?: MojoOutreach | null;
  automationPaused?: boolean;
  automationPausedReason?: ConversationEscalationTrigger | null;
  automationPausedAt?: string | null;
  isPastClient?: boolean;
  pastClientSince?: string | null;
  preApprovalStatus?: PreApprovalStatus | null;
  propertyViewsCount?: number;
  sourceRoutingCompletedAt?: string | null;
  autoReplyEmailSentAt?: string | null;
  movedToColdNurtureAt?: string | null;
  lastWebsiteVisitAt?: string | null;
  lastReEngagementTriggeredAt?: string | null;
  /** Set only when a match was certain; see listingMatch.ts. */
  mlsListingKey?: string | null;
}): Promise<Lead | null> {
  const existing = leadsById.get(input.leadId);
  if (!existing) return null;
  const lead = normalizeCrmDefaults(existing);
  let criteria = lead.criteria;
  if (input.criteria !== undefined) {
    if (input.criteria === null) {
      criteria = null;
    } else {
      const base = criteria ?? { priceCap: null, beds: null, baths: null, area: null, timeline: null };
      criteria = {
        priceCap: input.criteria.priceCap !== undefined ? input.criteria.priceCap : base.priceCap,
        beds: input.criteria.beds !== undefined ? input.criteria.beds : base.beds,
        baths: input.criteria.baths !== undefined ? input.criteria.baths : base.baths,
        area: input.criteria.area !== undefined ? input.criteria.area : base.area,
        timeline:
          input.criteria.timeline !== undefined
            ? input.criteria.timeline === null
              ? null
              : String(input.criteria.timeline)
            : base.timeline ?? null,
      };
    }
  }
  const next: Lead = {
    ...lead,
    mlsListingKey:
      input.mlsListingKey !== undefined ? input.mlsListingKey : lead.mlsListingKey,
    crmStatus: input.crmStatus !== undefined ? normalizeCrmStatus(input.crmStatus) : lead.crmStatus,
    crmStage: input.crmStage ?? lead.crmStage,
    crmPriority: input.crmPriority ?? lead.crmPriority,
    crmIntent: input.crmIntent !== undefined ? normalizeCrmIntent(input.crmIntent) : normalizeCrmIntent(lead.crmIntent),
    crmCallQueue: input.crmCallQueue ?? lead.crmCallQueue,
    crmNotes: input.crmNotes !== undefined ? input.crmNotes : lead.crmNotes,
    name: input.name !== undefined ? input.name : lead.name,
    email: input.email !== undefined ? input.email : lead.email,
    phone: input.phone !== undefined ? input.phone : lead.phone,
    source: input.source !== undefined ? input.source : lead.source,
    propertyInquired: input.propertyInquired !== undefined ? input.propertyInquired : lead.propertyInquired,
    brivityId: input.brivityId !== undefined ? input.brivityId : lead.brivityId,
    criteria,
    tags: input.tagEdit
      ? normalizeCrmTags(input.tagEdit.remove
        ? (lead.tags || []).filter(t => t.toLowerCase() !== input.tagEdit!.value.toLowerCase())
        : [...(lead.tags || []), input.tagEdit.value])
      : input.tags !== undefined ? normalizeCrmTags(input.tags) : normalizeCrmTags(lead.tags),
    address:
      input.address !== undefined
        ? input.address === null || !String(input.address).trim()
          ? null
          : String(input.address).trim()
        : lead.address ?? null,
    birthday: input.birthday !== undefined ? normalizeIsoDay(input.birthday) : normalizeIsoDay(lead.birthday),
    description: input.description !== undefined ? (input.description === null || !String(input.description).trim() ? null : String(input.description).slice(0, 4000)) : lead.description ?? null,
    letterSalutation: input.letterSalutation !== undefined ? (input.letterSalutation === null || !String(input.letterSalutation).trim() ? null : String(input.letterSalutation).trim().slice(0, 120)) : lead.letterSalutation ?? null,
    envelopeSalutation: input.envelopeSalutation !== undefined ? (input.envelopeSalutation === null || !String(input.envelopeSalutation).trim() ? null : String(input.envelopeSalutation).trim().slice(0, 120)) : lead.envelopeSalutation ?? null,
    preferredLanguage: input.preferredLanguage !== undefined ? (input.preferredLanguage === null || !String(input.preferredLanguage).trim() ? null : String(input.preferredLanguage).trim().slice(0, 60)) : lead.preferredLanguage ?? null,
    relationships: input.relationships !== undefined ? normalizeRelationships(input.relationships) : normalizeRelationships(lead.relationships),
    homeAnniversary:
      input.homeAnniversary !== undefined
        ? normalizeIsoDay(input.homeAnniversary)
        : normalizeIsoDay(lead.homeAnniversary),
    deal: input.deal !== undefined ? normalizeCrmDeal(input.deal) : normalizeCrmDeal(lead.deal),
    activity: input.activity !== undefined ? normalizeCrmActivity(input.activity) : normalizeCrmActivity(lead.activity),
    lastActivity: input.lastActivity !== undefined ? input.lastActivity : (lead.lastActivity ?? null),
    listingStatus:
      input.listingStatus !== undefined
        ? input.listingStatus === "active" || input.listingStatus === "off_market"
          ? input.listingStatus
          : null
        : lead.listingStatus === "active" || lead.listingStatus === "off_market"
          ? lead.listingStatus
          : null,
    alerts: input.alerts !== undefined ? (input.alerts > 0 ? input.alerts : 0) : (typeof lead.alerts === "number" && lead.alerts > 0 ? lead.alerts : 0),
    autoPlanEnrollments:
      input.autoPlanEnrollments !== undefined
        ? normalizeAutoPlanEnrollments(input.autoPlanEnrollments)
        : normalizeAutoPlanEnrollments(lead.autoPlanEnrollments),
    documents:
      input.documents !== undefined ? normalizeDocuments(input.documents) : normalizeDocuments(lead.documents),
    skipTraceResults:
      input.skipTraceResults !== undefined
        ? normalizeSkipTraceResults(input.skipTraceResults)
        : normalizeSkipTraceResults(lead.skipTraceResults),
    assignedUserId:
      input.assignedUserId !== undefined
        ? input.assignedUserId === null || input.assignedUserId === ""
          ? null
          : String(input.assignedUserId).trim()
        : lead.assignedUserId ?? null,
    assignedUserName:
      input.assignedUserName !== undefined
        ? input.assignedUserName === null || input.assignedUserName === ""
          ? null
          : String(input.assignedUserName).trim()
        : lead.assignedUserName ?? null,
    phoneNumberSeen:
      input.phoneNumberSeen !== undefined ? input.phoneNumberSeen : lead.phoneNumberSeen,
    showingAppointment:
      input.showingAppointment !== undefined
        ? normalizeShowingAppointment(input.showingAppointment)
        : normalizeShowingAppointment(lead.showingAppointment),
    mojoOutreach:
      input.mojoOutreach !== undefined
        ? normalizeMojoOutreach(input.mojoOutreach)
        : normalizeMojoOutreach(lead.mojoOutreach),
    automationPaused: input.automationPaused !== undefined ? input.automationPaused : lead.automationPaused ?? false,
    automationPausedReason:
      input.automationPausedReason !== undefined
        ? normalizeAutomationPausedReason(input.automationPausedReason)
        : normalizeAutomationPausedReason(lead.automationPausedReason),
    automationPausedAt:
      input.automationPausedAt !== undefined
        ? input.automationPausedAt === null || input.automationPausedAt === ""
          ? null
          : String(input.automationPausedAt)
        : lead.automationPausedAt ?? null,
    isPastClient: input.isPastClient !== undefined ? input.isPastClient : lead.isPastClient ?? false,
    pastClientSince:
      input.pastClientSince !== undefined
        ? input.pastClientSince === null || input.pastClientSince === ""
          ? null
          : String(input.pastClientSince)
        : lead.pastClientSince ?? null,
    preApprovalStatus:
      input.preApprovalStatus !== undefined
        ? normalizePreApprovalStatus(input.preApprovalStatus)
        : lead.preApprovalStatus ?? null,
    propertyViewsCount:
      input.propertyViewsCount !== undefined
        ? typeof input.propertyViewsCount === "number" && input.propertyViewsCount > 0
          ? Math.floor(input.propertyViewsCount)
          : 0
        : lead.propertyViewsCount ?? 0,
    sourceRoutingCompletedAt:
      input.sourceRoutingCompletedAt !== undefined
        ? input.sourceRoutingCompletedAt === null || input.sourceRoutingCompletedAt === ""
          ? null
          : String(input.sourceRoutingCompletedAt)
        : lead.sourceRoutingCompletedAt ?? null,
    autoReplyEmailSentAt:
      input.autoReplyEmailSentAt !== undefined
        ? input.autoReplyEmailSentAt === null || input.autoReplyEmailSentAt === ""
          ? null
          : String(input.autoReplyEmailSentAt)
        : lead.autoReplyEmailSentAt ?? null,
    movedToColdNurtureAt:
      input.movedToColdNurtureAt !== undefined
        ? input.movedToColdNurtureAt === null || input.movedToColdNurtureAt === ""
          ? null
          : String(input.movedToColdNurtureAt)
        : lead.movedToColdNurtureAt ?? null,
    lastWebsiteVisitAt:
      input.lastWebsiteVisitAt !== undefined
        ? input.lastWebsiteVisitAt === null || input.lastWebsiteVisitAt === ""
          ? null
          : String(input.lastWebsiteVisitAt)
        : lead.lastWebsiteVisitAt ?? null,
    lastReEngagementTriggeredAt:
      input.lastReEngagementTriggeredAt !== undefined
        ? input.lastReEngagementTriggeredAt === null || input.lastReEngagementTriggeredAt === ""
          ? null
          : String(input.lastReEngagementTriggeredAt)
        : lead.lastReEngagementTriggeredAt ?? null,
  };
  /* Trigger evaluation on organic field changes — but never when the caller is
     explicitly managing enrollments (input.autoPlanEnrollments set): unenrolling
     someone and having the trigger instantly re-enroll them would make removal
     impossible. */
  const managed = input.autoPlanEnrollments !== undefined;
  const finalNext = managed ? next : applyAutoPlanAutomations(lead, next);
  await updateLead(finalNext, input.stageActor);
  return finalNext;
}
