import { deps, p, s } from "./deps";
import { drainTasks } from "@/server/reports/worker";
const d=await deps(); const ids:any[]=[];
for(const o of d.offices){ ids.push({kind:"ledger",office:o.slug,...(await d.tasks.enqueue("ledger",o.slug,{force:true,reason:"manual"},0))});
 if(/morrow|compreh/.test(o.slug)) ids.push({kind:"ar",office:o.slug,...(await d.tasks.enqueue("ar",o.slug,{force:true,reason:"manual"},0))}); }
await Bun.write(".q/ids2.json",JSON.stringify(ids));
for(;;){ await drainTasks(d as any,200); const [{n}]=await s`select count(*)::int n from jobs where id=any(${ids.map(i=>i.id)}) and status in ('queued','running')`; if(!n)break; await new Promise(r=>setTimeout(r,15000)); }
for(const r of await s`select id,office,kind,status,worker_id,started_at,finished_at,result,error from jobs where id=any(${ids.map(i=>i.id)}) order by kind,office`){const x=r.result??{};const g:any={};for(const f of x.failed??[])g[f.error]=(g[f.error]??0)+1;
 console.log([r.kind,r.office,r.id,r.status,r.worker_id,new Date(r.started_at).toISOString().slice(11,19),new Date(r.finished_at).toISOString().slice(11,19),"ok="+(x.refreshed?.length??x.status),JSON.stringify(g),x.error??""].join(" | "))}
