-- 421_job_reap_expired — a job whose lease ran out with no attempts left is a
-- dead letter the worker hears about (docs/architecture.md § Background work,
-- docs/data-model.md § Jobs).
--
-- app_claim_jobs (latest: 394) kills a running job whose lease ran out when
-- it has no attempts left (failed) or someone cancelled it (cancelled), in
-- SQL, and returns only the jobs it claims. The runner never saw those
-- deaths, so the worst failures (a job that times the worker Lambda out on
-- every attempt) logged no `job_dead` line: the production alarm's metric
-- filter (infra/jobs.tf) never fired, and the owners' job_dead alert waited
-- for the next hourly check instead of being checked at once.
--
-- app_reap_expired_jobs(p_projects) does the same kill and returns what it
-- killed (id, project, kind, attempts, reason), so the runner logs each death
-- by its reason as it does for a job that died running (jobs/runner.ts
-- afterDead). The runner calls it in the same transaction as app_claim_jobs,
-- just before it: now() is the transaction's start in both, so the claim's own
-- kill finds nothing the reap didn't already return. app_claim_jobs keeps its
-- kill unchanged (expand only: a backend from before this migration still
-- relies on it).
--
-- The worker only (no signed-in user, no API key: alert_worker_context, 051),
-- like app_next_job_due (305): a session never learns another project's jobs.
-- No table, policy or grant changes on the table; no personal data.

CREATE FUNCTION app_reap_expired_jobs(p_projects uuid[] DEFAULT NULL)
	RETURNS TABLE (id uuid, project_id uuid, kind text, attempts integer, dead_reason text)
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
	AS $$
	#variable_conflict use_column
	BEGIN
		IF NOT alert_worker_context() THEN
			RAISE EXCEPTION 'only the worker reaps expired jobs' USING ERRCODE = 'insufficient_privilege';
		END IF;
		RETURN QUERY
		UPDATE job j SET status = 'dead', finished_at = now(), locked_until = NULL, lease_token = NULL,
			dead_reason = CASE WHEN j.cancel_requested_at IS NULL THEN 'failed' ELSE 'cancelled' END,
			last_error = CASE WHEN j.cancel_requested_at IS NULL
				THEN 'the worker stopped before the job finished, and it has no attempts left' ELSE 'cancelled' END
		WHERE j.status = 'running' AND j.locked_until < now() AND (j.attempts >= j.max_attempts OR j.cancel_requested_at IS NOT NULL)
		  AND (p_projects IS NULL OR j.project_id = ANY (p_projects))
		RETURNING j.id, j.project_id, j.kind, j.attempts, j.dead_reason;
	END
	$$;

COMMENT ON FUNCTION app_reap_expired_jobs(uuid[]) IS
	'Kill running jobs whose lease ran out with no attempts left (failed) or a cancel pending (cancelled), returning each, so the worker logs the death (the worker''s context only; 421_job_reap_expired).';

REVOKE ALL ON FUNCTION app_reap_expired_jobs(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_reap_expired_jobs(uuid[]) TO water_app;
