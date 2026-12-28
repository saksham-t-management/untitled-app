import { neon } from "@neondatabase/serverless";
import { getDb } from "@/lib/db";
import { getConfig } from "@/server/core";
import { parseSyncSettings } from "@/lib/syncSettings";
import { parseReportSettings } from "@/lib/reportSettings";
import { parseStage4Settings } from "@/lib/stage4Settings";
import { createTaskQueue } from "@/server/reports/tasks";
export const s = neon(process.env.DATABASE_URL!);
export const p=(n:string,r:any)=>{for(const x of [r].flat())console.log(n,JSON.stringify(x))};
export async function deps(){
 const db=(await getDb()) as any; const c=getConfig();
 return {db,tasks:createTaskQueue(db),offices:c.offices.offices,sync:parseSyncSettings(process.env).settings,report:parseReportSettings(process.env).settings,s4:parseStage4Settings(process.env).settings,tz:c.report.timezone,workerId:`w-manual-${process.pid}`,log:(m:string)=>console.log(m)};
}
