import { deps, p, s } from "./deps";
import { clientFor } from "@/server/reports/worker";
const d=await deps();
await Promise.all(d.offices.map(async o=>{ const c=clientFor(d as any,o);
 try{ p(o.slug,(await c.shortQuery("SELECT (SELECT COUNT(*) FROM commlog WHERE DateTStamp >= '2026-10-29') AS comm60, (SELECT COUNT(*) FROM commlog WHERE DateTStamp >= '2026-07-01') AS comm180, (SELECT COUNT(*) FROM securitylog WHERE LogDateTime >= '2026-12-21') AS sec7, (SELECT COUNT(*) FROM securitylog WHERE LogDateTime >= '2026-10-29') AS sec60"))[0]);}catch(e:any){p(o.slug,{k:e.kind,st:e.status,d:e.detail||e.message})}
 if(o.slug==="life-point-dental-athens"||o.slug==="alpharetta"){
  try{const r=await c.list("/securitylogs",{Limit:2,Offset:0});p("sec first",{o:o.slug,dates:r.map(x=>x.LogDateTime),keys:Object.keys(r[0])})}catch(e:any){p("sec",{d:e.detail})}
  for(const q of [{DateTStamp:"2026-12-27 00:00:00"},{LogDateTime:"2026-12-27 00:00:00"},{DateStart:"2026-12-27"},{dateStart:"2026-12-27"}]) try{const r=await c.list("/securitylogs",{...q,Limit:2,Offset:0} as any);p("sec "+Object.keys(q)[0],{o:o.slug,dates:r.map(x=>x.LogDateTime)})}catch(e:any){p("sec "+Object.keys(q)[0],{o:o.slug,st:e.status,d:e.detail})}
 }}));
p("bytes",await s`select resource,count(*)::int n,round(avg(pg_column_size(data)))::int b from od_records where generation_id=12 group by 1 order by 2 desc`);
p("total",await s`select pg_size_pretty(pg_total_relation_size('od_records')) t, (select count(*) from od_records)::int n`);
