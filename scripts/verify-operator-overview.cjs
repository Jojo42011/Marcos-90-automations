const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{spawn}=require('node:child_process');
const {chromium}=require('playwright');
const cwd=path.resolve(__dirname,'..'),tmp=fs.mkdtempSync(path.join(os.tmpdir(),'crm-review-')),B='http://127.0.0.1:3947',day=n=>new Date(Date.now()+n*864e5).toISOString().slice(0,10),at=n=>day(n)+'T14:00:00Z';
const leadsById={},conversationsByLeadId={};
['Alex Rivera','Blair Morgan','Casey Reed','Drew Taylor','Ellis Chen','Frankie Lane'].forEach((name,i)=>{
 const id='fiction-'+i;leadsById[id]={id,name,platform:(i===0||i===2)?'instagram':i===4?'tiktok':'crm',userId:id,source:['Referral','Open house','Website'][i%3],email:'contact'+i+'@example.test',phone:'202555010'+(i===2?3:i),state:'new',crmStage:i===0?'new_lead':i===1?'appointment_set':'new_lead',crmStatus:i===0?'hot':'new',crmIntent:i%2?'seller':'buyer',tags:i===2?['do-not-call']:[],assignedUserId:i===0?'review-agent':null,assignedUserName:i===1?null:'Jordan Lee',createdAt:at(-15),updatedAt:at(-1),activity:i<2?[{type:'call',timestamp:at(-3),author:'Jordan Lee',description:i?'Discussed timing for a listing consultation.':'Reviewed the short list of homes.',meta:{Outcome:'talked'}},{type:'note',timestamp:at(-1),description:'Prepared materials for the next meeting.',author:'Jordan Lee'}]:[]};
 if(i===0)Object.assign(leadsById[id],{criteria:{priceCap:485000,beds:3,baths:2,area:'San Antonio',timeline:'3–6 months'},preApprovalStatus:'approved',propertyViewsCount:5});
 if(i===1)Object.assign(leadsById[id],{listingStatus:'off_market',stageChanges:[{from:'new_lead',to:'appointment_set',at:at(-4),actor:'Jordan Lee'}],deal:{name:'Cedar Lane sale',address:'218 Example Lane',value:520000,stage:'prospect',closeDate:day(67),notes:'Plans to move closer to family.'}});
 conversationsByLeadId[id]={messages:i===2?[{role:'user',text:'IG second contact fixture',at:at(-2)}]:i===0?[{role:'assistant',text:'IG outbound fixture',at:at(-4)},{role:'user',text:'IG inbound fixture',at:at(-2)}]:i===4?[{role:'user',text:'TikTok inbound fixture',at:at(-4)},{role:'assistant',text:'TikTok outbound fixture',at:at(-2)}]:[]}
});
fs.writeFileSync(path.join(tmp,'db.json'),JSON.stringify({idCounter:50,leadsById,leadKeyToId:{},conversationsByLeadId,commandTasks:[]}));
const env={SystemRoot:process.env.SystemRoot,PATH:process.env.PATH,TEMP:os.tmpdir(),TMP:os.tmpdir(),PORT:'3947',DATA_DIR:tmp,DB_JSON_PATH:path.join(tmp,'db.json'),TASKS_JSON_PATH:path.join(tmp,'tasks.json'),AUTH_DB_PATH:path.join(tmp,'auth.db'),SITE_LOGIN_ENABLED:'0'};
env.TENANT_DATA_ROOT=tmp;env.QUO_DB_PATH=path.join(tmp,'quo.db');env.SMS_DB_PATH=path.join(tmp,'sms.db');process.env.QUO_DB_PATH=env.QUO_DB_PATH;process.env.SMS_DB_PATH=env.SMS_DB_PATH;
const quo=require('../dist/src/core/quoStore.js'), sms=require('../dist/src/core/smsStore.js');
for(const [i,direction] of ['incoming','outgoing'].entries())quo.upsertQuoMessage({id:'q'+i,conversationId:'q-thread',phoneNumberId:'fiction-line',peerKey:'2025550100',peer:'+12025550100',direction,text:'Quo '+direction+' fixture',status:'delivered',createdAt:at(-1+i),userId:null});
for(const [id,peerKey,direction,status,n] of [['duplicate','2025550103','incoming','received',0],['failed','2025550101','outgoing','failed',0],['queued','2025550101','outgoing','queued',1]])quo.upsertQuoMessage({id,conversationId:'q-'+id,phoneNumberId:'fiction-line',peerKey,peer:'+1'+peerKey,direction,text:'SMS attribution guard',status,createdAt:at(n),userId:null});
for(const [i,direction] of ['inbound','outbound'].entries())sms.logSmsMessage({leadId:'fiction-5',direction,messageBody:'SMS '+direction+' fixture',sentAt:at(-4+i),threadType:'fixture'});
const srv=spawn(process.execPath,['dist/src/server.js'],{cwd,env,stdio:['ignore','pipe','pipe']});let log='';srv.stdout.on('data',d=>log=(log+d).slice(-2500));srv.stderr.on('data',d=>log=(log+d).slice(-2500));
const api=async(p,method='GET',body)=>{const r=await fetch(B+p,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});assert.ok(r.ok,p+' '+r.status);return r.json()};
(async()=>{let browser;try{
 for(let i=0;i<120;i++){try{if((await fetch(B+'/health')).ok)break}catch{}await new Promise(r=>setTimeout(r,250))}
 browser=await chromium.launch({executablePath:process.env.PW_CHROMIUM||undefined,headless:true});
 for(const width of [1280,480]){
 const page=await browser.newPage({viewport:{width,height:900}});
 await page.context().addCookies([{name:'mp_account',value:'review-agent',url:B}]);
 await page.route('**/*',r=>new URL(r.request().url()).origin===B?r.continue():r.abort());
 await page.route('**/api/auth/me',r=>r.fulfill({json:{user:{id:'review-agent',name:'Jordan Lee',role:'agent'}}}));
 let unblock, release; const hold=new Promise(r=>unblock=r), brief=new Promise(r=>release=r);
 await page.route('**/api/dashboard/data?*',async r=>{await hold;await r.continue()});
 await page.route('**/fiction-0/brief',async r=>{await brief;await r.fulfill({json:{}})});
 let releaseSocial;const slowSocial=new Promise(r=>releaseSocial=r);
 await page.route('**/api/crm/pipeline-overview?*',async r=>{if(!new URL(r.request().url()).searchParams.has('localOnly'))await slowSocial; await r.continue();});
 const start=Date.now(); await page.goto(B+'/shell?tab=crm'); const crm=page.frameLocator('#frame-crm');
 await crm.locator('.po-selection').waitFor();
 console.log(width,'shell to local tracker totals (ms)',Date.now()-start);
 releaseSocial();
 assert.equal(await page.locator('#frames > iframe').count(),1);
 assert.equal(await crm.locator('#feedCount').textContent(),'…');
 assert.match(await page.locator('#whoLabel').innerText(),/Jordan Lee/i);
 unblock();await crm.locator('#feedCount[title="New and hot CRM leads"]').waitFor();
 await crm.locator('#oaList .oa-row, #oaList .oa-empty').first().waitFor();
 if(process.env.OVERVIEW_ARTIFACTS)await page.screenshot({path:path.join(process.env.OVERVIEW_ARTIFACTS,'operator-overview-'+width+'.png')});
 await crm.locator('[data-side="buyer"] [data-po-meta="all"]').first().click();
 await crm.frameLocator('#trackerFrame').locator('#board').waitFor();
 if(process.env.OVERVIEW_ARTIFACTS)await page.screenshot({path:path.join(process.env.OVERVIEW_ARTIFACTS,'operator-pipeline-'+width+'.png')});
 await crm.locator('.rail [data-view="messages"]').click();
 await crm.locator('#view-messages.on').waitFor();
 if(process.env.OVERVIEW_ARTIFACTS)await page.screenshot({path:path.join(process.env.OVERVIEW_ARTIFACTS,'operator-messages-'+width+'.png')});
 await crm.locator('.rail [data-view="people"]').click();
 const f=crm.frameLocator('iframe[title="People and contact profiles"]');
 await f.getByRole('button',{name:'Alex Rivera',exact:true}).waitFor();
 if(process.env.OVERVIEW_ARTIFACTS)await page.screenshot({path:path.join(process.env.OVERVIEW_ARTIFACTS,'operator-people-'+width+'.png')});
 await f.getByRole('button',{name:'Alex Rivera',exact:true}).click();
 await f.getByText('Reviewed the short list of homes.',{exact:true}).waitFor();
 if(process.env.OVERVIEW_ARTIFACTS)await page.screenshot({path:path.join(process.env.OVERVIEW_ARTIFACTS,'operator-contact-'+width+'.png')});
 await f.getByRole('button',{name:'Add follow-up',exact:true}).click();
 await f.getByRole('dialog').waitFor(); release();
 await f.getByRole('button',{name:'Cancel'}).click();
 await page.route('**/api/dialer/**', r=>{
 const path=new URL(r.request().url()).pathname.split('/').pop();
 const fixtures={overview:{actor:{id:'review-agent'},members:[],sync:[],lists:[],queues:[{id:'due',label:'Due today',count:0}],totals:{},appointments:[],sessions:[],recentCalls:[],calls:[]},numbers:{numbers:[]},prefs:{},contacts:{contacts:[],total:0}};
 return r.fulfill({json:fixtures[path]||{}});
 });
 if(await page.locator('#reopen').isVisible())await page.locator('#reopen').click();
 await page.locator('.nav-item[data-key="dialer"]').click();
 const d=page.frameLocator('#frame-dialer');
 await d.locator('[data-queue="due"]:visible').first().click();
 await d.getByText(/No dialer contacts match/).waitFor();
 assert.equal(await d.locator('#startButton').isDisabled(),true);
 if(process.env.OVERVIEW_ARTIFACTS)await page.screenshot({path:path.join(process.env.OVERVIEW_ARTIFACTS,'operator-dialer-'+width+'.png')});
 if(await page.locator('#reopen').isVisible())await page.locator('#reopen').click();
 await page.locator('.nav-item[data-key="crm"]').click();
 await f.getByRole('button',{name:'Back to People'}).click();
 await f.getByRole('button',{name:'Alex Rivera',exact:true}).waitFor();
 console.log(width,'shell deep link, single startup module, identity, independent pipeline, pending feed, delayed brief, follow-up, empty queue and retained profile passed');
 await page.close();
 }
}finally{if(browser)await browser.close();srv.kill()}})().catch(e=>{console.error(e.stack,log.replace(/token[^\n]*/gi,'[redacted]').slice(-300));process.exitCode=1});
