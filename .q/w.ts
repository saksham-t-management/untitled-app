import { p, s } from "./deps";
p("workers",await s`select key,value,updated_at from app_settings where key like 'worker:%'`);
p("who",await s`select split_part(worker_id,'#',1) w,count(*)::int n,max(started_at) m from jobs where started_at>now()-interval '4 minutes' group by 1`);
