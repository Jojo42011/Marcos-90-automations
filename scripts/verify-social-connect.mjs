import assert from "node:assert/strict";
import {socialConnection,socialProfile} from "../dist/src/core/socialConnection.js";
const profile="1".repeat(24),other="2".repeat(24);
process.env.SOCIAL_PROFILE_GRANTS=JSON.stringify([{ownerId:"fixture-a",profileId:profile},{ownerId:"fixture-b",profileId:other}]);
process.env.SOCIAL_CONNECT_API_KEY="fixture-only";
assert.equal(socialProfile("unmapped"),undefined);
assert.equal(socialProfile("fixture-a",JSON.stringify([{ownerId:"fixture-a",profileId:profile},{ownerId:"fixture-b",profileId:profile}])),undefined);
let calls=0;
const transport=async(url,opts)=>{
 calls++;
 if(opts.method==="POST"){
   assert.deepEqual(JSON.parse(opts.body),{profileId:profile,platform:"instagram",expiresInDays:1,accountId:"fixture-account"});
   return Response.json({invite:{inviteUrl:"https://zernio.com/fixture"}});
 }
 assert.equal(new URL(url).searchParams.get("profileId"),profile);
 return Response.json({accounts:[{profileId:profile,platform:"instagram",_id:"fixture-account",isActive:false},{profileId:other,platform:"tiktok",isActive:true}]});
};
async function request(method,actor,site="same-origin"){
 const res={code:200,set(){},status(code){this.code=code;return this;},json(body){this.body=body;}};
 await socialConnection({method,query:{platform:"instagram",profileId:other},get:k=>k==="Sec-Fetch-Site"?site:"connect"},res,actor,transport);
 return res;
}
const user={id:"fixture-a",active:true};
assert.deepEqual((await request("GET",user)).body.disconnected,["instagram"]);
assert.equal((await request("POST",user)).body.url,"https://zernio.com/fixture");
assert.equal((await request("POST",user,"cross-site")).code,403);
assert.equal((await request("POST",{...user,active:false})).code,403);
assert.equal((await request("POST",{...user,id:"unmapped"})).code,403);
assert.equal(calls,3);
console.log("PASS scoped social status and hosted connection with mocked provider, no outbound requests.");
for(const status of [402,429]){
 const res={set(){},status(code){this.code=code;return this;},json(body){this.body=body;}};
 await socialConnection({method:"GET"},res,user,async()=>new Response(null,{status}));
 assert.equal(res.code,status);
 assert.match(res.body.error,/shared Zernio/);
}
