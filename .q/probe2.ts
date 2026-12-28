import { deps, p, s } from "./deps";
import { OdClient } from "@/server/od/client";
import { pacerFor } from "@/server/od/pacing";
const d=await deps();
await Promise.all(d.offices.map(async o=>{const c=new OdClient({office:o.slug,...o.credentials!,baseUrl:d.sync.baseUrl,retries:0,timeoutMs:240000,lane:1,pacer:pacerFor(d.db,1)}); const out:any={};
 const t=async(k:string,f:()=>Promise<any[]>)=>{const a=Date.now();try{const r=await f();out[k]=`${r.length} in ${((Date.now()-a)/1000).toFixed(1)}s`;return r}catch(e:any){out[k]=`${e.kind} ${e.status??""} ${e.detail||e.message}`.slice(0,120);return []}};
 let big=0; try{big=Number(((await c.shortQuery("SELECT PatNum AS n FROM procedurelog GROUP BY PatNum HAVING COUNT(*) BETWEEN 300 AND 900 ORDER BY PatNum DESC LIMIT 1"))[0] as any)?.n??0); if(big) out.trueProcs=Number(((await c.shortQuery(`SELECT COUNT(*) AS n FROM procedurelog WHERE PatNum = ${big}`))[0] as any).n)}catch(e:any){out.q=e.detail||e.message}
 await t("patients",()=>c.list("/patients",{Limit:1000,Offset:0}));
 if(big) await t("procs",()=>c.list("/procedurelogs",{PatNum:big,Limit:1000,Offset:0}));
 if(big) await t("claimprocs",()=>c.list("/claimprocs",{PatNum:big,Limit:1000,Offset:0}));
 await t("recalls",()=>c.list("/recalls",{Limit:1000,Offset:0}));
 await t("securitylogs",()=>c.list("/securitylogs",{Limit:1000,Offset:0}));
 if(/compre|buck|douglas/.test(o.slug)) { await t("aging0",()=>c.list("/reports/Aging",{DateAsOf:"2026-12-28",Limit:1000,Offset:0})); await t("aging1",()=>c.list("/reports/Aging",{DateAsOf:"2026-12-28",Limit:1000,Offset:1000})); }
 p(o.slug,out);}));
