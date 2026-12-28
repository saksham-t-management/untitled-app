import { p, s } from "./deps"; import { hostname } from "node:os";
const r=await import("@/server/sync/runtime"); const key=`worker:${hostname()}:${process.pid}`;
p("first",Object.keys(await (r as any).reportTick("manual")??{})); p("reg",await s`select value from app_settings where key=${key}`);
await s`update app_settings set value=jsonb_set(value,'{bornAt}',to_jsonb((value->>'bornAt')::bigint+1000)) where key=${key}`;
p("second",await (r as any).reportTick("manual")); await s`delete from app_settings where key=${key}`; process.exit(0);
