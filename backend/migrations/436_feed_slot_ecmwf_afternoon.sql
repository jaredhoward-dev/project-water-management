-- 436_feed_slot_ecmwf_afternoon — an ECMWF ENS feed falls due at 15:30 UTC,
-- not 14:00, now that the copy's ECMWF job runs in the afternoon (issue
-- #984; infra/ecmwf.tf, ingest/ecmwf_forecast.py § Which copy).
--
-- The job read ECMWF's AWS bucket from 10:00 to 13:40 UTC and never
-- finished an issue there (503 SlowDown all morning). It now reads Google
-- Cloud's copy first, which holds the 00 UTC run's last 0.1° step only from
-- about 13:42 UTC, so it runs every 20 minutes from 14:10 to 17:50 UTC and
-- holds today's issue by about 14:40 on a normal day (~13 minutes of
-- requests, over two runs). A 14:00 slot would land before it and read
-- yesterday's issue every day; 15:30 leaves the normal day's runs and one
-- more behind them. On a later day the feed reads yesterday's issue, as
-- before.
--
-- app_feed_next_attempt (377_feed_throttle_backoff.sql, its latest
-- definition) is that body with one change: the ECMWF slot's interval,
-- '14 hours' → '15 hours 30 minutes'. CHIRPS-GEFS's 08:45 and the failure
-- backoff are unchanged. app_feed_is_due calls this function and picks the
-- change up without being replaced. Same signature and STABLE as before, so
-- CREATE OR REPLACE keeps 243's grants (water_app EXECUTE, PUBLIC revoked);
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
						+ CASE WHEN p_source = 'chirps_gefs' THEN interval '8 hours 45 minutes' ELSE interval '15 hours 30 minutes' END) AT TIME ZONE 'UTC' AS s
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
