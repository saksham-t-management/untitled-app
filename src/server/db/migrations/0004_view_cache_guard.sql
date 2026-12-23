-- Views may be touched (last use, error state) after their generation is
-- superseded; a view may only be (re)bound to a published generation, and
-- never moved back to an older generation.
CREATE OR REPLACE FUNCTION od_view_cache_guard() RETURNS trigger AS $$
DECLARE st text;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.generation_id = OLD.generation_id THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.generation_id < OLD.generation_id THEN
    RAISE EXCEPTION 'view cache cannot move to an older generation' USING ERRCODE = 'P0001';
  END IF;
  SELECT status INTO st FROM od_generations WHERE id = NEW.generation_id;
  IF st IS DISTINCT FROM 'published' THEN
    RAISE EXCEPTION 'view cache must reference a published generation' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
