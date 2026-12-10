// Synthetic only: no live network, credentials, messages, or production stores.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const root=mkdtempSync(join(tmpdir(),'social-reply-owner-'));
Object.assign(process.env,{TENANT_DATA_ROOT:root,DB_JSON_PATH:join(root,'db.json'),USERS_JSON_PATH:join(root,'users.json'),ZERNIO_DM_API_KEY:'fixture-marco',ZERNIO_WEBHOOK_SECRET:'fixture-secret',ZERNIO_TIKTOK_ACCOUNT_ID:'marco-social',WESLEY_ZERNIO_DM_API_KEY:'fixture-wesley',WESLEY_ZERNIO_WEBHOOK_SECRET:'fixture-secret-w',WESLEY_ZERNIO_TIKTOK_ACCOUNT_ID:'wesley-social'});
delete process.env.TENANT_MEMBER;delete process.env.TENANT_OWNER_ID;delete process.env.ANTHROPIC_API_KEY;
writeFileSync(process.env.USERS_JSON_PATH,JSON.stringify([{id:'wesley',name:'Wesley',email:'fixture@example.invalid',role:'agent',active:true}]));
const require=createRequire(import.meta.url);
const {sharedCrmOwnsSocialReplies:owns}=require('../dist/src/core/socialReplyOwnership.js');
assert.equal(owns({malformed:true}),true,'parser must handle malformed account ids without a routing exception');
assert.equal(owns('wesley-social'),false);assert.equal(owns('marco-social'),true);
assert.equal(owns(null,{TENANT_MEMBER:' Wesley '}),false);
assert.equal(owns(null,{TENANT_MEMBER:'marco'}),true);
const dm=require('../dist/src/integrations/zernio/dm.js');
const comments=require('../dist/src/integrations/zernio/comments.js');
const agent=require('../dist/src/agents/commentAgent/index.js');
const pipeline=require('../dist/src/app/pipeline.js');
const db=require('../dist/src/core/db.js');
const {syncZernioDmsToStore}=require('../dist/src/core/zernioDmSync.js');
const calls=[];
globalThis.fetch=async(url,init={})=>{
 const u=new URL(url);calls.push({url:u,init});
 assert.equal(u.hostname,'zernio.com','no model or other provider request');
 if(init.method==='POST'){
  assert.equal(JSON.parse(init.body).accountId,'marco-social','only Marco can send from CRM');
  return Response.json({message:{id:'fixture-sent'}});
 }
 assert.equal(init.method,'GET');assert.equal(u.searchParams.get('accountId'),'wesley-social');
 if(u.pathname.endsWith('/messages'))return Response.json({messages:[{id:'inbound',direction:'incoming',message:'Fixture question',createdAt:'2026-10-01T10:00:00Z'},{id:'outbound',direction:'outgoing',message:'Fixture standalone answer',createdAt:'2026-10-01T10:01:00Z'}]});
 assert.equal(u.pathname,'/api/v1/inbox/conversations');
 return Response.json({conversations:[{id:'fixture-conversation',accountId:'wesley-social',participantId:'fixture-person',platform:'tiktok'}]});
};
const sendInput={conversationId:'fixture-conversation',accountId:'wesley-social',text:'Must not send',idempotencyKey:'fixture-event'};
assert.equal((await dm.sendZernioReply(sendInput)).status,403);
assert.equal((await comments.postCommentReply({accountId:'wesley-social',platformPostId:'fixture-post',commentId:'fixture-comment',message:'Must not post'})).status,403);
assert.equal(calls.length,0,'Wesley send attempts must stop before network');
assert.equal((await dm.sendZernioReply({...sendInput,accountId:'marco-social'})).success,true);
assert.equal(calls[0].init.headers['Idempotency-Key'],'fixture-event','Marco idempotency must be unchanged');
assert.equal((await comments.postCommentReply({accountId:'marco-social',platformPostId:'fixture-post',commentId:'fixture-comment',message:'Fixture Marco reply'})).success,true,'Marco public replies remain enabled');
calls.length=0;
Object.assign(process.env,{TENANT_MEMBER:'wesley',TENANT_OWNER_ID:'wesley'});
assert.equal((await dm.sendZernioReply({...sendInput,accountId:'marco-social'})).status,403,'worker cannot bypass by supplying Marco id');
for(const platform of ['tiktok','instagram','facebook']){
 const result=await pipeline.run({platform,userId:'fixture-person',message:'Details please',commentOrDm:'dm'});
 assert.equal(result.reply,null);assert.equal(result.lead,null,'read-only worker must not create leads via automation');
}
const outcome=await agent.handleInboundComment({commentId:'old-queued-fixture'},'wesley-social',{classify:async()=>{throw Error('Must not generate a Wesley comment reply');}});
assert.equal(outcome.reason,'standalone_reply_owner');assert.equal(calls.length,0);
for(let retry=0;retry<2;retry++){
 const synced=await syncZernioDmsToStore();assert.equal(synced.ok,true,synced.error);assert.equal(synced.owner,'wesley');assert.equal(synced.messagesMerged,2);
}
const lead=await db.getLead('tiktok','fixture-person');assert(lead);
assert.equal((await db.getConversation(lead.id)).messages.length,2,'repeated read-only sync deduplicates provider messages');
assert(calls.every(c=>c.init.method==='GET'),'CRM viewing must never send');
console.log('PASS: exclusive Wesley reply ownership, unchanged Marco send/idempotency, no worker generation, and repeatable read-only inbox sync.');
