import {socialConnection} from "./socialConnection.js";
import { proxyAccount, readAccountJson } from "./accountProxy.js";
import { accountPreferences, saveAccountPreferences } from "./accountPreferences.js";
import { accountBridgeUser, accountBridgeToken, issueAccountBridge } from "./accountBridge.js";
import { getInternalBaseUrl } from "./crmApiSurface.js";
import { accessibleChats, relayChats } from "../harvey/work/chatRelay.js";
import { importSharedKnowledge } from "./sharedKnowledge.js";
import { listDocs } from "./knowledgeStore.js";
import { canViewWorkspace } from "./workspaceAccess.js";
import { recoverSharedTasks } from "./sharedTasks.js";
import { recoverMarcoCrm } from "./crmRecovery.js";
import { assignedDesk } from "./assignedDesk.js";
import { fork, ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import http, { IncomingMessage } from "node:http";
import net from "node:net";
import type { Request, Response, NextFunction } from "express";
import {dialerStore} from "../dialer/store.js";
import { getUsers,updateUser } from "./users.js";
import { dataPath, isTenantGateway, tenantOwner } from "./tenantData.js";
import type { CRMUser } from "./types.js";
import { zernioEnvForOwner } from "./zernioOwnerConfig.js";
import { quoEnvForOwner } from "./quoOwnerConfig.js";

// Share model infrastructure and the requested team MLS feed; other business credentials remain isolated.
const SHARED_ENV = /^(PATH|Path|SystemRoot|WINDIR|COMSPEC|PATHEXT|HOME|USERPROFILE|LOCALAPPDATA|TEMP|TMP|LANG|TZ|NODE_ENV|PLAYWRIGHT_BROWSERS_PATH|OPENROUTER_[A-Z_]+|ANTHROPIC_[A-Z_]+|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|ELEVENLABS_API_KEY|DEEPGRAM_API_KEY|COMPOSIO_API_KEY|SIMPLYRETS_[A-Z_]+|HARVEY_(MODEL|PUBLIC_URL|SCHEDULE_MODEL|WORKER_ENABLED|BROWSER_ENABLED|BROWSER_EXECUTABLE|VAULT_KEY|PROMPT_CACHE|REQUEST_TIMEOUT_MS)|AETHON_(MODEL|MAX_TOKENS))$/;
export function tenantEnvironment(owner: string, parent = process.env): NodeJS.ProcessEnv {
  const root = join(dataPath(), "accounts", createHash("sha256").update(owner).digest("hex"));
  mkdirSync(root, { recursive: true });
  const marco = getUsers().filter(u => /^marco(?:\s|$)/i.test(u.name.trim()));
  if (marco.length === 1 && marco[0].id === owner) recoverMarcoCrm(dataPath(), root, parent.DB_JSON_PATH);
  const emptyEnv = join(root, ".empty-env");
  writeFileSync(emptyEnv, "");
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(parent)) if (SHARED_ENV.test(key)) env[key] = value;
  Object.assign(env, zernioEnvForOwner(owner, parent));
  // Only the selected tenant receives this one-time import configuration.
  if (owner === parent.BRIVITY_WORKBOOK_OWNER_ID) {
    for (const key of ["BRIVITY_WORKBOOK_OWNER_ID", "BRIVITY_WORKBOOK_SOURCE_HASH",
      "BRIVITY_WORKBOOK_XLSX_SHA256", "BRIVITY_WORKBOOK_CSV_SHA256"]) {
      env[key] = parent[key];
    }
  }
  if (owner===parent.ASSIGNED_LEAD_SOURCE_OWNER_ID) env.ASSIGNED_LEAD_SOURCE_OWNER_ID=owner;
  Object.assign(env, quoEnvForOwner(owner, parent));
  // Identity is shared; business stores and in-memory state are not.
  env.SHARED_OPENROUTER_BUDGET_DB_PATH = parent.SHARED_OPENROUTER_BUDGET_DB_PATH || dataPath("openrouter-budget.db");
  env.SHARED_KNOWLEDGE_DB_PATH = parent.SHARED_KNOWLEDGE_DB_PATH || dataPath("shared-knowledge.db");
  env.LISTINGS_DB_PATH = parent.LISTINGS_DB_PATH || dataPath("listings.db");
  env.SHARED_TASK_DB_PATH = parent.SHARED_TASK_DB_PATH || dataPath("shared-tasks.db");
  env.SHARED_DIALER_DB_PATH = parent.SHARED_DIALER_DB_PATH || dataPath("shared-dialer.db");
  env.TENANT_MEMBER = getUsers().find(u => u.id === owner)?.name.trim().split(/\s+/)[0].toLowerCase() || owner;
  env.AUTH_DB_PATH = parent.AUTH_DB_PATH || dataPath("auth.db");
  env.USERS_JSON_PATH = parent.USERS_JSON_PATH || join(dirname(parent.DB_JSON_PATH || dataPath("db.json")), "users.json");
  // Work already has enforced owner keys. Keeping it preserves existing chats/connections.
  env.HARVEY_WORK_DIR = parent.HARVEY_WORK_DIR || dataPath("harvey-work");
  return { ...env, TENANT_OWNER_ID: owner, TENANT_DATA_ROOT: root, ACCOUNT_ISOLATION: "true",
    SITE_LOGIN_ENABLED: "1", PORT: "0", DOTENV_CONFIG_PATH: emptyEnv, HARVEY_EXEC_MODE: "off", HARVEY_BROWSER_MAX_SESSIONS: "3" };
}

