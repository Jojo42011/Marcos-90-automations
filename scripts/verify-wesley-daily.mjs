import assert from "node:assert/strict";
import {chromium} from "playwright";
import {join} from "node:path";

// Called by the isolated multi-worker test after real fixture-account login.
export async function verifyDaily({request,cookies,port}) {
  const base="http://127.0.0.1:"+port;
  const api=async(path,method="GET",body,who="wesley")=>{
    const r=await request(path,cookies[who],method,body);
    assert(r.status>=200&&r.status<300,path+" "+r.status+" "+JSON.stringify(r.data));return r.data;
  };
  const csv=["name,phone",...Array.from({length:72},(_,i)=>"Isolation Seller "+i+",646555"+String(100+i).padStart(4,"0"))].join("\n");
  const imported=await api("/api/dialer/import","POST",{source:"Mojo",csv,apply:true},"marco");
  assert.equal(imported.created,72);
  const search="/api/dialer/contacts?q=Isolation";
  const owned=(await api(search,"GET",undefined,"marco")).contacts;
  assert(owned.length>0);
  assert.equal((await api(search)).contacts.length,0);
  const foreign="/api/dialer/contacts/"+encodeURIComponent(owned[0].id);
  await api(foreign+"/notes","POST",{text:"Private seller conversation"},"marco");
  assert.equal((await request(foreign,cookies.wesley)).status,404);
  assert.equal((await request("/api/dialer/sessions",cookies.wesley,"POST",{contactIds:[owned[0].id]})).status,400);
  for(const [name,phone] of [["Finch","2025550188"],["Vale","2025550189"]])
    await api("/api/crm/lead","POST",{firstName:"Fixture "+name,phone});
  await api("/api/dialer/overview");
  const rows=(await api("/api/dialer/contacts?q=Fixture")).contacts.filter(c=>c.ownerId==="wesley");
  const first=rows.find(c=>c.name.includes("Finch")),next=rows.find(c=>c.name.includes("Vale"));
  assert(first&&next);
  const detail="/api/dialer/contacts/"+encodeURIComponent(first.id);
  assert.equal((await api(detail)).localTimeline,true);
  assert.equal((await request(detail,cookies.marco)).status,404);
  await api("/api/crm/lead/"+first.crmId+"/activity","POST",{type:"text_logged",description:"Fixture requested a Friday callback."});
  const session=(await api("/api/dialer/sessions","POST",{contactIds:[first.id,next.id]})).session;
  const browser=await chromium.launch({executablePath:process.env.PW_CHROMIUM||undefined});
  try {
    const page=await browser.newPage({viewport:{width:1280,height:900}});
    await page.route("**/*",r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
    await page.context().addCookies(cookies.wesley.split("; ").map(pair=>{
      const at=pair.indexOf("=");return {name:pair.slice(0,at),value:pair.slice(at+1),url:base};
    }));
    await page.goto(base+"/shell?tab=crm");
    const crm=page.frameLocator("#frame-crm");
    await crm.getByRole("button",{name:"People",exact:true}).click();
    const people=crm.frameLocator('iframe[title="People and contact profiles"]');
    await people.getByText(/Workspace leads added in 7 days:/).waitFor();
    const leads=(await api("/api/dashboard/data?includePhoneless=1")).leads;
    const count=days=>leads.filter(l=>{const age=Date.now()-Date.parse(l.createdAt);return age>=0&&age<days*86400000;}).length;
    await people.getByText("Workspace leads added in 7 days: "+count(7)+" / 14 days: "+count(14),{exact:true}).waitFor();
    if(process.env.PREVIEW_ARTIFACT_DIR)await page.screenshot({animations:"disabled",path:join(process.env.PREVIEW_ARTIFACT_DIR,"wesley-people-counts.png")});
    await page.locator('.nav-item[data-key="dialer"]').click();
    const d=page.frameLocator("#frame-dialer");
    await d.locator("#startButton").filter({hasText:"Resume session"}).click();
    const panel=d.locator(".session-panel");
    await panel.getByText("Fixture requested a Friday callback.",{exact:true}).waitFor();
    await panel.getByText(/Assigned business number/).waitFor();
    await panel.locator("#callNotes").fill("Synthetic desk note");
    await panel.getByRole("button",{name:"Save note",exact:true}).click();
    await panel.getByText("Synthetic desk note",{exact:true}).first().waitFor();
    for(const width of [1280,390]){
      await page.setViewportSize({width,height:900});
      if(width===390)await page.locator("#collapse").click();
      await panel.locator("h2").first().scrollIntoViewIfNeeded();
      if(process.env.PREVIEW_ARTIFACT_DIR)await page.screenshot({animations:"disabled",path:join(process.env.PREVIEW_ARTIFACT_DIR,"wesley-daily-"+width+".png")});
    }
    // Record an attempt in the fixture DB only. Never click a phone URI.
    await api("/api/dialer/sessions/"+session.id+"/calls","POST",{});
    await d.locator("#refreshIcon").click();
    await panel.locator("#callNotes").fill("Edited synthetic outcome");
    await panel.locator("#outcome").selectOption("talked");
    await panel.getByRole("button",{name:"Save outcome & next"}).click();
    await panel.getByRole("heading",{name:next.name,exact:true}).waitFor();
    assert((await api(detail)).calls.some(c=>c.notes==="Edited synthetic outcome"));
    console.log("PASS real Wesley session, scoped creation counts, cross-account history boundary, recent text, shared note, manual outcome and next contact at desktop/mobile");
  }finally{await browser.close();}
}
