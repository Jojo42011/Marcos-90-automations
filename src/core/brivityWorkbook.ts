import { FunnelStage } from "./state.js";
import ExcelJS from "exceljs";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseCsv } from "./transactionImport.js";
import type { Lead, LeadActivity } from "./types.js";

const sheets = ["People","Full History","Texts","Calls","Emails","Notes","Tasks","Appointments","Tags & History"];
type Fields = Record<string,string>;
type Entry = { sourceId:string; crmId:string|null; sheet:string; ordinal:number; fields:Fields };
const norm = (s:string) => (s || "").trim().toLowerCase().replace(/\s+/g," ");
const digest = (s:string|Buffer) => createHash("sha256").update(s).digest("hex");
const personKey = (r:Fields) => JSON.stringify([norm(r.Group),norm(r.Name)]);
function identifiers(phone:string,email:string) {
  const phones=(phone || "").match(/(?:\+?1[ .-]*)?\(?[2-9]\d{2}\)?[ .-]*\d{3}[ .-]*\d{4}/g) || [];
  const emails=(email || "").match(/[\w.%+\-]+@[\w.\-]+\.[A-Za-z]{2,}/g) || [];
  return new Set([...phones.map(v=>"p"+v.replace(/\D/g,"").slice(-10)),...emails.map(v=>"e"+norm(v))]);
}
function intersect(a:Set<string>,b:Set<string>) { return [...a].some(v=>b.has(v)); }
function fields(headers:string[],values:string[]) {
  if(new Set(headers).size!==headers.length || headers.includes("")) throw Error("Invalid source headers");
  return Object.fromEntries(headers.map((h,i)=>[h,values[i] || ""]));
}
export async function planWorkbook(workbook:Buffer,csv:string,owner:string,leads:Lead[]) {
  if(!owner) throw Error("Missing account binding");
  const book=new ExcelJS.Workbook();
  await book.xlsx.load(workbook as any);
  const tables=new Map<string,Fields[]>();
  for(const name of sheets) {
    const ws=book.getWorksheet(name);
    if(!ws) throw Error("Missing required sheet");
    const headers:string[]=[];
    ws.getRow(1).eachCell({includeEmpty:true},c=>headers.push(c.text.trim()));
    if(!headers.includes("Group") || !headers.includes("Name")) throw Error("Invalid sheet headings");
    const rows:Fields[]=[];
    ws.eachRow((r,i)=>{
      if(i===1) return;
      const values=headers.map((_,j)=>{
        const cell=r.getCell(j+1);
        return cell.hyperlink && headers[j]==="Brivity Link" ? cell.hyperlink : cell.value instanceof Date ? cell.value.toISOString() : cell.text;
      });
      if(values.some(Boolean)) rows.push(fields(headers,values));
    });
    tables.set(name,rows);
  }
  const [headers,...csvRows]=parseCsv(csv);
  for(const h of ["First Name","Last Name","Primary Agent"]) if(!headers?.includes(h)) throw Error("Missing CSV ownership headings");
  const proof=csvRows.map(r=>fields(headers,r)).map(r=>({name:norm(r["First Name"]+" "+r["Last Name"]),agent:norm(r["Primary Agent"]),
    ids:identifiers(headers.filter(h=>h.startsWith("Phone ")).map(h=>r[h]).join(" ; "),headers.filter(h=>h.startsWith("Email ")).map(h=>r[h]).join(" ; "))}));
  const people=tables.get("People")!;
  const candidates=people.map(r=>{
    const ids=identifiers(r.Phones,r.Emails);
    const matches=proof.filter(c=>intersect(ids,c.ids));
    const sourceId=(r["Brivity Link"] || "").match(/\/([^/?#]+)\/?(?:[?#].*)?$/)?.[1];
    const crm=leads.filter(l=>(sourceId && l.brivityId===sourceId) || intersect(ids,identifiers(l.phone,l.email)));
    const valid=sourceId && matches.length===1 && matches[0].agent==="marco puga" && matches[0].name===norm(r.Name) &&
      crm.length<=1 && crm.every(l=>l.assignedUserId===owner && (!l.brivityId || l.brivityId===sourceId) && norm(l.name)===norm(r.Name));
    return {r,sourceId,proof:matches,crm,valid};
  });
  const approved=new Map<string,{sourceId:string;crmId:string|null}>();
  for(const c of candidates) {
    if(!c.valid || candidates.some(o=>o!==c && (o.sourceId===c.sourceId || personKey(c.r)===personKey(o.r) ||
      o.proof.includes(c.proof[0]) || (c.crm.length && o.crm.includes(c.crm[0]))))) continue;
    approved.set(personKey(c.r),{sourceId:c.sourceId,crmId:c.crm[0]?.id || null});
  }
  const historyHold = /do not (call|text|contact)|\bdnc\b|opt(ed)?[ -]?out|unsubscrib/i;
  const reviewKeys = new Set(tables.get("Full History")!
    .filter(row => historyHold.test(row["Subject / Outcome"] + " " + row["Exact Words / Details"]))
    .map(personKey));
  const ownershipOrIdentityHeld = people.length - approved.size;
  let outreachReviewHeld = 0;
  for (const key of reviewKeys) {
    if (approved.delete(key)) outreachReviewHeld++;
  }
  const holds = { ownershipOrIdentityHeld, outreachReviewHeld };
  const entries:Entry[]=[];
  const counts:Record<string,{approved:number;held:number}>={};
  for(const [sheet,rows] of tables) {
    counts[sheet]={approved:0,held:0};
    rows.forEach((r,i)=>{
      const person=approved.get(personKey(r));
      if(!person){counts[sheet].held++;return;}
      counts[sheet].approved++;
      entries.push({...person,sheet,ordinal:i+2,fields:r});
    });
  }
  const sourceHash=digest(JSON.stringify([digest(workbook),digest(csv)]));
  const reviewId=digest(JSON.stringify([owner,sourceHash,[...approved],counts]));
  return {owner,sourceHash,reviewId,counts,entries,holds};
}

// Keeps original rows in their source sheets. Nothing in the archive schedules outreach.
export function archiveReviewedWorkbook(path:string,plan:Awaited<ReturnType<typeof planWorkbook>>,reviewId:string) {
  if(plan.reviewId!==reviewId) throw Error("Review is stale");
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  const db=new Database(path);
  try {
    // An existing archive may be in use: serialize the committed snapshot via SQLite.
    return db.transaction(()=>{
      const snapshot=Buffer.from(db.serialize());
      const backup=path+"."+digest(snapshot)+".bak";
      const fs=require("node:fs") as typeof import("node:fs");
      if(!existsSync(backup)) fs.writeFileSync(backup,snapshot,{flag:"wx",mode:0o600});
      const saved=readFileSync(backup);
      if(!snapshot.equals(saved)) throw Error("Backup mismatch");
      if(saved.length){
        const restored=new Database(saved);
        try { if(restored.pragma("integrity_check",{simple:true})!=="ok") throw Error("Restore check failed"); }
        finally { restored.close(); }
      }
      db.exec("CREATE TABLE IF NOT EXISTS batch (owner TEXT PRIMARY KEY, source TEXT, review TEXT); CREATE TABLE IF NOT EXISTS source_rows (sheet TEXT, ordinal INTEGER, source_id TEXT, crm_id TEXT, fields TEXT, PRIMARY KEY(sheet,ordinal))");
      const previous=db.prepare("SELECT owner,source,review FROM batch").get() as any;
      if(previous){
        if(previous.owner!==plan.owner || previous.review!==reviewId) throw Error("Archive requires reconciliation");
        return {added:0,alreadyArchived:plan.entries.length};
      }
      db.prepare("INSERT INTO batch VALUES (?,?,?)").run(plan.owner,plan.sourceHash,reviewId);
      const insert=db.prepare("INSERT INTO source_rows VALUES (?,?,?,?,?)");
      for(const r of plan.entries) insert.run(r.sheet,r.ordinal,r.sourceId,workbookContactId(plan.owner,r),JSON.stringify(r.fields));
      if((db.prepare("SELECT count(*) AS n FROM source_rows").get() as any).n!==plan.entries.length) throw Error("Archive verification failed");
      return {added:plan.entries.length,alreadyArchived:0};
    }).immediate();
  } finally {db.close();}
}



function workbookContactId(owner:string,entry:Entry) {
  return entry.crmId || "brivity-" + digest(JSON.stringify([owner,entry.sourceId]));
}

const easternClock = new Intl.DateTimeFormat("sv-SE", {timeZone:"America/New_York",
  year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});

// Excel serial dates carry the wall clock in the ET-labelled column, without an offset.
function easternInstant(value:string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return null;
  const wall=Date.parse(value);
  const target=value.slice(0,19).replace("T"," ");
  const matches=[4,5].map(hours=>new Date(wall+hours*3600000)).filter(d=>easternClock.format(d)===target);
  return matches.length===1 ? matches[0].toISOString() : null;
}

function profileHistory(entries:Entry[],prior:LeadActivity[] = []) {
  const result=[...prior];
  const seen=new Set(prior.map(event=>event.meta?.brivityEvent));
  // Full History is the chronological source. Detail sheets are retained separately
  // so a call or text repeated on its channel sheet is displayed only once.
  for(const entry of entries.filter(entry=>entry.sheet==="Full History")) {
    const r=entry.fields;
    const timestamp=easternInstant(r["Date (ET)"] || "");
    if(!timestamp) continue;
    const label=r.Type || "Activity";
    const type:LeadActivity["type"]=/text/i.test(label)?"text_logged":/email/i.test(label)?"email_logged":
      /call/i.test(label)?"call":/note/i.test(label)?"note":/task/i.test(label)?"task":
      /appointment/i.test(label)?"appointment":"other";
    const key=digest(JSON.stringify([entry.sourceId,...Object.entries(r).sort()]));
    if(seen.has(key)) continue;
    seen.add(key);
    result.push({type,timestamp,description:r["Subject / Outcome"] || label,
      notes:r["Exact Words / Details"] || undefined,subType:label,
      meta:{source:"Brivity",direction:r.Direction || null,from:r.From || null,to:r.To || null,brivityEvent:key}});
  }
  return result;
}

export function workbookLeadRows(plan: Awaited<ReturnType<typeof planWorkbook>>, leads: Lead[]) {
  const index = new Map(leads.map(lead => [lead.id, lead]));
  return plan.entries.filter(entry => entry.sheet === "People").flatMap(entry => {
    const prior = entry.crmId ? index.get(entry.crmId) : undefined;
    if (entry.crmId && (!prior || prior.assignedUserId !== plan.owner)) throw Error("Ownership changed");
    if (prior?.brivityWorkbookHash === plan.sourceHash) return [];
    const row = entry.fields;
    const keys = [...identifiers(row.Phones,row.Emails)];
    const emails = keys.filter(key => key.startsWith("e")).map(key => key.slice(1));
    const phone = keys.find(key => key.startsWith("p"))?.slice(1);
    const blocked = new Set(prior?.brivitySuppressedEmails || []);
    if (row["Email Unsubscribed"]?.trim()) {
      for (const address of emails) blocked.add(address);
      if (prior?.email) blocked.add(prior.email.trim().toLowerCase());
    }
    const identity = digest(JSON.stringify([plan.owner,entry.sourceId]));
    return [{
      platform:"brivity", userId:identity, id:workbookContactId(plan.owner,entry), username:null,
      state:FunnelStage.New, crmStatus:"new" as const, crmStage:"new" as const,
      crmPriority:"normal" as const, crmIntent:"unknown" as const, crmCallQueue:"none" as const,
      adCampaign:null, propertyInquired:null, criteria:null, crmNotes:null,
      ...prior, name:prior?.name || row.Name, phone:prior?.phone || phone || null,
      email:prior?.email || emails[0] || null, source:prior?.source || row.Source || "Brivity",
      brivityId:entry.sourceId, assignedUserId:plan.owner, brivityWorkbookHash:plan.sourceHash,
      brivitySuppressedEmails:[...blocked],
      tags:[...new Set([...(prior?.tags || []),...(row.Tags || "").split(/[,;\n]/).map(tag=>tag.trim()).filter(Boolean)])],
      activity:profileHistory(plan.entries.filter(item=>item.sourceId===entry.sourceId),prior?.activity),
    }];
  });
}

export function readWorkbookContactArchive(path:string, owner:string, lead:Lead) {
  if (lead.assignedUserId !== owner || !lead.brivityWorkbookHash || !lead.brivityId) return [];
  const archive=new Database(path,{readonly:true,fileMustExist:true});
  try {
    return archive.prepare(`SELECT sheet,ordinal,fields FROM source_rows
      WHERE crm_id=? AND source_id=? AND EXISTS
      (SELECT 1 FROM batch WHERE owner=? AND source=?) ORDER BY sheet,ordinal`)
      .all(lead.id,lead.brivityId,owner,lead.brivityWorkbookHash)
      .map(value=>{const row=value as {sheet:string;ordinal:number;fields:string};return {...row,fields:JSON.parse(row.fields)};});
  } finally {archive.close();}
}
