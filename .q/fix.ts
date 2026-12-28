import { deps, p, s } from "./deps";
import { drainTasks } from "@/server/reports/worker";
const d=await deps(); const one={...d,sync:{...d.sync,officeConcurrency:1}} as any;
const run=async(k:any,o:string)=>{const j=await d.tasks.enqueue(k,o,{force:true,months:["2026-12"],reason:"manual"},0); await drainTasks(one,1); for(;;){const [r]=await s`select id,status,worker_id,result,started_at,finished_at from jobs where id=${j.id}`; if(r.status==="done"||r.status==="failed"){p(k+" "+o,{id:r.id,w:r.worker_id,s:r.started_at,f:r.finished_at,ok:r.result?.refreshed?.length??r.result?.ok,fail:r.result?.failed?.length??r.result?.error});return;} await new Promise(x=>setTimeout(x,4000)); if(r.status==="queued")await drainTasks(one,1);}};
for(let i=0;i<3;i++){for(const b of await s`select distinct office from od_ledger_months where status<>'ok'`) await run("ledger",b.office); for(const b of await s`select distinct office,kind from od_month_cache where status<>'ok'`) await run(b.kind,b.office);}