type Worker = { child: ChildProcess; ready: Promise<number> };
const workers = new Map<string, Worker>();
function ensureWorker(owner: string): Promise<number> {
  const existing = workers.get(owner); if (existing) return existing.ready;
  const child = fork(resolve(__dirname, "../server.js"), [], {
    env: tenantEnvironment(owner), stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const bridgeToken=issueAccountBridge(owner);
  const ready = new Promise<number>((resolvePort, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error("Account worker timed out")); }, 45000);
    child.once("error", err => { clearTimeout(timer); reject(err); });
    child.once("exit", () => { clearTimeout(timer); workers.delete(owner); reject(new Error("Account worker stopped")); });
    child.on("message", (message: any) => {
      if (message?.type === "tenant-ready" && Number.isInteger(message.port)) { clearTimeout(timer); child.send({type:"account-bridge",token:bridgeToken,url:getInternalBaseUrl()},()=>resolvePort(message.port)); }
    });
  });
  workers.set(owner, { child, ready });
  return ready;
}

/** Forward a verified Zernio webhook body into one account worker's store. */
export async function forwardZernioWebhookToOwner(
  ownerUserId: string,
  raw: Buffer,
  signature: string,
): Promise<{ status: number; body: string }> {
  const port = await ensureWorker(ownerUserId);
  /* Reuse the bridge token the worker already learned at boot. Issuing a fresh
     token here only updates the parent Map — the child never sees it, so the
     forward would arrive unauthenticated for any non-public route. */
  const bridge = accountBridgeToken(ownerUserId) || issueAccountBridge(ownerUserId);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/zernio/webhook",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(raw.length),
          "x-zernio-signature": signature,
          "x-account-bridge": bridge,
          /* Parent already verified the HMAC. The child trusts this only when
             paired with a valid loopback account-bridge token (see dm webhook). */
          "x-zernio-gateway-verified": "1",
        },
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (c) => chunks.push(c));
        incoming.on("end", () =>
          resolve({ status: incoming.statusCode || 500, body: Buffer.concat(chunks).toString("utf8") }),
        );
        incoming.on("error", reject);
      },
    );
    req.setTimeout(20000, () => req.destroy(new Error("Account webhook forward timed out")));
    req.on("error", reject);
    req.end(raw);
  });
}

