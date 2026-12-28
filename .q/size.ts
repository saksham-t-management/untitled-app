import { deps, p, s } from "./deps";
import { clientFor } from "@/server/reports/worker";
const d=await deps();
const T=["inssub","benefit","fee","recall","treatplan","statement","securitylog","commlog","insplan","carrier","labcase","procedurecode","operatory","medication","adjustment"];
const g=(await s`select f->'targets' t from od_generations, jsonb_array_elements(findings) f where id=12 and f->>'code'='patient_lookup_failed'`)[0].t as number[];
await Promise.all(d.offices.map(async o=>{ const c=clientFor(d as any,o);
 try{ const r=(await c.shortQuery("SELECT "+T.map(t=>`(SELECT COUNT(*) FROM ${t}) AS ${t}`).join(", ")+", (SELECT ValueString FROM preference WHERE PrefName = 'ProgramVersion') AS ver, (SELECT COUNT(DISTINCT PatNum) FROM adjustment) AS adjpats"))[0]; p(o.slug,r);}catch(e:any){p(o.slug,{kind:e.kind,status:e.status,detail:e.detail||e.message})}
 for(const q of [{Limit:1,Offset:0},{DateTStamp:"2026-12-20 00:00:00",Limit:1,Offset:0}]) try{const r=await c.list("/commlogs",q as any);p("commlogs "+o.slug,{q:Object.keys(q)[0],rows:r.length})}catch(e:any){p("commlogs "+o.slug,{q:Object.keys(q)[0],status:e.status,detail:e.detail})}
 if(o.slug==="life-point-dental-athens"){
  p("ath-pat",await c.shortQuery(`SELECT PatStatus AS st, COUNT(*) AS n FROM patient WHERE PatNum IN (${g.join(",")}) GROUP BY PatStatus`));
  const tally:any={}; for(const n of g){try{await c.list(`/patients/${n}`);tally.found=(tally.found??0)+1}catch(e:any){const k=`${e.status} ${e.detail}`;tally[k]=(tally[k]??0)+1}} p("ath-lookups",tally);
 }}));
p("refs",await s`select resource,count(*)::int n,count(distinct pat_num)::int pats from od_records where generation_id=12 and pat_num=any(${g}) group by 1`);
