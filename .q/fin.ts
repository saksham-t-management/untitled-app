import { deps, p, s } from "./deps";
import { drainTasks } from "@/server/reports/worker";
import { priorMonthsNeeded } from "@/server/stage4/caches";
import { practiceToday } from "@/lib/dates";
import { addMonths } from "@/lib/stage4/time";
const d=await deps(); const today=practiceToday(new Date(),d.tz); const cur=today.slice(0,7);
p("cfg",{today,tz:d.tz,offices:d.offices.map(o=>o.slug+":"+o.status),retain:d.report.ledgerRetainYears,ledger:d.report.ledgerEnabled,lanes:d.sync.officeConcurrency,int:d.sync.odIntervalSec,resourceCap:d.sync.resourceCap});
const np=Array.from({length:12},(_,i)=>addMonths(cur,-i));
const ids:any[]=[];
for(const o of d.offices.filter(o=>o.status==="configured")) for(const [k,pay] of [["ledger",{force:true}],["np",{force:true,months:np}],["sched",{force:true}],["prior",{force:true,months:priorMonthsNeeded(today)}],["ar",{force:true}]] as const)
  ids.push({kind:k,office:o.slug,...(await d.tasks.enqueue(k as any,o.slug,{...pay,reason:"manual"} as any,5))});
await Bun.write(".q/ids.json",JSON.stringify(ids)); p("queued",{n:ids.length,reused:ids.filter(i=>!i.inserted).length});
for(;;){ const r=await drainTasks(d as any,200); console.log(new Date().toISOString(),"drained",r.length,"notok",JSON.stringify(r.filter(x=>!x.ok)));
 const [{n}]=await s`select count(*)::int n from jobs where id=any(${ids.map(i=>i.id)}) and status in ('queued','running')`; if(!n)break; await new Promise(r=>setTimeout(r,20000)); }
console.log("ALL TERMINAL",new Date().toISOString());