/** Forward a Quo SMS webhook into Marco's account worker (shared Quo CRM inbox). */
export async function forwardQuoWebhookToOwner(
  ownerUserId: string,
  raw: Buffer,
  queryString: string,
): Promise<{ status: number; body: string }> {
  const port = await ensureWorker(ownerUserId);
  const bridge = accountBridgeToken(ownerUserId) || issueAccountBridge(ownerUserId);
  const path = "/api/quo/webhook" + (queryString ? (queryString.startsWith("?") ? queryString : "?" + queryString) : "");
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": String(raw.length),
          "x-account-bridge": bridge,
          "x-quo-gateway-verified": "1",
        },
      },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (c) => chunks.push(c));
        incoming.on("end", () =>
          resolve({ status: incoming.statusCode || 500, body: Buffer.concat(chunks).toString("utf8") }),
        );
        incoming.on("error", reject);
      },
    );
    req.setTimeout(20000, () => req.destroy(new Error("Quo webhook forward timed out")));
    req.on("error", reject);
    req.end(raw);
  });
}

export function startTenantWorkers(): void {
  if (!isTenantGateway()) return;
  process.env.SHARED_OPENROUTER_BUDGET_DB_PATH ||= dataPath("openrouter-budget.db");
  process.env.SHARED_KNOWLEDGE_DB_PATH ||= dataPath("shared-knowledge.db");
  importSharedKnowledge(dataPath());
  listDocs();
  recoverSharedTasks();
  const refresh = () => {
    const active = new Set(getUsers().filter(u => u.active && u.role!=="assigned").map(u => u.id));
    for (const [id, worker] of workers) if (!active.has(id)) worker.child.kill();
    for (const id of active) void ensureWorker(id).catch(err => console.error("[accounts]", err.message));
  };
  refresh(); setInterval(refresh, 30000).unref();
  const shutdown = () => {
    for (const worker of workers.values()) worker.child.kill(); process.exit(0);
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, shutdown);
  process.on("message", message => { if (message === "shutdown") shutdown(); });
}

export function isSharedInbound(method: string, path: string): boolean {
  return method === "POST" && ["/api/zernio/webhook","/api/quo/webhook","/webhook"].includes(path)
    || method === "OPTIONS" && path === "/webhook";
}
export function isSharedAutomationConsole(path: string): boolean {
  /* DM conversations/stats are account-local (Marco vs Wesley each have their
     own Zernio TikTok + lead store). Comment agent / video-knowledge remain a
     shared parent console until those pipelines are owner-routed the same way. */
  return /^\/api\/(?:comment-agent\/(?:status|dry-run|follow-ups)|video-knowledge|llm\/health)$/.test(path);
}

const identityPath = (p: string) => /^\/api\/auth\/(?:login|logout|me|change-password|login-history|audit-log|team(?:\/[^/]+(?:\/reset-password)?)?)$/.test(p)
  || ["/login", "/login.html", "/change-password", "/change-password.html", "/health", "/favicon.ico"].includes(p)
  || p.startsWith("/login-assets/") || p.startsWith("/assets/");

