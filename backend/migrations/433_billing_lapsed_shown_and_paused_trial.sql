-- 433_billing_lapsed_shown_and_paused_trial — round 2026-11-28 billing bug
-- hunt, follow-ups to 425 (docs/billing.md § Dunning limit, § Normalised
-- events).
--
--   1. app_account_plan, redefined from 403 (its latest): a subscription
--      lapsed past the dunning limit (405) isn't live, so the function
--      returned no subscription and the Plan page showed Free with Upgrade,
--      never its "Payment overdue" line, while the provider still billed it.
--      It now returns that subscription as its own field, `lapsed` (null
--      while a subscription is live, or none is lapsed). The plan stays
--      Free; `subscription` stays the live one.
--   2. app_billing_apply, redefined from 425 (its latest): Stripe's paused
--      (a trial that ended with no payment method) arrives as
--      subscription.pending, which was only recorded, so a held provider
--      trial stayed live for ever. For a held `trialing` subscription it now
--      becomes `lapsed`, in event order: not live (the account reads as
--      Free), still held (a checkout is refused beside it, 425), revived by a
--      resume (active), cancelled by a delete. Lapsed rather than expired,
--      since Stripe can resume a paused subscription, and an expired one
--      stays ended (a resume would be a conflict while Stripe charged).
--      Anything else pending stays recorded only.
--
-- Both keep their grants (CREATE OR REPLACE): app_account_plan to water_app,
-- app_billing_apply to none (the webhook calls it with no user).

