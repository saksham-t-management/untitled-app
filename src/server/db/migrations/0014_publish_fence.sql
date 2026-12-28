-- Publish only while the calling worker still holds the job's live lease. The
-- row lock keeps the job from being reclaimed until this transaction ends.
CREATE OR REPLACE FUNCTION od_publish_fenced(
  p_job integer, p_worker text, p_gen integer, p_complete boolean, p_counts jsonb,
  p_coverage jsonb, p_failures jsonb, p_findings jsonb
) RETURNS text AS $$
BEGIN
  PERFORM 1 FROM jobs WHERE id = p_job AND worker_id = p_worker AND status = 'running'
    AND lease_until > clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'sync lease lost; generation % was not published', p_gen USING ERRCODE = 'P0001';
  END IF;
  RETURN od_publish(p_gen, p_complete, p_counts, p_coverage, p_failures, p_findings);
END $$ LANGUAGE plpgsql;
