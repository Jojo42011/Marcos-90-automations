export const workbookReviewPage = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Brivity import review</title>
<style>:root{color-scheme:light dark;font:100%/1.5 system-ui}main{max-width:48rem;margin:3rem auto;padding:1rem}fieldset{display:grid;gap:1rem;margin:1rem 0}label,input{display:block}button{padding:.5em 1em}pre{overflow:auto}</style>
<main><h1>Brivity import review</h1><form><fieldset><legend>Marco’s verified source files</legend><label>Brivity workbook<input required type="file" accept=".xlsx" id="workbook"></label><label>Ownership export<input required type="file" accept=".csv" id="ownership"></label><button>Upload and preview</button></fieldset></form>
<button id="preview">Preview uploaded files</button> <button id="restore" disabled>Verify backup in scratch</button> <button id="apply" disabled>Apply reviewed import</button>
<pre role="status" aria-live="polite"></pre></main>
<script>
const get=id=>document.getElementById(id), output=document.querySelector('pre'); let plan,backup;
async function request(path,body,upload=false){const response=await fetch('/api/brivity/workbook/'+path,{method:'POST',headers:{'Content-Type':upload?'application/octet-stream':'application/json'},body:upload?body:JSON.stringify(body)});if(!response.ok)throw Error('Request failed ('+response.status+'). Preview again before continuing.');return response.status===204?null:response.json();}
async function preview(){plan=await request('plan',{});backup=null;output.textContent=JSON.stringify(plan,null,2);}
async function run(action){for(const el of document.querySelectorAll('button,input'))el.disabled=true;try{await action();}catch(e){output.textContent=e.message;plan=null;backup=null;}finally{for(const el of document.querySelectorAll('button,input'))el.disabled=false;get('restore').disabled=!plan;get('apply').disabled=!backup||!plan?.pending;}}
document.querySelector('form').onsubmit=e=>{e.preventDefault();run(async()=>{for(const kind of ['workbook','ownership'])await request('source/'+kind,get(kind).files[0],true);await preview();});};
get('preview').onclick=()=>run(preview);
get('restore').onclick=()=>run(async()=>{backup=await request('rehearse',{reviewId:plan.reviewId,version:plan.version});output.textContent=JSON.stringify({review:plan,backup},null,2);});
get('apply').onclick=()=>run(async()=>{const result=await request('apply',{reviewId:plan.reviewId,version:plan.version,backupFingerprint:backup.backupFingerprint});backup=null;plan=null;output.textContent=JSON.stringify(result,null,2);});
</script></html>`;

