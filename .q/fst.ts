import { p, s } from "./deps";
const ids=(await Bun.file(".q/ids.json").json()).map((x:any)=>x.id);
p("fin",await s`select kind,status,count(*)::int n from jobs where id=any(${ids}) group by 1,2 order by 1,2`);
