-- 438_feed_slot_gefs_noon — a CHIRPS-GEFS feed falls due at 12:00 UTC, not
-- 08:45, now that CHC publishes the day's issue later in the morning
-- (infra/feeds.tf gefs_ingest, backend/src/ingest/gefs.ts).
--
-- 027 set 08:45 when CHC published at about 08:30 UTC. Since November 2026
-- its files are dated around 09:20, and the copy the feeds read gets the
-- issue from the GEFS pass's 09:38 run at the earliest, 10:38 or 11:38 on
-- other days. So an 08:45 feed found only yesterday's issue in the copy,
-- every day, and the forecast shown was always a day old. 12:00 is after
-- the 11:38 run, whose Lambda stops by 11:53. An issue copied later (the
-- 14:38, 17:38 and 20:38 runs) is read the next day, as yesterday's, if
-- that day's isn't held by then.
--
-- app_feed_next_attempt (436_feed_slot_ecmwf_afternoon.sql, its latest
-- definition) is that body with one change: the CHIRPS-GEFS slot's interval,
-- '8 hours 45 minutes' → '12 hours'. ECMWF's 15:30 and the failure backoff
-- are unchanged. app_feed_is_due calls this function and picks the change up
-- without being replaced. Same signature and STABLE as before, so CREATE OR
-- REPLACE keeps 243's grants (water_app EXECUTE, PUBLIC revoked);
-- search_path stays pinned. No table, policy, RLS or grant changes.

CREATE OR REPLACE keeps 243's grants (water_app EXECUTE, PUBLIC revoked);
-- search_path stays pinned. No table, policy, RLS or grant changes.

CREATE OR REPLACE FUNCTION app_feed_next_attempt(p_source text, p_schedule text, p_failures integer, p_last timestamptz, p_last_error text)
	RETURNS timestamptz
	LANGUAGE sql STABLE SET search_path = public
	AS $$
		SELECT CASE WHEN p_last IS NULL THEN NULL ELSE LEAST(
			CASE WHEN p_source IN ('chirps_gefs', 'ecmwf_ens') THEN (
				SELECT CASE WHEN s > p_last THEN s ELSE s + interval '1 day' END
				FROM (
					SELECT (date_trunc('day', p_last AT TIME ZONE 'UTC')
						+ CASE WHEN p_source = 'chirps_gefs' THEN interval '12 hours' ELSE interval '15 hours 30 minutes' END) AT TIME ZONE 'UTC' AS s
				) slot
			)
			ELSE p_last + interval '1 day' - interval '1 minute'
			END,
			CASE WHEN p_failures > 0 THEN (
				SELECT p_last - interval '1 minute' + LEAST(
					interval '1 day',
					GREATEST(
						make_interval(mins => CASE
							WHEN starts_with(e, 'the source refused this server’s requests') THEN 120
							WHEN throttled THEN 60
							ELSE 15 END
							* power(2, LEAST(p_failures, 10) - 1)::integer),
						-- GREATEST ignores NULL: no Retry-After, or not a throttle, leaves the backoff.
						CASE WHEN throttled THEN make_interval(secs => substring(e FROM 'Retry-After: ([0-9]{1,9}) s')::double precision) END
					)
				)
				FROM (SELECT coalesce(p_last_error, '') AS e) err,
					LATERAL (SELECT e ~ '^the source is unreachable: HTTP (429|503): the source asked us to slow down' AS throttled) t
			) END
		) END
	$$;
