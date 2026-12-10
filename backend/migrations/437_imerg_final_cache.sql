-- 437_imerg_final_cache — the cell cache takes IMERG Final (`imerg_final`)
-- beside IMERG Late, so a land unit's IMERG can be read into a run as its
-- CHIRPS is (issue #1007; docs/data-model.md § The cell cache's products
-- and grids, docs/architecture.md § Our copy of the rain data, docs/model.md
-- §2.4h *A unit's satellite rain*).
--
-- PR #1009 put IMERG Final in our copy: `imerg_final`, the finals layout on
-- the same 0.1° grid as `imerg_late`, from 1998-01-01, each day's version in
-- its manifest. A land unit that chooses IMERG as its satellite rain
-- (settings.unitRain.satelliteUnits, engine ≥ 1.126.0) reads it over the
-- cells of its CHIRPS feed, so the fetch of that feed fills the cache with it
-- (feeds/gapRainFill.ts fillUnitImerg) as it fills ERA5-Land and IMERG Late
-- for settings.gapRain, through the same tables and functions (252). A run
-- takes Final for a day the cache holds it, else Late (runs/unitImergInput.ts).
-- What changes, each as 252 did it for era5l and imerg_late:
--
-- 1. The products. Every CHECK on `product` takes `imerg_final`:
--    chirps_cell_year, chirps_cell_stale, chirps_file, chirps_revision,
--    mirror_manifest, mirror_change and mirror_copy. Its days are final
--    (finalThrough), never preliminary: mirror_copy_no_prelim holds it, and
--    the merge's existing "only sat has preliminary values" refuses a 'p' day.
-- 2. The grid. 0.1°, as imerg_late: the existing *_grid CHECKs hold any
--    product but sat and rnl inside the 0.1° grid, so they cover it as they
--    stand; mirror_product_step answers 0.1 for it.
-- 3. The first day. 1998-01-01 (IMERG Final's record; mirror_product_first_day,
--    and backend/src/mirror/grid.ts PRODUCT_GRIDS): the year CHECK on
--    chirps_cell_year and the day CHECK on chirps_file.
-- 4. Who writes. A running job of any CHIRPS feed, as for era5l and
--    imerg_late (chirps_feed_job): the cells are the feed's own.
-- 5. The fill's outcome. app_record_gap_fill (254) records `imerg_final`'s
--    under last_meta.gapImergFinal; the other two keys as before.
--
-- Functions replaced from their latest definitions with only those changes,
-- each its signature, volatility and search_path as before, so CREATE OR
-- REPLACE keeps their grants: mirror_cache_product, mirror_product_first_day,
-- mirror_product_step (252, internal, PUBLIC revoked), chirps_feed_job (252),
-- app_mirror_record_copy (252) and app_record_gap_fill (254, water_app
-- EXECUTE). The others read the product through these helpers and take it
-- unchanged. No table is added; no policy, RLS or grant changes.

CREATE OR REPLACE FUNCTION mirror_cache_product(p text) RETURNS boolean
	LANGUAGE sql IMMUTABLE SET search_path = public
	AS $$ SELECT coalesce(p IN ('sat', 'rnl', 'era5l', 'imerg_late', 'imerg_final'), false) $$;

CREATE OR REPLACE FUNCTION mirror_product_first_day(p text) RETURNS date
	LANGUAGE sql IMMUTABLE SET search_path = public
	AS $$ SELECT CASE p WHEN 'sat' THEN date '1998-01-01' WHEN 'rnl' THEN date '1981-01-01' WHEN 'era5l' THEN date '1950-01-01' WHEN 'imerg_late' THEN date '2000-06-01' WHEN 'imerg_final' THEN date '1998-01-01' END $$;

CREATE OR REPLACE FUNCTION mirror_product_step(p text) RETURNS numeric
	LANGUAGE sql IMMUTABLE SET search_path = public
	AS $$ SELECT CASE WHEN p IN ('sat', 'rnl', 'prelim') THEN 0.05 WHEN p IN ('era5l', 'imerg_late', 'imerg_final') THEN 0.1 END $$;

-- 1–3: the tables' CHECKs, written out as 252's are.
ALTER TABLE chirps_cell_year
	DROP CONSTRAINT chirps_cell_year_product_check,
	DROP CONSTRAINT chirps_cell_year_year,
	ADD CONSTRAINT chirps_cell_year_product_check CHECK (product IN ('sat', 'rnl', 'era5l', 'imerg_late', 'imerg_final')),
	ADD CONSTRAINT chirps_cell_year_year CHECK (year BETWEEN (CASE product WHEN 'sat' THEN 1998 WHEN 'era5l' THEN 1950 WHEN 'imerg_late' THEN 2000 WHEN 'imerg_final' THEN 1998 ELSE 1981 END) AND 2200);

ALTER TABLE chirps_cell_stale
	DROP CONSTRAINT chirps_cell_stale_product_check,
	ADD CONSTRAINT chirps_cell_stale_product_check CHECK (product IN ('sat', 'rnl', 'era5l', 'imerg_late', 'imerg_final'));

ALTER TABLE chirps_file
	DROP CONSTRAINT chirps_file_product_check,
	DROP CONSTRAINT chirps_file_day,
	ADD CONSTRAINT chirps_file_product_check CHECK (product IN ('sat', 'rnl', 'era5l', 'imerg_late', 'imerg_final')),
	ADD CONSTRAINT chirps_file_day CHECK (day >= CASE product WHEN 'sat' THEN date '1998-01-01' WHEN 'era5l' THEN date '1950-01-01' WHEN 'imerg_late' THEN date '2000-06-01' WHEN 'imerg_final' THEN date '1998-01-01' ELSE date '1981-01-01' END);

ALTER TABLE chirps_revision
	DROP CONSTRAINT chirps_revision_product_check,
	ADD CONSTRAINT chirps_revision_product_check CHECK (product IN ('sat', 'rnl', 'era5l', 'imerg_late', 'imerg_final'));

ALTER TABLE mirror_manifest
	DROP CONSTRAINT mirror_manifest_product_check,
	ADD CONSTRAINT mirror_manifest_product_check CHECK (product IN ('sat', 'rnl', 'era5l', 'imerg_late', 'imerg_final'));

ALTER TABLE mirror_change
	DROP CONSTRAINT mirror_change_product_check,
	ADD CONSTRAINT mirror_change_product_check CHECK (product IN ('sat', 'rnl', 'era5l', 'imerg_late', 'imerg_final'));

ALTER TABLE mirror_copy
	DROP CONSTRAINT mirror_copy_product_check,
	DROP CONSTRAINT mirror_copy_no_prelim,
	ADD CONSTRAINT mirror_copy_product_check CHECK (product IN ('sat', 'rnl', 'prelim', 'era5l', 'imerg_late', 'imerg_final')),
	ADD CONSTRAINT mirror_copy_no_prelim CHECK (product NOT IN ('rnl', 'era5l', 'imerg_final') OR prelim_through IS NULL);

COMMENT ON TABLE chirps_cell_year IS
	'Shared daily rain values per grid cell and year (208; other products since 252, imerg_final since 437): CHIRPS v3 sat and rnl on CHC''s 0.05° grid, ERA5-Land (era5l), IMERG Late (imerg_late) and IMERG Final (imerg_final) on a 0.1° grid. Reference data for every project. Read by any signed-in session; written only through chirps_cache_merge and chirps_recheck_apply.';

-- 4: chirps_feed_job, from 252's definition (its latest): imerg_final too.
CREATE OR REPLACE FUNCTION chirps_feed_job(p_feed uuid, p_product text, p_kinds text[])
	RETURNS uuid
	LANGUAGE sql STABLE SET search_path = public
	AS $$
		SELECT j.id FROM job j JOIN data_feed f ON f.id = p_feed AND f.project_id = j.project_id
		WHERE app_current_user_id() IS NOT NULL AND j.acting_user_id = app_current_user_id()
			AND j.status = 'running' AND j.locked_until > now()
			AND j.kind = ANY (p_kinds) AND j.payload ->> 'feedId' = p_feed::text
			AND f.source = 'chirps'
			AND (coalesce(f.config ->> 'product', 'sat') = p_product OR p_product IN ('era5l', 'imerg_late', 'imerg_final'))
			AND app_has_role(j.project_id, 'editor')
		ORDER BY j.id LIMIT 1
	$$;

-- app_mirror_record_copy, from 252's definition (its latest): imerg_final's
-- manifest has no prelimThrough, as rnl's and era5l's.
CREATE OR REPLACE FUNCTION app_mirror_record_copy(p_origin text, p_product text, p_manifest jsonb) RETURNS void
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
	AS $$
	DECLARE
		f date;
		p date;
		k text;
		v jsonb;
	BEGIN
		IF NOT mirror_worker_context() THEN
			RAISE EXCEPTION 'the copy''s manifests are recorded only by the worker' USING ERRCODE = 'insufficient_privilege';
		END IF;
		IF p_origin IS NULL OR p_origin NOT IN ('chc', 'fixtures') OR p_product IS NULL OR (p_product <> 'prelim' AND NOT mirror_cache_product(p_product))
			OR jsonb_typeof(p_manifest) IS DISTINCT FROM 'object' OR octet_length(p_manifest::text) > 4194304
			OR p_manifest ->> 'product' IS DISTINCT FROM p_product
			OR jsonb_typeof(p_manifest -> 'revision') IS DISTINCT FROM 'number' OR (p_manifest ->> 'revision') !~ '^[1-9][0-9]{0,8}$' THEN
			RAISE EXCEPTION 'not a manifest of CHIRPS %', p_product USING ERRCODE = 'check_violation';
		END IF;
		FOREACH k IN ARRAY ARRAY['finalThrough', 'prelimThrough'] LOOP
			v := p_manifest -> k;
			CONTINUE WHEN v IS NULL OR jsonb_typeof(v) = 'null';
			IF jsonb_typeof(v) <> 'string' OR v #>> '{}' !~ '^\d{4}-\d{2}-\d{2}$' THEN
				RAISE EXCEPTION 'the manifest''s % is not a date', k USING ERRCODE = 'check_violation';
			END IF;
			BEGIN
				IF k = 'finalThrough' THEN f := (v #>> '{}')::date; ELSE p := (v #>> '{}')::date; END IF;
			EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN
				RAISE EXCEPTION 'the manifest''s % is not a date', k USING ERRCODE = 'check_violation';
			END;
		END LOOP;
		IF (f IS NOT NULL AND (to_char(f, 'YYYY-MM-DD') <> p_manifest ->> 'finalThrough' OR f < coalesce(mirror_product_first_day(p_product), date '1981-01-01') OR f > (now() AT TIME ZONE 'UTC')::date))
			OR (p IS NOT NULL AND (to_char(p, 'YYYY-MM-DD') <> p_manifest ->> 'prelimThrough' OR p < coalesce(mirror_product_first_day(p_product), date '1981-01-01') OR p > (now() AT TIME ZONE 'UTC')::date))
			OR (p_product IN ('prelim', 'imerg_late') AND f IS NOT NULL) OR (p_product IN ('rnl', 'era5l', 'imerg_final') AND p IS NOT NULL) THEN
			RAISE EXCEPTION 'the manifest''s days are not CHIRPS %''s', p_product USING ERRCODE = 'check_violation';
		END IF;
		INSERT INTO mirror_copy AS c (origin, product, revision, final_through, prelim_through, seen_at)
			VALUES (p_origin, p_product, (p_manifest ->> 'revision')::integer, f, p, now())
			ON CONFLICT (origin, product) DO UPDATE SET revision = EXCLUDED.revision, final_through = EXCLUDED.final_through,
				prelim_through = EXCLUDED.prelim_through, seen_at = EXCLUDED.seen_at;
	END
	$$;

-- 5: app_record_gap_fill, from 254's definition (its only one): imerg_final's
-- outcome under last_meta.gapImergFinal.
CREATE OR REPLACE FUNCTION app_record_gap_fill(p_feed uuid, p_job uuid, p_product text, p_outcome text)
	RETURNS void
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
	AS $$
	DECLARE
		v_project uuid;
	BEGIN
		SELECT f.project_id INTO v_project FROM data_feed f WHERE f.id = p_feed;
		IF v_project IS NULL OR NOT app_has_role(v_project, 'editor') THEN
			RAISE EXCEPTION 'not permitted' USING ERRCODE = 'insufficient_privilege';
		END IF;
		IF p_job IS NULL OR NOT EXISTS (
			SELECT 1 FROM job j
			WHERE j.id = p_job AND j.project_id = v_project AND j.kind = 'feed_fetch' AND j.status = 'running'
				AND j.payload ->> 'feedId' = p_feed::text AND j.acting_user_id = app_current_user_id()
		) THEN
			RAISE EXCEPTION 'not this feed''s fetch' USING ERRCODE = 'insufficient_privilege';
		END IF;
		IF p_product IS NULL OR p_product NOT IN ('era5l', 'imerg_late', 'imerg_final')
			OR p_outcome IS NULL OR p_outcome !~ '^(ok|not_ready|failed:(format|unavailable|refused))$' THEN
			RAISE EXCEPTION 'not a gap-filling product and outcome' USING ERRCODE = 'check_violation';
		END IF;
		UPDATE data_feed f
		SET last_meta = COALESCE(f.last_meta, '{}'::jsonb)
			|| jsonb_build_object(CASE p_product WHEN 'era5l' THEN 'gapEra5l' WHEN 'imerg_final' THEN 'gapImergFinal' ELSE 'gapImergLate' END, p_outcome)
		WHERE f.id = p_feed;
	END
	$$;