export function accountMiddleware(sessionUser: (req: Request) => CRMUser | null, internal: (req: Request) => boolean, machine: (req: Request) => boolean = () => false) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const restricted = sessionUser(req);
    if (restricted?.role === "assigned") {
      if (["/api/auth/logout","/api/auth/me","/api/auth/change-password","/change-password","/change-password.html"].includes(req.path)) return next();
      return assignedDesk(req,res,restricted);
    }
    if (process.env.ACCOUNT_ISOLATION !== "true") return next();
    res.setHeader("Cache-Control", "no-store");
    const user = sessionUser(req) || accountBridgeUser(req);
    if (tenantOwner()) {
      // The child listens only on loopback, but still validates identity on every request.
      if (!internal(req) && !canViewWorkspace(user, tenantOwner())) { res.status(403).json({ error: "Account mismatch" }); return; }
      if (req.path.startsWith("/api/auth/") || (req.path.startsWith("/api/users") && req.method !== "GET")) {
        res.status(403).json({ error: "Account administration requires the sign-in service" }); return;
      }
      return next();
    }
    if(req.path === "/api/account/social-connection"){await socialConnection(req,res,sessionUser(req));return;}
    if (user) {
      res.cookie("mp_account", user.name.trim().split(/\s+/)[0].toLowerCase(), { sameSite: "lax", secure: req.secure, path: "/" });
      res.cookie("mp_account_id", user.id, { sameSite: "lax", secure: req.secure, path: "/" });
    }
    // Inbound automation is a shared application service, never a dashboard
    // tenant. Zernio verifies its raw-body signature in the route; ManyChat's
    // existing public webhook contract stays unchanged.
    if (isSharedInbound(req.method, req.path)) return next();
    if (isSharedAutomationConsole(req.path)) {
      if (user && ["marco","wesley","carlos"].includes(user.name.trim().split(/\s+/)[0].toLowerCase()) || machine(req) || internal(req)) return next();
      res.status(401).json({error:"Sign in to view the shared automation console"}); return;
    }
    if (identityPath(req.path)) return next();
    if(user && req.path === "/api/users" && req.method === "GET") {
      res.json({users:getUsers().filter(u=>canViewWorkspace(user,u.id)).map(({passwordHash,...safe})=>safe)});return;
    }
    if(user && user.active && req.path === "/api/dialer/numbers/default" && req.method === "POST") {
      try {
        const body=await readAccountJson(req),source=dialerStore().get("numbers",user.id);
        const number=source?.numbers?.find(n=>n.id===body?.lineId);
        if(!number||source.error||Date.now()-Date.parse(source.at)>600000)throw new Error("Refresh your connected numbers before selecting a default.");
        const clash=getUsers().find(u=>u.active&&u.id!==user.id&&u.quoPhoneNumberId===number.id);
        if(clash)throw new Error("This number is already assigned to "+clash.name+".");
        updateUser(user.id,{quoPhoneNumberId:number.id,quoPhoneNumber:number.number});
        res.json({ok:true,number});
      }catch(e){res.status(400).json({error:(e as Error).message});}return;
    }
    if(user && req.path === "/api/account/chats" && req.method === "GET") {res.json({chats:accessibleChats(user)});return;}
    if(user && req.path === "/api/account/chat-relay" && req.method === "POST") {
      try{res.json(relayChats(user,await readAccountJson(req)));}catch(e){res.status(400).json({error:(e as Error).message});}return;
    }
    if(user && req.path === "/api/account/preferences") {
      try {
        if(req.method==="GET")res.json({preferences:accountPreferences(user.id)});
        else if(req.method==="PUT")res.json({preferences:saveAccountPreferences(user.id,await readAccountJson(req))});
        else res.status(405).json({error:"Method not allowed"});
      }catch(e){res.status(400).json({error:(e as Error).message});}return;
    }
    if (user && req.path === "/api/account/workspaces" && req.method === "GET") {
      res.json({workspaces:getUsers().filter(u => canViewWorkspace(user,u.id)).map(u => ({id:u.id,name:u.name,readOnly:false}))}); return;
    }
    if (!user) { res.status(401).json({ error: "Sign in to an individual account. Shared tokens and unscoped integrations are unavailable." }); return; }
    try {
      res.cookie("mp_workspace_id",user.id,{sameSite:"lax",secure:req.secure,path:"/"});
      await proxyAccount(req,res,user,ensureWorker);
    } catch (e) { if(!res.headersSent)res.status(Number((e as any).status)||400).json({ error: (e as Error).message }); }
  };
}

export function accountUpgrade(req: IncomingMessage, socket: any, head: Buffer, user: CRMUser | null): boolean {
  if (user?.role==="assigned") { socket.destroy(); return true; }
  if (!isTenantGateway()) return false;
  if (!user || user.mustChangePassword) { socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n"); return true; }
  void ensureWorker(user.id).then(port => {
    if (socket.destroyed) return;
    const upstream = net.connect(port, "127.0.0.1", () => {
      upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n` + Object.entries(req.headers)
        .map(([k,v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`).join("\r\n") + "\r\n\r\n");
      if (head.length) upstream.write(head); socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => socket.destroy()); socket.on("error", () => upstream.destroy()); socket.on("close", () => upstream.destroy());
  }).catch(() => socket.destroy());
  return true;
}
