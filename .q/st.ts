import { p, s } from "./deps";
p("now",await s`select now(), pg_size_pretty(pg_database_size(current_database())) size`);
p("pull",await s`select j.id,j.office,j.status,j.attempts,j.priority,j.payload,j.worker_id,j.started_at,j.lease_until>now() held,left(j.error,120) e,g.id g,(select jsonb_object_agg(k,n) from (select case when key=0 then 'steps' else step end k,count(*) n from od_progress x where x.generation_id=g.id group by 1) z) prog,(select max(fetched_at) from od_records r where r.generation_id=g.id) latest from jobs j left join lateral (select * from od_generations g where g.office=j.office and status='building' order by id desc limit 1) g on true where j.kind='pull' and (j.status in ('queued','running') or j.finished_at>now()-interval '4 hours') order by (j.status='running') desc,j.priority,j.run_after,j.id`);
p("notok",await s`select office,month,status,error,fetched_at,attempted_at from od_ledger_months where status<>'ok'`);
p("notokc",await s`select office,kind,month,status,error from od_month_cache where status<>'ok'`);
p("ar",await s`select office,patient_count,fetched_at,last_error from od_ar_aging order by 1`);
p("workers",await s`select key,value from app_settings where key like 'worker:%'`);
p("who",await s`select split_part(worker_id,'#',1) w,count(*)::int n,max(started_at) m from jobs where started_at>now()-interval '20 minutes' group by 1`);
