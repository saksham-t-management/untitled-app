-- Raw records / pulls may only be written to a generation that is still building.
CREATE OR REPLACE FUNCTION od_building_guard() RETURNS trigger AS $$
DECLARE
  st text;
  gid integer;
BEGIN
  IF TG_OP = 'DELETE' THEN gid := OLD.generation_id; ELSE gid := NEW.generation_id; END IF;
  SELECT status INTO st FROM od_generations WHERE id = gid;
  IF TG_OP = 'DELETE' AND st IS NULL THEN
    RETURN OLD; -- cascade from generation retention
  END IF;
  IF st IS DISTINCT FROM 'building' THEN
    RAISE EXCEPTION 'generation % is not building (status %)', gid, coalesce(st, 'missing')
      USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.generation_id <> NEW.generation_id THEN
    RAISE EXCEPTION 'records cannot move between generations' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER od_records_building_guard BEFORE INSERT OR UPDATE OR DELETE ON od_records
  FOR EACH ROW EXECUTE FUNCTION od_building_guard();
--> statement-breakpoint
CREATE TRIGGER od_pulls_building_guard BEFORE INSERT ON od_pulls
  FOR EACH ROW EXECUTE FUNCTION od_building_guard();
--> statement-breakpoint
-- Cached views may only reference a published generation.
CREATE OR REPLACE FUNCTION od_view_cache_guard() RETURNS trigger AS $$
DECLARE st text;
BEGIN
  SELECT status INTO st FROM od_generations WHERE id = NEW.generation_id;
  IF st IS DISTINCT FROM 'published' THEN
    RAISE EXCEPTION 'view cache must reference a published generation' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER od_view_cache_published_guard BEFORE INSERT OR UPDATE ON od_view_cache
  FOR EACH ROW EXECUTE FUNCTION od_view_cache_guard();
--> statement-breakpoint
-- Atomic, conditional publication. Returns 'published' or 'stale'.
CREATE OR REPLACE FUNCTION od_publish(
  p_gen integer, p_complete boolean, p_counts jsonb, p_coverage jsonb,
  p_failures jsonb, p_findings jsonb
) RETURNS text AS $$
DECLARE
  g od_generations%ROWTYPE;
  cur integer;
BEGIN
  SELECT * INTO g FROM od_generations WHERE id = p_gen FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'generation % not found', p_gen USING ERRCODE = 'P0002'; END IF;
  IF g.status <> 'building' THEN
    RAISE EXCEPTION 'generation % is %, not building', p_gen, g.status USING ERRCODE = 'P0001';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('od_live:' || g.office));
  SELECT generation_id INTO cur FROM od_live WHERE office = g.office FOR UPDATE;
  IF (cur IS NOT NULL AND cur > p_gen)
     OR (g.parent_generation_id IS NOT NULL AND cur IS DISTINCT FROM g.parent_generation_id) THEN
    UPDATE od_generations
       SET status = 'superseded', finished_at = now(), findings = p_findings,
           error = 'stale: a newer snapshot is already live'
     WHERE id = p_gen;
    RETURN 'stale';
  END IF;
  UPDATE od_generations SET status = 'superseded'
   WHERE office = g.office AND status = 'published' AND id <> p_gen;
  UPDATE od_generations
     SET status = 'published', complete = p_complete, counts = p_counts, coverage = p_coverage,
         failures = p_failures, findings = p_findings, finished_at = now(), published_at = now()
   WHERE id = p_gen;
  INSERT INTO od_live (office, generation_id, published_at) VALUES (g.office, p_gen, now())
  ON CONFLICT (office) DO UPDATE SET generation_id = EXCLUDED.generation_id, published_at = EXCLUDED.published_at;
  RETURN 'published';
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
-- Conditional failure: only a building generation can fail; live pointer untouched.
CREATE OR REPLACE FUNCTION od_fail(p_gen integer, p_error text, p_findings jsonb) RETURNS boolean AS $$
DECLARE n integer;
BEGIN
  UPDATE od_generations
     SET status = 'failed', error = left(p_error, 2000), findings = p_findings, finished_at = now()
   WHERE id = p_gen AND status = 'building';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n > 0;
END $$ LANGUAGE plpgsql;
