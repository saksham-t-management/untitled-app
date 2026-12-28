import { deps, p, s } from "./deps";
import { independentReport, officeReport, overviewOffice } from "@/server/reports/serve";
import { practiceToday } from "@/lib/dates";
const d=await deps(); const now=new Date(); const today=practiceToday(now,d.tz); const range={from:"2026-12-01",to:today}; const req:any={kind:"custom",range};
for(const o of d.offices){ const r:any=o.slug==="life-point-dental-athens"?await officeReport(d.db,{office:o.slug,req,today,extended:true,settings:d.report,tasks:d.tasks,tz:d.tz} as any):await independentReport(d.db,{office:o.slug,range,today,settings:d.report,tz:d.tz} as any);
 const flat=JSON.stringify(r,(k,v)=>Array.isArray(v)&&v.length>2?`[${v.length}]`:v); const ov:any=await overviewOffice(d.db,o.slug,req,today,d.tasks); console.log("api",o.slug,flat.length>1100&&o.slug==="life-point-dental-athens"?JSON.stringify({meta:r.meta,ar:r.arAging?.fetchedAt,admin:{audit:r.admin?.auditEntries},comms:r.comms?.commlogs,commsMissing:r.comms?.missing}):flat.slice(0,650),"overview:",JSON.stringify({rep:ov.reporting,err:ov.error,complete:ov.complete,warn:ov.warnings?.length})); }
