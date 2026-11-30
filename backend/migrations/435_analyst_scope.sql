-- 435_analyst_scope — what an analyst (434, issue #960) reaches: everything a
-- viewer reads, plus their team scenarios and those scenarios' runs
-- (docs/security.md § Authorization, docs/scenarios.md § Who may do what).
--
-- 'analyst' ranks between viewer and editor, so every existing
-- `app_has_role(…, 'viewer')` already admits one and every
-- `app_has_role(…, 'editor')` (the model, series, settings, map,
-- allocations, feeds, members, base runs, publications, packs, sign-offs,
-- decisions) already refuses one. What changes:
--
--   team role mapping  app_project_role (latest 094), app_member_role (163),
--                     alert_user_role (051), alert_audience (141),
--                     pack_notice_audience (133), app_farm_access (022) and
--                     app_accept_invites (360) name each team role one by one,
--                     and an unknown one maps to NULL (no access through the
--                     team: 008). Each gains team 'analyst' → project
--                     'analyst', explicitly. app_farm_access's direct-member
--                     list gains 'analyst' too, and its ranks make room for it.
--   alert defaults    alert_audience: an analyst gets a viewer's defaults (the
--                     EWR and farms-short alerts available, off by default),
--                     where `r.role = 'viewer'` would have given them none.
--                     backend/src/alerts/rules.ts defaultMode mirrors it.
--   scenario          three new permissive policies. An analyst inserts a
--                     scenario (scenario_guard makes it a 'team' one owned by
--                     them), and updates or deletes only a team scenario they
--                     own; the update only while it is a draft, before and
--                     after, so an analyst never submits, withdraws, reopens
--                     or decides one (status moves stay an editor's); the
--                     delete only a draft that holds nobody else's notes,
--                     yields, alternatives or decision events (they would
--                     cascade). An
--                     editor's rights over every team scenario are unchanged
--                     (024/045's policies). scenario_alternative keeps 298's
--                     rule (editor for a team scenario): the mitigation
--                     alternatives are the evidence report's.
--   model_run         model_run_insert_analyst: a run of a team scenario of
--                     the project, made by the analyst themselves, 'manual'
--                     and unpinned.
--                     Base runs (scenario_id NULL) stay editor-only
--                     (model_run_insert, 001).
--   run_series, run_input_series
--                     *_insert_analyst: the series and stored inputs of a
--                     scenario run the analyst made in this transaction
--                     (app_own_new_scenario_run, 046), as for a contributor.
--   app_store_series_blob
--                     latest 074: an analyst stores a new run's input values
--                     too.
--   app_scenario_holds_others_work
--                     new, SECURITY DEFINER: whether another person's notes,
--                     yields, alternatives or decision events hang off the
--                     caller's own scenario (read past RLS, which hides an
--                     editor's note to the assessors from an analyst).
--   app_trim_analyst_runs
--                     new, SECURITY DEFINER: an analyst's own cap on their
--                     scenario runs. trimRuns deletes under model_run_delete
--                     (editor), which an analyst can't pass, and an analyst
--                     trimming the project's runs would delete editors' base
--                     runs. So an analyst keeps their own newest p_keep
--                     scenario runs in the project (kept runs aside) and never
--                     deletes another person's run; an editor's trimRuns still
--                     counts and trims every run, theirs included.
--
-- Seats (323_billing): an analyst holds no seat, like a viewer;
-- app_team_seat_held / app_team_seats_in_use / the seat guards list
-- 'editor', 'owner', 'member' and 'admin' only and are unchanged.

-- --- team analyst → project analyst ------------------------------------------

-- Latest definition: 094_role_check_no_user.
CREATE OR REPLACE FUNCTION app_project_role(p_project uuid) RETURNS project_role
	LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
	AS $$
	DECLARE
		uid uuid := app_current_user_id();
	BEGIN
		IF uid IS NULL THEN
			RETURN NULL;
		END IF;
		RETURN (
			SELECT max(r) FROM (
				SELECT role AS r FROM project_member
				WHERE project_id = p_project AND user_id = uid
				UNION ALL
				SELECT CASE tm.role::text
						WHEN 'admin' THEN 'owner'::project_role
						WHEN 'member' THEN 'editor'::project_role
						WHEN 'analyst' THEN 'analyst'::project_role
						WHEN 'viewer' THEN 'viewer'::project_role
					END
				FROM project p JOIN team_member tm ON tm.team_id = p.team_id
				WHERE p.id = p_project AND tm.user_id = uid
			) roles
		);
	END
	$$;

-- Latest definition: 163_licensing_authority.
CREATE OR REPLACE FUNCTION app_member_role(p_project uuid, p_user uuid) RETURNS project_role
	LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
	AS $$
	BEGIN
		RETURN (
			SELECT max(r) FROM (
				SELECT role AS r FROM project_member WHERE project_id = p_project AND user_id = p_user
				UNION ALL
				SELECT CASE tm.role::text
						WHEN 'admin' THEN 'owner'::project_role
						WHEN 'member' THEN 'editor'::project_role
						WHEN 'analyst' THEN 'analyst'::project_role
						WHEN 'viewer' THEN 'viewer'::project_role
					END
				FROM project p JOIN team_member tm ON tm.team_id = p.team_id
				WHERE p.id = p_project AND tm.user_id = p_user
			) roles
		);
	END
	$$;

-- Latest definition: 051_alerts.
CREATE OR REPLACE FUNCTION alert_user_role(p_project uuid, p_user uuid) RETURNS project_role
	LANGUAGE sql STABLE SET search_path = public
	AS $$
		SELECT max(r) FROM (
			SELECT m.role AS r FROM project_member m WHERE m.project_id = p_project AND m.user_id = p_user
			UNION ALL
			SELECT CASE tm.role::text WHEN 'admin' THEN 'owner'::project_role WHEN 'member' THEN 'editor'::project_role
				WHEN 'analyst' THEN 'analyst'::project_role WHEN 'viewer' THEN 'viewer'::project_role END
			FROM project p JOIN team_member tm ON tm.team_id = p.team_id
			WHERE p.id = p_project AND tm.user_id = p_user
		) x
	$$;

-- Latest definition: 141_alert_series_farms_short. An analyst's defaults are a
-- viewer's: the EWR and farms-short alerts off until they turn them on, the
-- dam alerts off, none of the operational ones.
CREATE OR REPLACE FUNCTION alert_audience(p_project uuid, p_kind text, p_node uuid)
	RETURNS TABLE(user_id uuid, role project_role, mode text)
	LANGUAGE sql STABLE SET search_path = public
	AS $$
		WITH roles AS (
			SELECT x.user_id, max(x.r) AS role FROM (
				SELECT m.user_id, m.role AS r FROM project_member m WHERE m.project_id = p_project
				UNION ALL
				SELECT tm.user_id, CASE tm.role::text
						WHEN 'admin' THEN 'owner'::project_role
						WHEN 'member' THEN 'editor'::project_role
						WHEN 'analyst' THEN 'analyst'::project_role
						WHEN 'viewer' THEN 'viewer'::project_role
					END
				FROM project p JOIN team_member tm ON tm.team_id = p.team_id
				WHERE p.id = p_project
			) x WHERE x.r IS NOT NULL
			GROUP BY x.user_id
		), eligible AS (
			SELECT r.user_id, r.role,
				CASE
					WHEN r.role = 'contributor' THEN NULL
					WHEN p_kind = 'dam_below' THEN CASE
						WHEN r.role = 'farmer' THEN CASE WHEN EXISTS (
							SELECT 1 FROM farm_link fl WHERE fl.project_id = p_project AND fl.node_id = p_node AND fl.user_id = r.user_id
						) THEN 'immediate' END
						WHEN r.role >= 'editor' THEN 'immediate'
						ELSE 'off' END
					WHEN p_kind IN ('ewr_forecast_fail', 'farms_short') THEN CASE WHEN r.role >= 'editor' THEN 'immediate' WHEN r.role IN ('viewer', 'analyst') THEN 'off' END
					WHEN p_kind = 'data_stale' THEN CASE WHEN r.role >= 'editor' THEN 'immediate' END
					WHEN p_kind = 'restriction_published' THEN 'immediate'
					WHEN p_kind IN ('job_dead', 'feed_failing') THEN CASE WHEN r.role = 'owner' THEN 'immediate' WHEN r.role = 'editor' THEN 'off' END
				END AS default_mode
			FROM roles r
		)
		SELECT e.user_id, e.role, COALESCE(sn.mode, sk.mode, e.default_mode)
		FROM eligible e
		LEFT JOIN alert_subscription sn ON p_node IS NOT NULL AND sn.user_id = e.user_id AND sn.project_id = p_project
			AND sn.kind = p_kind AND sn.node_id = p_node
		LEFT JOIN alert_subscription sk ON sk.user_id = e.user_id AND sk.project_id = p_project AND sk.kind = p_kind AND sk.node_id IS NULL
		WHERE e.default_mode IS NOT NULL
		  AND NOT EXISTS (
			SELECT 1 FROM alert_subscription sa
			WHERE sa.user_id = e.user_id AND sa.project_id = p_project AND sa.kind = 'all' AND sa.mode = 'off'
		  )
	$$;

-- Latest definition: 133_pack_notices. An analyst who owns the scenario is
-- told, as its owner (the `>= 'contributor'` arm); otherwise not, like a viewer.
CREATE OR REPLACE FUNCTION pack_notice_audience(p_project uuid, p_scenario uuid) RETURNS TABLE(user_id uuid)
	LANGUAGE sql STABLE SET search_path = public
	AS $$
		WITH roles AS (
			SELECT x.user_id, max(x.r) AS role FROM (
				SELECT m.user_id, m.role AS r FROM project_member m WHERE m.project_id = p_project
				UNION ALL
				SELECT tm.user_id, CASE tm.role::text
						WHEN 'admin' THEN 'owner'::project_role
						WHEN 'member' THEN 'editor'::project_role
						WHEN 'analyst' THEN 'analyst'::project_role
						WHEN 'viewer' THEN 'viewer'::project_role
					END
				FROM project p JOIN team_member tm ON tm.team_id = p.team_id
				WHERE p.id = p_project
			) x WHERE x.r IS NOT NULL
			GROUP BY x.user_id
		)
		SELECT r.user_id FROM roles r WHERE r.role >= 'editor'
		UNION
		SELECT r.user_id FROM roles r JOIN scenario s ON s.owner_user_id = r.user_id
		WHERE p_scenario IS NOT NULL AND s.id = p_scenario AND s.project_id = p_project AND r.role >= 'contributor'
	$$;

-- Latest definition: 022_publication. Ranks: farmer 0, viewer 1, analyst 2,
-- editor 3, owner 4 (the list's order and who wins for someone listed twice).
CREATE OR REPLACE FUNCTION app_farm_access(p_project uuid, p_node uuid)
	RETURNS TABLE(display_name text, role text, is_you boolean)
	LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
	AS $$
		WITH people AS (
			SELECT fl.user_id, 'farmer'::text AS role, 0 AS rk
			FROM farm_link fl WHERE fl.project_id = p_project AND fl.node_id = p_node
			UNION ALL
			SELECT m.user_id, m.role::text,
				CASE m.role::text WHEN 'viewer' THEN 1 WHEN 'analyst' THEN 2 WHEN 'editor' THEN 3 WHEN 'owner' THEN 4 END
			FROM project_member m WHERE m.project_id = p_project AND m.role::text IN ('viewer', 'analyst', 'editor', 'owner')
			UNION ALL
			SELECT tm.user_id,
				CASE tm.role::text WHEN 'admin' THEN 'owner' WHEN 'member' THEN 'editor' WHEN 'analyst' THEN 'analyst' WHEN 'viewer' THEN 'viewer' END,
				CASE tm.role::text WHEN 'admin' THEN 4 WHEN 'member' THEN 3 WHEN 'analyst' THEN 2 WHEN 'viewer' THEN 1 END
			FROM project p JOIN team_member tm ON tm.team_id = p.team_id
			WHERE p.id = p_project
		), best AS (
			SELECT DISTINCT ON (user_id) user_id, role, rk FROM people WHERE role IS NOT NULL ORDER BY user_id, rk DESC
		)
		SELECT u.display_name::text, b.role, b.user_id = app_current_user_id()
		FROM best b JOIN app_user u ON u.id = b.user_id
		WHERE EXISTS (SELECT 1 FROM node WHERE id = p_node AND project_id = p_project AND kind = 'farm')
		  AND (app_has_role(p_project, 'viewer') OR p_node IN (SELECT app_farm_nodes(p_project)))
		ORDER BY b.rk, u.display_name
	$$;

-- Latest definition: 360_accept_invites_each. Only the audit subject's
-- project-role name changes: a team analyst is recorded as an analyst.
CREATE OR REPLACE FUNCTION app_accept_invites(p_user uuid, p_invite uuid DEFAULT NULL) RETURNS integer
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
	AS $$
	DECLARE
		v_email citext;
		v_name text;
		v_id uuid;
		v_constraint text;
		n_project integer;
		n_team integer;
		n_total integer := 0;
	BEGIN
		SELECT email, display_name INTO v_email, v_name FROM app_user WHERE id = p_user AND email_verified_at IS NOT NULL;
		IF v_email IS NULL THEN
			RETURN 0;
		END IF;
		FOR v_id IN
			SELECT id FROM invite
			WHERE email = v_email AND expires_at > now() AND (p_invite IS NULL OR id = p_invite)
				-- 155: only while its sender may still send it; a lapsed invite stays for the owners.
				AND app_invite_sender_holds(invited_by, project_id, team_id)
			ORDER BY last_sent_at DESC, created_at DESC, id
		LOOP
			BEGIN
				WITH joined AS (
					INSERT INTO project_member (project_id, user_id, role)
						SELECT project_id, p_user, project_role FROM invite
						WHERE id = v_id AND project_id IS NOT NULL
						ON CONFLICT (project_id, user_id) DO NOTHING
						RETURNING project_id, role
				), logged AS (
					INSERT INTO audit_event (project_id, actor_user_id, actor_label, kind, subject)
						SELECT j.project_id, p_user, left(coalesce(v_name, ''), 200), 'member.added',
							jsonb_build_object('userId', p_user, 'displayName', v_name, 'role', j.role::text, 'via', 'invite')
						FROM joined j
					RETURNING 1
				)
				SELECT count(*) INTO n_project FROM joined;
				WITH linked AS (
					INSERT INTO farm_link (project_id, node_id, user_id, added_by)
						SELECT i.project_id, n.node_id, p_user, i.invited_by
						FROM invite i
						JOIN invite_node n ON n.invite_id = i.id
						JOIN node nd ON nd.id = n.node_id AND nd.kind = 'farm'
						-- 097: a contributor invite's farms too, for the role it made them (not one they held before).
						JOIN project_member m ON m.project_id = i.project_id AND m.user_id = p_user AND m.role = i.project_role
						WHERE i.id = v_id AND i.project_role IN ('farmer', 'contributor')
						ON CONFLICT DO NOTHING
						RETURNING project_id, node_id
				)
				INSERT INTO audit_event (project_id, actor_user_id, actor_label, kind, subject)
					SELECT l.project_id, p_user, left(coalesce(v_name, ''), 200), 'farmer.linked',
						jsonb_build_object('userId', p_user, 'displayName', v_name, 'nodeId', l.node_id, 'nodeName', nd.name, 'cause', 'invite')
					FROM linked l JOIN node nd ON nd.id = l.node_id;
				-- 072: each team joined is recorded on each of its projects.
				WITH joined_team AS (
					INSERT INTO team_member (team_id, user_id, role)
						SELECT team_id, p_user, team_role FROM invite
						WHERE id = v_id AND team_id IS NOT NULL
						ON CONFLICT (team_id, user_id) DO NOTHING
						RETURNING team_id, role
				), logged_team AS (
					INSERT INTO audit_event (project_id, actor_user_id, actor_label, kind, subject)
						SELECT p.id, p_user, left(coalesce(v_name, ''), 200), 'team_member.added',
							jsonb_build_object('teamId', t.id, 'team', t.name, 'userId', p_user, 'displayName', v_name,
								'teamRole', j.role::text,
								'role', CASE j.role::text WHEN 'admin' THEN 'owner' WHEN 'member' THEN 'editor' WHEN 'analyst' THEN 'analyst' WHEN 'viewer' THEN 'viewer' END,
								'via', 'invite')
						FROM joined_team j JOIN team t ON t.id = j.team_id JOIN project p ON p.team_id = j.team_id
					RETURNING 1
				)
				SELECT count(*) INTO n_team FROM joined_team;
				-- 050: an account with no language yet takes its invite's (the newest accepted, by the loop's order).
				UPDATE app_user SET locale = (SELECT i.locale FROM invite i WHERE i.id = v_id)
				WHERE id = p_user AND locale IS NULL;
				DELETE FROM invite WHERE id = v_id;
				n_total := n_total + n_project + n_team;
			EXCEPTION WHEN check_violation THEN
				GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
				-- 360: only a Team's seats, and only when accepting them all, leave this one pending.
				IF p_invite IS NOT NULL OR v_constraint IS DISTINCT FROM 'plan_limit' THEN
					RAISE;
				END IF;
			END;
		END LOOP;
		RETURN n_total;
	END
	$$;

-- --- team scenarios --------------------------------------------------------------

-- scenario_guard (latest 227/228's) stamps the owner from the session and
-- makes a non-contributor's scenario a 'team' one; checked after it.
CREATE POLICY scenario_insert_analyst ON scenario FOR INSERT
	WITH CHECK (origin = 'team' AND owner_user_id = app_current_user_id() AND app_has_role(project_id, 'analyst'));
-- Their own draft only, before and after: no status move (submit, withdraw,
-- reopen, decide) passes the check, and a submitted one is out of reach.
CREATE POLICY scenario_update_analyst ON scenario FOR UPDATE
	USING (origin = 'team' AND status = 'draft' AND owner_user_id = app_current_user_id() AND app_has_role(project_id, 'analyst'))
	WITH CHECK (origin = 'team' AND status = 'draft' AND owner_user_id = app_current_user_id() AND app_has_role(project_id, 'analyst'));
-- Whether another person's work hangs off the caller's own scenario: a note
-- by someone else (any audience: an editor's note to the assessors is hidden
-- from an analyst under RLS, so this reads past it), a yield someone else
-- ran, any mitigation alternative, any decision event. Deleting the scenario
-- cascades to them past RLS. Answers only about a scenario the caller owns
-- (NULL otherwise), so it says nothing of anyone else's.
CREATE FUNCTION app_scenario_holds_others_work(p_scenario uuid) RETURNS boolean
	LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
	AS $$
	DECLARE
		uid uuid := app_current_user_id();
	BEGIN
		IF uid IS NULL OR NOT EXISTS (SELECT 1 FROM scenario s WHERE s.id = p_scenario AND s.owner_user_id = uid) THEN
			RETURN NULL;
		END IF;
		RETURN EXISTS (SELECT 1 FROM note n WHERE n.scenario_id = p_scenario AND n.author_id IS DISTINCT FROM uid)
			OR EXISTS (SELECT 1 FROM yield_result y WHERE y.scenario_id = p_scenario AND y.created_by IS DISTINCT FROM uid)
			OR EXISTS (SELECT 1 FROM scenario_alternative a WHERE a.scenario_id = p_scenario OR a.alternative_scenario_id = p_scenario)
			OR EXISTS (SELECT 1 FROM decision_event e WHERE e.scenario_id = p_scenario);
	END
	$$;
REVOKE ALL ON FUNCTION app_scenario_holds_others_work(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_scenario_holds_others_work(uuid) TO water_app;

-- Their own draft, and only while nobody else's work hangs off it (above): an
-- analyst must not wipe what an editor or a colleague added.
CREATE POLICY scenario_delete_analyst ON scenario FOR DELETE
	USING (
		origin = 'team' AND status = 'draft' AND owner_user_id = app_current_user_id() AND app_has_role(project_id, 'analyst')
		AND app_scenario_holds_others_work(id) IS FALSE
	);

-- --- their runs ----------------------------------------------------------------------

-- A run of a team scenario of this project (whoever made the scenario), by the
-- analyst themselves, unpinned (a pinned run is kept, which would escape
-- their cap below; pinning stays an editor's). A base run (scenario_id NULL)
-- still needs an editor.
CREATE POLICY model_run_insert_analyst ON model_run FOR INSERT
	WITH CHECK (
		scenario_id IS NOT NULL
		AND NOT pinned
		AND "trigger" = 'manual'
		AND created_by = app_current_user_id()
		AND app_has_role(project_id, 'analyst')
		AND EXISTS (SELECT 1 FROM scenario s WHERE s.id = model_run.scenario_id AND s.project_id = model_run.project_id AND s.origin = 'team')
	);

CREATE POLICY run_series_insert_analyst ON run_series FOR INSERT
	WITH CHECK (app_has_role(project_id, 'analyst') AND app_own_new_scenario_run(project_id, run_id));

CREATE POLICY run_input_series_insert_analyst ON run_input_series FOR INSERT
	WITH CHECK (app_has_role(project_id, 'analyst') AND app_own_new_scenario_run(project_id, run_id));

-- Latest definition: 074_series_blob_digest.
CREATE OR REPLACE FUNCTION app_store_series_blob(p_project uuid, p_values_json text) RETURNS text
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
	AS $$
	DECLARE
		v_json jsonb;
		v_sha text;
	BEGIN
		IF NOT (app_has_role(p_project, 'analyst') OR app_is_contributor(p_project)) THEN
			RAISE EXCEPTION 'not allowed to store run inputs in this project' USING ERRCODE = 'insufficient_privilege';
		END IF;
		v_json := p_values_json::jsonb;
		IF jsonb_typeof(v_json) IS DISTINCT FROM 'array' THEN
			RAISE EXCEPTION 'run input values must be a JSON array' USING ERRCODE = 'invalid_parameter_value';
		END IF;
		v_sha := encode(sha256(convert_to(p_values_json, 'UTF8')), 'hex');
		INSERT INTO series_blob (project_id, sha256, "values")
		SELECT p_project, v_sha, coalesce(array_agg(CASE WHEN jsonb_typeof(e) = 'null' THEN NULL ELSE e::float8 END ORDER BY i), '{}')
		FROM jsonb_array_elements(v_json) WITH ORDINALITY AS t(e, i)
		ON CONFLICT DO NOTHING;
		RETURN v_sha;
	END
	$$;

-- An analyst's own cap: their newest p_keep scenario runs in the project
-- (from_scenario, 188: a deleted scenario's runs too), kept runs aside
-- (app_run_kept). Nothing for anyone but an analyst, and never another
-- person's run. Returns the ids removed (run_series and the rest cascade).
CREATE FUNCTION app_trim_analyst_runs(p_project uuid, p_keep integer) RETURNS SETOF uuid
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
	AS $$
	DECLARE
		uid uuid := app_current_user_id();
	BEGIN
		IF p_keep IS NULL OR p_keep < 0 THEN
			RAISE EXCEPTION 'keep must be a count' USING ERRCODE = 'invalid_parameter_value';
		END IF;
		IF uid IS NULL OR app_project_role(p_project) IS DISTINCT FROM 'analyst' THEN
			RETURN;
		END IF;
		RETURN QUERY
			DELETE FROM model_run WHERE model_run.id IN (
				SELECT r.id FROM model_run r
				WHERE r.project_id = p_project AND r.created_by = uid AND r.from_scenario AND NOT app_run_kept(r.id)
				ORDER BY r.created_at DESC, r.id DESC OFFSET p_keep
			) RETURNING model_run.id;
	END
	$$;
REVOKE ALL ON FUNCTION app_trim_analyst_runs(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_trim_analyst_runs(uuid, integer) TO water_app;
