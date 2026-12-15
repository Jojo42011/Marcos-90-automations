import type { Request, Response } from "express";
import type { CRMUser, Lead } from "./types.js";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dataPath, tenantOwner } from "./tenantData.js";
import { getAccountUserById } from "./users.js";

const escape = (value: string) => value.replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!));
const csvCell = (value:string) => '"' + (/^[\s]*[=+@-]/.test(value) ? "'" : "") + value.replace(/"/g,'""') + '"';

// Read the source worker's atomic CRM snapshot. Assignment and revocation take
// effect together without copying contact data to a second account.
export function assignedDesk(req: Request, res: Response, user: CRMUser) {
  res.set("Cache-Control","no-store");
  const owner = process.env.ASSIGNED_LEAD_SOURCE_OWNER_ID;
  if (!user.active || tenantOwner() || !owner || owner!==user.assignedWorkspaceId || owner===user.id || !getAccountUserById(owner)?.active ||
      process.env.ACCOUNT_ISOLATION!=="true") return res.sendStatus(403);
  if (user.mustChangePassword) return res.redirect("/change-password");
  if (req.method!=="GET") return res.sendStatus(403);
  const path=req.path;
  if (!["/","/shell","/dashboard","/people","/dialer","/assigned-leads","/assigned-leads/export","/api/assigned-leads"].includes(path) &&
      !/^\/(api\/)?assigned-leads\/[A-Za-z0-9_-]+$/.test(path)) return res.sendStatus(403);
  const directory = dataPath("accounts",createHash("sha256").update(owner).digest("hex"));
  try {
    const files = ["db.json","local-dashboard-db.json"].map(name=>directory+"/"+name).filter(existsSync);
    if (files.length!==1) return res.status(503).send("Assigned lead source unavailable.");
    const snapshot=JSON.parse(readFileSync(files[0],"utf8"));
    if (!snapshot.leadsById || Array.isArray(snapshot.leadsById) || typeof snapshot.leadsById!=="object") throw Error();
    const term=String(req.query.q || "").trim().toLowerCase();
    const leads=Object.values(snapshot.leadsById as Record<string,Lead>)
      .filter(l=>l.assignedUserId===user.id)
      .map(l=>({id:l.id,name:l.name || "",phone:l.phone || "",email:l.email || "",stage:l.crmStage || ""}));
    const id=path.match(/^\/(?:api\/)?assigned-leads\/([A-Za-z0-9_-]+)$/)?.[1];
    const detail=id && path!=="/assigned-leads/export";
    const visible=detail?leads.filter(l=>l.id===id):leads.filter(l=>[l.name,l.email,l.phone].some(s=>s.toLowerCase().includes(term)));
    if(detail && !visible.length) return res.sendStatus(404);
    if(path.startsWith("/api/")) return res.json(detail?visible[0]:{leads:visible});
    if(path==="/assigned-leads/export") return res.attachment("assigned-leads.csv").type("text/csv").send(
      [["Name","Phone","Email","Stage"],...visible.map(l=>[l.name,l.phone,l.email,l.stage])].map(row=>row.map(csvCell).join(",")).join("\r\n"));
    const title=path==="/dialer"?"Assigned call list":detail?"Lead details":"Assigned leads";
    res.set("Content-Security-Policy","default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'");
    return res.type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>:root{color-scheme:light dark;font:100%/1.5 system-ui}main{max-width:65rem;margin:2rem auto;padding:1rem}nav,form{display:flex;gap:1rem;flex-wrap:wrap}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:.5rem;border-bottom:1px solid GrayText}section{overflow:auto}</style><main><nav><a href="/people">People</a><a href="/dialer">Dialer</a><a href="/assigned-leads/export?q=${encodeURIComponent(term)}">Export CSV</a></nav><h1>${title}</h1><form action="${path==="/dialer"?"/dialer":"/people"}"><label>Search <input name="q" value="${escape(term)}"></label><button>Search</button></form>${visible.length?`<section><table><thead><tr><th>Name</th><th>Phone</th><th>Email</th><th>Stage</th></tr></thead><tbody>${visible.map(l=>`<tr><td><a href="/assigned-leads/${encodeURIComponent(l.id)}">${escape(l.name)}</a></td><td>${escape(l.phone)}</td><td>${escape(l.email)}</td><td>${escape(l.stage)}</td></tr>`).join("")}</tbody></table></section>`:"<p>No assigned leads match.</p>"}</main></html>`);
  } catch {return res.status(503).send("Assigned lead source unavailable.");}
}
