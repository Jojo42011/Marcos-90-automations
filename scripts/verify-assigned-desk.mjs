import assert from "node:assert/strict";
import {createHash,randomBytes} from "node:crypto";
import {mkdtempSync,mkdirSync,writeFileSync,copyFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {spawn,spawnSync} from "node:child_process";
import {createRequire} from "node:module";
import {once} from "node:events";
import net from "node:net";
const require=createRequire(import.meta.url);
const preview=process.argv.includes("--preview");
const root=mkdtempSync(join(tmpdir(),"marco-assigned-"));
process.env.TENANT_DATA_ROOT=root;
const auth=require("../dist/src/core/authStore.js");
auth.setSecurityState("lockdown_marker","2026-09-25-dashboard-testing");
auth.setSecurityState("team-access-logins-2026-10-10","done");
const owner="fixture-marco", passwords=new Map();
const users=["Marco","Katie","Nehemiah"].map((name,i)=>{
  const id="fixture-"+name.toLowerCase(), password=randomBytes(32).toString("base64url");
  passwords.set(id,password);
  return {id,name,assignedWorkspaceId:i?owner:undefined,email:(preview && i?process.env["PREVIEW_EMAIL_"+i]:name.toLowerCase()+"@example.invalid"),role:i?"assigned":"admin",active:true,mustChangePassword:!!i,passwordHash:auth.hashPassword(password),createdAt:new Date().toISOString()};
});
const accountDir=join(root,"accounts",createHash("sha256").update(owner).digest("hex"));
mkdirSync(accountDir,{recursive:true});
writeFileSync(join(root,"users.json"),JSON.stringify(users));
const leads=Object.fromEntries(["Alpha","Bravo","Pool"].map((name,i)=>[String(i+1),{id:String(i+1),platform:"fixture",userId:"person-"+i,name:"Fiction "+name,assignedUserId:null,phone:null,email:null,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),state:"new",crmStage:"new"}]));
writeFileSync(join(accountDir,"local-dashboard-db.json"),JSON.stringify({idCounter:4,leadsById:leads,leadKeyToId:{},conversationsByLeadId:{},commandTasks:[]}));
const portServer=net.createServer();portServer.listen(0,"127.0.0.1");await once(portServer,"listening");
const port=portServer.address().port;await new Promise(done=>portServer.close(done));
const url="http://127.0.0.1:"+port;
mkdirSync(join(root,"public"),{recursive:true});
for (const page of ["login.html","change-password.html"]) copyFileSync(resolve("public",page),join(root,"public",page));
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|systemroot|windir|comspec|pathext|home|userprofile|localappdata|temp|tmp)$/i.test(k)));
const server=spawn(process.execPath,[resolve("dist/src/server.js")],{cwd:root,windowsHide:true,stdio:"ignore",env:{...env,TENANT_DATA_ROOT:root,PORT:String(port),CRM_LOOPBACK_ONLY:"true",ACCOUNT_ISOLATION:"true",SITE_LOGIN_ENABLED:"1",ASSIGNED_LEAD_SOURCE_OWNER_ID:owner,HARVEY_WORKER_ENABLED:"false",COMMENT_AGENT_ENABLED:"false",DOTENV_CONFIG_PATH:join(root,".missing")}});
const cookies=new Map();
async function api(u,path,method="GET",body) {
  return fetch(url+path,{method,redirect:"manual",headers:{"Content-Type":"application/json",Cookie:cookies.get(u.id)||""},body:body?JSON.stringify(body):undefined});
}
const [marco,katie,nehemiah]=users;
try {
  for(let i=0;i<150;i++){if(await fetch(url+"/health").then(r=>r.ok,()=>false)) break;await new Promise(r=>setTimeout(r,200));}
  for(const u of users){
    const r=await api(u,"/api/auth/login","POST",{email:u.email,password:passwords.get(u.id)});
    assert.equal(r.status,200,"fixture login");cookies.set(u.id,r.headers.getSetCookie().map(c=>c.split(";")[0]).join("; "));
    if(u.role==="assigned"){
      const desk=await api(u,"/people");assert.ok([302,303,307,403].includes(desk.status),"rotation gates People");
      if(!preview){const changed=await api(u,"/api/auth/change-password","POST",{currentPassword:passwords.get(u.id),newPassword:randomBytes(32).toString("hex")});assert.equal(changed.status,200);}
    }
  }
  if(!preview){
    const provision=await api(marco,"/api/auth/team","POST",{name:"Future agent",email:"future@example.invalid",role:"assigned"});
    assert.equal(provision.status,201);
    const created=await provision.json();
    assert.match(created.tempPassword,/^[A-Za-z0-9_-]{43}$/);assert.equal(created.user.role,"assigned");assert.equal(created.user.active,false);assert.equal(created.user.mustChangePassword,true);
    const denied=await api(created.user,"/api/auth/login","POST",{email:created.user.email,password:created.tempPassword});
    assert.equal(denied.status,401);
  }
  const assign=async(id,u)=>assert.equal((await api(marco,"/api/crm/lead/"+id+"/team","PUT",{primary:{userId:u?.id||""},members:[]})).status,200);
  const roster=await (await api(marco,"/api/crm/lead/1/team")).json();
  for(const u of [katie,nehemiah])assert.ok(roster.roster.some(row=>row.id===u.id));
  await assign(1,katie);await assign(2,nehemiah);
  if(preview){
    for(const [i,u] of [katie,nehemiah].entries()){
      const save=spawnSync("powershell.exe",["-NoProfile","-NonInteractive","-Command","$p=[Console]::In.ReadToEnd()|ConvertTo-SecureString -AsPlainText -Force; [pscredential]::new($env:PREVIEW_LOGIN,$p)|Export-Clixml -LiteralPath $env:PREVIEW_FILE"],{input:passwords.get(u.id),windowsHide:true,stdio:["pipe","ignore","ignore"],env:{...env,PREVIEW_LOGIN:u.email,PREVIEW_FILE:join(root,(i?"Nehemiah":"Katie")+".xml")}});
      assert.equal(save.status,0);
    }
    console.log("Local preview "+url+"/login; Windows-user encrypted credentials in "+root);
    await once(server,"exit");
  }else{
    for(const [u,own,other] of [[katie,"1","2"],[nehemiah,"2","1"]]){
      for(const path of ["/people","/dialer","/assigned-leads/export","/api/assigned-leads"]){
        const r=await api(u,path);assert.equal(r.status,200,path);const text=await r.text();
        assert.ok(text.includes(leads[own].name));assert.ok(!text.includes(leads[other].name)&&!text.includes("Fiction Pool"));
      }
      assert.equal((await api(u,"/api/assigned-leads/"+own)).status,200);
      assert.equal((await api(u,"/api/assigned-leads/"+other)).status,404);
      assert.deepEqual((await (await api(u,"/api/assigned-leads?q=Pool")).json()).leads,[]);
      assert.equal((await api(u,"/api/account/workspaces")).status,403);
      assert.equal((await api(u,"/api/crm/lead/"+other+"/timeline")).status,403);
    }
    await assign(1,nehemiah);
    assert.equal((await api(katie,"/assigned-leads/1")).status,404);
    assert.equal((await api(nehemiah,"/assigned-leads/1")).status,200);
    await assign(1,null);assert.equal((await api(nehemiah,"/assigned-leads/1")).status,404);
    console.log("PASS: required rotation, primary assignment roster, People, dialer list, profile, search, export, reassignment and removal through real HTTP sessions.");
  }
}finally{server.kill();}
