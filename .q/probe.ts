import { deps, p } from "./deps";
import { clientFor } from "@/server/reports/worker";
const d=await deps();
await Promise.all(d.offices.map(async o=>{const c=clientFor(d as any,o);
 const q="SELECT PatNum AS n FROM patient ORDER BY PatNum"; const out:any={};
 try{ const a=await c.shortQuery(q,0); out.page0=a.length; const b=await c.shortQuery(q,a.length); out.page1=b.length; out.contiguous=Number((b[0] as any).n)>Number((a.at(-1) as any).n);
  const cnt=(await c.shortQuery(`SELECT COUNT(*) AS n FROM patient WHERE PatNum > ${Number((a.at(-1) as any).n)} AND PatNum < ${Number((b[0] as any).n)}`))[0] as any; out.gap=cnt.n; }catch(e:any){out.sqErr=[e.kind,e.status,e.detail||e.message]}
 try{ const a=await c.list("/reports/Aging",{DateAsOf:"2026-12-28",Limit:1000,Offset:0}); out.ar0=a.length; const b=await c.list("/reports/Aging",{DateAsOf:"2026-12-28",Limit:1000,Offset:a.length}); out.ar1=b.length; out.arOverlap=b.filter(x=>a.some(y=>y.PatNum===x.PatNum)).length;}catch(e:any){out.arErr=[e.kind,e.status,e.detail||e.message]}
 p(o.slug,out);}));
