import type {Request,Response} from "express";
import type {CRMUser} from "./types.js";

const platforms = ["instagram","tiktok"] as const;
export function socialProfile(owner: string, configuration = process.env.SOCIAL_PROFILE_GRANTS) {
  try {
    const grants: unknown = JSON.parse(configuration || "[]");
    if (!Array.isArray(grants)) return;
    const owned = grants.filter(g => g?.ownerId === owner);
    if (owned.length !== 1) return;
    const profile = owned[0].profileId;
    if (typeof profile === "string" && /^[a-f0-9]{24}$/.test(profile) &&
        grants.filter(g => g?.profileId === profile).length === 1) return profile;
  } catch { /* Invalid configuration disables connection. */ }
}
export async function socialConnection(req:Request,res:Response,user:CRMUser|null,transport=fetch) {
  res.set("Cache-Control","no-store");
  if (!user?.active || user.mustChangePassword) {res.status(403).json({error:"Sign in to connect a social account."});return;}
  const profile=socialProfile(user.id), key=process.env.SOCIAL_CONNECT_API_KEY;
  if (!profile || !key) {res.status(req.method==="GET"?200:403).json({available:false});return;}
  const headers={Authorization:"Bearer "+key,"Content-Type":"application/json"};
  const base="https://zernio.com/api/v1/";
  function providerFailure(response: globalThis.Response) {
    if(response.ok) return false;
    if(response.status===429) res.status(429).json({error:"The shared Zernio request limit was reached. Try again later."});
    else if(response.status===402) res.status(402).json({error:"The shared Zernio plan requires billing review by an administrator."});
    else res.status(503).json({error:"Zernio is unavailable. Refresh status before trying again."});
    return true;
  }
  async function accounts(){
    const response=await transport(base+"accounts?profileId="+profile,{headers,redirect:"error",signal:AbortSignal.timeout(10000)});
    if(providerFailure(response)) return;
    const data=await response.json() as {accounts:any[],pagination?:{nextCursor?:string}};
    if(!Array.isArray(data.accounts) || data.pagination?.nextCursor) throw Error();
    return data.accounts.filter(a=>(a.profileId?._id || a.profileId)===profile);
  }
  try {
    if(req.method==="GET"){
      const rows=await accounts();if(!rows)return;
      const connected=platforms.filter(platform=>rows.some(a=>a.platform===platform && a.isActive===true));
      const disconnected=platforms.filter(platform=>!connected.includes(platform) && rows.some(a=>a.platform===platform && a.isActive===false));
      res.json({available:true,connected,disconnected});return;
    }
    if(req.method!=="POST"){res.sendStatus(405);return;}
    const platform=req.query.platform;
    if(!platforms.some(p=>p===platform) || req.get("Sec-Fetch-Site")!=="same-origin" || req.get("X-CRM-Action")!=="connect"){
      res.status(403).json({error:"Start this connection in Account settings."});return;
    }
    const rows=await accounts();if(!rows)return;
    const matches=rows.filter(a=>a.platform===platform);
    if(matches.length>1 || matches.some(a=>a.isActive!==false || !a._id)){
      res.status(409).json({error:"Refresh connection status. An existing account needs review."});return;
    }
    const r=await transport(base+"platform-invites",{method:"POST",headers,redirect:"error",signal:AbortSignal.timeout(10000),
      body:JSON.stringify({profileId:profile,platform,expiresInDays:1,...(matches.length?{accountId:matches[0]._id}:{})})});
    if(providerFailure(r)) return;
    const data=await r.json() as {invite:{inviteUrl:string}};
    const url=new URL(data.invite.inviteUrl);
    if(url.origin!=="https://zernio.com" || url.username || url.password)throw Error();
    res.json({url:url.href});
  }catch{res.status(503).json({error:"Zernio could not confirm this connection. Refresh status before trying again."});}
}
