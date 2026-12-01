import {readFileSync,existsSync} from "node:fs";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import {DialerStore} from "../dist/src/dialer/store.js";

export function resetQueues(store, roster) {
  const targets=["Marco","Wesley"].map(name=>{
    const matches=roster.filter(u=>u.active && u.name.trim().split(/\s+/)[0].toLowerCase()===name.toLowerCase());
    if(matches.length!==1 || !matches[0].id) throw Error("Active operator identity is ambiguous or missing");
    return {name,id:matches[0].id};
  });
  return store.tx(()=>{
    const contacts=store.all("contact"),at=new Date().toISOString();
    // Retain explicit exclusions for existing records even if their creation dates are corrected later.
    const excludedIds=contacts.map(c=>c.id);
    return targets.map(({name,id})=>{
      const previous=store.get("queue-reset",id);
      if(previous && previous.operation!=="20261201")throw Error("Unexpected prior reset");
      if(!previous){
        store.put("queue-reset",{id,operation:"20261201",at,excludedIds});
        store.audit(id,"queue_reset",{operation:"20261201",excluded:excludedIds.length});
      }
      const remaining=store.queueCandidates(id).length;
      if(!previous && remaining!==0)throw Error("Queue reset verification failed");
      return {operator:name,alreadyApplied:!!previous,remaining};
    });
  });
}
if(import.meta.url===pathToFileURL(process.argv[1]).href){
  const root=process.env.TENANT_DATA_ROOT||"/data";
  const database=process.env.SHARED_DIALER_DB_PATH||join(root,"shared-dialer.db");
  if(!existsSync(database))throw Error("Expected production dialer database is missing");
  const roster=JSON.parse(readFileSync(process.env.USERS_JSON_PATH||join(root,"users.json"),"utf8"));
  const store=new DialerStore(database);
  try{console.log(JSON.stringify(resetQueues(store,roster)));}finally{store.db.close();}
}
