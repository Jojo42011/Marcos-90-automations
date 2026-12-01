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
  try {
    if(req.method==="GET"){
      const r=await transport(base+"accounts?profileId="+profile,{headers,redirect:"error",signal:AbortSignal.timeout(10000)});
      if(!r.ok) throw Error();
      const data=await r.json() as {accounts:any[]};
      if(!Array.isArray(data.accounts)) throw Error();
      const connected=platforms.filter(platform=>data.accounts.some(a=>a.platform===platform && a.isActive===true &&
        (a.profileId?._id || a.profileId)===profile));
      res.json({available:true,connected});return;
    }
    if(req.method!=="POST"){res.sendStatus(405);return;}
    const platform=req.query.platform;
    if(!platforms.some(p=>p===platform) || req.get("Sec-Fetch-Site")!=="same-origin" || req.get("X-CRM-Action")!=="connect"){
      res.status(403).json({error:"Start this connection in Account settings."});return;
    }
    const r=await transport(base+"platform-invites",{method:"POST",headers,redirect:"error",signal:AbortSignal.timeout(10000),
      body:JSON.stringify({profileId:profile,platform,expiresInDays:1})});
    if(!r.ok) throw Error();
    const data=await r.json() as {invite:{inviteUrl:string}};
    const url=new URL(data.invite.inviteUrl);
    if(url.origin!=="https://zernio.com" || url.username || url.password)throw Error();
    res.json({url:url.href});
  }catch{res.status(503).json({error:"Zernio could not confirm this connection. Refresh status before trying again."});}
}
