const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Excel = require("exceljs");
const Db = require("better-sqlite3");
const { planWorkbook, archiveReviewedWorkbook } = require("../dist/src/core/brivityWorkbook.js");

test("owner proof, history, suppression, replay and pre-import restore", async () => {
  const book = new Excel.Workbook();
  const names = ["People","Full History","Texts","Calls","Emails","Notes","Tasks","Appointments","Tags & History"];
  for (const name of names) {
    const sheet = book.addWorksheet(name);
    sheet.addRow(["Group","Name","Brivity Link","Phones","Emails","Email Unsubscribed"]);
    for (const [index, person] of ["Fiction One","Fiction Two","Fiction Three"].entries()) {
      sheet.addRow(["Test",person,"https://example.invalid/person/" + index,"",index+"@example.invalid","Yes"]);
    }
  }
  const csv = "First Name,Last Name,Primary Agent,Email 1\nFiction,One,Marco Puga,0@example.invalid\nFiction,Three,Marco Puga,2@example.invalid";
  const plan = await planWorkbook(Buffer.from(await book.xlsx.writeBuffer()), csv, "owner-a", [
    {name:"Fiction Three",id:"foreign",assignedUserId:"owner-b",email:"2@example.invalid",phone:""}
  ]);
  for (const name of names) assert.deepEqual(plan.counts[name], {approved:1,held:2});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"brivity-test-"));
  try {
    const file = path.join(dir,"archive.sqlite");
    const seed = new Db(file);
    seed.exec("CREATE TABLE marker(value TEXT); INSERT INTO marker VALUES ('before')");
    seed.close();
    assert.throws(() => archiveReviewedWorkbook(file,plan,"stale"),/stale/);
    assert.equal(archiveReviewedWorkbook(file,plan,plan.reviewId).added,9);
    const backup = fs.readdirSync(dir).find(n => n.endsWith(".bak"));
    const restored = new Db(fs.readFileSync(path.join(dir,backup)));
    assert.equal(restored.pragma("integrity_check",{simple:true}),"ok");
    assert.equal(restored.prepare("SELECT value FROM marker").pluck().get(),"before");
    assert.equal(restored.prepare("SELECT count(*) FROM sqlite_master WHERE name='source_rows'").pluck().get(),0);
    restored.close();
    assert.equal(archiveReviewedWorkbook(file,plan,plan.reviewId).added,0);
    const result = new Db(file,{readonly:true});
    for (const row of result.prepare("SELECT fields FROM source_rows").all()) {
      assert.equal(JSON.parse(row.fields)["Email Unsubscribed"],"Yes");
      assert.equal(JSON.parse(row.fields).Name,"Fiction One");
    }
    result.close();
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
test("active-store snapshot round trip and damaged backup rejection", () => {
  const {verifyCrmMigrationBackup} = require("../dist/src/core/brivityCrmBackup.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"crm-backup-test-"));
  try {
    const file = path.join(dir,"active.json");
    const fixture = {idCounter:2, leadsById:{a:{id:"a",assignedUserId:"owner-a"}}, leadKeyToId:{}, conversationsByLeadId:{a:[]},commandTasks:[]};
    fs.writeFileSync(file,JSON.stringify(fixture));
    const backup = verifyCrmMigrationBackup(file,path.join(dir,"backup"));
    const rehearsal = path.join(dir,"restored.json");
    fs.copyFileSync(backup.backupPath,rehearsal);
    assert.deepEqual(JSON.parse(fs.readFileSync(rehearsal)),fixture);
    fs.writeFileSync(backup.backupPath,"{}");
    assert.throws(()=>verifyCrmMigrationBackup(file,path.join(dir,"backup")));
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),fixture);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test("active tenant writer persists the whole batch and rejects stale and foreign rows", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"crm-writer-test-"));
  process.env.TENANT_OWNER_ID = "fictional-owner";
  process.env.TENANT_DATA_ROOT = dir;
  process.env.DB_JSON_PATH = path.join(dir,"test-db.json");
  try {
    const db = require("../dist/src/core/db.js");
    const input = id => ({id, platform:"brivity", userId:id, assignedUserId:"fictional-owner",
      brivityId:id, name:"Fictional Contact", phone:null, email:null, state:"new"});
    db.upsertLeadQuiet(input("prior"));
    const version = db.workbookStoreVersion();
    const before = fs.readFileSync(process.env.DB_JSON_PATH);
    assert.equal(db.rehearseWorkbookBackup().version,version);
    assert.throws(()=>db.commitQuietWorkbookBatch("fictional-owner",version,[input("one"),{...input("two"),assignedUserId:"other"}]));
    assert.deepEqual(fs.readFileSync(process.env.DB_JSON_PATH),before);
    const result = db.commitQuietWorkbookBatch("fictional-owner",version,[input("one"),input("two")]);
    assert.equal(result.count,2);
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(process.env.DB_JSON_PATH)).leadsById).length,3);
    assert.throws(()=>db.commitQuietWorkbookBatch("fictional-owner",version,[input("three")]));
    assert.deepEqual(fs.readFileSync(path.join(dir,"brivity-migration","backups",result.beforeFingerprint+".json")),before);
    db.rollbackQuietWorkbookBatch("fictional-owner",result);
    assert.deepEqual(JSON.parse(fs.readFileSync(process.env.DB_JSON_PATH)),JSON.parse(before));
    assert.equal(db.workbookStoreVersion(),version);
    const {workbookLeadRows} = require("../dist/src/core/brivityWorkbook.js");
    const plan = {owner:"fictional-owner",sourceHash:"synthetic",entries:[{sheet:"People",sourceId:"123",fields:{Name:"Fiction One",Emails:"one@example.invalid","Email Unsubscribed":"Yes"}}]};
    const [mapped] = workbookLeadRows(plan,[]);
    db.commitQuietWorkbookBatch(plan.owner,version,[mapped]);
    assert.throws(()=>db.assertWorkbookEmailAllowed(["Fiction <ONE@example.invalid>"]),/opted out/);
    assert.doesNotThrow(()=>db.assertWorkbookEmailAllowed(["other@example.invalid"]));
    const opts={to:"one@example.invalid",subject:"fixture",body:"fixture"};
    await assert.rejects(require("../dist/src/integrations/smtp/index.js").sendViaSmtp(opts),/opted out/);
    await assert.rejects(require("../dist/src/integrations/gmail/index.js").sendEmail(opts),/opted out/);
    const imported=(await db.listAllLeads()).find(l=>l.brivityId==="123");
    plan.entries[0].crmId=imported.id;
    assert.deepEqual(workbookLeadRows(plan,[imported]),[]);
    const people = [{sheet:"People",sourceId:"fresh",fields:{Name:"New Fixture",Tags:"Buyer"}},
      {sheet:"People",sourceId:"prior",crmId:"prior",fields:{Name:"Matched Fixture"}}];
    const evidence = people.flatMap(person => {
      const fields={"Date (ET)":"2026-07-01T10:00:00.000Z",Type:"Text",Direction:"Received",
        "Exact Words / Details":"Fictional prior conversation "+person.sourceId};
      return ["Full History","Texts"].map(sheet=>({...person,sheet,fields}));
    });
    const historyPlan={...plan,sourceHash:"history",entries:[...people,...evidence]};
    const batch=workbookLeadRows(historyPlan,await db.listAllLeads());
    db.commitQuietWorkbookBatch(plan.owner,db.workbookStoreVersion(),batch);
    const port=String(32000+Math.floor(Math.random()*12000));
    const server=require("node:child_process").spawn(process.execPath,[path.resolve(__dirname,"../dist/src/server.js")],{
      cwd:dir,env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot||"",PORT:port,
      DB_JSON_PATH:process.env.DB_JSON_PATH,TENANT_DATA_ROOT:dir,SITE_LOGIN_ENABLED:"0",NODE_ENV:"test"},stdio:"ignore"});
    try {
      const origin="http://127.0.0.1:"+port;
      let ready=false;
      for(let attempt=0;attempt<100&&!ready;attempt++){
        ready=await fetch(origin+"/health").then(r=>r.ok,()=>false);
        if(!ready)await new Promise(resolve=>setTimeout(resolve,150));
      }
      assert.ok(ready,"fixture server started");
      for(const lead of batch){
        const response=await fetch(origin+"/api/crm/lead/"+encodeURIComponent(lead.id)+"/timeline");
        assert.equal(response.status,200);
        const result=await response.json();
        const hits=result.items.filter(event=>event.detail?.source==="Brivity");
        assert.equal(hits.length,1);
        assert.equal(hits[0].at,"2026-07-01T14:00:00.000Z");
        assert.equal(hits[0].detail.direction,"Received");
        assert.match(hits[0].detail.Notes,new RegExp(lead.brivityId+"$"));
      }
    } finally {const exited=new Promise(resolve=>server.once("exit",resolve));if(server.kill()) await exited;}

  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
