import { deps, p, s } from "./deps";
import { drainTasks } from "@/server/reports/worker";
import { getSheet } from "@/server/stage4/snapshot";
import { independentReport, officeReport, overviewOffice } from "@/server/reports/serve";
import { practiceToday } from "@/lib/dates";
import { parseRangeRequest } from "@/lib/reports/ranges";
const d=await deps(); const now=new Date(); const today=practiceToday(now,d.tz);
const before=await s`select count(*)::int n, md5(string_agg(t::text,'' order by t::text)) h from report_artifacts t`; 
const v=await d.tasks.enqueue("views","life-point-dental-athens",{reason:"manual"},0); await drainTasks({...d,sync:{...d.sync,officeConcurrency:1}} as any,1);
await new Promise(r=>setTimeout(r,20000)); p("views",await s`select id,status,result,error,finished_at from jobs where id=${v.id}`);
p("viewrows",await s`select view,generation_id,practice_day,built_at,error from od_view_cache where office='life-point-dental-athens'`);
const sh:any=await getSheet({db:d.db,date:today,today,tz:d.tz,offices:d.offices,rs:d.report,live:false,now} as any);
console.log("sheet",JSON.stringify(Object.fromEntries(Object.entries(sh).filter(([k])=>!["offices","rows"].includes(k)))).slice(0,2500));
for(const r of sh.offices??sh.rows??[]) console.log("row",JSON.stringify(r).slice(0,900));
const req:any=parseRangeRequest({preset:"this_month",from:null,to:null} as any,now,d.tz); p("req",req);
for(const o of d.offices){ if("error" in req)break; const r:any=o.slug==="life-point-dental-athens"?await officeReport(d.db,{office:o.slug,req,today,extended:true,settings:d.report,tasks:d.tasks,tz:d.tz} as any):await independentReport(d.db,{office:o.slug,range:req.range,today,settings:d.report,tz:d.tz} as any);
 const pr=r.provider??r.providerReport; console.log("api",o.slug,Object.keys(r).join(","),JSON.stringify(pr?{...pr,rows:undefined,providers:undefined,byProvider:undefined}:null).slice(0,700)); }
p("frozen unchanged",{before,after:await s`select count(*)::int n, md5(string_agg(t::text,'' order by t::text)) h from report_artifacts t`});