CREATE OR REPLACE FUNCTION app_account_plan(p_account uuid) RETURNS jsonb
	LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
	AS $$
	DECLARE
		v_kind text;
		v_plan plan;
		v_sub subscription;
		v_month date := app_billing_month();
		v_utc_month date := date_trunc('month', now() AT TIME ZONE 'UTC')::date;
		v_tokens bigint;
		v_cost bigint;
		v_unpriced bigint;
		v_seats bigint;
		v_cost_limit bigint;
		v_team uuid;
		v_editors bigint;
		v_member_pct smallint;
		v_over_since timestamptz;
		v_paid bigint;
		v_lapsed subscription;
	BEGIN
		IF NOT app_billing_account_readable(p_account) THEN
			RETURN NULL;
		END IF;
		SELECT kind, team_id, assistant_member_max_pct, over_seats_since INTO v_kind, v_team, v_member_pct, v_over_since FROM billing_account WHERE id = p_account;
		-- A team's editor seats in use (334: the one definition, app_team_seats_in_use).
		IF v_kind = 'team' THEN
			v_editors := app_team_seats_in_use(v_team);
		END IF;
		SELECT * INTO v_sub FROM subscription
			WHERE billing_account_id = p_account AND status IN ('trialing', 'active', 'past_due');
		SELECT * INTO v_plan FROM plan WHERE code = coalesce(v_sub.plan_code, 'free');
		-- 433: with nothing live, a subscription lapsed past the dunning limit or paused (405, 433), which the provider
		-- still holds: shown as its own field so the page says it is overdue and offers Manage billing; the plan stays Free.
		IF v_sub.id IS NULL THEN
			SELECT * INTO v_lapsed FROM subscription
				WHERE billing_account_id = p_account AND status = 'lapsed' ORDER BY created_at DESC LIMIT 1;
		END IF;
		-- 403: a live Team plan's paid seats, to say when the editors in use pass them (a seat cut in the provider's portal).
		IF v_kind = 'team' AND v_sub.plan_code = 'team' THEN
			v_paid := greatest(coalesce((v_plan.limits ->> 'seats_included')::bigint, 1), coalesce(v_sub.seats, 0));
		END IF;
		-- The account's projects' assistant use in assistant_usage's own (UTC) month (262).
		SELECT coalesce(sum(u.input_tokens + 5 * u.output_tokens), 0), coalesce(sum(u.cost_usd_micros), 0), coalesce(sum(u.unpriced_turns), 0)
			INTO v_tokens, v_cost, v_unpriced
			FROM assistant_usage u JOIN project p ON p.id = u.project_id
			WHERE p.billing_account_id = p_account AND u.month = v_utc_month;
		-- A per-account allowance, else a per-seat one × the seats (the live subscription's, never fewer than included).
		v_cost_limit := (v_plan.limits ->> 'assistant_usd_micros_per_month')::bigint;
		IF v_cost_limit IS NULL AND (v_plan.limits ->> 'assistant_usd_micros_per_seat_month') IS NOT NULL THEN
			v_seats := greatest(coalesce((v_plan.limits ->> 'seats_included')::bigint, 1), coalesce(v_sub.seats, 0));
			v_cost_limit := (v_plan.limits ->> 'assistant_usd_micros_per_seat_month')::bigint * v_seats;
		END IF;
		RETURN jsonb_build_object(
			'account', jsonb_build_object('id', p_account, 'kind', v_kind),
			'plan', jsonb_build_object(
				'code', v_plan.code, 'name', v_plan.name,
				'priceMonthlyMinor', v_plan.price_monthly_minor, 'priceAnnualMinor', v_plan.price_annual_minor,
				'currency', v_plan.currency, 'limits', v_plan.limits, 'features', v_plan.features
			),
			'subscription', CASE WHEN v_sub.id IS NULL THEN NULL ELSE jsonb_build_object(
				'status', v_sub.status, 'seats', v_sub.seats, 'periodStart', v_sub.period_start, 'periodEnd', v_sub.period_end,
				'trialEnd', v_sub.trial_end, 'cancelAtPeriodEnd', v_sub.cancel_at_period_end, 'interval', v_sub.billing_interval
			) END,
			'lapsed', CASE WHEN v_lapsed.id IS NULL THEN NULL ELSE jsonb_build_object(
				'status', v_lapsed.status, 'planCode', v_lapsed.plan_code, 'seats', v_lapsed.seats,
				'periodStart', v_lapsed.period_start, 'periodEnd', v_lapsed.period_end, 'trialEnd', v_lapsed.trial_end,
				'cancelAtPeriodEnd', v_lapsed.cancel_at_period_end, 'interval', v_lapsed.billing_interval,
				'pastDueSince', v_lapsed.past_due_since
			) END,
			-- A team account's editor count (332), its over-seats state (403) and the share of its assistant dollars one member may use (339); null on a person's.
			'team', CASE WHEN v_kind = 'team' THEN jsonb_build_object('editorCount', v_editors, 'assistantMemberMaxPct', v_member_pct,
				-- 403: more editors than the paid seats (now, not only when recorded), since when the subscription was first seen so.
				'overSeats', CASE WHEN v_paid IS NOT NULL AND v_editors > v_paid
					THEN jsonb_build_object('seats', v_paid, 'editors', v_editors, 'since', v_over_since) END) END,
			'usage', jsonb_build_object(
				'month', to_char(v_month, 'YYYY-MM'),
				-- Every project the account bills (projects have no archived or deleted state yet: a deleted one is gone).
				'catchments', jsonb_build_object(
					'used', (SELECT count(*) FROM project WHERE billing_account_id = p_account),
					'limit', v_plan.limits -> 'catchments'),
				-- Its live catchments (338: the one definition, app_live_catchments_in_use); limit null = unlimited.
				'liveCatchments', jsonb_build_object(
					'used', app_live_catchments_in_use(p_account),
					'limit', v_plan.limits -> 'live_catchments'),
				'reports', jsonb_build_object(
					'used', coalesce((SELECT qty FROM usage_counter WHERE billing_account_id = p_account AND kind = 'reports' AND month = v_month), 0),
					'limit', v_plan.limits -> 'reports_per_month'),
				'packsIssued', jsonb_build_object(
					'used', coalesce((SELECT qty FROM usage_counter WHERE billing_account_id = p_account AND kind = 'packs_issued' AND month = v_month), 0),
					'limit', v_plan.limits -> 'packs_included_per_month'),
				-- Weighted tokens (input + 5 × output).
				'assistantTokens', jsonb_build_object('used', v_tokens, 'limit', NULL),
				'assistantCost', jsonb_build_object('usedUsdMicros', v_cost, 'limitUsdMicros', v_cost_limit, 'unpricedTurns', v_unpriced)
			)
		);
	END
	$$;

CREATE OR REPLACE FUNCTION app_billing_apply(p_provider text, p_event_id text, p_type text, p_payload jsonb) RETURNS text
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
	AS $$
	DECLARE
		v_apply boolean := p_type IN ('subscription.created', 'subscription.updated', 'subscription.deleted');
		v_account uuid;
		v_ref text;
		v_plan text;
		v_status text;
		v_seats integer;
		v_start timestamptz;
		v_end timestamptz;
		v_trial timestamptz;
		v_cancel_at_end boolean;
		v_interval text;
		v_interval_given boolean := false;
		v_created timestamptz;
		v_sub subscription;
		v_outcome text;
		v_iso constant text := '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}(:?\d{2})?)$';
		-- A paid B2B invoice's grant (335).
		v_grant boolean := false;
		v_grant_ok boolean := false;
		v_inv jsonb;
		v_inv_ref text;
		v_inv_total numeric;
		v_issued numeric;
		v_inv_plan plan;
		v_kind text;
		v_expected bigint;
		v_extra bigint;
		v_live subscription;
		v_new uuid;
		-- 344: a paid plan arriving during the reverse trial ends the trial.
		v_ends_trial boolean := false;
		-- 405: the subscription's price, when the payload carries one (#928).
		v_price_given boolean := false;
		v_price_total numeric;
		v_price_currency text;
		v_price_discounted boolean := false;
		v_price_ok boolean := true;
		v_sub_plan plan;
		v_sub_expected numeric;
		-- 406: why the price was refused.
		v_price_reason text;
	BEGIN
		-- A system path, like the job tick: never inside a user's or an API key's transaction.
		IF app_current_user_id() IS NOT NULL OR nullif(current_setting('app.current_api_key_id', true), '') IS NOT NULL THEN
			RAISE EXCEPTION 'app_billing_apply runs with no user' USING ERRCODE = 'insufficient_privilege';
		END IF;

		IF p_provider IS NULL OR p_provider NOT IN ('mock', 'manual', 'stripe')
		   OR p_event_id IS NULL OR length(p_event_id) NOT BETWEEN 1 AND 255
		   OR p_type IS NULL OR length(p_type) NOT BETWEEN 1 AND 100 THEN
			RETURN 'invalid';
		END IF;

		-- The payload, checked before anything is written (an invalid event is not recorded).
		IF v_apply THEN
			IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object'
			   OR jsonb_typeof(p_payload -> 'accountId') IS DISTINCT FROM 'string'
			   OR jsonb_typeof(p_payload -> 'externalRef') IS DISTINCT FROM 'string' THEN
				RETURN 'invalid';
			END IF;
			v_ref := p_payload ->> 'externalRef';
			IF length(v_ref) NOT BETWEEN 1 AND 255 OR (p_payload ->> 'accountId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
				RETURN 'invalid';
			END IF;
			v_account := (p_payload ->> 'accountId')::uuid;
			-- The provider's event time (327): absent or null from a sender that has none (mock, manual), else ISO 8601 with an offset.
			IF jsonb_typeof(p_payload -> 'eventCreated') NOT IN ('string', 'null') THEN
				RETURN 'invalid';
			END IF;
			IF (p_payload ->> 'eventCreated') !~ v_iso THEN
				RETURN 'invalid';
			END IF;
			BEGIN
				v_created := (p_payload ->> 'eventCreated')::timestamptz;
			EXCEPTION WHEN data_exception THEN
				RETURN 'invalid';
			END;
			IF p_type <> 'subscription.deleted' THEN
				IF jsonb_typeof(p_payload -> 'planCode') IS DISTINCT FROM 'string'
				   OR jsonb_typeof(p_payload -> 'status') IS DISTINCT FROM 'string'
				   OR jsonb_typeof(p_payload -> 'seats') IS DISTINCT FROM 'number'
				   OR jsonb_typeof(p_payload -> 'periodStart') IS DISTINCT FROM 'string'
				   OR jsonb_typeof(p_payload -> 'periodEnd') IS DISTINCT FROM 'string'
				   OR jsonb_typeof(p_payload -> 'trialEnd') NOT IN ('string', 'null')
				   OR jsonb_typeof(p_payload -> 'cancelAtPeriodEnd') IS DISTINCT FROM 'boolean' THEN
					RETURN 'invalid';
				END IF;
				v_plan := p_payload ->> 'planCode';
				v_status := p_payload ->> 'status';
				IF v_plan NOT IN ('free', 'pro', 'team') OR NOT EXISTS (SELECT 1 FROM plan WHERE code = v_plan)
				   OR v_status NOT IN ('trialing', 'active', 'past_due', 'canceled', 'expired') THEN
					RETURN 'invalid';
				END IF;
				-- ISO 8601 with an offset only: a cast alone takes 'yesterday', 'now' or 'infinity', and a bare time reads in the session's zone.
				IF (p_payload ->> 'periodStart') !~ v_iso OR (p_payload ->> 'periodEnd') !~ v_iso
				   OR (p_payload ->> 'trialEnd') !~ v_iso THEN
					RETURN 'invalid';
				END IF;
				BEGIN
					IF (p_payload ->> 'seats')::numeric <> trunc((p_payload ->> 'seats')::numeric)
					   OR (p_payload ->> 'seats')::numeric NOT BETWEEN 1 AND 100000 THEN
						RETURN 'invalid';
					END IF;
					v_seats := (p_payload ->> 'seats')::integer;
					v_start := (p_payload ->> 'periodStart')::timestamptz;
					v_end := (p_payload ->> 'periodEnd')::timestamptz;
					v_trial := (p_payload ->> 'trialEnd')::timestamptz;
				EXCEPTION WHEN data_exception THEN
					RETURN 'invalid';
				END;
				IF v_end < v_start THEN
					RETURN 'invalid';
				END IF;
				v_cancel_at_end := (p_payload ->> 'cancelAtPeriodEnd')::boolean;
				-- 344: a live paid plan from a payment provider (never a 'manual' event) takes over from a reverse trial.
				v_ends_trial := p_provider <> 'manual' AND v_plan IN ('pro', 'team') AND v_status IN ('trialing', 'active', 'past_due');
				-- The billing interval (332): absent from an older sender (the stored one is kept), null when the
				-- provider's isn't a plain month or year (a grant, an interval_count past 1), else month or year.
				IF p_payload ? 'interval' THEN
					IF jsonb_typeof(p_payload -> 'interval') = 'null' THEN
						v_interval := NULL;
					ELSIF jsonb_typeof(p_payload -> 'interval') = 'string' AND (p_payload ->> 'interval') IN ('month', 'year') THEN
						v_interval := p_payload ->> 'interval';
					ELSE
						RETURN 'invalid';
					END IF;
					v_interval_given := true;
				END IF;
				-- 405: the price (provider/stripe.ts priceOf): absent from an older sender (not checked); null when the
				-- provider's items carry no readable price (never accepted as a live plan); else its parts.
				IF p_payload ? 'price' THEN
					v_price_given := true;
					IF jsonb_typeof(p_payload -> 'price') = 'object' THEN
						IF jsonb_typeof(p_payload -> 'price' -> 'totalMinor') NOT IN ('number', 'null')
						   OR jsonb_typeof(p_payload -> 'price' -> 'currency') NOT IN ('string', 'null')
						   OR jsonb_typeof(p_payload -> 'price' -> 'discounted') IS DISTINCT FROM 'boolean' THEN
							RETURN 'invalid';
						END IF;
						v_price_total := (p_payload -> 'price' ->> 'totalMinor')::numeric;
						v_price_currency := p_payload -> 'price' ->> 'currency';
						v_price_discounted := (p_payload -> 'price' ->> 'discounted')::boolean;
						IF v_price_total IS NOT NULL AND (v_price_total <> trunc(v_price_total) OR v_price_total < 0 OR v_price_total > 1e12) THEN
							RETURN 'invalid';
						END IF;
					ELSIF jsonb_typeof(p_payload -> 'price') <> 'null' THEN
						RETURN 'invalid';
					END IF;
				END IF;
			END IF;
		ELSIF p_payload IS NOT NULL AND jsonb_typeof(p_payload) = 'object'
		      AND (p_payload ->> 'accountId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
			-- A record-only event names its account when it can; nothing is checked or applied.
			v_account := (p_payload ->> 'accountId')::uuid;
		END IF;

		-- 335: a paid B2B invoice from the staff tool (billing/invoice.ts) carries its grant, read from the metadata
		-- issueInvoice wrote (the normaliser's `invoice`). Checked here; a grant that doesn't check out is recorded
		-- as a conflict below (a retry wouldn't change it, and the operator reads the log), never raised.
		IF p_type = 'invoice.paid' AND v_account IS NOT NULL AND jsonb_typeof(p_payload -> 'invoice') = 'object' THEN
			v_grant := true;
			v_inv := p_payload -> 'invoice';
			IF jsonb_typeof(v_inv -> 'ref') = 'string' AND (v_inv ->> 'ref') ~ '^in_[A-Za-z0-9_]{1,250}$'
			   AND jsonb_typeof(v_inv -> 'planCode') = 'string' AND (v_inv ->> 'planCode') IN ('pro', 'team')
			   AND jsonb_typeof(v_inv -> 'seats') = 'number'
			   AND jsonb_typeof(v_inv -> 'interval') = 'string' AND (v_inv ->> 'interval') IN ('month', 'year')
			   AND jsonb_typeof(v_inv -> 'periodStart') = 'string' AND (v_inv ->> 'periodStart') ~ v_iso
			   AND jsonb_typeof(v_inv -> 'periodEnd') = 'string' AND (v_inv ->> 'periodEnd') ~ v_iso
			   AND jsonb_typeof(v_inv -> 'totalMinor') = 'number'
			   AND jsonb_typeof(v_inv -> 'currency') = 'string' AND (v_inv ->> 'currency') ~ '^[A-Za-z]{3}$' THEN
				BEGIN
					v_inv_ref := v_inv ->> 'ref';
					v_plan := v_inv ->> 'planCode';
					v_interval := v_inv ->> 'interval';
					v_inv_total := (v_inv ->> 'totalMinor')::numeric;
					-- The amount issued, when the metadata carries one (a positive whole number, else no grant).
					v_issued := CASE WHEN jsonb_typeof(v_inv -> 'issuedMinor') = 'number' THEN (v_inv ->> 'issuedMinor')::numeric END;
					IF (v_inv ->> 'seats')::numeric = trunc((v_inv ->> 'seats')::numeric) AND (v_inv ->> 'seats')::numeric BETWEEN 1 AND 100000
					   AND v_inv_total = trunc(v_inv_total) AND v_inv_total >= 0
					   AND (v_issued IS NULL OR (v_issued = trunc(v_issued) AND v_issued > 0))
					   AND (jsonb_typeof(v_inv -> 'issuedMinor') IN ('number', 'null') OR NOT v_inv ? 'issuedMinor') THEN
						v_seats := (v_inv ->> 'seats')::integer;
						v_start := (v_inv ->> 'periodStart')::timestamptz;
						v_end := (v_inv ->> 'periodEnd')::timestamptz;
						-- One interval, as invoicePeriod makes it (a day of slack; a clamped month is shorter).
						v_grant_ok := v_end > v_start
							AND v_end <= v_start + CASE v_interval WHEN 'year' THEN interval '1 year 1 day' ELSE interval '1 month 1 day' END;
					END IF;
				EXCEPTION WHEN data_exception THEN
					v_grant_ok := false;
				END;
			END IF;
		END IF;

		-- 1. De-duplicate: the first delivery of (provider, event_id) wins.
		INSERT INTO billing_event (provider, event_id, type, outcome) VALUES (p_provider, p_event_id, p_type, 'recorded')
			ON CONFLICT (provider, event_id) DO NOTHING;
		IF NOT FOUND THEN
			RETURN 'duplicate';
		END IF;

		-- Lock the account, so two events for one account apply one after the other (the one-live index stays a backstop).
		-- 344: 334's billing lock first, before the row lock: the subscription writes below fire 341's sync, which
		-- takes it, and taking it after FOR UPDATE would deadlock against a sync that holds it and writes the row.
		IF v_account IS NOT NULL THEN
			PERFORM pg_advisory_xact_lock(hashtext('billing:' || v_account::text));
			PERFORM 1 FROM billing_account WHERE id = v_account FOR UPDATE;
			IF NOT FOUND THEN
				v_account := NULL;
				v_outcome := CASE WHEN v_apply THEN 'unknown_account' ELSE 'recorded' END;
			END IF;
		END IF;

		-- 433: Stripe's paused (a trial ended with no payment method) or incomplete arrives as subscription.pending.
		-- For a held provider trial it ends the trial: lapsed (405's not-live, still-held status), so the account reads
		-- as Free, a checkout is refused beside it (425), a resume (active) revives it and a delete cancels it. In
		-- event order, as an update is (327). Anything else pending stays recorded only.
		IF v_outcome IS NULL AND p_type = 'subscription.pending' AND v_account IS NOT NULL
		   AND jsonb_typeof(p_payload -> 'externalRef') = 'string' THEN
			v_ref := p_payload ->> 'externalRef';
			IF jsonb_typeof(p_payload -> 'eventCreated') = 'string' AND (p_payload ->> 'eventCreated') ~ v_iso THEN
				BEGIN
					v_created := (p_payload ->> 'eventCreated')::timestamptz;
				EXCEPTION WHEN data_exception THEN
					v_created := NULL;
				END;
			END IF;
			SELECT * INTO v_sub FROM subscription
				WHERE provider = p_provider AND external_ref = v_ref AND billing_account_id = v_account FOR UPDATE;
			IF v_sub.id IS NOT NULL AND v_sub.status = 'trialing' THEN
				IF v_created IS NOT NULL AND v_created < v_sub.last_event_at THEN
					v_outcome := 'stale';
				ELSE
					UPDATE subscription SET status = 'lapsed', cancel_at_period_end = false,
					                        last_event_at = greatest(last_event_at, v_created)
						WHERE id = v_sub.id;
					v_outcome := 'applied';
				END IF;
			END IF;
		END IF;

		IF v_outcome IS NULL AND v_apply THEN
			SELECT * INTO v_sub FROM subscription WHERE provider = p_provider AND external_ref = v_ref FOR UPDATE;
			-- 405 (#927): a lapsed subscription stays lapsed through further past_due updates (still owed); any other
			-- status (paid again, trialing, ended) replaces it.
			IF v_status = 'past_due' AND v_sub.status = 'lapsed' THEN
				v_status := 'lapsed';
			END IF;
			-- 405 (#928): a live status must cost what the plan table sets for this plan, interval and seats, in its
			-- currency, with no discount; or what was accepted before for a subscription held on the same plan and
			-- interval. Summed as 335's invoice check sums it.
			IF v_price_given AND p_type <> 'subscription.deleted' AND v_status IN ('trialing', 'active', 'past_due') THEN
				SELECT * INTO v_sub_plan FROM plan WHERE code = v_plan;
				v_sub_expected := CASE v_interval WHEN 'year' THEN v_sub_plan.price_annual_minor WHEN 'month' THEN v_sub_plan.price_monthly_minor END
					+ CASE WHEN v_seats > coalesce((v_sub_plan.limits ->> 'seats_included')::integer, 1)
					       THEN (v_seats - coalesce((v_sub_plan.limits ->> 'seats_included')::integer, 1))
					            * CASE v_interval WHEN 'year' THEN (v_sub_plan.features ->> 'extra_seat_annual_minor')::bigint
					                              ELSE (v_sub_plan.features ->> 'extra_seat_monthly_minor')::bigint END
					       ELSE 0 END;
				v_price_reason := CASE
					WHEN v_price_total IS NULL THEN 'unpriced'
					WHEN v_price_discounted THEN 'discount'
					WHEN v_interval IS NULL OR v_interval NOT IN ('month', 'year') THEN 'interval'
					WHEN lower(v_price_currency) IS DISTINCT FROM lower(v_sub_plan.currency) THEN 'currency'
					ELSE 'amount' END;
				v_price_ok := v_price_total IS NOT NULL AND NOT v_price_discounted AND v_interval IN ('month', 'year')
					AND lower(v_price_currency) IS NOT DISTINCT FROM lower(v_sub_plan.currency)
					AND (v_price_total = v_sub_expected
					     OR (v_sub.id IS NOT NULL AND v_sub.plan_code = v_plan AND v_sub.billing_interval IS NOT DISTINCT FROM v_interval
					         -- 425: and the same seats; more seats at the old total is a dashboard edit, not a kept price.
					         AND v_sub.seats = v_seats AND v_sub.price_minor = v_price_total));
			END IF;
			IF v_sub.id IS NOT NULL AND v_sub.billing_account_id <> v_account THEN
				v_outcome := 'conflict';
			ELSIF p_type = 'subscription.deleted' THEN
				IF v_sub.id IS NULL OR v_sub.status IN ('canceled', 'expired') THEN
					v_outcome := 'recorded';
				ELSE
					-- Never stale: a delete is the provider's last word on a subscription, whatever its time.
					UPDATE subscription SET status = 'canceled', cancel_at_period_end = false,
					                        last_event_at = greatest(last_event_at, v_created)
						WHERE id = v_sub.id;
					v_outcome := 'applied';
				END IF;
			ELSIF v_created IS NOT NULL AND (v_created < v_sub.last_event_at OR EXISTS (
				-- 425: or older than a refused event still open for this ref: the provider's newer state was refused,
				-- and an older one arriving late must neither apply in its place nor resolve the refusal.
				SELECT 1 FROM billing_conflict
				WHERE provider = p_provider AND external_ref = v_ref AND resolved_at IS NULL AND event_created > v_created
			)) THEN
				-- Older than the event already applied (Stripe doesn't deliver in order): skipped. An equal time applies,
				-- in arrival order, since Stripe's created is whole seconds and two real changes can share one.
				v_outcome := 'stale';
			ELSIF v_sub.status IN ('canceled', 'expired') AND v_status IN ('trialing', 'active', 'past_due') THEN
				-- An ended subscription stays ended (a late or replayed update after its delete).
				v_outcome := 'conflict';
			ELSIF v_sub.id IS NULL AND v_status IN ('trialing', 'active', 'past_due') AND EXISTS (
				SELECT 1 FROM billing_event WHERE provider = p_provider AND external_ref = v_ref AND type = 'subscription.deleted'
			) THEN
				-- 399: the provider already deleted this subscription (its delete arrived first, for a ref not yet held):
				-- a late created or update never makes it live, as an ended subscription stays ended above.
				v_outcome := 'conflict';
			ELSIF NOT v_price_ok THEN
				-- 405: not the plan's price (a dashboard price, a coupon): never applied as the plan; the operator reads it.
				v_outcome := 'conflict';
				-- 406: kept for the operator's report (a charged-but-refused subscription, or a held one that drifted).
				INSERT INTO billing_conflict (billing_account_id, provider, external_ref, event_id, reason, plan_code, billing_interval,
				                              seats, amount_minor, currency, expected_minor, held, event_created)
				VALUES (v_account, p_provider, v_ref, p_event_id, v_price_reason, v_plan,
				        CASE WHEN v_interval IN ('month', 'year') THEN v_interval END, v_seats, v_price_total,
				        CASE WHEN lower(v_price_currency) ~ '^[a-z]{3}$' THEN lower(v_price_currency) END, v_sub_expected, v_sub.id IS NOT NULL, v_created);
			ELSIF v_status IN ('trialing', 'active', 'past_due') AND EXISTS (
				SELECT 1 FROM subscription
				WHERE billing_account_id = v_account AND status IN ('trialing', 'active', 'past_due')
				  AND id IS DISTINCT FROM v_sub.id
				  -- 344: a reverse trial gives way to a paid plan (ended below); any other live plan is a conflict.
				  AND NOT (v_ends_trial AND subscription_reverse_trial(provider, status))
			) THEN
				v_outcome := 'conflict';
			ELSE
				IF v_ends_trial THEN
					-- 344: end the reverse trial in this transaction, before the paid row is written, so the one-live
					-- index holds and the account goes from the trial straight to the paid plan. Expired, as 342's tick
					-- ends one, with its end moved to now (never before it began), and logged.
					WITH ended AS (
						UPDATE subscription
						SET status = 'expired',
						    period_end = least(period_end, greatest(period_start, now())),
						    trial_end = least(trial_end, greatest(period_start, now()))
						WHERE billing_account_id = v_account AND provider = 'manual' AND status = 'trialing'
						RETURNING id, plan_code, period_end
					)
					INSERT INTO billing_grant_log (billing_account_id, subscription_id, action, plan_code, until, reason, granted_by)
					SELECT v_account, id, 'expire', plan_code, period_end,
					       'the trial ended when the paid ' || initcap(v_plan) || ' plan began', 'checkout'
					FROM ended;
				END IF;
				IF v_sub.id IS NULL THEN
					INSERT INTO subscription (billing_account_id, plan_code, status, seats, period_start, period_end, trial_end,
					                          cancel_at_period_end, provider, external_ref, last_event_at, billing_interval,
					                          past_due_since, price_minor)
						VALUES (v_account, v_plan, v_status, v_seats, v_start, v_end, v_trial, v_cancel_at_end, p_provider, v_ref, v_created, v_interval,
						        CASE WHEN v_status = 'past_due' THEN coalesce(v_created, now()) END,
						        CASE WHEN v_price_given THEN v_price_total END);
				ELSE
					UPDATE subscription SET plan_code = v_plan, status = v_status, seats = v_seats, period_start = v_start,
					                        period_end = v_end, trial_end = v_trial, cancel_at_period_end = v_cancel_at_end,
					                        last_event_at = greatest(last_event_at, v_created),
					                        billing_interval = CASE WHEN v_interval_given THEN v_interval ELSE billing_interval END,
					                        -- 405: the overdue clock starts once and runs while past_due or lapsed.
					                        past_due_since = CASE WHEN v_status IN ('past_due', 'lapsed') THEN coalesce(past_due_since, v_created, now()) END,
					                        price_minor = CASE WHEN v_price_given AND v_price_total IS NOT NULL THEN v_price_total ELSE price_minor END
						WHERE id = v_sub.id;
				END IF;
				v_outcome := 'applied';
			END IF;
		END IF;

		-- 335: grant a paid B2B invoice's plan for its period, as a staff grant is written (330: provider 'manual',
		-- cancel_at_period_end, so the tick expires it and the renewal notice skips it), keyed by the invoice id.
		IF v_outcome IS NULL AND v_grant THEN
			SELECT * INTO v_live FROM subscription WHERE provider = 'manual' AND external_ref = v_inv_ref;
			IF NOT v_grant_ok THEN
				v_outcome := 'conflict';
			ELSIF v_live.id IS NOT NULL THEN
				-- This invoice already granted its plan (the same payment under another event id): nothing more.
				v_outcome := CASE WHEN v_live.billing_account_id = v_account THEN 'recorded' ELSE 'conflict' END;
			ELSE
				SELECT kind INTO v_kind FROM billing_account WHERE id = v_account;
				SELECT * INTO v_inv_plan FROM plan WHERE code = v_plan AND active;
				-- The invoice's total must cover the amount issued, or, without one, the price the plan table sets for
				-- these seats and this interval (an invoice cut in the dashboard grants nothing; a price change after
				-- issue doesn't refuse a paid invoice). The grant itself never reads an amount.
				v_extra := CASE v_interval WHEN 'year' THEN (v_inv_plan.features ->> 'extra_seat_annual_minor')::bigint
				                           ELSE (v_inv_plan.features ->> 'extra_seat_monthly_minor')::bigint END;
				v_expected := CASE v_interval WHEN 'year' THEN v_inv_plan.price_annual_minor ELSE v_inv_plan.price_monthly_minor END
					+ CASE WHEN v_seats > coalesce((v_inv_plan.limits ->> 'seats_included')::integer, 1)
					       THEN (v_seats - coalesce((v_inv_plan.limits ->> 'seats_included')::integer, 1)) * v_extra ELSE 0 END;
				IF v_inv_plan.code IS NULL
				   OR v_plan <> (CASE v_kind WHEN 'team' THEN 'team' ELSE 'pro' END)
				   OR lower(v_inv ->> 'currency') <> lower(v_inv_plan.currency)
				   OR coalesce(v_issued, v_expected) IS NULL OR v_inv_total < coalesce(v_issued, v_expected)
				   OR v_end <= now() THEN
					v_outcome := 'conflict';
				ELSE
					-- A lapsed grant the tick hasn't reached yet (as 330's grant does).
					WITH lapsed AS (
						UPDATE subscription SET status = 'expired'
						WHERE billing_account_id = v_account AND provider = 'manual' AND status = 'active' AND period_end <= now()
						RETURNING id, plan_code, period_end
					)
					INSERT INTO billing_grant_log (billing_account_id, subscription_id, action, plan_code, until, reason, granted_by)
					SELECT v_account, id, 'expire', plan_code, period_end, 'the grant reached its end', 'expiry' FROM lapsed;

					SELECT * INTO v_live FROM subscription
						WHERE billing_account_id = v_account AND status IN ('trialing', 'active', 'past_due') FOR UPDATE;
					IF v_live.id IS NOT NULL AND (v_live.provider <> 'manual' OR v_live.period_end IS NULL OR v_live.period_end >= v_end) THEN
						-- A card subscription, an open-ended grant, or a grant reaching as far: never ended by an invoice.
						v_outcome := 'conflict';
					ELSE
						IF v_live.id IS NOT NULL THEN
							-- The previous period's grant (a renewal paid before it ends): replaced, the plan unbroken.
							UPDATE subscription SET status = 'canceled', period_end = greatest(coalesce(period_start, now()), now()), cancel_at_period_end = false
								WHERE id = v_live.id;
							INSERT INTO billing_grant_log (billing_account_id, subscription_id, action, plan_code, until, reason, granted_by)
							VALUES (v_account, v_live.id, 'revoke', v_live.plan_code, now(), 'replaced: invoice ' || v_inv_ref || ' paid', 'invoice');
						END IF;
						INSERT INTO subscription (billing_account_id, plan_code, status, seats, period_start, period_end, trial_end,
						                          cancel_at_period_end, provider, external_ref, last_event_at, billing_interval)
							VALUES (v_account, v_plan, 'active', v_seats, v_start, v_end, NULL, true, 'manual', v_inv_ref, NULL, v_interval)
							RETURNING id INTO v_new;
						INSERT INTO billing_grant_log (billing_account_id, subscription_id, action, plan_code, until, reason, granted_by)
						VALUES (v_account, v_new, 'grant', v_plan, v_end, 'invoice ' || v_inv_ref || ' paid', 'invoice');
						v_outcome := 'applied';
					END IF;
				END IF;
			END IF;
		END IF;

		-- 406: an event that applied to a subscription settles its open price conflicts (a corrected price, a cancellation).
		IF v_outcome = 'applied' AND v_apply THEN
			UPDATE billing_conflict SET resolved_at = now(), resolved_by = 'event', resolution = 'a later event for the subscription applied ('
			                                || p_event_id || ')' WHERE provider = p_provider AND external_ref = v_ref AND resolved_at IS NULL;
		END IF;
		v_outcome := coalesce(v_outcome, 'recorded');
		-- 399: the subscription it names, so a delete that arrives before the subscription is remembered.
		UPDATE billing_event SET outcome = v_outcome, account_id = v_account, external_ref = v_ref WHERE provider = p_provider AND event_id = p_event_id;
		RETURN v_outcome;
	END
	$$;
